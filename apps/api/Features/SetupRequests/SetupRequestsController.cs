using System.Security.Claims;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace GolfFundraiserPro.Api.Features.SetupRequests;

/// <summary>
/// The organizer's side of the paid setup service: see the offer, ask, pay,
/// and follow the request's progress.
/// </summary>
[ApiController]
[Route("api/v1/setup-requests")]
[Authorize(Policy = "OrgAdmin")]
[Tags("Setup service")]
public class SetupRequestsController : ControllerBase
{
    private readonly SetupRequestService _service;

    public SetupRequestsController(SetupRequestService service) => _service = service;

    /// <summary>What's offered, at what price. A kind not offered is null.</summary>
    [HttpGet("offer")]
    [ProducesResponseType(typeof(SetupOfferResponse), StatusCodes.Status200OK)]
    public async Task<ActionResult<SetupOfferResponse>> GetOffer(CancellationToken ct)
        => Ok(await _service.GetOfferAsync(ct));

    [HttpGet]
    [ProducesResponseType(typeof(List<SetupRequestResponse>), StatusCodes.Status200OK)]
    public async Task<ActionResult<List<SetupRequestResponse>>> List(CancellationToken ct)
        => Ok(await _service.ListForOrgAsync(GetOrgId(), ct));

    [HttpGet("{id:guid}")]
    [ProducesResponseType(typeof(SetupRequestResponse), StatusCodes.Status200OK)]
    public async Task<ActionResult<SetupRequestResponse>> Get(Guid id, CancellationToken ct)
        => Ok(await _service.GetForOrgAsync(GetOrgId(), id, ct));

    /// <summary>Asks for a setup. Returns the card payment's client secret when card payment is available.</summary>
    [HttpPost]
    [ProducesResponseType(typeof(SetupPaymentResponse), StatusCodes.Status201Created)]
    public async Task<ActionResult<SetupPaymentResponse>> Create([FromBody] CreateSetupRequestRequest request, CancellationToken ct)
    {
        var result = await _service.CreateAsync(GetOrgId(), GetUserId(), request, ct);
        return CreatedAtAction(nameof(Get), new { id = result.Request.Id }, result);
    }

    /// <summary>Pay (or finish paying) for a request still awaiting payment.</summary>
    [HttpPost("{id:guid}/pay")]
    [ProducesResponseType(typeof(SetupPaymentResponse), StatusCodes.Status200OK)]
    public async Task<ActionResult<SetupPaymentResponse>> Pay(Guid id, CancellationToken ct)
        => Ok(await _service.PayAsync(GetOrgId(), id, ct));

    [HttpPost("{id:guid}/confirm-payment")]
    [ProducesResponseType(typeof(SetupRequestResponse), StatusCodes.Status200OK)]
    public async Task<ActionResult<SetupRequestResponse>> ConfirmPayment(
        Guid id, [FromBody] ConfirmSetupPaymentRequest request, CancellationToken ct)
        => Ok(await _service.ConfirmPaymentAsync(GetOrgId(), id, request.PaymentIntentId, ct));

    /// <summary>Withdraws a request that hasn't been paid for.</summary>
    [HttpPost("{id:guid}/cancel")]
    [ProducesResponseType(typeof(SetupRequestResponse), StatusCodes.Status200OK)]
    public async Task<ActionResult<SetupRequestResponse>> Cancel(Guid id, CancellationToken ct)
        => Ok(await _service.CancelByOrganizerAsync(GetOrgId(), id, ct));

    private Guid GetOrgId() =>
        Guid.Parse(User.FindFirstValue("orgId")
            ?? throw new UnauthorizedAccessException("No orgId claim in token."));

    private string GetUserId() =>
        User.FindFirstValue(ClaimTypes.NameIdentifier) ?? User.FindFirstValue("sub")
        ?? throw new UnauthorizedAccessException("No user id in token.");
}
