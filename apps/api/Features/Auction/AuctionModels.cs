using GolfFundraiserPro.Api.Domain.Enums;
using System.ComponentModel.DataAnnotations;

namespace GolfFundraiserPro.Api.Features.Auction;

// ── AUCTION ITEM ───────────────────────────────────────────────────────────────

public record AuctionItemResponse
{
    public Guid      Id                    { get; init; }
    public Guid      EventId               { get; init; }
    public string    Title                 { get; init; } = string.Empty;
    public string    Description           { get; init; } = string.Empty;
    public List<string> PhotoUrls          { get; init; } = new();
    /// <summary>
    /// A small WebP copy of each photo, index for index with
    /// <see cref="PhotoUrls"/>; null where a photo has none (one uploaded before
    /// thumbnails existed, or a pasted external URL). For places that show a
    /// photo tiny, such as the scoreboard ticker (U7f).
    /// </summary>
    public List<string?> PhotoThumbnailUrls { get; init; } = new();
    public string    AuctionType           { get; init; } = string.Empty;
    public string    Status                { get; init; } = string.Empty;
    public int       StartingBidCents      { get; init; }
    public int       BidIncrementCents     { get; init; }
    public int?      BuyNowPriceCents      { get; init; }
    public int       CurrentHighBidCents   { get; init; }
    public DateTime? ClosesAt              { get; init; }
    public int       MaxExtensionMin       { get; init; }
    public int       DisplayOrder          { get; init; }
    public List<int>? DonationDenominations { get; init; }
    public int?      MinimumBidCents       { get; init; }
    public int       FairMarketValueCents  { get; init; }
    public int?      GoalCents             { get; init; }
    public int       TotalRaisedCents      { get; init; }

    /// <summary>
    /// The calling golfer's standing on this lot — only on the public list, only
    /// when their session headers authenticate, only on lots they have bid on.
    /// Null everywhere else (admin list, anonymous callers, the web ticker).
    /// </summary>
    public MyItemStanding? Mine { get; init; }
}

/// <summary>
/// One golfer's position on an open lot (U7i). <see cref="AmountCents"/> is
/// their standing amount: on a bid lot their highest bid — on a Silent lot a
/// PRIVATE ceiling, which is why this is only ever sent back to the golfer who
/// set it — and on a Fund-a-Need lot the TOTAL they have pledged, because
/// pledges stack. <see cref="Status"/> is Winning / Outbid / Pledged, from
/// AuctionBidRules.OpenItemBidStatus.
/// </summary>
public record MyItemStanding
{
    public int    AmountCents { get; init; }
    public string Status      { get; init; } = string.Empty;
}

public record CreateAuctionItemRequest
{
    [Required, MaxLength(200)]
    public string    Title                 { get; init; } = string.Empty;
    [MaxLength(2000)]
    public string    Description           { get; init; } = string.Empty;
    public List<string> PhotoUrls          { get; init; } = new();
    [Required]
    public string    AuctionType           { get; init; } = string.Empty;
    public int       StartingBidCents      { get; init; }
    public int       BidIncrementCents     { get; init; } = 500;
    public int?      BuyNowPriceCents      { get; init; }
    public DateTime? ClosesAt              { get; init; }
    public int       MaxExtensionMin       { get; init; } = 10;
    public int       DisplayOrder          { get; init; }
    public List<int>? DonationDenominations { get; init; }
    public int?      MinimumBidCents       { get; init; }
    public int       FairMarketValueCents  { get; init; }
    public int?      GoalCents             { get; init; }
}

public record UpdateAuctionItemRequest
{
    public string?    Title                { get; init; }
    public string?    Description          { get; init; }
    public List<string>? PhotoUrls         { get; init; }
    public string?    AuctionType          { get; init; }
    public int?       StartingBidCents     { get; init; }
    public int?       BidIncrementCents    { get; init; }
    public int?       BuyNowPriceCents     { get; init; }
    public DateTime?  ClosesAt             { get; init; }
    public int?       MaxExtensionMin      { get; init; }
    public int?       DisplayOrder         { get; init; }
    public List<int>? DonationDenominations { get; init; }
    public int?       MinimumBidCents      { get; init; }
    public int?       FairMarketValueCents { get; init; }
    public int?       GoalCents            { get; init; }
}

// ── BID ────────────────────────────────────────────────────────────────────────

public record PlaceBidRequest
{
    [Required]
    public Guid PlayerId    { get; init; }
    [Required]
    public int  AmountCents { get; init; }
    /// <summary>Session token of the bidding player (minted at /join). Verified
    /// server-side so nobody can bid — and incur an off-session charge — in
    /// another player's name.</summary>
    [Required]
    public string SessionToken { get; init; } = string.Empty;
    /// <summary>Optional id the client generated for this bid. A repeat of an id
    /// already placed returns that bid instead of placing another — the mobile
    /// offline queue resends until it hears back.</summary>
    public Guid? ClientRequestId { get; init; }
}

public record BidResponse
{
    public Guid     Id             { get; init; }
    public Guid     AuctionItemId  { get; init; }
    public Guid     PlayerId       { get; init; }
    /// <summary>The amount submitted. On a Silent item this is the bidder's own
    /// private maximum, not what the item now stands at — see CurrentHighBidCents.</summary>
    public int      AmountCents    { get; init; }
    public DateTime PlacedAt       { get; init; }
    public bool     IsWinning      { get; init; }
    /// <summary>The item's public price after this bid. Under proxy bidding a bid
    /// can be accepted and still lose, so the client needs both numbers to say
    /// what actually happened.</summary>
    public int      CurrentHighBidCents { get; init; }
    public DateTime? NewClosesAt   { get; init; }
}

public record PledgeRequest
{
    [Required]
    public Guid PlayerId    { get; init; }
    [Required]
    public int  AmountCents { get; init; }
    /// <summary>Session token of the pledging player (minted at /join), verified
    /// server-side.</summary>
    [Required]
    public string SessionToken { get; init; } = string.Empty;
    /// <summary>Optional client-generated id; a repeat returns the original
    /// pledge rather than donating twice. See PlaceBidRequest.ClientRequestId.</summary>
    public Guid? ClientRequestId { get; init; }
}

public record AwardRequest
{
    [Required]
    public Guid PlayerId    { get; init; }
    [Required]
    public int  AmountCents { get; init; }
}

// ── BID HISTORY ───────────────────────────────────────────────────────────────

public record PlayerBidHistoryItem
{
    public Guid    AuctionItemId   { get; init; }
    public string  ItemTitle       { get; init; } = string.Empty;
    /// <summary>Lets the client label a Silent row "max $X" — on a proxy item the
    /// amount below is the golfer's ceiling, not what the item stands at.</summary>
    public string  AuctionType     { get; init; } = string.Empty;
    public int     AmountCents     { get; init; }
    public string  Status          { get; init; } = string.Empty; // Winning / Outbid / Won / Lost
    public DateTime PlacedAt       { get; init; }
}

// ── AUCTION SESSION ────────────────────────────────────────────────────────────

public record AuctionSessionResponse
{
    public Guid   Id                       { get; init; }
    public Guid   EventId                  { get; init; }
    public bool   IsActive                 { get; init; }
    public Guid?  CurrentItemId            { get; init; }
    public int    CurrentCalledAmountCents { get; init; }
    public int    CurrentBidderCount       { get; init; }
    public DateTime StartedAt              { get; init; }
    public DateTime? EndedAt              { get; init; }
}

public record UpdateCalledAmountRequest
{
    [Required]
    public int AmountCents { get; init; }
}

// ── FAILED CHARGES ─────────────────────────────────────────────────────────────

public record FailedChargeResponse
{
    public Guid   WinnerId             { get; init; }
    public Guid   AuctionItemId        { get; init; }
    public string ItemTitle            { get; init; } = string.Empty;
    public string PlayerName           { get; init; } = string.Empty;
    public string PlayerEmail          { get; init; } = string.Empty;
    public int    AmountCents          { get; init; }
    public string StripePaymentIntentId { get; init; } = string.Empty;
    public DateTime FailedAt           { get; init; }
}

// ── END AUCTION ────────────────────────────────────────────────────────────────
//
// The organizer's end-of-night settlement. Preview and result share one shape on
// purpose: the preview promises what the POST will do, and returning the same
// record makes a mismatch obvious instead of subtle.

public record AuctionEndSummary
{
    /// <summary>Lots that closed (or would close) in this pass.</summary>
    public int LotsClosed        { get; init; }

    /// <summary>Of those, how many had at least one bid and produced a winner.</summary>
    public int LotsSold          { get; init; }

    /// <summary>Of those, how many received no bids at all and end Unsold.</summary>
    public int LotsUnsold        { get; init; }

    /// <summary>Winner rows created (or that would be) — a Fund-a-Need produces one per pledger.</summary>
    public int WinnersCreated    { get; init; }

    /// <summary>Total owed at checkout across those winners, excluding Fund-a-Need pledges which charge on close.</summary>
    public int OutstandingCents  { get; init; }

    /// <summary>
    /// Winners with no card on file. They can still pay at the desk by card,
    /// cash or check — but the organizer wants to know before settling, because
    /// check-in waives the saved-card requirement for bidding.
    /// </summary>
    public int WinnersWithoutCard { get; init; }

    /// <summary>True if a live session was running (and has now been ended).</summary>
    public bool LiveSessionEnded { get; init; }

    /// <summary>
    /// Live lots the host never awarded. Deliberately left Open rather than
    /// force-closed: on-stage bidding is tracked by called amount, not by real
    /// bid rows, so the highest recorded bid may belong to someone who stopped
    /// bidding long before the hammer fell.
    /// </summary>
    public List<ParkedLiveLot> LiveLotsAwaitingAward { get; init; } = [];
}

public record ParkedLiveLot
{
    public Guid   ItemId              { get; init; }
    public string Title               { get; init; } = string.Empty;
    public int    CurrentHighBidCents { get; init; }
}
