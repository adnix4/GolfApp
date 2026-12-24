using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace GolfFundraiserPro.Api.Features.Settings;

/// <summary>
/// What the organizer's Create Event and Create League forms open with: the
/// defaults the Super Admin set (or the built-in ones).
/// </summary>
[ApiController]
[Route("api/v1/defaults")]
[Authorize(Policy = "EventStaff")]
[Tags("Settings")]
public class DefaultsController : ControllerBase
{
    private readonly PlatformSettingsService _settings;

    public DefaultsController(PlatformSettingsService settings) => _settings = settings;

    [HttpGet]
    [ProducesResponseType(typeof(PlatformDefaultsDto), StatusCodes.Status200OK)]
    public async Task<ActionResult<PlatformDefaultsDto>> Get(CancellationToken ct)
        => Ok(await _settings.GetDefaultsAsync(ct));
}
