using System.Security.Claims;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using GolfFundraiserPro.Api.Features.Settings;

namespace GolfFundraiserPro.Api.Features.SetupRequests;

/// <summary>
/// The Super Admin's side of the paid setup service: the offer (Settings),
/// the queue, and moving a request through it.
/// </summary>
[ApiController]
[Route("api/v1/super-admin")]
[Authorize(Roles = "SuperAdmin")]
[Tags("Super Admin")]
public class SuperAdminSetupRequestsController : ControllerBase
{
    private readonly SetupRequestService     _service;
    private readonly PlatformSettingsService _settings;

    public SuperAdminSetupRequestsController(SetupRequestService service, PlatformSettingsService settings)
    {
        _service = service; _settings = settings;
    }

    [HttpGet("settings/setup-service")]
    [ProducesResponseType(typeof(SetupServiceSettingsDto), StatusCodes.Status200OK)]
    public async Task<ActionResult<SetupServiceSettingsDto>> GetOffer(CancellationToken ct)
        => Ok(await _settings.GetSetupServiceAsync(ct));

    /// <summary>Turns event and league setup on or off and sets their prices. Existing requests keep their price.</summary>
    [HttpPut("settings/setup-service")]
    [ProducesResponseType(typeof(SetupServiceSettingsDto), StatusCodes.Status200OK)]
    public async Task<ActionResult<SetupServiceSettingsDto>> SaveOffer(
        [FromBody] SetupServiceSettingsDto request, CancellationToken ct)
        => Ok(await _settings.SaveSetupServiceAsync(request, GetUserId(), ct));

    /// <summary>Every request, newest first.</summary>
    [HttpGet("setup-requests")]
    [ProducesResponseType(typeof(List<SetupRequestResponse>), StatusCodes.Status200OK)]
    public async Task<ActionResult<List<SetupRequestResponse>>> List(CancellationToken ct)
        => Ok(await _service.ListAllAsync(ct));

    /// <summary>A request taken by phone or email, for an organizer.</summary>
    [HttpPost("organizations/{orgId:guid}/setup-requests")]
    [ProducesResponseType(typeof(SetupRequestResponse), StatusCodes.Status200OK)]
    public async Task<ActionResult<SetupRequestResponse>> Create(
        Guid orgId, [FromBody] AdminCreateSetupRequestRequest request, CancellationToken ct)
        => Ok(await _service.AdminCreateAsync(orgId, request, ct));

    [HttpPost("setup-requests/{id:guid}/mark-paid")]
    [ProducesResponseType(typeof(SetupRequestResponse), StatusCodes.Status200OK)]
    public async Task<ActionResult<SetupRequestResponse>> MarkPaid(
        Guid id, [FromBody] MarkSetupPaidRequest request, CancellationToken ct)
        => Ok(await _service.MarkPaidAsync(id, request, ct));

    [HttpPost("setup-requests/{id:guid}/start")]
    [ProducesResponseType(typeof(SetupRequestResponse), StatusCodes.Status200OK)]
    public async Task<ActionResult<SetupRequestResponse>> Start(Guid id, CancellationToken ct)
        => Ok(await _service.StartAsync(id, ct));

    [HttpPost("setup-requests/{id:guid}/complete")]
    [ProducesResponseType(typeof(SetupRequestResponse), StatusCodes.Status200OK)]
    public async Task<ActionResult<SetupRequestResponse>> Complete(
        Guid id, [FromBody] CompleteSetupRequest request, CancellationToken ct)
        => Ok(await _service.CompleteAsync(id, request, ct));

    [HttpPost("setup-requests/{id:guid}/cancel")]
    [ProducesResponseType(typeof(SetupRequestResponse), StatusCodes.Status200OK)]
    public async Task<ActionResult<SetupRequestResponse>> Cancel(
        Guid id, [FromBody] CancelSetupRequest request, CancellationToken ct)
        => Ok(await _service.CancelAsync(id, request, ct));

    private string GetUserId() =>
        User.FindFirstValue(ClaimTypes.NameIdentifier) ?? User.FindFirstValue("sub") ?? string.Empty;
}
