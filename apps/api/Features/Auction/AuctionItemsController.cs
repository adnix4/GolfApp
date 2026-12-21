using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using System.Security.Claims;

namespace GolfFundraiserPro.Api.Features.Auction;

/// <summary>
/// Admin CRUD for auction items + public read endpoint.
/// </summary>
[ApiController]
public class AuctionItemsController : ControllerBase
{
    private readonly AuctionService _auction;

    public AuctionItemsController(AuctionService auction) => _auction = auction;

    // ── ADMIN CRUD ────────────────────────────────────────────────────────────

    [HttpGet("api/v1/events/{eventId:guid}/auction/items")]
    [Authorize(Policy = "EventStaff")]
    public async Task<IActionResult> GetItems([FromRoute] Guid eventId, CancellationToken ct)
    {
        var orgId = GetOrgId();
        var items = await _auction.GetItemsAsync(orgId, eventId, ct);
        return Ok(items);
    }

    [HttpPost("api/v1/events/{eventId:guid}/auction/items")]
    [Authorize(Policy = "EventStaff")]
    public async Task<IActionResult> CreateItem(
        [FromRoute] Guid eventId,
        [FromBody] CreateAuctionItemRequest req,
        CancellationToken ct)
    {
        var orgId = GetOrgId();
        var item = await _auction.CreateItemAsync(orgId, eventId, req, ct);
        return CreatedAtAction(nameof(GetItems), new { eventId }, item);
    }

    [HttpPatch("api/v1/events/{eventId:guid}/auction/items/{itemId:guid}")]
    [Authorize(Policy = "EventStaff")]
    public async Task<IActionResult> UpdateItem(
        [FromRoute] Guid eventId,
        [FromRoute] Guid itemId,
        [FromBody] UpdateAuctionItemRequest req,
        CancellationToken ct)
    {
        var orgId = GetOrgId();
        var item = await _auction.UpdateItemAsync(orgId, eventId, itemId, req, ct);
        return Ok(item);
    }

    [HttpPost("api/v1/events/{eventId:guid}/auction/items/{itemId:guid}/photos")]
    [Authorize(Policy = "EventStaff")]
    [Consumes("multipart/form-data")]
    public async Task<IActionResult> UploadPhoto(
        [FromRoute] Guid eventId,
        [FromRoute] Guid itemId,
        IFormFile file,
        CancellationToken ct)
    {
        var orgId  = GetOrgId();
        var result = await _auction.UploadItemPhotoAsync(orgId, eventId, itemId, file, ct);
        return Ok(result);
    }

    [HttpDelete("api/v1/events/{eventId:guid}/auction/items/{itemId:guid}")]
    [Authorize(Policy = "EventStaff")]
    public async Task<IActionResult> DeleteItem(
        [FromRoute] Guid eventId,
        [FromRoute] Guid itemId,
        CancellationToken ct)
    {
        var orgId = GetOrgId();
        await _auction.DeleteItemAsync(orgId, eventId, itemId, ct);
        return NoContent();
    }

    // ── PUBLIC READ (no auth) ──────────────────────────────────────────────────

    /// <summary>
    /// Open lots for the web ticker and the mobile auction screen. A golfer's
    /// optional session headers add their own standing per lot (U7i) — see
    /// AuctionService.GetPublicItemsAsync.
    /// </summary>
    [HttpGet("api/v1/events/{eventId:guid}/auction/items/public")]
    [AllowAnonymous]
    public async Task<IActionResult> GetPublicItems(
        [FromRoute] Guid eventId,
        [FromHeader(Name = "X-GFP-Player-Id")] Guid? playerId,
        [FromHeader(Name = "X-GFP-Session-Token")] string? sessionToken,
        CancellationToken ct)
    {
        // A personalized body carries a golfer's private Silent maxima: no shared
        // cache (CDN, proxy, the web server's fetch cache) may keep it.
        if (playerId is not null || !string.IsNullOrEmpty(sessionToken))
            Response.Headers.CacheControl = "private, no-store";

        var items = await _auction.GetPublicItemsAsync(eventId, playerId, sessionToken, ct);
        return Ok(items);
    }

    // ── END AUCTION ───────────────────────────────────────────────────────────

    /// <summary>
    /// What ending the auction now would do. Drives the confirm dialog so the
    /// organizer sees the damage before committing, not after.
    /// </summary>
    [HttpGet("api/v1/events/{eventId:guid}/auction/end/preview")]
    [Authorize(Policy = "EventStaff")]
    public async Task<IActionResult> PreviewEndAuction([FromRoute] Guid eventId, CancellationToken ct)
    {
        var orgId   = GetOrgId();
        var summary = await _auction.PreviewEndAuctionAsync(orgId, eventId, ct);
        return Ok(summary);
    }

    /// <summary>
    /// Closes every lot still taking bids and ends any running live session.
    /// Live lots the host never awarded are left for a manual award decision.
    /// </summary>
    [HttpPost("api/v1/events/{eventId:guid}/auction/end")]
    [Authorize(Policy = "EventStaff")]
    public async Task<IActionResult> EndAuction([FromRoute] Guid eventId, CancellationToken ct)
    {
        var orgId   = GetOrgId();
        var summary = await _auction.EndAuctionAsync(orgId, eventId, ct);
        return Ok(summary);
    }

    // ── FAILED CHARGE RESOLUTION ──────────────────────────────────────────────

    [HttpGet("api/v1/events/{eventId:guid}/auction/failed-charges")]
    [Authorize(Policy = "OrgAdmin")]
    public async Task<IActionResult> GetFailedCharges([FromRoute] Guid eventId, CancellationToken ct)
    {
        var orgId = GetOrgId();
        var list  = await _auction.GetFailedChargesAsync(orgId, eventId, ct);
        return Ok(list);
    }

    [HttpPost("api/v1/auction/winners/{winnerId:guid}/recharge")]
    [Authorize(Policy = "OrgAdmin")]
    public async Task<IActionResult> RechargeWinner([FromRoute] Guid winnerId, CancellationToken ct)
    {
        var orgId = GetOrgId();
        await _auction.RechargeWinnerAsync(orgId, winnerId, ct);
        return Ok();
    }

    [HttpPost("api/v1/auction/winners/{winnerId:guid}/waive")]
    [Authorize(Policy = "OrgAdmin")]
    public async Task<IActionResult> WaiveWinner([FromRoute] Guid winnerId, CancellationToken ct)
    {
        var orgId = GetOrgId();
        await _auction.WaiveChargeAsync(orgId, winnerId, ct);
        return Ok();
    }

    private Guid GetOrgId() =>
        Guid.Parse(User.FindFirstValue("orgId")
            ?? throw new UnauthorizedAccessException("No orgId claim in token."));
}
