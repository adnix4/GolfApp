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
/// PUT api/v1/events/{id}/awards — the full award settings. Awards left out
/// go back to their catalog defaults.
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
    /// <summary>False outside Scramble: the awards are listed but not computed.</summary>
    public bool   Supported { get; init; }
    /// <summary>False when the event has no course pars (Birdie Maker can't be computed).</summary>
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
