using System.Security.Claims;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Features.Settings;

namespace GolfFundraiserPro.Api.Features.SuperAdmin;

[ApiController]
[Route("api/v1/super-admin")]
[Authorize(Roles = "SuperAdmin")]
[Tags("Super Admin")]
public class SuperAdminController : ControllerBase
{
    private readonly ApplicationDbContext    _db;
    private readonly SuperAdminService       _service;
    private readonly PlatformSettingsService _settings;

    public SuperAdminController(ApplicationDbContext db, SuperAdminService service, PlatformSettingsService settings)
    {
        _db = db; _service = service; _settings = settings;
    }

    /// <summary>
    /// Organizations that have at least one organizer login, with event,
    /// league and login counts.
    /// </summary>
    [HttpGet("organizations")]
    [ProducesResponseType(typeof(List<OrgAdminDto>), StatusCodes.Status200OK)]
    public async Task<ActionResult<List<OrgAdminDto>>> GetOrganizations(CancellationToken ct)
        => Ok(await _service.ListOrganizationsAsync(ct));

    /// <summary>
    /// One organization's events, leagues (with seasons), organizer logins,
    /// pending invites and the latest Super Admin actions taken in it.
    /// </summary>
    [HttpGet("organizations/{orgId:guid}")]
    [ProducesResponseType(typeof(OrgDetailDto), StatusCodes.Status200OK)]
    public async Task<ActionResult<OrgDetailDto>> GetOrganization(Guid orgId, CancellationToken ct)
        => Ok(await _service.GetOrganizationAsync(orgId, ct));

    /// <summary>
    /// Returns all events across all organizations.
    /// Only accessible to SuperAdmin users.
    /// </summary>
    [HttpGet("events")]
    [ProducesResponseType(typeof(List<AllEventDto>), StatusCodes.Status200OK)]
    public async Task<ActionResult<List<AllEventDto>>> GetAllEvents(CancellationToken ct)
    {
        var events = await _db.Events
            .Where(e => e.Organization.Slug != SuperAdminService.PlatformOrgSlug)
            .Select(e => new AllEventDto
            {
                Id        = e.Id,
                Name      = e.Name,
                Status    = e.Status.ToString(),
                EventCode = e.EventCode,
                OrgId     = e.OrgId,
                OrgName   = e.Organization.Name,
                OrgSlug   = e.Organization.Slug,
                TeamCount = e.Teams.Count,
                StartAt   = e.StartAt,
            })
            .OrderByDescending(e => e.StartAt)
            .ToListAsync(ct);

        return Ok(events);
    }

    // ── SUPPORT SESSIONS ──────────────────────────────────────────────────────

    /// <summary>
    /// Opens an organization for the Super Admin: returns a 60-minute OrgAdmin
    /// token for it (no refresh token). Everything changed with it is audited.
    /// </summary>
    [HttpPost("organizations/{orgId:guid}/support-session")]
    [ProducesResponseType(typeof(SupportSessionResponse), StatusCodes.Status200OK)]
    public async Task<ActionResult<SupportSessionResponse>> StartSupportSession(
        Guid orgId, [FromBody] StartSupportSessionRequest request, CancellationToken ct)
        => Ok(await _service.StartSupportSessionAsync(GetUserId(), orgId, request.Reason, ct));

    /// <summary>Ends a support session; its token stops working immediately.</summary>
    [HttpPost("support-sessions/{sessionId:guid}/end")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    public async Task<IActionResult> EndSupportSession(Guid sessionId, CancellationToken ct)
    {
        await _service.EndSupportSessionAsync(GetUserId(), sessionId, ct);
        return NoContent();
    }

    // ── LOGIN HELP ────────────────────────────────────────────────────────────

    /// <summary>Clears a locked-out organizer account.</summary>
    [HttpPost("organizations/{orgId:guid}/users/{userId}/unlock")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    public async Task<IActionResult> Unlock(Guid orgId, string userId, CancellationToken ct)
    {
        await _service.UnlockUserAsync(GetUserId(), orgId, userId, ct);
        return NoContent();
    }

    /// <summary>
    /// A fresh password-reset link for an organizer account (1 hour, single
    /// use), also emailed when <c>sendEmail</c> is true.
    /// </summary>
    [HttpPost("organizations/{orgId:guid}/users/{userId}/password-reset")]
    [ProducesResponseType(typeof(ResetLinkResponse), StatusCodes.Status200OK)]
    public async Task<ActionResult<ResetLinkResponse>> PasswordReset(
        Guid orgId, string userId, [FromBody] SuperAdminPasswordResetRequest request, CancellationToken ct)
        => Ok(await _service.PasswordResetAsync(GetUserId(), orgId, userId, request.SendEmail, ct));

    /// <summary>Signs an organizer account out on every device.</summary>
    [HttpPost("organizations/{orgId:guid}/users/{userId}/sign-out")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    public async Task<IActionResult> SignOutEverywhere(Guid orgId, string userId, CancellationToken ct)
    {
        await _service.SignOutEverywhereAsync(GetUserId(), orgId, userId, ct);
        return NoContent();
    }

    // ── SETTINGS: DEFAULTS FOR NEW EVENTS AND LEAGUES ─────────────────────────

    /// <summary>What new events and leagues start with.</summary>
    [HttpGet("settings/defaults")]
    [ProducesResponseType(typeof(PlatformDefaultsDto), StatusCodes.Status200OK)]
    public async Task<ActionResult<PlatformDefaultsDto>> GetDefaults(CancellationToken ct)
        => Ok(await _settings.GetDefaultsAsync(ct));

    /// <summary>
    /// Saves the defaults. Only events and leagues created afterwards use
    /// them; existing ones are untouched.
    /// </summary>
    [HttpPut("settings/defaults")]
    [ProducesResponseType(typeof(PlatformDefaultsDto), StatusCodes.Status200OK)]
    public async Task<ActionResult<PlatformDefaultsDto>> SaveDefaults(
        [FromBody] PlatformDefaultsDto request, CancellationToken ct)
        => Ok(await _settings.SaveDefaultsAsync(request, GetUserId(), ct));

    private string GetUserId() =>
        User.FindFirstValue(ClaimTypes.NameIdentifier)
        ?? User.FindFirstValue("sub")
        ?? throw new ForbiddenException("Your sign-in has no user id. Sign in again.");
}
