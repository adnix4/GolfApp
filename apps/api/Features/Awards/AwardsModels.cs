using System.Text.Json.Serialization;

using System.ComponentModel.DataAnnotations;
using GolfFundraiserPro.Api.Common.Validation;

namespace GolfFundraiserPro.Api.Features.Awards;

// ── STORED (events.awards_config) ────────────────────────────────────────────

/// <summary>One award's organizer settings as stored in events.awards_config.</summary>
public sealed record StoredAward
{
    [JsonPropertyName("key")]            public string  Key            { get; init; } = string.Empty;
    [JsonPropertyName("enabled")]        public bool    Enabled        { get; init; }
    /// <summary>Null = the catalog's default name.</summary>
    [JsonPropertyName("name")]           public string? Name           { get; init; }
    /// <summary>Null = the leader wins; set = the organizer picked this golfer.</summary>
    [JsonPropertyName("winnerPlayerId")] public Guid?   WinnerPlayerId { get; init; }
}

// ── REQUEST ──────────────────────────────────────────────────────────────────

/// <summary>
/// PUT api/v1/events/{id}/awards — the full award settings for the event's
/// format. Its awards left out go back to their catalog defaults.
/// </summary>
public sealed record SaveAwardsRequest
{
    [MaxLength(50)]
    public List<SaveAwardItem> Awards { get; init; } = new();
}

public sealed record SaveAwardItem
{
    [Required, MaxLength(50)]
    public string  Key            { get; init; } = string.Empty;
    public bool    Enabled        { get; init; }
    /// <summary>Blank or the default name stores no override.</summary>
    [MaxLength(100)]
    public string? Name           { get; init; }
    public Guid?   WinnerPlayerId { get; init; }
}

// ── RESPONSE ─────────────────────────────────────────────────────────────────

public sealed record AwardsResponse
{
    public Guid   EventId { get; init; }
    public string Format  { get; init; } = string.Empty;
    /// <summary>False when the format offers no player awards (Match play): the list is empty.</summary>
    public bool   Supported { get; init; }
    /// <summary>False when the event has no course pars (the "pars" awards can't be computed).</summary>
    public bool   HasPars { get; init; }
    public AwardsCoverageDto Coverage { get; init; } = new();
    public List<AwardDto> Awards { get; init; } = new();
}

public sealed record AwardsCoverageDto
{
    /// <summary>Completed team-holes read.</summary>
    public int TeamHolesScored { get; init; }
    /// <summary>Team-holes with only a team gross — no golfer's shots, so they count for nothing.</summary>
    public int TeamHolesWithoutPlayerShots { get; init; }
    /// <summary>Team-holes with a golfer's plain total — skipped by the drive/approach/putt awards.</summary>
    public int TeamHolesWithoutShotSplit { get; init; }
}

public sealed record AwardDto
{
    public string Key         { get; init; } = string.Empty;
    public string Name        { get; init; } = string.Empty;
    public string DefaultName { get; init; } = string.Empty;
    public string Description { get; init; } = string.Empty;
    public bool   Enabled     { get; init; }
    /// <summary>"totals", "shot_split" or "pars" — what the metric needs.</summary>
    public string Needs       { get; init; } = string.Empty;
    /// <summary>The top of the ranking (rank 3 and better; more on a tie).</summary>
    public List<AwardEntryDto> Standings { get; init; } = new();
    /// <summary>The organizer's pick, else the sole leader; null on a tie or with no data.</summary>
    public AwardEntryDto? Winner { get; init; }
    /// <summary>True when <see cref="Winner"/> is the organizer's pick.</summary>
    public bool WinnerChosen { get; init; }
    /// <summary>True when two or more golfers share first and no one is picked.</summary>
    public bool Tied { get; init; }
}

public sealed record AwardEntryDto
{
    public Guid   PlayerId   { get; init; }
    public string PlayerName { get; init; } = string.Empty;
    public Guid   TeamId     { get; init; }
    public string TeamName   { get; init; } = string.Empty;
    /// <summary>Null for a picked winner who isn't in the ranking.</summary>
    public int?   Rank       { get; init; }
    public double Value      { get; init; }
    public string Display    { get; init; } = string.Empty;
}

// ── PUBLIC (GET api/v1/pub/events/{code}/awards) ─────────────────────────────

/// <summary>
/// Award and hole-challenge winners for golfers and spectators (AW1). Winners
/// only — no standings — and only once the event is Completed: mid-round
/// leaders change hole by hole, so nothing is announced before the round ends.
/// </summary>
public sealed record PublicAwardsResponse
{
    /// <summary>False until the event is Completed; both lists are empty until then.</summary>
    public bool Final { get; init; }
    /// <summary>Enabled player awards that have a winner (organizer's pick or sole leader). None for Match play.</summary>
    public List<PublicAwardWinnerDto> Awards { get; init; } = new();
    /// <summary>Hole challenges with a recorded winner, in hole order (all-day challenges last).</summary>
    public List<PublicChallengeWinnerDto> Challenges { get; init; } = new();
}

public sealed record PublicAwardWinnerDto
{
    public string  Key         { get; init; } = string.Empty;
    public string  Name        { get; init; } = string.Empty;
    public string  Description { get; init; } = string.Empty;
    public string  PlayerName  { get; init; } = string.Empty;
    public string  TeamName    { get; init; } = string.Empty;
    /// <summary>The winning figure (e.g. "9 drives"); null when the organizer picked a golfer outside the ranking.</summary>
    public string? Display     { get; init; }
}

public sealed record PublicChallengeWinnerDto
{
    public Guid    Id               { get; init; }
    /// <summary>Null = an all-day challenge.</summary>
    public short?  HoleNumber       { get; init; }
    public string  ChallengeType    { get; init; } = string.Empty;
    public string  Description      { get; init; } = string.Empty;
    public string? PrizeDescription { get; init; }
    public string? SponsorName      { get; init; }
    public string  TeamName         { get; init; } = string.Empty;
    /// <summary>Null when the organizer credited the team, not a golfer.</summary>
    public string? PlayerName       { get; init; }
    public float?  Value            { get; init; }
    public string? Notes            { get; init; }
}
