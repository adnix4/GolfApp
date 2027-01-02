using System.Text.RegularExpressions;
using GolfFundraiserPro.Api.Domain.Enums;

namespace GolfFundraiserPro.Api.Features.Emails;

/// <summary>A detail the sender fills in, written {{NAME}} in a subject or message.</summary>
public sealed record EmailToken(string Name, string Label, string Sample);

/// <summary>An email whose wording an organizer can change, with the wording it starts from.</summary>
public sealed record EmailDefinition(
    EmailTriggerType Trigger, string Name, string SentWhen,
    string DefaultSubject, string DefaultMessage, IReadOnlyList<EmailToken> Tokens)
{
    // The raw strings below carry this file's line endings, which Git may make CRLF.
    public string DefaultMessage { get; } = DefaultMessage.ReplaceLineEndings("\n");
}

/// <summary>
/// The emails sent through EmailService.PrepareAsync, and their built-in
/// wording (D25). An organization with no stored template sends the built-in
/// one, so a new league's golfers are told from the first round.
///
/// Only these can be edited: every other trigger's email has its wording in
/// code, and a template stored for one would silently never be used.
/// </summary>
public static partial class EmailTemplates
{
    private static readonly EmailToken FirstName = new("FIRST_NAME", "First name", "Alex");
    private static readonly EmailToken League    = new("LEAGUE_NAME", "League name", "Tuesday Night League");
    private static readonly EmailToken RoundDate = new("ROUND_DATE", "Round date", "May 11, 2027");
    private static readonly EmailToken Org       = new("ORG_NAME", "Your organization", "Your organization");

    public static readonly IReadOnlyList<EmailDefinition> All =
    [
        new(EmailTriggerType.PairingsReady, "Pairings", "Sent to every golfer in the groups when you lock a round's pairings.",
            "Round {{ROUND_NUMBER}} pairings: {{LEAGUE_NAME}}",
            """
            Hi {{FIRST_NAME}},

            Your group for round {{ROUND_NUMBER}} on {{ROUND_DATE}} is set.

            Tee time: {{TEE_TIME}}
            Starting on: {{STARTING_HOLE}}
            Playing with: {{GROUP_MATES}}

            See you on the course!
            """,
            [FirstName, League, new("ROUND_NUMBER", "Round number", "3"), RoundDate, new("TEE_TIME", "Tee time", "5:30 PM"),
             new("STARTING_HOLE", "Starting hole", "Hole 1"), new("GROUP_MATES", "Group mates", "Jordan, Sam, Casey"), Org]),

        new(EmailTriggerType.RoundResult, "Round results", "Sent to every golfer with a score when you close a round.",
            "Your {{LEAGUE_NAME}} round on {{ROUND_DATE}}",
            """
            Hi {{FIRST_NAME}},

            Thanks for playing on {{ROUND_DATE}}. Here is how your round went.

            Gross score: {{GROSS_SCORE}}
            Net score: {{NET_SCORE}}
            Stableford points: {{STABLEFORD}}

            See you at the next round!
            """,
            [FirstName, League, RoundDate, new("GROSS_SCORE", "Gross score", "84"), new("NET_SCORE", "Net score", "72"),
             new("STABLEFORD", "Stableford points", "36"), Org]),

        new(EmailTriggerType.HandicapUpdate, "Handicap changes", "Sent when closing a round changes a golfer's handicap.",
            "Your {{LEAGUE_NAME}} handicap is now {{NEW_HANDICAP}}",
            """
            Hi {{FIRST_NAME}},

            Your handicap changed after the round on {{ROUND_DATE}}.

            Before: {{OLD_HANDICAP}}
            Now: {{NEW_HANDICAP}}

            Good luck in the next round!
            """,
            [FirstName, League, RoundDate, new("OLD_HANDICAP", "Old handicap", "14.2"), new("NEW_HANDICAP", "New handicap", "13.6"), Org]),
    ];

    public static EmailDefinition? Find(EmailTriggerType trigger) => All.FirstOrDefault(d => d.Trigger == trigger);

    /// <summary>Anything in {{ }} that this email has no value for, as typed. A golfer would read it raw.</summary>
    public static List<string> Unknown(EmailDefinition email, params string[] texts) =>
        texts.SelectMany(t => Token().Matches(t)).Where(m => !email.Tokens.Any(t => Is(t.Name, m)))
            .Select(m => m.Value).Distinct().ToList();

    /// <summary>
    /// One pass, so a {{...}} inside a golfer's own name is left as they typed it.
    /// The result is plain text: EmailLayout escapes it for the HTML part.
    /// </summary>
    public static string Fill(string text, IReadOnlyDictionary<string, string> data) =>
        Token().Replace(text, m => data.FirstOrDefault(kv => Is(kv.Key, m)).Value ?? m.Value);

    private static bool Is(string name, Match m) => name.Equals(m.Groups[1].Value, StringComparison.OrdinalIgnoreCase);

    [GeneratedRegex(@"\{\{\s*([^{}]*?)\s*\}\}")]
    private static partial Regex Token();
}
