using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using GolfFundraiserPro.Api.Common.Middleware;

namespace GolfFundraiserPro.Api.Features.Awards;

// Routes:
//   GET /api/v1/events/{id}/awards  — settings + live rankings   (EventStaff)
//   PUT /api/v1/events/{id}/awards  — names, on/off, winner picks (OrgAdmin)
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
