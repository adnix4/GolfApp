using System.Text.Json;
using GolfFundraiserPro.Api.Features.Scores;
using System.ComponentModel.DataAnnotations;

using GolfFundraiserPro.Api.Common.Validation;

namespace GolfFundraiserPro.Api.Features.Mobile;

// ── REQUEST MODELS ─────────────────────────────────────────────────────────────

/// <summary>
/// POST /api/v1/events/{eventCode}/join
/// Golfer identifies themselves by email against a pre-registered player record.
/// Returns the full event_cache payload the mobile app stores in SQLite at round start.
/// </summary>
public record JoinEventRequest
{
    /// <summary>Email the golfer registered with. Used to look up their player record.</summary>
    [Required]
    [EmailAddress]
    [MaxLength(254)]
    public string Email { get; init; } = string.Empty;

    /// <summary>Stable device identifier for score conflict detection.</summary>
    [MaxLength(100)]
    public string DeviceId { get; init; } = "mobile-app";

    /// <summary>
    /// One-time email verification code (A3). First join call omits it — the
    /// server emails a code to the registered address and responds with
    /// VerificationRequired = true. The app then re-calls join with the code the
    /// golfer typed; a valid code mints the session token and returns the full
    /// payload. Devices that already verified (verified_device_id) skip this.
    /// </summary>
    [MaxLength(10)]
    public string? VerificationCode { get; init; }
}

/// <summary>
/// POST /api/v1/sync/scores
/// Mobile app submits a batch of pending scores that were queued in SQLite while offline.
/// Each item is processed independently — partial success is allowed.
/// The API returns a conflict list for any holes where two devices disagree.
/// </summary>
public record BatchSyncRequest
{
    [Required]
    public Guid EventId { get; init; }

    [Required]
    public Guid TeamId { get; init; }

    /// <summary>
    /// Session token of a player on this team (minted at /join). Authorizes the
    /// team's score sync so a known eventId+teamId alone can't inject scores.
    /// </summary>
    [Required]
    [MaxLength(InputLimits.MaxTokenLength)]
    public string SessionToken { get; init; } = string.Empty;

    [MaxLength(100)]
    public string DeviceId { get; init; } = "mobile-app";

    /// <summary>
    /// The ID this phone puts on its scorecard QR. A hole the desk imported from
    /// that QR is stored under it, so this is how the phone can still correct one.
    /// Null when the phone couldn't read its storage.
    /// </summary>
    [MaxLength(100)]
    public string? CardId { get; init; }

    [Required]
    [MinLength(1)]
    [MaxLength(BatchSyncLimits.MaxScores, ErrorMessage = "Too many scores in one sync; send at most 100.")]
    public List<PendingScoreInput> Scores { get; init; } = new();
}

/// <summary>One queued score from the mobile app's pending_scores SQLite table.</summary>
public record PendingScoreInput
{
    [Required, Range(1, 18)]
    public short HoleNumber { get; init; }

    [Required, Range(1, FormatScoring.MaxTeamHoleGross)]
    public short GrossScore { get; init; }

    [Range(0, FormatScoring.MaxTeamHolePutts)]
    public short? Putts { get; init; }

    /// <summary>
    /// Per-player shot breakdown: { "player-uuid": strokes }.
    /// Stored in scores.player_shots JSONB. Null if not tracked.
    /// </summary>
    [MaxLength(InputLimits.MaxPlayerShotsJsonLength)]
    public string? PlayerShotsJson { get; init; }

    /// <summary>
    /// The same breakdown as an object — what the mobile app actually sends
    /// (apps/mobile/src/lib/api.ts batchSync). Each value is either the
    /// golfer's <c>{ drive, approach, putt }</c> or a plain stroke total: an
    /// organizer-entered golfer the phone hasn't re-split, or a phone build
    /// from before the breakdown was synced. Parsed and re-written by
    /// <see cref="FormatScoring.NormalizeShotsJson"/>, which drops anything
    /// malformed. Used when <see cref="PlayerShotsJson"/> is absent.
    /// </summary>
    public Dictionary<string, JsonElement>? PlayerShots { get; init; }

    /// <summary>Unix ms timestamp when the score was first written to SQLite on-device.</summary>
    [Range(0L, 4_102_444_800_000L)] // up to 2100-01-01
    public long? ClientTimestampMs { get; init; }
}

// ── RESPONSE MODELS ───────────────────────────────────────────────────────────

/// <summary>
/// Response to POST /events/{eventCode}/join.
/// Contains everything the mobile app needs to pre-populate its SQLite event_cache
/// so scoring can proceed fully offline.
///
/// FREE AGENT CASE:
///   When AwaitingAssignment = true, the golfer is in the free agent pool but has
///   not yet been assigned to a team. Team will be null. The mobile app shows a
///   "waiting for assignment" screen with a "Check Again" button.
/// </summary>
public record JoinEventResponse
{
    public EventCacheDto          Event   { get; init; } = null!;

    /// <summary>
    /// Null when the golfer is a free agent awaiting team assignment.
    /// The mobile app must check AwaitingAssignment before accessing this field.
    /// </summary>
    public TeamCacheDto?          Team    { get; init; }

    public PlayerCacheDto         Player  { get; init; } = null!;
    public OrgCacheDto            Org     { get; init; } = null!;
    public CourseCacheDto?        Course  { get; init; }
    public List<SponsorCacheDto>  Sponsors { get; init; } = new();

    /// <summary>
    /// Opaque per-player session token the app must store (expo-secure-store) and
    /// send back to authorize this player's own actions — profile edit, score sync,
    /// auction bids, and Stripe payment endpoints. Golfers have no password; this
    /// token is their capability. Minted/returned on join.
    /// </summary>
    public string                 SessionToken { get; init; } = string.Empty;

    /// <summary>
    /// True when the golfer registered as a free agent and the organizer has not
    /// yet assigned them to a team. Team will be null in this case.
    /// The mobile app should show a "waiting for assignment" screen and offer a
    /// "Check Again" button that re-calls this endpoint.
    /// </summary>
    public bool AwaitingAssignment { get; init; } = false;

    /// <summary>
    /// True when the caller is a non-golfer guest (spouse, sponsor, banquet
    /// attendee) registered only so they can bid. Team is null and always will
    /// be — unlike AwaitingAssignment, there is nothing to wait for. The mobile
    /// app should land them straight in the event with scoring hidden.
    /// </summary>
    public bool IsGuest { get; init; } = false;

    /// <summary>
    /// True when the golfer must prove email ownership before joining (A3). A
    /// one-time code was just emailed to the registered address; every other
    /// field in this response is null/empty — the app should show a code-entry
    /// step and re-call join with VerificationCode set. Check this FIRST.
    /// </summary>
    public bool VerificationRequired { get; init; } = false;

    /// <summary>
    /// Set with VerificationRequired when no new code was emailed because one just
    /// went out (EA7): seconds until another can be requested. The last code is
    /// still good.
    /// </summary>
    public int? VerificationResendSeconds { get; init; }
}

public record EventCacheDto
{
    public Guid      Id        { get; init; }
    public string    Name      { get; init; } = string.Empty;
    public string    EventCode { get; init; } = string.Empty;
    public string    Format    { get; init; } = string.Empty;
    /// <summary>Per-hole cap on one ball (U8, ScoringRules): None, DoubleBogey, TripleBogey or DoublePar.</summary>
    public string    MaxHoleScore { get; init; } = nameof(Scores.MaxHoleScore.None);
    /// <summary>Balls a Best Ball hole counts (U8): One, Two, Three or OneTwoThree.</summary>
    public string    BestBallRule { get; init; } = nameof(Scores.BestBallRule.One);
    public string    StartType { get; init; } = string.Empty;
    public short     Holes     { get; init; }
    public string    Status    { get; init; } = string.Empty;
    public DateTime? StartAt   { get; init; }

    /// <summary>Resolved branding: event value when set, otherwise org fallback.</summary>
    public string? LogoUrl          { get; init; }
    public string? ThemeJson        { get; init; }
    public string? MissionStatement { get; init; }
    public bool    Is501c3          { get; init; }
    public bool    OfflineMode      { get; init; }
}

public record TeamCacheDto
{
    public Guid              Id           { get; init; }
    public string            Name         { get; init; } = string.Empty;
    public short?            StartingHole { get; init; }
    public DateTime?         TeeTime      { get; init; }
    public List<PlayerCacheDto> Players   { get; init; } = new();
}

public record PlayerCacheDto
{
    public Guid   Id               { get; init; }
    public string FirstName        { get; init; } = string.Empty;
    public string LastName         { get; init; } = string.Empty;
    public string Email            { get; init; } = string.Empty;
    /// <summary>
    /// The session's OWN phone (10 digits), so Edit Profile can show it. Left
    /// null in TeamCacheDto.Players: a golfer never receives teammates' numbers.
    /// </summary>
    public string? Phone           { get; init; }
    public bool   HasPaymentMethod { get; init; }
    /// <summary>
    /// True once the golfer has checked in at the event. Mirrors the second
    /// input to AuctionBidRules.NeedsPaymentMethod: a checked-in golfer may bid
    /// without a saved card. Exposed as a bool rather than the CheckInStatus
    /// enum because the client only needs the rule's input, and the enum
    /// serializes PascalCase while TS mirrors historically expected snake_case.
    /// </summary>
    public bool   IsCheckedIn      { get; init; }
    /// <summary>
    /// What the session's OWN check-in QR holds (CheckInToken); staff scan it on
    /// arrival. Null in TeamCacheDto.Players, like Phone.
    /// </summary>
    public string? CheckInCode     { get; init; }
}

public record UpdateSelfRequest
{
    // Identity proof — golfers have no accounts, so the caller proves "I am this
    // player" with the session token minted at /join. The server verifies it
    // against the player record before applying the edit, which stops anyone from
    // PATCHing an arbitrary playerId (IDOR).
    [Required]
    [MaxLength(InputLimits.MaxTokenLength)]
    public string SessionToken { get; init; } = string.Empty;

    [MaxLength(100)]
    public string? FirstName { get; init; }

    [MaxLength(100)]
    public string? LastName  { get; init; }

    [MaxLength(30)]
    public string? Phone     { get; init; }
}

public record OrgCacheDto
{
    public Guid    Id        { get; init; }
    public string  Name      { get; init; } = string.Empty;
    public string  Slug      { get; init; } = string.Empty;
    public string? LogoUrl   { get; init; }
    /// <summary>Raw theme JSONB — the mobile app reads this into ThemeContext.</summary>
    public string? ThemeJson { get; init; }
}

public record CourseCacheDto
{
    public Guid              Id    { get; init; }
    public string            Name  { get; init; } = string.Empty;
    public string            City  { get; init; } = string.Empty;
    public string            State { get; init; } = string.Empty;
    public List<HoleCacheDto> Holes { get; init; } = new();
}

public record HoleCacheDto
{
    public short  HoleNumber    { get; init; }
    public short  Par           { get; init; }
    public short  HandicapIndex { get; init; }
    public int?   YardageWhite  { get; init; }
    public int?   YardageBlue   { get; init; }
    public int?   YardageRed    { get; init; }
    /// <summary>
    /// Hole-sponsor name shown at the top of the hole screen on the mobile scorecard.
    /// Null if no hole sponsor is configured for this hole number.
    /// </summary>
    public string? SponsorName    { get; init; }
    public string? SponsorLogoUrl { get; init; }
}

public record SponsorCacheDto
{
    public Guid         Id         { get; init; }
    public string       Name       { get; init; } = string.Empty;
    public string       LogoUrl    { get; init; } = string.Empty;
    public string?      WebsiteUrl { get; init; }
    public string?      Tagline    { get; init; }
    public string       Tier       { get; init; } = string.Empty;
    /// <summary>Hole numbers this sponsor is associated with (for hole-sponsor display).</summary>
    public List<int>    HoleNumbers { get; init; } = new();
}

// ── ACTIVE EVENTS LIST ────────────────────────────────────────────────────────

/// <summary>
/// Lightweight tournament summary for the mobile event picker.
/// Returned by GET /api/v1/pub/events/active.
/// League rounds live in their own table (league_rounds) and are never returned here.
/// </summary>
public record ActiveEventSummaryDto
{
    public Guid      Id          { get; init; }
    public string    Name        { get; init; } = string.Empty;
    public string    EventCode   { get; init; } = string.Empty;
    public string    Format      { get; init; } = string.Empty;
    public string    Status      { get; init; } = string.Empty;
    public DateTime? StartAt     { get; init; }
    public string    OrgName     { get; init; } = string.Empty;
    /// <summary>Org slug — lets web clients build the public URL /e/{orgSlug}/{eventCode}.</summary>
    public string    OrgSlug     { get; init; } = string.Empty;
    public string?   CourseName  { get; init; }
    public string?   CourseCity  { get; init; }
    public string?   CourseState { get; init; }
    public string?   LogoUrl          { get; init; }
    public bool      FreeAgentEnabled { get; init; }
}

/// <summary>Response to POST /api/v1/sync/scores.</summary>
public record BatchSyncResponse
{
    /// <summary>Number of scores successfully written to the server.</summary>
    public int Accepted { get; init; }

    /// <summary>
    /// Number of scores that were skipped because a conflict was detected.
    /// The admin dashboard will surface these for manual resolution.
    /// </summary>
    public int Conflicts { get; init; }

    /// <summary>Per-hole detail for any conflicting scores.</summary>
    public List<SyncConflictDto> ConflictDetails { get; init; } = new();
}

public record SyncConflictDto
{
    public short  HoleNumber      { get; init; }
    public short  ExistingScore   { get; init; }
    public short  SubmittedScore  { get; init; }
}

/// <summary>
/// Response to GET /api/v1/pub/events/{eventCode}/teams/{teamId}/scorecard.
/// The authoritative server scores the mobile app merges into its local scorecard
/// so admin corrections and resolved conflicts flow back to the golfer's device.
/// </summary>
public record TeamScorecardResponse
{
    public Guid TeamId { get; init; }
    public List<TeamHoleScoreDto> Holes { get; init; } = new();
}

public record TeamHoleScoreDto
{
    public short  HoleNumber    { get; init; }
    public short  GrossScore    { get; init; }
    public short? Putts         { get; init; }

    /// <summary>True when a golfer-proposed value is awaiting admin approval.</summary>
    public bool   IsConflicted  { get; init; }

    /// <summary>The golfer-proposed value awaiting admin approval, if any.</summary>
    public short? ProposedScore { get; init; }

    /// <summary>
    /// Per-golfer strokes on the hole, keyed by player id: an object
    /// <c>{ drive, approach, putt }</c> when a phone recorded the split, a
    /// number when only a total exists (typed on the admin scorecard). Null
    /// when the hole has no per-golfer breakdown. Lets the phone show the
    /// server's split instead of discarding it whenever the gross moves.
    /// </summary>
    public Dictionary<string, object>? PlayerShots { get; init; }
}

/// <summary>Batch sync limits (TestingToDoList TT13).</summary>
public static class BatchSyncLimits
{
    /// <summary>A phone queues one row per hole (18) per team; 100 leaves room for re-edits.</summary>
    public const int MaxScores = 100;
}
