// ─────────────────────────────────────────────────────────────────────────────
// Features/Events/EventController.cs — Event HTTP Endpoints
// ─────────────────────────────────────────────────────────────────────────────
//
// ENDPOINTS:
//   POST   /api/v1/events                           — create event
//   GET    /api/v1/events                           — list org events
//   GET    /api/v1/events/{id}                      — get event detail
//   PATCH  /api/v1/events/{id}                      — update event / transition status
//   POST   /api/v1/events/{id}/course               — attach course + holes
//   PATCH  /api/v1/events/{id}/course               — edit course name/address (holes preserved)
//   POST   /api/v1/events/{id}/shotgun-assignments  — assign starting holes
//   POST   /api/v1/events/{id}/tee-times            — assign tee times
//   GET    /api/v1/events/{id}/leaderboard          — computed standings
//   GET    /api/v1/events/{id}/fundraising          — revenue totals
//   PATCH  /api/v1/events/{id}/branding             — update event branding
//   POST   /api/v1/events/{id}/branding/logo        — upload event logo
//   GET    /api/v1/pub/events/{eventCode}           — public landing page (no auth)
//
// ORG SCOPING:
//   Every protected endpoint reads the orgId from the JWT "orgId" claim.
//   This means an OrgAdmin can only see and modify their own org's events.
//   They cannot guess another org's event UUID and access it.
//
// CONTROLLER RULE: No business logic here.
//   The controller only reads HTTP inputs, calls EventService, and maps
//   the result to an HTTP response.
// ─────────────────────────────────────────────────────────────────────────────

using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Common.Storage;
using GolfFundraiserPro.Api.Features.Events.Branding;

namespace GolfFundraiserPro.Api.Features.Events;

[ApiController]
[Tags("Events")]
public class EventController : ControllerBase
{
    private readonly EventService       _eventService;
    private readonly TestDataService    _testDataService;
    private readonly BrandExtractionService _brandExtraction;
    private readonly IFileStorage _storage;
    private readonly ILogger<EventController> _logger;

    public EventController(
        EventService eventService,
        TestDataService testDataService,
        BrandExtractionService brandExtraction,
        IFileStorage storage,
        ILogger<EventController> logger)
    {
        _eventService    = eventService;
        _testDataService = testDataService;
        _brandExtraction = brandExtraction;
        _storage         = storage;
        _logger          = logger;
    }

    // ── CREATE ────────────────────────────────────────────────────────────────

    /// <summary>
    /// Creates a new event in Draft status.
    /// Returns the full event response including generated event code.
    /// </summary>
    [HttpPost("api/v1/events")]
    [Authorize(Policy = "OrgAdmin")]
    [ProducesResponseType(typeof(EventResponse), StatusCodes.Status201Created)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status400BadRequest)]
    public async Task<ActionResult<EventResponse>> Create(
        [FromBody] CreateEventRequest request,
        CancellationToken ct)
    {
        var orgId    = GetOrgId();
        var response = await _eventService.CreateAsync(orgId, request, ct);
        return StatusCode(StatusCodes.Status201Created, response);
    }

    // ── LIST ──────────────────────────────────────────────────────────────────

    /// <summary>
    /// Returns all events for the authenticated organizer's org.
    /// Sorted by StartAt descending (most recent first).
    /// </summary>
    [HttpGet("api/v1/events")]
    [Authorize(Policy = "EventStaff")]
    [ProducesResponseType(typeof(List<EventSummaryResponse>), StatusCodes.Status200OK)]
    public async Task<ActionResult<List<EventSummaryResponse>>> GetAll(CancellationToken ct)
    {
        var orgId = GetOrgId();
        var list  = await _eventService.GetAllAsync(orgId, ct);
        return Ok(list);
    }

    // ── GET BY ID ─────────────────────────────────────────────────────────────

    /// <summary>
    /// Returns full event detail including course and dashboard counts.
    /// </summary>
    [HttpGet("api/v1/events/{id:guid}")]
    [Authorize(Policy = "EventStaff")]
    [ProducesResponseType(typeof(EventResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<EventResponse>> GetById(
        [FromRoute] Guid id,
        CancellationToken ct)
    {
        var orgId    = GetOrgId();
        var response = await _eventService.GetByIdAsync(orgId, id, ct);
        return Ok(response);
    }

    // ── UPDATE ────────────────────────────────────────────────────────────────

    /// <summary>
    /// Partial update for event fields and status transitions.
    /// Only provided (non-null) fields are applied.
    /// To transition status: include "status": "Registration" (or next valid status).
    /// </summary>
    [HttpPatch("api/v1/events/{id:guid}")]
    [Authorize(Policy = "OrgAdmin")]
    [ProducesResponseType(typeof(EventResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<EventResponse>> Update(
        [FromRoute] Guid id,
        [FromBody] UpdateEventRequest request,
        CancellationToken ct)
    {
        var orgId    = GetOrgId();
        var response = await _eventService.UpdateAsync(orgId, id, request, ct);
        return Ok(response);
    }

    // ── ATTACH COURSE ─────────────────────────────────────────────────────────

    /// <summary>
    /// Attaches a course (with per-hole metadata) to an event.
    /// Replaces any previously attached course.
    /// The hole count in the request must match the event's configured holes (9 or 18).
    /// </summary>
    [HttpPost("api/v1/events/{id:guid}/course")]
    [Authorize(Policy = "OrgAdmin")]
    [ProducesResponseType(typeof(EventResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<EventResponse>> AttachCourse(
        [FromRoute] Guid id,
        [FromBody] AttachCourseRequest request,
        CancellationToken ct)
    {
        var orgId    = GetOrgId();
        var response = await _eventService.AttachCourseAsync(orgId, id, request, ct);
        return Ok(response);
    }

    /// <summary>
    /// Edits the attached course's name/address in place — holes (pars,
    /// handicaps, yardages) are untouched, unlike POST /course which replaces
    /// the whole course. 400 when the event has no course attached yet.
    /// </summary>
    [HttpPatch("api/v1/events/{id:guid}/course")]
    [Authorize(Policy = "OrgAdmin")]
    [ProducesResponseType(typeof(EventResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<EventResponse>> UpdateCourse(
        [FromRoute] Guid id,
        [FromBody] UpdateCourseRequest request,
        CancellationToken ct)
    {
        var orgId    = GetOrgId();
        var response = await _eventService.UpdateCourseAsync(orgId, id, request, ct);
        return Ok(response);
    }

    // ── SHOTGUN ASSIGNMENTS ───────────────────────────────────────────────────

    /// <summary>
    /// Assigns starting holes to teams for shotgun-start events.
    /// Provide an array of { teamId, startingHole } pairs.
    /// No two teams can share the same starting hole.
    /// </summary>
    [HttpPost("api/v1/events/{id:guid}/shotgun-assignments")]
    [Authorize(Policy = "OrgAdmin")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<IActionResult> AssignShotgun(
        [FromRoute] Guid id,
        [FromBody] ShotgunAssignmentsRequest request,
        CancellationToken ct)
    {
        var orgId = GetOrgId();
        await _eventService.AssignShotgunAsync(orgId, id, request, ct);
        return NoContent();
    }

    // ── TEE TIMES ─────────────────────────────────────────────────────────────

    /// <summary>
    /// Assigns tee times to teams for tee_times-start events.
    /// Provide an array of { teamId, teeTime (UTC ISO 8601) } pairs.
    /// </summary>
    [HttpPost("api/v1/events/{id:guid}/tee-times")]
    [Authorize(Policy = "OrgAdmin")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<IActionResult> AssignTeeTimes(
        [FromRoute] Guid id,
        [FromBody] TeeTimesRequest request,
        CancellationToken ct)
    {
        var orgId = GetOrgId();
        await _eventService.AssignTeeTimesAsync(orgId, id, request, ct);
        return NoContent();
    }

    // ── LEADERBOARD ───────────────────────────────────────────────────────────

    /// <summary>
    /// Returns the computed leaderboard for an event.
    /// Sorted by score (best first). Teams with no scores rank last with rank 0.
    /// Available to EventStaff during scoring; also used by the public leaderboard
    /// page (which has its own public endpoint).
    /// </summary>
    [HttpGet("api/v1/events/{id:guid}/leaderboard")]
    [Authorize(Policy = "EventStaff")]
    [ProducesResponseType(typeof(List<LeaderboardEntryResponse>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<List<LeaderboardEntryResponse>>> GetLeaderboard(
        [FromRoute] Guid id,
        CancellationToken ct)
    {
        var orgId = GetOrgId();
        var board = await _eventService.GetLeaderboardAsync(orgId, id, ct);
        return Ok(board);
    }

    /// <summary>
    /// Per-golfer standings for a Stroke Play event (U8: Rule 3.3 scores
    /// golfers, not teams). Empty list for every other format.
    /// </summary>
    [HttpGet("api/v1/events/{id:guid}/leaderboard/individuals")]
    [Authorize(Policy = "EventStaff")]
    [ProducesResponseType(typeof(List<IndividualLeaderboardEntry>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<List<IndividualLeaderboardEntry>>> GetIndividualLeaderboard(
        [FromRoute] Guid id,
        CancellationToken ct)
    {
        var orgId = GetOrgId();
        var board = await _eventService.GetIndividualLeaderboardAsync(orgId, id, ct);
        return Ok(board);
    }

    // ── FUNDRAISING ───────────────────────────────────────────────────────────

    /// <summary>
    /// Returns aggregated fundraising totals: entry fees, donations, grand total.
    /// Used by the admin fundraising thermometer dashboard widget.
    /// </summary>
    [HttpGet("api/v1/events/{id:guid}/fundraising")]
    [Authorize(Policy = "EventStaff")]
    [ProducesResponseType(typeof(FundraisingResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<FundraisingResponse>> GetFundraising(
        [FromRoute] Guid id,
        CancellationToken ct)
    {
        var orgId    = GetOrgId();
        var response = await _eventService.GetFundraisingAsync(orgId, id, ct);
        return Ok(response);
    }

    // ── EVENT BRANDING ────────────────────────────────────────────────────────

    /// <summary>
    /// Updates per-event logo URL, color theme, mission statement, and 501(c)(3) flag.
    /// Null fields are left unchanged; empty string clears the override (reverts to org default).
    /// </summary>
    [HttpPatch("api/v1/events/{id:guid}/branding")]
    [Authorize(Policy = "OrgAdmin")]
    [ProducesResponseType(typeof(EventResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<EventResponse>> UpdateBranding(
        [FromRoute] Guid id,
        [FromBody] UpdateEventBrandingRequest request,
        CancellationToken ct)
    {
        var orgId    = GetOrgId();
        var response = await _eventService.UpdateBrandingAsync(orgId, id, request, ct);
        return Ok(response);
    }

    /// <summary>
    /// Uploads an event logo image (PNG, JPEG, SVG, or WebP — max 2 MB).
    /// The file is stored via IFileStorage and the event's LogoUrl is updated
    /// to the stored URL.
    /// </summary>
    [HttpPost("api/v1/events/{id:guid}/branding/logo")]
    [Authorize(Policy = "OrgAdmin")]
    [Consumes("multipart/form-data")]
    [ProducesResponseType(typeof(EventLogoUploadResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<EventLogoUploadResponse>> UploadEventLogo(
        [FromRoute] Guid id,
        IFormFile file,
        CancellationToken ct)
    {
        var orgId = GetOrgId();
        var url   = await _eventService.UploadEventLogoAsync(orgId, id, file, _storage, ct);
        return Ok(new EventLogoUploadResponse { Url = url });
    }

    /// <summary>
    /// Suggests a colour palette + logo derived from a website URL — an optional
    /// convenience for branding setup. Does NOT persist: returns a suggestion the
    /// organizer reviews and edits, then saves via PATCH /branding.
    /// Fetch is SSRF-guarded (blocks private/loopback/metadata addresses),
    /// OrgAdmin-only, and rate-limited.
    /// </summary>
    [HttpPost("api/v1/events/{id:guid}/branding/extract")]
    [Authorize(Policy = "OrgAdmin")]
    [EnableRateLimiting("brandExtract")]
    [ProducesResponseType(typeof(BrandExtractionResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<BrandExtractionResponse>> ExtractBranding(
        [FromRoute] Guid id,
        [FromBody] ExtractBrandRequest request,
        CancellationToken ct)
    {
        var orgId  = GetOrgId();
        var result = await _brandExtraction.ExtractAsync(orgId, id, request.WebsiteUrl, ct);
        return Ok(result);
    }

    // ── PUBLIC LANDING PAGE (no auth) ─────────────────────────────────────────

    /// <summary>
    /// Returns public event data for the landing page and donation widget.
    /// Looked up by event code (printed on flyers, encoded in QR).
    /// No authentication required — this is the public-facing endpoint.
    ///
    /// Returns 404 for Draft and Cancelled events (not publicly visible).
    /// </summary>
    [HttpGet("api/v1/pub/events/{eventCode}")]
    [AllowAnonymous]
    [ProducesResponseType(typeof(PublicEventResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<PublicEventResponse>> GetPublicEvent(
        [FromRoute] string eventCode,
        CancellationToken ct)
    {
        var response = await _eventService.GetPublicEventAsync(eventCode, ct);
        return Ok(response);
    }

    /// <summary>
    /// Polling micro-endpoint: status + resolved theme + sponsor version only.
    /// Mobile devices hit this every 5–60 s; it is a single-row projection so
    /// the poll load stays off the full landing-page query. Reports all
    /// statuses (incl. Draft test mode and Cancelled) — see service comment.
    /// The optional per-player session headers add the caller's own check-in /
    /// payment-method state, so a device can notice it was checked in without a
    /// second recurring request.
    /// </summary>
    [HttpGet("api/v1/pub/events/{eventCode}/status")]
    [AllowAnonymous]
    [ProducesResponseType(typeof(PublicEventStatusResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<PublicEventStatusResponse>> GetPublicEventStatus(
        [FromRoute] string eventCode,
        [FromHeader(Name = "X-GFP-Player-Id")] Guid? playerId,
        [FromHeader(Name = "X-GFP-Session-Token")] string? sessionToken,
        CancellationToken ct)
    {
        var response = await _eventService.GetPublicEventStatusAsync(
            eventCode, playerId, sessionToken, ct);
        return Ok(response);
    }

    // ── PUBLIC LEADERBOARD (no auth) ─────────────────────────────────────────

    /// <summary>
    /// Public live leaderboard for display boards, mobile spectators, and event websites.
    /// No authentication required. Returns team names and scores — no financial data or emails.
    /// 404 for Draft and Cancelled events.
    /// </summary>
    [HttpGet("api/v1/pub/events/{eventCode}/leaderboard")]
    [AllowAnonymous]
    [ProducesResponseType(typeof(PublicLeaderboardResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<PublicLeaderboardResponse>> GetPublicLeaderboard(
        [FromRoute] string eventCode,
        CancellationToken ct)
    {
        var response = await _eventService.GetPublicLeaderboardAsync(eventCode, ct);
        return Ok(response);
    }

    // ── PUBLIC CHALLENGES (no auth) ───────────────────────────────────────────

    /// <summary>
    /// Public hole contests (no results: winners are announced by
    /// GET /pub/events/{code}/awards once the event is Completed).
    /// No authentication required. 404 for Cancelled events; Draft (test-mode)
    /// events answer only a joined golfer's session headers, like /sponsors.
    /// </summary>
    [HttpGet("api/v1/pub/events/{eventCode}/challenges")]
    [AllowAnonymous]
    [ProducesResponseType(typeof(PublicChallengesResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<PublicChallengesResponse>> GetPublicChallenges(
        [FromRoute] string eventCode,
        [FromHeader(Name = "X-GFP-Player-Id")] Guid? playerId,
        [FromHeader(Name = "X-GFP-Session-Token")] string? sessionToken,
        CancellationToken ct)
    {
        var response = await _eventService.GetPublicChallengesAsync(eventCode, playerId, sessionToken, ct);
        return Ok(response);
    }

    // ── PUBLIC SPONSORS (no auth) ─────────────────────────────────────────────

    /// <summary>
    /// Public sponsor list, keyed by event code. Lets the mobile scorer refetch
    /// sponsors mid-event (after a SponsorsChanged signal) without a rejoin.
    /// No authentication required; 404 for Cancelled events. Draft (test-mode)
    /// events 404 anonymously but are served when the optional per-player
    /// session headers prove the caller already joined this event (S4:
    /// test-mode preview gets live sponsor edits).
    /// </summary>
    [HttpGet("api/v1/pub/events/{eventCode}/sponsors")]
    [AllowAnonymous]
    [ProducesResponseType(typeof(PublicSponsorsResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<PublicSponsorsResponse>> GetPublicSponsors(
        [FromRoute] string eventCode,
        [FromHeader(Name = "X-GFP-Player-Id")] Guid? playerId,
        [FromHeader(Name = "X-GFP-Session-Token")] string? sessionToken,
        CancellationToken ct)
    {
        var response = await _eventService.GetPublicSponsorsAsync(eventCode, playerId, sessionToken, ct);
        return Ok(response);
    }

    // ── PUBLIC FUNDRAISING (no auth) ──────────────────────────────────────────

    /// <summary>
    /// Public fundraising thermometer data: total donations + entry fees.
    /// No authentication required. No individual donor details.
    /// 404 for Draft and Cancelled events.
    /// </summary>
    [HttpGet("api/v1/pub/events/{eventCode}/fundraising")]
    [AllowAnonymous]
    [ProducesResponseType(typeof(PublicFundraisingInfo), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<PublicFundraisingInfo>> GetPublicFundraising(
        [FromRoute] string eventCode,
        CancellationToken ct)
    {
        var response = await _eventService.GetPublicFundraisingAsync(eventCode, ct);
        return Ok(response);
    }

    // ── PUBLIC DONATE (no auth) ───────────────────────────────────────────────

    /// <summary>
    /// Records a donation pledge from the public event landing page.
    /// No authentication required.
    /// Available for Registration, Active, Scoring, and Completed events.
    /// 404 for Draft and Cancelled events.
    /// </summary>
    [HttpPost("api/v1/pub/events/{eventCode}/donate")]
    [AllowAnonymous]
    [EnableRateLimiting("donate")]
    [ProducesResponseType(typeof(PublicDonateResponse), StatusCodes.Status201Created)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<PublicDonateResponse>> SubmitDonation(
        [FromRoute] string eventCode,
        [FromBody] PublicDonateRequest request,
        CancellationToken ct)
    {
        var response = await _eventService.SubmitPublicDonationAsync(eventCode, request, ct);
        return StatusCode(StatusCodes.Status201Created, response);
    }

    /// <summary>
    /// Starts an online card donation: creates a PENDING donation plus a Stripe
    /// PaymentIntent and returns its client secret for the browser to confirm.
    /// The donation counts toward fundraising totals only once Stripe confirms it
    /// (via webhook, or the client's confirm-donation call).
    /// No authentication required. 400 when Stripe is not configured — the widget
    /// then falls back to the offline pledge flow above.
    /// 404 for Draft and Cancelled events.
    /// </summary>
    [HttpPost("api/v1/pub/events/{eventCode}/donate/intent")]
    [AllowAnonymous]
    [EnableRateLimiting("donate")]
    [ProducesResponseType(typeof(PublicDonateIntentResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<PublicDonateIntentResponse>> CreateDonationIntent(
        [FromRoute] string eventCode,
        [FromBody] PublicDonateRequest request,
        CancellationToken ct)
    {
        var response = await _eventService.CreatePublicDonationIntentAsync(eventCode, request, ct);
        return Ok(response);
    }

    // ── TEST DATA ─────────────────────────────────────────────────────────────

    /// <summary>
    /// Seeds realistic test teams, players, scores, donations, and challenge results.
    /// Tags all rows with is_test=true. Only allowed in Draft or Registration status.
    /// Also enables test mode (shows warning bar across all tabs).
    /// </summary>
    [HttpPost("api/v1/events/{id:guid}/test-data/seed")]
    [Authorize(Policy = "OrgAdmin")]
    [ProducesResponseType(typeof(TestDataSummaryResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status400BadRequest)]
    public async Task<ActionResult<TestDataSummaryResponse>> SeedTestData(
        [FromRoute] Guid id, CancellationToken ct)
    {
        var orgId  = GetOrgId();
        var result = await _testDataService.SeedTestDataAsync(orgId, id, ct);
        return Ok(result);
    }

    /// <summary>
    /// Returns counts of test data rows for this event.
    /// </summary>
    [HttpGet("api/v1/events/{id:guid}/test-data/summary")]
    [Authorize(Policy = "EventStaff")]
    [ProducesResponseType(typeof(TestDataSummaryResponse), StatusCodes.Status200OK)]
    public async Task<ActionResult<TestDataSummaryResponse>> GetTestDataSummary(
        [FromRoute] Guid id, CancellationToken ct)
    {
        var orgId  = GetOrgId();
        var result = await _testDataService.GetSummaryAsync(orgId, id, ct);
        return Ok(result);
    }

    /// <summary>
    /// Deletes all test rows (teams, players, scores, donations, bids, challenge results).
    /// Disables test mode automatically.
    /// </summary>
    [HttpDelete("api/v1/events/{id:guid}/test-data")]
    [Authorize(Policy = "OrgAdmin")]
    [ProducesResponseType(typeof(TestDataSummaryResponse), StatusCodes.Status200OK)]
    public async Task<ActionResult<TestDataSummaryResponse>> ClearAllTestData(
        [FromRoute] Guid id, CancellationToken ct)
    {
        var orgId  = GetOrgId();
        var result = await _testDataService.ClearAllTestDataAsync(orgId, id, ct);
        return Ok(result);
    }

    /// <summary>
    /// Deletes only test registration and scoring data (teams, players, scores).
    /// Used automatically when advancing Draft → Registration.
    /// </summary>
    [HttpDelete("api/v1/events/{id:guid}/test-data/registration")]
    [Authorize(Policy = "OrgAdmin")]
    [ProducesResponseType(typeof(TestDataSummaryResponse), StatusCodes.Status200OK)]
    public async Task<ActionResult<TestDataSummaryResponse>> ClearRegistrationTestData(
        [FromRoute] Guid id, CancellationToken ct)
    {
        var orgId  = GetOrgId();
        var result = await _testDataService.ClearRegistrationAndScoringAsync(orgId, id, ct);
        return Ok(result);
    }

    /// <summary>
    /// Toggles test mode on or off. When on, a warning bar is shown across all event tabs.
    /// </summary>
    [HttpPatch("api/v1/events/{id:guid}/test-mode")]
    [Authorize(Policy = "OrgAdmin")]
    [ProducesResponseType(typeof(EventResponse), StatusCodes.Status200OK)]
    public async Task<ActionResult<EventResponse>> SetTestMode(
        [FromRoute] Guid id,
        [FromBody] ToggleTestModeRequest request,
        CancellationToken ct)
    {
        var orgId = GetOrgId();
        await _testDataService.ToggleTestModeAsync(orgId, id, request.Enabled, ct);
        var evt = await _eventService.GetByIdAsync(orgId, id, ct);
        return Ok(evt);
    }

    // ── PRIVATE HELPERS ───────────────────────────────────────────────────────

    /// <summary>
    /// Reads the orgId from the "orgId" JWT claim set in TokenService.
    /// Throws if the claim is missing (should never happen for authenticated users).
    /// </summary>
    private Guid GetOrgId()
    {
        var orgIdClaim = User.FindFirst("orgId")?.Value;
        if (string.IsNullOrWhiteSpace(orgIdClaim) || !Guid.TryParse(orgIdClaim, out var orgId))
        {
            throw new ForbiddenException(
                "Your account is not associated with an organization.");
        }
        return orgId;
    }
}
