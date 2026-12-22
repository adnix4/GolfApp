// ─────────────────────────────────────────────────────────────────────────────
// Features/Events/EventModels.cs — Request & Response Models for Event Endpoints
// ─────────────────────────────────────────────────────────────────────────────
//
// DESIGN PRINCIPLE — WHY NOT EXPOSE ENTITIES DIRECTLY:
//   The Event entity has navigation properties (Teams, Scores, Sponsors) that
//   would cause circular serialization and over-fetch data the caller didn't ask
//   for.  DTOs let us return exactly the right shape for each endpoint.
//
// JSONB CONFIG PATTERN:
//   The events.config column is a JSONB bag of flexible settings.  Rather than
//   add a new column every time a feature needs a flag, the typed EventConfigDto
//   class is serialized to/from that column.  Adding a new field is a code change
//   only — no migration needed.
// ─────────────────────────────────────────────────────────────────────────────

using System.ComponentModel.DataAnnotations;
using GolfFundraiserPro.Api.Common.Validation;
using System.Text.Json.Serialization;
using GolfFundraiserPro.Api.Domain.Enums;

namespace GolfFundraiserPro.Api.Features.Events;

// ── REQUEST MODELS ────────────────────────────────────────────────────────────

/// <summary>
/// POST /api/v1/events
/// Creates a new event in Draft status.
/// The organizer can configure everything else after creation.
/// Spec: "Events start in Draft status.  Format + start type required at creation."
/// </summary>
public record CreateEventRequest
{
    [Required]
    [MaxLength(200)]
    public string Name { get; init; } = string.Empty;

    [Required]
    public EventFormat Format { get; init; }

    [Required]
    public EventStartType StartType { get; init; }

    /// <summary>9 or 18 holes.  Defaults to 18.</summary>
    public short Holes { get; init; } = 18;

    /// <summary>
    /// Scheduled start time in UTC.  Optional at creation — can be set later via PATCH.
    /// Required before transitioning from Draft → Registration.
    /// </summary>
    public DateTime? StartAt { get; init; }

    /// <summary>Initial config (e.g. per-golfer entryFeeCents). Optional; only set keys are stored.</summary>
    public EventConfigDto? Config { get; init; }
}

/// <summary>
/// PATCH /api/v1/events/{id}
/// Partial update — only non-null fields are applied.
/// Uses a nullable-everything pattern so the caller only sends changed fields.
/// </summary>
public record UpdateEventRequest
{
    [MaxLength(200)]
    public string? Name { get; init; }

    [EnumDataType(typeof(EventFormat))]
    public EventFormat? Format { get; init; }

    [EnumDataType(typeof(EventStartType))]
    public EventStartType? StartType { get; init; }

    public short? Holes { get; init; }

    public DateTime? StartAt { get; init; }

    /// <summary>
    /// Drives the event lifecycle state machine.
    /// Valid transitions (spec Foundation §4.1):
    ///   Draft        → Registration
    ///   Registration → Active
    ///   Active       → Scoring
    ///   Scoring      → Completed
    ///   Any          → Cancelled
    /// Invalid transitions are rejected with 400 INVALID_TRANSITION.
    /// </summary>
    [EnumDataType(typeof(EventStatus))]
    public EventStatus? Status { get; init; }

    /// <summary>Partial config update — only provided keys are merged into the JSONB.</summary>
    public EventConfigDto? Config { get; init; }
}

/// <summary>
/// POST /api/v1/events/{id}/course
/// Creates or replaces the course attached to an event.
/// Also accepts per-hole metadata (par, handicap index, yardages).
/// </summary>
public record AttachCourseRequest
{
    [Required]
    [MaxLength(200)]
    public string Name { get; init; } = string.Empty;

    [Required]
    [MaxLength(300)]
    public string Address { get; init; } = string.Empty;

    [Required]
    [MaxLength(100)]
    public string City { get; init; } = string.Empty;

    [Required]
    [MaxLength(50)]
    public string State { get; init; } = string.Empty;

    [MaxLength(20)]
    public string Zip { get; init; } = string.Empty;

    /// <summary>
    /// Per-hole metadata.  Must contain exactly Holes entries (9 or 18).
    /// If omitted, placeholder holes are created (par 4, handicap 1–18).
    /// </summary>
    public List<CourseHoleRequest>? Holes { get; init; }
}

/// <summary>
/// PATCH /events/{id}/course — edits the attached course's identity fields
/// (name/address) IN PLACE. Deliberately excludes holes: unlike
/// AttachCourseRequest, this never rebuilds hole data, so pars/handicaps/
/// yardages (which feed the leaderboard) are preserved.
/// </summary>
public record UpdateCourseRequest
{
    [Required]
    [MaxLength(200)]
    public string Name { get; init; } = string.Empty;

    [Required]
    [MaxLength(300)]
    public string Address { get; init; } = string.Empty;

    [Required]
    [MaxLength(100)]
    public string City { get; init; } = string.Empty;

    [Required]
    [MaxLength(50)]
    public string State { get; init; } = string.Empty;

    [MaxLength(20)]
    public string Zip { get; init; } = string.Empty;
}

/// <summary>Per-hole data within an AttachCourseRequest.</summary>
public record CourseHoleRequest
{
    [Range(1, 18)]
    public short HoleNumber { get; init; }

    [Range(3, 5)]
    public short Par { get; init; } = 4;

    [Range(1, 18)]
    public short HandicapIndex { get; init; } = 1;

    [Range(1, InputLimits.MaxYardage)] public int? YardageWhite { get; init; }
    [Range(1, InputLimits.MaxYardage)] public int? YardageBlue  { get; init; }
    [Range(1, InputLimits.MaxYardage)] public int? YardageRed   { get; init; }
}

/// <summary>
/// POST /api/v1/events/{id}/shotgun-assignments
/// Assigns a starting hole to each team for a shotgun-start event.
/// All teams must be assigned before the event can move to Active status.
/// Spec: "Shotgun assignments: POST body is array of { teamId, startingHole }."
/// </summary>
public record ShotgunAssignmentsRequest
{
    [Required]
    public List<ShotgunAssignment> Assignments { get; init; } = new();
}

public record ShotgunAssignment
{
    [Required]
    public Guid TeamId { get; init; }

    [Range(1, 18)]
    public short StartingHole { get; init; }
}

/// <summary>
/// POST /api/v1/events/{id}/tee-times
/// Assigns tee times to teams for a tee_times-start event.
/// Spec: "Tee times: POST body is array of { teamId, teeTime (UTC ISO 8601) }."
/// </summary>
public record TeeTimesRequest
{
    [Required]
    public List<TeeTimeAssignment> Assignments { get; init; } = new();
}

public record TeeTimeAssignment
{
    [Required]
    public Guid TeamId { get; init; }

    [Required]
    public DateTime TeeTime { get; init; }
}

// ── CONFIG DTO (JSONB bag) ────────────────────────────────────────────────────

/// <summary>
/// Typed representation of the events.config JSONB column.
/// All fields are nullable — only set fields are serialized to the DB.
/// New fields can be added here without a schema migration.
/// </summary>
public class EventConfigDto
{
    /// <summary>If true, walk-up registrations are accepted at check-in.</summary>
    [JsonPropertyName("allowWalkUps")]
    public bool? AllowWalkUps { get; set; }

    /// <summary>Maximum number of teams allowed.  null = unlimited.</summary>
    [JsonPropertyName("maxTeams")]
    [Range(1, EventLimits.MaxTeams, ErrorMessage = "Max teams must be between 1 and {2}.")]
    public int? MaxTeams { get; set; }

    /// <summary>Minutes between tee times for tee_times-start events.</summary>
    [JsonPropertyName("teeIntervalMinutes")]
    [Range(1, EventLimits.MaxTeeIntervalMinutes, ErrorMessage = "Tee interval must be between 1 and {2} minutes.")]
    public int? TeeIntervalMinutes { get; set; }

    /// <summary>If true, individual free agent registration is enabled.</summary>
    [JsonPropertyName("freeAgentEnabled")]
    public bool? FreeAgentEnabled { get; set; }

    /// <summary>
    /// Offline event mode — increases mobile sync retry intervals to conserve battery
    /// and disables the live leaderboard on mobile. Intended for venues with poor connectivity.
    /// </summary>
    [JsonPropertyName("offlineMode")]
    public bool? OfflineMode { get; set; }

    /// <summary>
    /// Per-event color theme override.  null = inherit org theme.
    /// Allows one org to run differently-branded events.
    /// </summary>
    [JsonPropertyName("themeOverride")]
    public ThemeOverrideDto? ThemeOverride { get; set; }

    /// <summary>Per-golfer entry fee in cents.  e.g. 15000 = $150.00 per golfer.</summary>
    [JsonPropertyName("entryFeeCents")]
    [Range(0, InputLimits.MaxMoneyCents, ErrorMessage = "Entry fee must be between $0.00 and $999,999.99.")]
    public int? EntryFeeCents { get; set; }

    /// <summary>
    /// Most strokes one ball counts on a hole (U8, ScoringRules). null = None.
    /// Locked, like the format, once any score exists.
    /// </summary>
    [JsonPropertyName("maxHoleScore")]
    [EnumDataType(typeof(Features.Scores.MaxHoleScore), ErrorMessage = "Max hole score must be one of: None, DoubleBogey, TripleBogey, DoublePar.")]
    public Features.Scores.MaxHoleScore? MaxHoleScore { get; set; }

    /// <summary>
    /// Balls a Best Ball hole counts (U8, ScoringRules): One, Two, Three or
    /// OneTwoThree. null = One. Ignored by the other formats; locked once any
    /// score exists.
    /// </summary>
    [JsonPropertyName("bestBallRule")]
    [EnumDataType(typeof(Features.Scores.BestBallRule), ErrorMessage = "Best ball rule must be one of: One, Two, Three, OneTwoThree.")]
    public Features.Scores.BestBallRule? BestBallRule { get; set; }
}

/// <summary>5-token theme override stored inside events.config JSONB.</summary>
public class ThemeOverrideDto
{
    [JsonPropertyName("primary")]   [MaxLength(7), RegularExpression(HexColor.Pattern, ErrorMessage = HexColor.Message)] public string? Primary   { get; set; }
    [JsonPropertyName("action")]    [MaxLength(7), RegularExpression(HexColor.Pattern, ErrorMessage = HexColor.Message)] public string? Action    { get; set; }
    [JsonPropertyName("accent")]    [MaxLength(7), RegularExpression(HexColor.Pattern, ErrorMessage = HexColor.Message)] public string? Accent    { get; set; }
    [JsonPropertyName("highlight")] [MaxLength(7), RegularExpression(HexColor.Pattern, ErrorMessage = HexColor.Message)] public string? Highlight { get; set; }
    [JsonPropertyName("surface")]   [MaxLength(7), RegularExpression(HexColor.Pattern, ErrorMessage = HexColor.Message)] public string? Surface   { get; set; }
}

// ── RESPONSE MODELS ───────────────────────────────────────────────────────────

/// <summary>
/// Full event detail response.  Returned by GET /events/{id} and POST /events.
/// Includes course, team counts, and config — but NOT the full team roster
/// (that's a separate endpoint to avoid over-fetching).
/// </summary>
/// <summary>
/// PATCH /api/v1/events/{id}/branding
/// Updates per-event logo, colors, mission statement, and 501(c)(3) flag.
/// Null fields are left unchanged; empty string clears the value (reverts to org default).
/// </summary>
public record UpdateEventBrandingRequest
{
    /// <summary>Absolute URL or /uploads/… relative path. null = no change.</summary>
    [MaxLength(InputLimits.MaxUrlLength)]
    public string? LogoUrl { get; init; }

    /// <summary>Serialized GFPTheme JSON. null = no change.</summary>
    [MaxLength(InputLimits.MaxThemeJsonLength)]
    public string? ThemeJson { get; init; }

    /// <summary>Event-specific mission statement. null = no change.</summary>
    [MaxLength(1000)]
    public string? MissionStatement { get; init; }

    /// <summary>Whether this event uses 501(c)(3) tax-deductibility language.</summary>
    public bool? Is501c3 { get; init; }
}

public record EventResponse
{
    public Guid            Id          { get; init; }
    public Guid            OrgId       { get; init; }
    public string          Name        { get; init; } = string.Empty;
    public string          EventCode   { get; init; } = string.Empty;
    public string          Format      { get; init; } = string.Empty;
    public string          StartType   { get; init; } = string.Empty;
    public short           Holes       { get; init; }
    public string          Status      { get; init; } = string.Empty;
    public DateTime?       StartAt     { get; init; }
    public EventConfigDto  Config      { get; init; } = new();
    public CourseResponse? Course      { get; init; }

    /// <summary>Quick counts for the Event Hub dashboard cards.</summary>
    public EventCountsDto  Counts      { get; init; } = new();

    /// <summary>Per-event branding overrides (null = not set, inherits from org).</summary>
    public string? LogoUrl          { get; init; }
    public string? ThemeJson        { get; init; }
    public string? MissionStatement { get; init; }
    public bool    Is501c3          { get; init; }

    /// <summary>True when test mode is active — shows a warning bar in the admin UI.</summary>
    public bool IsTestMode { get; init; }

    /// <summary>Counts of test data rows across all event-scoped tables.</summary>
    public TestDataSummaryResponse TestDataSummary { get; init; } = new();
}

public record TestDataSummaryResponse
{
    public int TeamsCount           { get; init; }
    public int PlayersCount         { get; init; }
    public int ScoresCount          { get; init; }
    public int DonationsCount       { get; init; }
    public int ChallengeResultsCount { get; init; }
    public int BidsCount            { get; init; }
    public int AuctionItemsCount    { get; init; }
    public int AuctionWinnersCount  { get; init; }
    public int TotalCount           { get; init; }
}

public record ToggleTestModeRequest
{
    public bool Enabled { get; init; }
}

/// <summary>Summary counts shown on the Event Hub dashboard.</summary>
public record EventCountsDto
{
    public int TeamsRegistered  { get; init; }
    public int PlayersRegistered { get; init; }
    public int TeamsCheckedIn   { get; init; }
    public int HolesScored      { get; init; }
}

/// <summary>Summary list item — returned by GET /events (list view).</summary>
public record EventSummaryResponse
{
    public Guid      Id        { get; init; }
    public string    Name      { get; init; } = string.Empty;
    public string    EventCode { get; init; } = string.Empty;
    public string    Format    { get; init; } = string.Empty;
    public string    Status    { get; init; } = string.Empty;
    public DateTime? StartAt   { get; init; }
    public int       TeamCount { get; init; }
}

/// <summary>Course detail included in EventResponse.</summary>
public record CourseResponse
{
    public Guid              Id      { get; init; }
    public string            Name    { get; init; } = string.Empty;
    public string            Address { get; init; } = string.Empty;
    public string            City    { get; init; } = string.Empty;
    public string            State   { get; init; } = string.Empty;
    public string            Zip     { get; init; } = string.Empty;
    public List<HoleResponse> Holes  { get; init; } = new();
}

/// <summary>Per-hole detail within CourseResponse.</summary>
public record HoleResponse
{
    public Guid   Id             { get; init; }
    public short  HoleNumber     { get; init; }
    public short  Par            { get; init; }
    public short  HandicapIndex  { get; init; }
    public int?   YardageWhite   { get; init; }
    public int?   YardageBlue    { get; init; }
    public int?   YardageRed     { get; init; }
}

/// <summary>
/// Leaderboard entry.  Returned by GET /events/{id}/leaderboard.
/// One row per team, sorted by toPar ascending (best score first).
/// </summary>
public record LeaderboardEntryResponse
{
    public int     Rank           { get; init; }
    public Guid    TeamId         { get; init; }
    public string  TeamName       { get; init; } = string.Empty;

    /// <summary>
    /// Total score relative to par.
    /// Negative = under par (good).  e.g. -4 means 4 under par.
    /// "E" (even) = 0.  Displayed as "+n" when positive.
    /// </summary>
    public int     ToPar          { get; init; }

    /// <summary>Sum of all gross scores entered so far.</summary>
    public int     GrossTotal     { get; init; }

    /// <summary>How many holes have a score recorded.</summary>
    public int     HolesComplete  { get; init; }

    /// <summary>True when all holes in the event have a score.</summary>
    public bool    IsComplete      { get; init; }

    /// <summary>
    /// Stableford points total. Only meaningful for Stableford-format events.
    /// Scored per golfer, max(0, par - strokes + 2), and summed for the team (U8). Higher = better.
    /// </summary>
    public int     StablefordPoints { get; init; }

    /// <summary>The team's starting hole (shotgun) or tee time, for display.</summary>
    public short?  StartingHole   { get; init; }
    public DateTime? TeeTime      { get; init; }

    /// <summary>Strokes (Stableford: points) behind the leader. 0 for the leader.</summary>
    public int     StrokesBack    { get; init; }

    /// <summary>Hole number of the team's best hole (lowest relative to par). Null until scored.</summary>
    public short?  BestHole       { get; init; }

    /// <summary>Gross score on the team's best hole. Null until scored.</summary>
    public short?  BestHoleScore  { get; init; }
}

/// <summary>
/// Fundraising totals.  Returned by GET /events/{id}/fundraising.
/// Shown on the admin dashboard fundraising thermometer.
/// </summary>
public record FundraisingResponse
{
    /// <summary>Sum of per-golfer entry fees actually collected (in cents).</summary>
    public int EntryFeesCents       { get; init; }

    /// <summary>Sum of all recorded one-off donations (in cents).</summary>
    public int DonationsCents       { get; init; }

    /// <summary>Sum of committed donation amounts across all sponsors (in cents).</summary>
    public int SponsorAmountCents   { get; init; }

    /// <summary>Sum of committed donation amounts across all hole challenges (in cents).</summary>
    public int ChallengeAmountCents { get; init; }

    /// <summary>
    /// Money the auction has raised (in cents) — winning bids on items that have
    /// closed, plus what is currently committed on items still taking bids, so
    /// the figure is meaningful mid-event and does not jump at close. Waived
    /// charges are excluded; see EventService.GetFundraisingAsync.
    /// </summary>
    public int AuctionCents         { get; init; }

    /// <summary>Total of all revenue streams (in cents).</summary>
    public int GrandTotalCents      { get; init; }

    public int TeamsPaid            { get; init; }
    public int TeamsTotal           { get; init; }

    /// <summary>Golfers who have paid the per-golfer entry fee.</summary>
    public int PlayersPaid          { get; init; }
    public int PlayersTotal         { get; init; }
    public int DonationCount        { get; init; }

    /// <summary>Auction items that have closed with at least one winner.</summary>
    public int AuctionItemsSold     { get; init; }

    /// <summary>
    /// Won amounts not yet in hand (in cents): charges still Pending or Failed.
    /// A subset of AuctionCents — the Failed slice is what the Failed Charges
    /// panel on the fundraising screen lists for re-charge or waiver.
    /// </summary>
    public int AuctionUncollectedCents { get; init; }
}

/// <summary>
/// Public landing page data.  Returned by GET /api/v1/pub/events/{eventCode}.
/// No authentication required.  Only safe public fields are included.
/// Used by the Next.js SSR landing page and the QR-linked donation widget.
/// </summary>
public record PublicEventResponse
{
    public Guid      Id              { get; init; }
    public string    Name            { get; init; } = string.Empty;
    public string    EventCode       { get; init; } = string.Empty;
    public string    OrgName         { get; init; } = string.Empty;
    public string    OrgSlug         { get; init; } = string.Empty;
    public string    Format          { get; init; } = string.Empty;
    public string    Status          { get; init; } = string.Empty;
    public DateTime? StartAt         { get; init; }

    /// <summary>Remaining team spots.  null if no max_teams configured.</summary>
    public int?      SpotsRemaining  { get; init; }

    /// <summary>Per-golfer entry fee from the event config; null when free/unset.</summary>
    public int?      EntryFeeCents   { get; init; }

    /// <summary>Basic course info for the landing page map card.</summary>
    public PublicCourseInfo? Course  { get; init; }

    /// <summary>Public sponsors — every sponsor except those explicitly placed off the landing page.</summary>
    public List<PublicSponsorInfo> Sponsors { get; init; } = new();

    /// <summary>Fundraising thermometer data for the donation widget.</summary>
    public PublicFundraisingInfo Fundraising { get; init; } = new();

    /// <summary>Whether free agent registration is open.</summary>
    public bool FreeAgentEnabled { get; init; }

    /// <summary>
    /// Whether the registration endpoints will accept a sign-up right now
    /// (EventStatusRules.RegistrationOpen). False once an event is Active
    /// without walk-ups, so the page hides its sign-up buttons.
    /// </summary>
    public bool RegistrationOpen { get; init; }

    /// <summary>
    /// Resolved branding: event value when set, otherwise org value.
    /// Clients should use these instead of the old OrgLogoUrl field.
    /// </summary>
    public string? ResolvedLogoUrl      { get; init; }
    public string? ResolvedThemeJson    { get; init; }
    public string? MissionStatement     { get; init; }
    public bool    Is501c3              { get; init; }

    /// <summary>
    /// Monotonic sponsor-set version. Clients compare it against their cached
    /// value to detect a stale sponsor list without refetching the full set.
    /// </summary>
    public int     SponsorsVersion      { get; init; }

    /// <summary>
    /// The format's scoring options (U8, ScoringRules), so the page can say
    /// what a golfer is signing up for ("2 best balls count", "pick up at
    /// double par"). Defaults mean no option is set.
    /// </summary>
    public string  MaxHoleScore         { get; init; } = nameof(Features.Scores.MaxHoleScore.None);
    public string  BestBallRule         { get; init; } = nameof(Features.Scores.BestBallRule.One);
}

/// <summary>
/// GET /api/v1/pub/events/{code}/status — polling micro-endpoint.
/// The mobile app polls status/theme/sponsor-version every 5–60 s per device;
/// this carries exactly those three fields so the polls stay off the full
/// landing-page query. Unlike the landing endpoint it also reports Draft
/// (test mode) and Cancelled/Completed, so devices can follow the lifecycle.
/// </summary>
public record PublicEventStatusResponse
{
    public string  Status            { get; init; } = string.Empty;
    public string? ResolvedThemeJson { get; init; }
    public int     SponsorsVersion   { get; init; }
    /// <summary>
    /// The format's options (U8, ScoringRules), so a phone that joined before
    /// the organizer set them previews the hole the way the server will store it.
    /// </summary>
    public string  MaxHoleScore      { get; init; } = nameof(Features.Scores.MaxHoleScore.None);
    public string  BestBallRule      { get; init; } = nameof(Features.Scores.BestBallRule.One);
    /// <summary>
    /// The caller's own player state, populated only when valid per-player
    /// session headers are presented; null for anonymous callers and for bad
    /// credentials (fail-closed, no existence leak). Lets a device notice it was
    /// checked in — which happens after join, so the cached session is stale —
    /// without adding a second recurring request.
    /// </summary>
    public PublicPlayerStatus? Player { get; init; }
}

/// <summary>
/// Per-player slice of the status poll. Carries exactly the two inputs to
/// AuctionBidRules.NeedsPaymentMethod so the client rule cannot drift from the
/// server's — nothing else about the golfer belongs on a polled endpoint.
/// </summary>
public record PublicPlayerStatus
{
    public bool IsCheckedIn      { get; init; }
    public bool HasPaymentMethod { get; init; }
}

public record PublicCourseInfo
{
    public string Name  { get; init; } = string.Empty;
    public string City  { get; init; } = string.Empty;
    public string State { get; init; } = string.Empty;
}

public record PublicSponsorInfo
{
    public string  Name    { get; init; } = string.Empty;
    public string  LogoUrl { get; init; } = string.Empty;
    public string? Tagline { get; init; }
    public string  Tier    { get; init; } = string.Empty;
    /// <summary>Holes this sponsor is placed on; drives the event page's Hole Challenges card.</summary>
    public List<int> HoleNumbers { get; init; } = new();
}

public record PublicFundraisingInfo
{
    public int DonationsCents  { get; init; }
    public int GrandTotalCents { get; init; }
}

// ── PUBLIC LEADERBOARD ───────────────────────────────────────────────────────

/// <summary>
/// GET /api/v1/pub/events/{code}/leaderboard
/// Public (unauthenticated) leaderboard for display boards, mobile spectators,
/// and the event website. No financial data, no player emails.
/// </summary>
public record PublicLeaderboardResponse
{
    public Guid    EventId            { get; init; }
    public string  EventName          { get; init; } = string.Empty;
    public string  Format             { get; init; } = string.Empty;
    public string  Status             { get; init; } = string.Empty;
    public List<PublicLeaderboardEntry> Standings { get; init; } = new();

    /// <summary>
    /// Per-golfer standings. Stroke Play only (Rule 3.3 scores golfers, U8).
    /// Null for every other format.
    /// </summary>
    public List<IndividualLeaderboardEntry>? Individuals { get; init; }

    /// <summary>Resolved branding for the live leaderboard display page.</summary>
    public string? ResolvedLogoUrl   { get; init; }
    public string? ResolvedThemeJson { get; init; }
    public string? OrgName           { get; init; }
}

public record PublicLeaderboardEntry
{
    public int     Rank             { get; init; }
    /// <summary>Stable identifier so client lists can use it as a React key across re-sorts.</summary>
    public Guid    TeamId           { get; init; }
    public string  TeamName         { get; init; } = string.Empty;
    public int     ToPar            { get; init; }
    public int     GrossTotal       { get; init; }
    public int     StablefordPoints { get; init; }
    public int     HolesComplete    { get; init; }
    public bool    IsComplete       { get; init; }

    /// <summary>Strokes (Stableford: points) behind the leader. 0 for the leader.</summary>
    public int     StrokesBack      { get; init; }

    /// <summary>Hole number of the team's best hole (lowest relative to par). Null until scored.</summary>
    public short?  BestHole         { get; init; }

    /// <summary>Gross score on the team's best hole. Null until scored.</summary>
    public short?  BestHoleScore    { get; init; }
}

/// <summary>
/// One golfer's line on a Stroke Play leaderboard. Returned inside
/// PublicLeaderboardResponse.Individuals and by GET /events/{id}/leaderboard/individuals.
/// Carries no contact details, so it is safe for the public board.
/// </summary>
public record IndividualLeaderboardEntry
{
    public int     Rank          { get; init; }
    public Guid    PlayerId      { get; init; }
    public string  PlayerName    { get; init; } = string.Empty;
    public Guid    TeamId        { get; init; }
    public string  TeamName      { get; init; } = string.Empty;
    public int     ToPar         { get; init; }
    public int     GrossTotal    { get; init; }
    public int     HolesComplete { get; init; }
    public bool    IsComplete    { get; init; }

    /// <summary>Strokes behind the leader. 0 for the leader.</summary>
    public int     StrokesBack   { get; init; }

    public static IndividualLeaderboardEntry From(Leaderboard.LeaderboardCalculator.IndividualEntry e) => new()
    {
        Rank          = e.Rank,
        PlayerId      = e.PlayerId,
        PlayerName    = e.PlayerName,
        TeamId        = e.TeamId,
        TeamName      = e.TeamName,
        ToPar         = e.ToPar,
        GrossTotal    = e.GrossTotal,
        HolesComplete = e.HolesComplete,
        IsComplete    = e.IsComplete,
        StrokesBack   = e.StrokesBack,
    };
}

// ── PUBLIC CHALLENGES ────────────────────────────────────────────────────────

/// <summary>
/// GET /api/v1/pub/events/{code}/challenges
/// Returns all hole challenges and their current results for the live view.
/// </summary>
public record PublicChallengesResponse
{
    public List<PublicChallengeDto> Challenges { get; init; } = new();
}

public record PublicChallengeDto
{
    public Guid    Id              { get; init; }
    public string  ChallengeType   { get; init; } = string.Empty;
    public short?  HoleNumber      { get; init; }
    public string  Description     { get; init; } = string.Empty;
    public string? PrizeDescription { get; init; }
    public string? SponsorName     { get; init; }
    public string? SponsorLogoUrl  { get; init; }
}

/// <summary>
/// Public sponsor list for the mobile scorer — same shape the join payload
/// caches (SponsorCacheDto), so a mid-event refetch is a drop-in replacement.
/// Carries SponsorsVersion so the client can confirm it matched the change
/// that prompted the refetch.
/// </summary>
public record PublicSponsorsResponse
{
    public int SponsorsVersion { get; init; }
    public List<PublicScorecardSponsorDto> Sponsors { get; init; } = new();
}

public record PublicScorecardSponsorDto
{
    public Guid      Id          { get; init; }
    public string    Name        { get; init; } = string.Empty;
    public string    LogoUrl     { get; init; } = string.Empty;
    public string?   WebsiteUrl  { get; init; }
    public string?   Tagline     { get; init; }
    public string    Tier        { get; init; } = string.Empty;
    public List<int> HoleNumbers { get; init; } = new();
}

// ── LOGO UPLOAD ───────────────────────────────────────────────────────────────

/// <summary>
/// Returned by POST /api/v1/events/{id}/branding/logo.
/// Named distinctly from Orgs.LogoUploadResponse — Swashbuckle requires
/// unique schema ids, and two types sharing the short name 500s /swagger.
/// </summary>
public record EventLogoUploadResponse
{
    /// <summary>URL stored on the event — /uploads/event-logos/… locally, absolute on blob storage.</summary>
    public string Url { get; init; } = string.Empty;
}

// ── PUBLIC DONATION ───────────────────────────────────────────────────────────

/// <summary>POST /api/v1/pub/events/{eventCode}/donate — anonymous donation submission.</summary>
public record PublicDonateRequest
{
    [Required]
    [MaxLength(200)]
    public string DonorName { get; init; } = string.Empty;

    [Required]
    [EmailAddress]
    [MaxLength(254)]
    public string DonorEmail { get; init; } = string.Empty;

    /// <summary>Donation amount in cents. Minimum $1.00 = 100.</summary>
    [Range(100, 10_000_000)]
    public int AmountCents { get; init; }
}

public record PublicDonateResponse
{
    public Guid   Id          { get; init; }
    public int    AmountCents { get; init; }
    public string Message     { get; init; } = string.Empty;
}

/// <summary>
/// POST /api/v1/pub/events/{code}/donate/intent
/// The donation row exists but is PENDING — it starts counting toward the
/// fundraising total only once Stripe confirms the payment.
/// </summary>
public record PublicDonateIntentResponse
{
    public Guid   DonationId   { get; init; }
    public int    AmountCents  { get; init; }

    /// <summary>Stripe PaymentIntent client secret for Elements in the browser.</summary>
    public string ClientSecret { get; init; } = string.Empty;
}

/// <summary>Event-level input limits (TestingToDoList TT13).</summary>
public static class EventLimits
{
    /// <summary>A shotgun field tops out near 36–40 teams; tee-time events run longer, never this long.</summary>
    public const int MaxTeams = 500;
    public const int MaxTeeIntervalMinutes = 60;
}
