using System.Text.Json;
using System.Text.Json.Serialization;
using GolfFundraiserPro.Api.Domain.Enums;

namespace GolfFundraiserPro.Api.Features.Scores;

/// <summary>
/// Most strokes a golfer's ball may count on a hole (U8). Fundraiser rounds
/// commonly play "pick up at double par" to keep the field moving; the
/// golfer records the cap and moves on.
/// </summary>
[JsonConverter(typeof(JsonStringEnumConverter))]
public enum MaxHoleScore
{
    /// <summary>No cap: every stroke counts.</summary>
    None,
    /// <summary>Par + 2.</summary>
    DoubleBogey,
    /// <summary>Par + 3.</summary>
    TripleBogey,
    /// <summary>Twice par.</summary>
    DoublePar,
}

/// <summary>
/// How many golfers' scores make the team's score on a Best Ball hole (U8).
/// </summary>
[JsonConverter(typeof(JsonStringEnumConverter))]
public enum BestBallRule
{
    /// <summary>The lowest ball (classic four-ball).</summary>
    One,
    /// <summary>The two lowest balls, summed ("2 best balls of 4").</summary>
    Two,
    /// <summary>The three lowest balls, summed.</summary>
    Three,
    /// <summary>
    /// 1-2-3: one ball counts on holes 1, 4, 7…, two on 2, 5, 8…, three on
    /// 3, 6, 9…, by hole number (a shotgun start doesn't change which).
    /// </summary>
    OneTwoThree,
}

/// <summary>
/// An event's scoring format plus the organizer's options for it (U8). Held
/// in events.config (maxHoleScore, bestBallRule) next to the format column,
/// and locked with the format once any score exists: stored team rows were
/// computed under these rules.
/// </summary>
public sealed record ScoringRules(
    EventFormat  Format,
    MaxHoleScore MaxHoleScore = MaxHoleScore.None,
    BestBallRule BestBall     = BestBallRule.One)
{
    /// <summary>The rules for an event: its format and the options in its config JSON.</summary>
    public static ScoringRules For(EventFormat format, string? configJson)
    {
        if (string.IsNullOrWhiteSpace(configJson)) return new ScoringRules(format);
        try
        {
            using var doc = JsonDocument.Parse(configJson);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return new ScoringRules(format);
            return new ScoringRules(
                format,
                ReadEnum(doc.RootElement, "maxHoleScore", MaxHoleScore.None),
                ReadEnum(doc.RootElement, "bestBallRule", BestBallRule.One));
        }
        catch (JsonException)
        {
            return new ScoringRules(format);
        }
    }

    /// <summary>
    /// The most one ball may count on a hole of this par, or null for no cap.
    /// Never above the single-ball limit (FormatScoring.MaxGolferHoleStrokes).
    /// </summary>
    public int? HoleCap(int par)
    {
        int? cap = MaxHoleScore switch
        {
            MaxHoleScore.DoubleBogey => par + 2,
            MaxHoleScore.TripleBogey => par + 3,
            MaxHoleScore.DoublePar   => par * 2,
            _                        => null,
        };
        return cap is { } c ? Math.Clamp(c, 1, FormatScoring.MaxGolferHoleStrokes) : null;
    }

    /// <summary>
    /// How many balls make the team's score on this hole: 1, 2 or 3 under
    /// Best Ball's rule, 1 for every other format (one team ball, or not a
    /// best-ball count at all).
    /// </summary>
    public int BallsCounted(int holeNumber) => Format != EventFormat.BestBall ? 1 : BestBall switch
    {
        BestBallRule.Two         => 2,
        BestBallRule.Three       => 3,
        BestBallRule.OneTwoThree => (Math.Max(holeNumber, 1) - 1) % 3 + 1,
        _                        => 1,
    };

    private static T ReadEnum<T>(JsonElement root, string name, T fallback) where T : struct, Enum
    {
        foreach (var prop in root.EnumerateObject())
        {
            if (!string.Equals(prop.Name, name, StringComparison.OrdinalIgnoreCase)) continue;
            return prop.Value.ValueKind == JsonValueKind.String
                   && Enum.TryParse<T>(prop.Value.GetString(), ignoreCase: true, out var v)
                   && Enum.IsDefined(v)
                ? v
                : fallback;
        }
        return fallback;
    }
}

/// <summary>Hole pars for the score write paths, which need the par to apply a per-hole cap.</summary>
public static class HolePars
{
    /// <summary>The course's par per hole; holes the course doesn't list are par 4, as on the leaderboard.</summary>
    public static async Task<IReadOnlyDictionary<int, int>> LoadAsync(
        Data.ApplicationDbContext db, Guid? courseId, CancellationToken ct)
    {
        if (courseId is not { } id) return new Dictionary<int, int>();
        return await Microsoft.EntityFrameworkCore.EntityFrameworkQueryableExtensions.ToDictionaryAsync(
            db.CourseHoles.Where(h => h.CourseId == id), h => (int)h.HoleNumber, h => (int)h.Par, ct);
    }

    public static int Of(IReadOnlyDictionary<int, int> pars, int holeNumber)
        => pars.TryGetValue(holeNumber, out var par) ? par : 4;
}
