using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using GolfFundraiserPro.Api.Common.Middleware;

namespace GolfFundraiserPro.Api.Features.Awards;

// Routes:
//   GET /api/v1/events/{id}/awards  — settings + live rankings   (EventStaff)
//   PUT /api/v1/events/{id}/awards  — names, on/off, winner picks (OrgAdmin)
//   GET /api/v1/pub/events/{code}/awards — winners once Completed (anonymous)
[ApiController]
[Tags("Awards")]
public class AwardsController : ControllerBase
{
    private readonly AwardsService _awards;

    public AwardsController(AwardsService awards) => _awards = awards;

    [HttpGet("api/v1/events/{id:guid}/awards")]
    [Authorize(Policy = "EventStaff")]
    [ProducesResponseType(typeof(AwardsResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<AwardsResponse>> Get([FromRoute] Guid id, CancellationToken ct)
        => Ok(await _awards.GetAsync(GetOrgId(), id, ct));

    /// <summary>
    /// Award and hole-challenge winners for golfers and spectators. Winners
    /// only, and only once the event is Completed (Final = false and empty
    /// lists before that). 404 for Draft and Cancelled events.
    /// </summary>
    [HttpGet("api/v1/pub/events/{eventCode}/awards")]
    [AllowAnonymous]
    [ProducesResponseType(typeof(PublicAwardsResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<PublicAwardsResponse>> GetPublic([FromRoute] string eventCode, CancellationToken ct)
        => Ok(await _awards.GetPublicAsync(eventCode, ct));

    [HttpPut("api/v1/events/{id:guid}/awards")]
    [Authorize(Policy = "OrgAdmin")]
    [ProducesResponseType(typeof(AwardsResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ErrorResponse), StatusCodes.Status404NotFound)]
    public async Task<ActionResult<AwardsResponse>> Save(
        [FromRoute] Guid id, [FromBody] SaveAwardsRequest request, CancellationToken ct)
        => Ok(await _awards.SaveAsync(GetOrgId(), id, request, ct));

    private Guid GetOrgId()
    {
        var claim = User.FindFirst("orgId")?.Value;
        if (string.IsNullOrWhiteSpace(claim) || !Guid.TryParse(claim, out var orgId))
            throw new ForbiddenException("Your account is not associated with an organization.");
        return orgId;
    }
}
