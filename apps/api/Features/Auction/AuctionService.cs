using GolfFundraiserPro.Api.Common.Images;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Common.Storage;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Emails;
using GolfFundraiserPro.Api.Features.Notifications;
using GolfFundraiserPro.Api.Features.Payments;
using GolfFundraiserPro.Api.Features.RealTime;

namespace GolfFundraiserPro.Api.Features.Auction;

public class AuctionService
{
    private readonly ApplicationDbContext _db;
    private readonly IRealTimeService _realTime;
    private readonly PaymentsService _payments;
    private readonly EmailService _email;
    private readonly PushNotificationService _push;
    private readonly IFileStorage _storage;
    private readonly ILogger<AuctionService> _logger;
    /// <summary>
    /// For work that outlives the request (the outbid notice). The injected
    /// DbContext comes from a pool: once the request ends it is handed to the
    /// next request, so a fire-and-forget task still using it collided with
    /// that request ("Connection is busy" → 500 on a bid). Null in unit tests,
    /// which construct the service directly and run one thing at a time.
    /// </summary>
    private readonly IServiceScopeFactory? _scopes;

    private const long MaxPhotoBytes = 5 * 1024 * 1024;

    public AuctionService(
        ApplicationDbContext db,
        IRealTimeService realTime,
        PaymentsService payments,
        EmailService email,
        PushNotificationService push,
        IFileStorage storage,
        ILogger<AuctionService> logger,
        IServiceScopeFactory? scopes = null)
    {
        _db       = db;
        _realTime = realTime;
        _payments = payments;
        _email    = email;
        _push     = push;
        _storage  = storage;
        _logger   = logger;
        _scopes   = scopes;
    }

    // ── ITEM CRUD ──────────────────────────────────────────────────────────────

    public async Task<List<AuctionItemResponse>> GetItemsAsync(
        Guid orgId, Guid eventId, CancellationToken ct)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);
        var items = await _db.AuctionItems
            .Where(i => i.EventId == eventId)
            .OrderBy(i => i.DisplayOrder).ThenBy(i => i.CreatedAt)
            .ToListAsync(ct);
        var donationTotals = await GetDonationTotalsAsync(items, ct);
        return items.Select(i => MapItem(i, donationTotals)).ToList();
    }

    /// <summary>
    /// The open lots. With a golfer's session headers each lot they have bid on
    /// also carries <see cref="AuctionItemResponse.Mine"/> — their standing
    /// amount and Winning/Outbid/Pledged — so the phone's cards no longer need a
    /// bid-history request trailing every refresh (U7i), and the tone can't lag
    /// the price by one request (U7j). Fail-closed like the status endpoint: a
    /// missing or wrong token, or a player from another event, just gets the
    /// anonymous list — never an error, never someone else's maxima.
    /// </summary>
    public async Task<List<AuctionItemResponse>> GetPublicItemsAsync(
        Guid eventId, Guid? playerId = null, string? sessionToken = null, CancellationToken ct = default)
    {
        var items = await _db.AuctionItems
            .Where(i => i.EventId == eventId
                     && (i.Status == AuctionItemStatus.Open || i.Status == AuctionItemStatus.Extended))
            .OrderBy(i => i.DisplayOrder).ThenBy(i => i.CreatedAt)
            .ToListAsync(ct);
        var donationTotals = await GetDonationTotalsAsync(items, ct);
        var mine = await GetStandingsAsync(eventId, items, playerId, sessionToken, ct);
        return items
            .Select(i => MapItem(i, donationTotals) with { Mine = mine.GetValueOrDefault(i.Id) })
            .ToList();
    }

    /// <summary>
    /// The caller's standing on each open lot they have bid on, keyed by item.
    /// Empty when the headers don't authenticate a golfer of THIS event. Costs
    /// one indexed player read, one read of their own bids on these lots, and a
    /// proxy-ladder resolve for only the Silent lots they are actually in.
    /// </summary>
    private async Task<Dictionary<Guid, MyItemStanding>> GetStandingsAsync(
        Guid eventId, List<Domain.Entities.AuctionItem> items,
        Guid? playerId, string? sessionToken, CancellationToken ct)
    {
        var none = new Dictionary<Guid, MyItemStanding>();
        if (playerId is null || string.IsNullOrEmpty(sessionToken) || items.Count == 0) return none;

        var stored = await _db.Players
            .AsNoTracking()
            .Where(p => p.Id == playerId.Value && p.EventId == eventId)
            .Select(p => p.SessionToken)
            .FirstOrDefaultAsync(ct);
        if (!Common.PlayerSessionAuth.Matches(stored, sessionToken)) return none;

        var itemIds = items.Select(i => i.Id).ToList();
        var mineByItem = await _db.Bids
            .AsNoTracking()
            .Where(b => b.PlayerId == playerId.Value && itemIds.Contains(b.AuctionItemId))
            .GroupBy(b => b.AuctionItemId)
            .Select(g => new
            {
                ItemId     = g.Key,
                MaxCents   = g.Max(b => b.AmountCents),
                TotalCents = g.Sum(b => b.AmountCents),
            })
            .ToDictionaryAsync(r => r.ItemId, ct);
        if (mineByItem.Count == 0) return none;

        var bidOn = items.Where(i => mineByItem.ContainsKey(i.Id)).ToList();
        var proxyLeaders = await ResolveProxyLeadersAsync(
            bidOn.Where(i => AuctionBidRules.UsesProxyBidding(i.AuctionType)).ToList(), ct);

        return bidOn.ToDictionary(i => i.Id, i =>
        {
            var mine = mineByItem[i.Id];
            return new MyItemStanding
            {
                // Bids compete, so only the top one stands; Fund-a-Need pledges
                // stack, so what the golfer has given is their total.
                AmountCents = AuctionBidRules.IsDonation(i.AuctionType) ? mine.TotalCents : mine.MaxCents,
                Status      = AuctionBidRules.OpenItemBidStatus(
                    i.AuctionType, i.CurrentHighBidCents, mine.MaxCents, mine.MaxCents,
                    proxyLeaders.GetValueOrDefault(i.Id), playerId.Value),
            };
        });
    }

    public async Task<AuctionItemResponse> CreateItemAsync(
        Guid orgId, Guid eventId, CreateAuctionItemRequest req, CancellationToken ct)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);

        if (!Enum.TryParse<AuctionType>(req.AuctionType, ignoreCase: true, out var auctionType))
            throw new ValidationException($"Unknown auction_type '{req.AuctionType}'.");
        if (AuctionBidRules.IsDonation(auctionType) && req.BuyNowPriceCents is not null)
            throw new ValidationException(FundANeedBuyNowMessage);
        if (auctionType == AuctionType.Live && req.BuyNowPriceCents is not null
            && await LiveAuctionRunningAsync(eventId, ct))
            throw new ValidationException(LiveBuyNowMessage);

        var item = new AuctionItem
        {
            Id                     = Guid.NewGuid(),
            EventId                = eventId,
            Title                  = req.Title,
            Description            = req.Description,
            PhotoUrlsJson          = JsonSerializer.Serialize(req.PhotoUrls),
            AuctionType            = auctionType,
            Status                 = AuctionItemStatus.Open,
            StartingBidCents       = req.StartingBidCents,
            BidIncrementCents      = req.BidIncrementCents,
            BuyNowPriceCents       = req.BuyNowPriceCents,
            CurrentHighBidCents    = 0,
            ClosesAt               = req.ClosesAt,
            OriginalClosesAt       = req.ClosesAt,
            MaxExtensionMin        = req.MaxExtensionMin,
            DisplayOrder           = req.DisplayOrder,
            DonationDenominationsJson = req.DonationDenominations is null
                ? null
                : JsonSerializer.Serialize(req.DonationDenominations),
            MinimumBidCents        = req.MinimumBidCents,
            FairMarketValueCents   = req.FairMarketValueCents,
            GoalCents              = req.GoalCents,
            CreatedAt              = DateTime.UtcNow,
        };

        _db.AuctionItems.Add(item);
        await _db.SaveChangesAsync(ct);
        await BroadcastItemsChangedAsync(eventId, item.Id, ct);
        return MapItem(item);
    }

    public async Task<AuctionItemResponse> UpdateItemAsync(
        Guid orgId, Guid eventId, Guid itemId, UpdateAuctionItemRequest req, CancellationToken ct)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);
        var item = await GetItemOrThrowAsync(itemId, eventId, ct);

        // Fund-a-Need takes donations only (U6c): refuse a buy-now price before
        // anything on the item changes.
        var resultingType = req.AuctionType is not null
            && Enum.TryParse<AuctionType>(req.AuctionType, ignoreCase: true, out var requested)
                ? requested : item.AuctionType;
        if (AuctionBidRules.IsDonation(resultingType) && req.BuyNowPriceCents is not null)
            throw new ValidationException(FundANeedBuyNowMessage);
        if (resultingType == AuctionType.Live && req.BuyNowPriceCents is not null
            && await LiveAuctionRunningAsync(eventId, ct))
            throw new ValidationException(LiveBuyNowMessage);

        // Auction type may only change while the item is still Open with no bids.
        // Switching a bid-on or closed item would strand existing bids and confuse
        // the silent-close / live-award flows, so we reject it with a clear message.
        if (req.AuctionType is not null)
        {
            if (!Enum.TryParse<AuctionType>(req.AuctionType, ignoreCase: true, out var newType))
                throw new ValidationException($"Unknown auction_type '{req.AuctionType}'.");

            if (newType != item.AuctionType)
            {
                if (item.Status is AuctionItemStatus.Closed or AuctionItemStatus.Awarded
                                or AuctionItemStatus.Cancelled)
                    throw new ValidationException(
                        "This item is closed or awarded, so its auction type can no longer be changed.");

                if (await _db.Bids.AnyAsync(b => b.AuctionItemId == itemId, ct))
                    throw new ValidationException(
                        "This item already has bids, so its auction type can't be changed. " +
                        "Cancel it and add a new item with the type you need.");

                item.AuctionType = newType;
            }
        }

        if (req.Title               is not null) item.Title               = req.Title;
        if (req.Description         is not null) item.Description         = req.Description;
        if (req.PhotoUrls is not null)
        {
            item.PhotoUrlsJson = JsonSerializer.Serialize(req.PhotoUrls);
            // Drop thumbnails for photos the organizer removed, so the map only
            // ever describes photos the item still has.
            var thumbs = ReadThumbnails(item.PhotoThumbnailsJson);
            var kept   = thumbs.Where(t => req.PhotoUrls.Contains(t.Key))
                               .ToDictionary(t => t.Key, t => t.Value);
            if (kept.Count != thumbs.Count) item.PhotoThumbnailsJson = JsonSerializer.Serialize(kept);
        }
        if (req.StartingBidCents    is not null) item.StartingBidCents     = req.StartingBidCents.Value;
        if (req.BidIncrementCents   is not null) item.BidIncrementCents    = req.BidIncrementCents.Value;
        if (req.BuyNowPriceCents is not null)
        {
            // A buy-now the bidding has already passed 75% of would sell the lot
            // under a standing maximum (U6), so it can't be offered now.
            var highest = await _db.Bids
                .Where(b => b.AuctionItemId == item.Id)
                .MaxAsync(b => (int?)b.AmountCents, ct) ?? 0;
            // (A Fund-a-Need item was refused above, so this is an auction lot.)
            if (!AuctionBidRules.BuyNowAvailable(item.AuctionType, req.BuyNowPriceCents, highest))
                throw new ValidationException(
                    $"Bids on this item have already reached {AuctionBidRules.BuyNowWithdrawPercent}% of that buy-now price, so it can't be offered.");
            item.BuyNowPriceCents = req.BuyNowPriceCents;
        }
        if (req.ClosesAt            is not null) { item.ClosesAt = req.ClosesAt; item.OriginalClosesAt = req.ClosesAt; }
        if (req.MaxExtensionMin     is not null) item.MaxExtensionMin      = req.MaxExtensionMin.Value;
        if (req.DisplayOrder        is not null) item.DisplayOrder         = req.DisplayOrder.Value;
        if (req.MinimumBidCents     is not null) item.MinimumBidCents      = req.MinimumBidCents;
        if (req.FairMarketValueCents is not null) item.FairMarketValueCents = req.FairMarketValueCents.Value;
        if (req.GoalCents           is not null) item.GoalCents            = req.GoalCents;
        if (req.DonationDenominations is not null)
            item.DonationDenominationsJson = JsonSerializer.Serialize(req.DonationDenominations);

        // A buy-now price left on a Fund-a-Need item from before the rule, or
        // from a lot switched to this type, is cleared.
        if (AuctionBidRules.IsDonation(item.AuctionType))
            item.BuyNowPriceCents = null;

        await _db.SaveChangesAsync(ct);
        await BroadcastItemsChangedAsync(eventId, item.Id, ct);
        return MapItem(item, await GetDonationTotalsAsync(new[] { item }, ct));
    }

    private const string FundANeedBuyNowMessage =
        "Fund-a-Need items take donations, so they can't have a buy-now price.";

    private const string LiveBuyNowMessage =
        "The live auction has started, so live lots can't have a buy-now price.";

    /// <summary>Whether the event's live auction session is running.</summary>
    private Task<bool> LiveAuctionRunningAsync(Guid eventId, CancellationToken ct)
        => _db.AuctionSessions.AnyAsync(s => s.EventId == eventId && s.IsActive, ct);

    public async Task DeleteItemAsync(Guid orgId, Guid eventId, Guid itemId, CancellationToken ct)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);
        var item = await GetItemOrThrowAsync(itemId, eventId, ct);
        if (item.Status is AuctionItemStatus.Closed or AuctionItemStatus.Awarded)
            throw new ValidationException("Cannot delete a closed or awarded auction item.");
        item.Status = AuctionItemStatus.Cancelled;
        await _db.SaveChangesAsync(ct);
        await BroadcastItemsChangedAsync(eventId, item.Id, ct);
    }

    public async Task<AuctionItemResponse> UploadItemPhotoAsync(
        Guid orgId, Guid eventId, Guid itemId, IFormFile file, CancellationToken ct)
    {
        if (file.Length == 0)
            throw new ValidationException("Uploaded file is empty.");
        if (file.Length > MaxPhotoBytes)
            throw new ValidationException("Photo must be 5 MB or smaller.");
        if (!ImageNormalizer.IsSupported(file.ContentType))
            throw new ValidationException("Photo must be PNG, JPEG, WebP, GIF, SVG, or ICO. PNG is recommended.");

        await VerifyEventOwnershipAsync(orgId, eventId, ct);
        var item = await GetItemOrThrowAsync(itemId, eventId, ct);

        // Every stored logo is normalised to PNG: React Native's Image cannot
        // decode SVG or ICO, so those render as an empty frame on the scorer
        // while looking fine on web and admin. See Common/Images/ImageNormalizer.
        await using var source = file.OpenReadStream();
        await using var png    = await ImageNormalizer.ToPngAsync(source, file.ContentType, ct);

        // The small copy the scoreboard ticker shows (U7f). Made BEFORE the
        // photo is saved: the S3 client closes the stream it uploads, so the
        // PNG can't be read a second time afterwards. Best effort — without a
        // thumbnail the ticker loads the full image, as it always did.
        MemoryStream? thumb = null;
        try
        {
            thumb = await ImageNormalizer.ToThumbnailAsync(png, ct);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Thumbnail failed for auction item {ItemId}; the full image will be shown", itemId);
        }
        png.Position = 0;

        var filename = $"{itemId}-{Guid.NewGuid()}{ImageNormalizer.PngExtension}";
        var url      = await _storage.SaveAsync(
            "auction-photos", filename, png, ImageNormalizer.PngContentType, ct: ct);

        var existing = JsonSerializer.Deserialize<List<string>>(
                           string.IsNullOrEmpty(item.PhotoUrlsJson) ? "[]" : item.PhotoUrlsJson)
                       ?? new List<string>();
        existing.Add(url);
        item.PhotoUrlsJson = JsonSerializer.Serialize(existing);

        if (thumb is not null)
        {
            await using (thumb)
            {
                try
                {
                    var thumbUrl = await _storage.SaveAsync(
                        "auction-photos",
                        Path.GetFileNameWithoutExtension(filename) + "-thumb" + ImageNormalizer.ThumbnailExtension,
                        thumb, ImageNormalizer.ThumbnailContentType, ct: ct);
                    var thumbs = ReadThumbnails(item.PhotoThumbnailsJson);
                    thumbs[url] = thumbUrl;
                    item.PhotoThumbnailsJson = JsonSerializer.Serialize(thumbs);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    _logger.LogWarning(ex, "Saving the thumbnail failed for auction item {ItemId} photo {Url}; the full image will be shown", itemId, url);
                }
            }
        }
        await _db.SaveChangesAsync(ct);
        await BroadcastItemsChangedAsync(eventId, item.Id, ct);

        _logger.LogInformation("Photo uploaded for auction item {ItemId}: {Url}", itemId, url);
        return MapItem(item, await GetDonationTotalsAsync(new[] { item }, ct));
    }

    // ── BIDDING ────────────────────────────────────────────────────────────────

    /// <summary>
    /// Everything the committed transaction produces that the post-commit
    /// side effects (SignalR, outbid push) still need.
    /// </summary>
    private sealed record BidOutcome(
        AuctionItem Item,
        Bid Bid,
        bool UsesProxy,
        bool IsDonation,
        Guid? LeaderId,
        DateTime? NewClosesAt,
        bool ClosedByBuyNow,
        Guid? PreviousHighBidderId,
        bool Replayed = false);

    public Task<BidResponse> PlaceBidAsync(Guid itemId, PlaceBidRequest req, CancellationToken ct)
        => PlaceAsync(itemId, req, buyNow: false, ct);

    /// <summary>
    /// Buys the item outright at its posted price (U6, 2026-12-11) and closes it.
    /// The request's AmountCents must equal the price the golfer was shown; the
    /// price is what is recorded and charged, never anything typed. Refused once
    /// a bid has reached 75% of the price (see AuctionBidRules, BUY-NOW).
    /// </summary>
    public Task<BidResponse> BuyNowAsync(Guid itemId, PlaceBidRequest req, CancellationToken ct)
        => PlaceAsync(itemId, req, buyNow: true, ct);

    private async Task<BidResponse> PlaceAsync(Guid itemId, PlaceBidRequest req, bool buyNow, CancellationToken ct)
    {
        // The connection retries on transient faults (EnableRetryOnFailure), and
        // EF refuses a user-initiated transaction unless it runs inside the
        // execution strategy — so the whole BeginTransaction…Commit block is the
        // unit that gets retried.
        //
        // ONLY that block. The SignalR broadcasts and the outbid notification
        // below sit outside deliberately: they are not idempotent, and a
        // transient fault on the post-commit event lookup would otherwise
        // re-run the delegate and place the bid a second time.
        var strategy = _db.Database.CreateExecutionStrategy();
        var outcome  = await strategy.ExecuteAsync(() => PlaceBidTransactionalAsync(itemId, req, buyNow, ct));

        var item                 = outcome.Item;
        var bid                  = outcome.Bid;
        var usesProxy            = outcome.UsesProxy;
        var isDonation           = outcome.IsDonation;
        var leaderId             = outcome.LeaderId;
        var newClosesAt          = outcome.NewClosesAt;
        var closedByBuyNow       = outcome.ClosedByBuyNow;
        var previousHighBidderId = outcome.PreviousHighBidderId;

        // A replayed request already broadcast and notified the first time.
        var evt = outcome.Replayed
            ? null
            : await _db.Events.FirstOrDefaultAsync(e => e.Id == item.EventId, ct);
        if (evt is not null)
        {
            if (newClosesAt.HasValue)
                await _realTime.SendAuctionExtendedAsync(evt.EventCode, itemId, newClosesAt.Value, ct);

            // Broadcast the PUBLIC price, never the submitted amount: under proxy
            // bidding that amount is the bidder's private ceiling, and the hub
            // fans this payload out to every client joined to the event.
            await _realTime.SendBidPlacedAsync(evt.EventCode, itemId,
                usesProxy ? item.CurrentHighBidCents : bid.AmountCents, isDonation, ct);

            if (isDonation)
            {
                var total = await _db.Bids
                    .Where(b => b.AuctionItemId == itemId)
                    .SumAsync(b => b.AmountCents, ct);
                await _realTime.SendAuctionTotalUpdatedAsync(evt.EventCode, itemId, total, ct);
            }

            if (closedByBuyNow)
                await _realTime.SendItemClosedAsync(
                    evt.EventCode, itemId, item.CurrentHighBidCents, ct);
        }

        // Send outbid notification to the previous high bidder (fire-and-forget).
        // Quotes the public price for the same reason the hub payload does.
        if (previousHighBidderId.HasValue)
            _ = Task.Run(() => SendOutbidNotificationAsync(
                previousHighBidderId.Value, item.Title, item.CurrentHighBidCents, CancellationToken.None));

        // The purchase above already marked the lot Closed; this records the buyer.
        if (closedByBuyNow)
            await CloseItemInternalAsync(item, lot => lot.Status == AuctionItemStatus.Closed, ct);

        return new BidResponse
        {
            Id                  = bid.Id,
            AuctionItemId       = itemId,
            PlayerId            = req.PlayerId,
            AmountCents         = bid.AmountCents,
            PlacedAt            = bid.PlacedAt,
            IsWinning           = usesProxy
                ? leaderId == req.PlayerId
                : !isDonation && item.CurrentHighBidCents == bid.AmountCents,
            CurrentHighBidCents = item.CurrentHighBidCents,
            NewClosesAt         = newClosesAt,
        };
    }

    /// <summary>
    /// The transactional half of placing a bid. Re-runnable: the execution
    /// strategy may invoke this more than once when the connection hits a
    /// transient fault, so it must not depend on anything left behind by a
    /// previous attempt.
    /// </summary>
    private async Task<BidOutcome> PlaceBidTransactionalAsync(
        Guid itemId, PlaceBidRequest req, bool buyNow, CancellationToken ct)
    {
        // A retry re-runs this whole method, including _db.Bids.Add below. The
        // change tracker is NOT rolled back with the transaction, so without
        // this the second attempt would still be holding the first attempt's Bid
        // entity and SaveChanges would insert both. Everything this method uses
        // is loaded inside it, so clearing is safe.
        _db.ChangeTracker.Clear();

        // All validation and write inside a serializable transaction with row-level lock.
        await using var tx = await _db.Database.BeginTransactionAsync(
            System.Data.IsolationLevel.RepeatableRead, ct);

        // SELECT ... FOR UPDATE (row-level lock prevents simultaneous bids)
        var item = await _db.AuctionItems
            .FromSqlRaw(
                "SELECT * FROM auction_items WHERE id = {0} FOR UPDATE",
                itemId)
            .FirstOrDefaultAsync(ct)
            ?? throw new NotFoundException("AuctionItem", itemId);

        var now0 = DateTime.UtcNow;

        var player = await _db.Players.FirstOrDefaultAsync(p => p.Id == req.PlayerId, ct)
            ?? throw new NotFoundException("Player", req.PlayerId);

        // Authorization: bids (and thus the off-session charge if won) must be made
        // by the player themselves — verify the session token minted at /join.
        if (!Common.PlayerSessionAuth.Matches(player.SessionToken, req.SessionToken))
            throw new NotFoundException("Player", req.PlayerId);

        // A resend of a bid that already landed (offline queue, lost response):
        // hand back the original. Checked before the closed test — the first
        // attempt may have been what closed the item (buy-now), or the timer may
        // have run out since. The item row lock above serializes this per item.
        if (req.ClientRequestId is Guid requestId)
        {
            var prior = await _db.Bids.FirstOrDefaultAsync(b => b.ClientRequestId == requestId, ct);
            if (prior is not null)
            {
                if (prior.PlayerId != req.PlayerId || prior.AuctionItemId != itemId)
                    throw new ValidationException("DUPLICATE_REQUEST_ID");
                return await ReplayOutcomeAsync(item, prior, ct);
            }
        }

        if (AuctionBidRules.IsItemClosed(item.Status, item.ClosesAt, now0))
            throw new ValidationException("AUCTION_CLOSED");

        if (AuctionBidRules.NeedsPaymentMethod(player.HasPaymentMethod, player.CheckInStatus))
            throw new ValidationException("NO_PAYMENT_METHOD");

        var isDonation = item.AuctionType is AuctionType.DonationSilent or AuctionType.DonationLive;
        var usesProxy  = AuctionBidRules.UsesProxyBidding(item.AuctionType);

        // The amount this request records: a buy-now is always the posted price.
        var amountCents = req.AmountCents;
        if (buyNow)
        {
            if (item.AuctionType == AuctionType.Live
                && await LiveAuctionRunningAsync(item.EventId, ct))
                throw new ValidationException("BUY_NOW_LIVE_STARTED");

            // The highest amount anyone has bid, including a Silent lot's private
            // maximums. Checked here, under the row lock, rather than trusting
            // BuyNowPriceCents alone: a lot bid on before the 75% rule existed
            // can still carry a price that a standing maximum has passed.
            var highest = await _db.Bids
                .Where(b => b.AuctionItemId == itemId)
                .MaxAsync(b => (int?)b.AmountCents, ct) ?? 0;
            if (!AuctionBidRules.BuyNowAvailable(item.AuctionType, item.BuyNowPriceCents, highest))
            {
                if (item.BuyNowPriceCents is not null && !isDonation)
                {
                    item.BuyNowPriceCents = null;
                    await _db.SaveChangesAsync(ct);
                    await tx.CommitAsync(ct);
                }
                throw new ValidationException("BUY_NOW_UNAVAILABLE");
            }
            // The organizer may have changed the price since the golfer saw it.
            if (req.AmountCents != item.BuyNowPriceCents!.Value)
                throw new ValidationException($"BUY_NOW_PRICE_CHANGED:{item.BuyNowPriceCents.Value}");
            amountCents = item.BuyNowPriceCents.Value;
        }
        else
        {
            var minRequired = AuctionBidRules.MinimumRequired(
                item.AuctionType, item.StartingBidCents, item.BidIncrementCents,
                item.CurrentHighBidCents, item.MinimumBidCents);

            if (req.AmountCents < minRequired)
                throw new ValidationException($"BID_TOO_LOW:{minRequired}");
        }

        // Capture the outgoing leader before we overwrite (for outbid notification).
        Guid? previousHighBidderId = null;
        List<AuctionBidRules.ProxyBid>? proxyBids = null;

        if (usesProxy)
        {
            // The whole ladder, not just the top row: under proxy bidding the
            // price is a function of every standing max, so a single bid can
            // move it without becoming the new high max.
            var rows = await _db.Bids
                .Where(b => b.AuctionItemId == itemId)
                .Select(b => new { b.PlayerId, b.AmountCents, b.PlacedAt })
                .ToListAsync(ct);
            proxyBids = rows
                .Select(r => new AuctionBidRules.ProxyBid(r.PlayerId, r.AmountCents, r.PlacedAt))
                .ToList();

            previousHighBidderId = AuctionBidRules
                .ResolveProxy(proxyBids, item.StartingBidCents, item.BidIncrementCents)
                .LeaderPlayerId;
        }
        else if (!isDonation && item.CurrentHighBidCents > 0 && amountCents > item.CurrentHighBidCents)
        {
            previousHighBidderId = await _db.Bids
                .Where(b => b.AuctionItemId == itemId && b.AmountCents == item.CurrentHighBidCents)
                .OrderByDescending(b => b.PlacedAt)
                .Select(b => (Guid?)b.PlayerId)
                .FirstOrDefaultAsync(ct);
            // Don't notify the same player who is placing the new bid
            if (previousHighBidderId == req.PlayerId)
                previousHighBidderId = null;
        }

        // A bid never buys the item (U6): buying is the buy-now request. A bid
        // that reaches 75% of the buy-now price withdraws the offer for everyone;
        // the client gave this golfer a last chance to buy before posting it.
        bool closedByBuyNow = buyNow;
        if (closedByBuyNow)
            item.Status = AuctionItemStatus.Closed;
        else if (AuctionBidRules.WithdrawsBuyNow(item.AuctionType, item.BuyNowPriceCents, amountCents))
            item.BuyNowPriceCents = null;

        var bid = new Bid
        {
            Id            = Guid.NewGuid(),
            AuctionItemId = itemId,
            PlayerId      = req.PlayerId,
            AmountCents   = amountCents,
            PlacedAt      = now0,
            ClientRequestId = req.ClientRequestId,
        };
        _db.Bids.Add(bid);

        Guid? leaderId = null;
        if (usesProxy)
        {
            proxyBids!.Add(new AuctionBidRules.ProxyBid(req.PlayerId, amountCents, now0));
            var state = AuctionBidRules.ResolveProxy(
                proxyBids, item.StartingBidCents, item.BidIncrementCents);
            leaderId = state.LeaderPlayerId;

            // Buy-now is a purchase at the posted price, not a proxy duel: the
            // ladder would otherwise post the next increment over the runner-up.
            item.CurrentHighBidCents = closedByBuyNow ? amountCents : state.PriceCents;

            // Only a genuine change of hands is an outbid. A golfer raising
            // their own max, or one whose max lands under the standing leader's,
            // leaves the holder where they were.
            if (previousHighBidderId == leaderId || previousHighBidderId == req.PlayerId)
                previousHighBidderId = null;
        }
        else if (!isDonation)
        {
            item.CurrentHighBidCents = Math.Max(item.CurrentHighBidCents, amountCents);
        }

        DateTime? newClosesAt = null;
        if (!closedByBuyNow)
        {
            var ext = AuctionBidRules.ComputeExtension(
                item.ClosesAt, item.OriginalClosesAt, item.MaxExtensionMin, now0);
            if (ext.HasValue)
            {
                item.ClosesAt   = ext.Value;
                newClosesAt     = ext.Value;
                item.Status     = AuctionItemStatus.Extended;
            }
        }

        await _db.SaveChangesAsync(ct);
        await tx.CommitAsync(ct);

        return new BidOutcome(
            item, bid, usesProxy, isDonation, leaderId,
            newClosesAt, closedByBuyNow, previousHighBidderId);
    }

    /// <summary>
    /// Outcome for a resent bid that already exists: nothing is written, and the
    /// flags that drive post-commit side effects are all off. Under proxy bidding
    /// the leader is re-resolved, since other bids may have landed since.
    /// </summary>
    private async Task<BidOutcome> ReplayOutcomeAsync(AuctionItem item, Bid prior, CancellationToken ct)
    {
        var isDonation = item.AuctionType is AuctionType.DonationSilent or AuctionType.DonationLive;
        var usesProxy  = AuctionBidRules.UsesProxyBidding(item.AuctionType);

        Guid? leaderId = null;
        if (usesProxy)
        {
            var rows = await _db.Bids
                .Where(b => b.AuctionItemId == item.Id)
                .Select(b => new { b.PlayerId, b.AmountCents, b.PlacedAt })
                .ToListAsync(ct);
            leaderId = AuctionBidRules.ResolveProxy(
                    rows.Select(r => new AuctionBidRules.ProxyBid(r.PlayerId, r.AmountCents, r.PlacedAt)).ToList(),
                    item.StartingBidCents, item.BidIncrementCents)
                .LeaderPlayerId;
        }

        return new BidOutcome(
            item, prior, usesProxy, isDonation, leaderId,
            NewClosesAt: null, ClosedByBuyNow: false, PreviousHighBidderId: null, Replayed: true);
    }

    public async Task<BidResponse> PledgeAsync(Guid itemId, PledgeRequest req, CancellationToken ct)
        => await PlaceBidAsync(itemId, new PlaceBidRequest
        {
            PlayerId        = req.PlayerId,
            AmountCents     = req.AmountCents,
            SessionToken    = req.SessionToken,
            ClientRequestId = req.ClientRequestId,
        }, ct);

    public async Task AwardItemAsync(Guid orgId, Guid itemId, AwardRequest req, CancellationToken ct)
    {
        // Another org's item reads as not found, so an id from a different
        // tournament reveals nothing about whether it exists.
        var item = await _db.AuctionItems
            .Include(i => i.Event)
            .FirstOrDefaultAsync(i => i.Id == itemId && i.Event.OrgId == orgId, ct)
            ?? throw new NotFoundException("AuctionItem", itemId);

        if (req.AmountCents <= 0)
            throw new ValidationException("Winning amount must be greater than zero.");

        var winnerInEvent = await _db.Players
            .AnyAsync(p => p.Id == req.PlayerId && p.EventId == item.EventId, ct);
        if (!winnerInEvent)
            throw new ValidationException("The winner must be a golfer registered for this event.");

        // Two staff can tap Award for the same lot; only the first may sell it.
        await _db.TakeTurnAsync(WriteTurn.AuctionLot(itemId), async () =>
        {
            var lot = await LockLotAsync(itemId, ct)
                ?? throw new NotFoundException("AuctionItem", itemId);
            if (lot.Status is AuctionItemStatus.Closed or AuctionItemStatus.Awarded)
                throw new ValidationException("Item is already closed.");

            lot.Status = AuctionItemStatus.Awarded;
            AddWinner(itemId, req.PlayerId, req.AmountCents);
            return await _db.SaveChangesAsync(ct);
        }, ct);

        await _realTime.SendItemClosedAsync(item.Event.EventCode, itemId, req.AmountCents, ct);

        // Awarded on stage, paid at the checkout desk — same as every other
        // competitive lot. See CloseItemInternalAsync for why closing no longer
        // charges.
        await NotifyWinnersAsync(
            item, item.AuctionType is AuctionType.DonationSilent or AuctionType.DonationLive, ct);
    }

    // ── CLOSE JOB (called by Hangfire every 10s) ───────────────────────────────

    public async Task ProcessExpiredItemsAsync(CancellationToken ct = default)
    {
        var expired = await _db.AuctionItems
            .Include(i => i.Event)
            .Where(i => (i.Status == AuctionItemStatus.Open || i.Status == AuctionItemStatus.Extended)
                     && i.ClosesAt != null
                     && i.ClosesAt <= DateTime.UtcNow)
            .ToListAsync(ct);

        // Checked again under the lock: a last-second bid may have extended it.
        foreach (var item in expired)
            await CloseItemInternalAsync(item, lot => IsOpen(lot) && lot.ClosesAt <= DateTime.UtcNow, ct);
    }

    // ── END AUCTION (organizer settlement) ────────────────────────────────────

    /// <summary>
    /// Shows what ending the auction right now would do, without doing it.
    /// </summary>
    public Task<AuctionEndSummary> PreviewEndAuctionAsync(
        Guid orgId, Guid eventId, CancellationToken ct = default) =>
        EndAuctionCoreAsync(orgId, eventId, commit: false, ct);

    /// <summary>
    /// Ends the auction: closes every silent and Fund-a-Need lot still taking
    /// bids, regardless of its timer, and ends the live session if one is
    /// running.
    /// </summary>
    /// <remarks>
    /// Live lots are deliberately left Open — see ParkedLiveLot. The rest close
    /// through the ordinary close path, so proxy ladders, ties, buy-now pricing
    /// and Fund-a-Need multi-winners all behave exactly as they do on the timer.
    ///
    /// Idempotent: with nothing left open this is a no-op returning zeroes, so a
    /// double tap at the end of a long night cannot do damage.
    /// </remarks>
    public Task<AuctionEndSummary> EndAuctionAsync(
        Guid orgId, Guid eventId, CancellationToken ct = default) =>
        EndAuctionCoreAsync(orgId, eventId, commit: true, ct);

    private async Task<AuctionEndSummary> EndAuctionCoreAsync(
        Guid orgId, Guid eventId, bool commit, CancellationToken ct)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);

        var open = await _db.AuctionItems
            .Include(i => i.Event)
            .Where(i => i.EventId == eventId
                     && (i.Status == AuctionItemStatus.Open || i.Status == AuctionItemStatus.Extended))
            .ToListAsync(ct);

        // A Live lot with a timer set is treated as timed, not as an on-stage
        // lot: the timer is what the bidders were watching.
        var parked = open
            .Where(i => i.AuctionType == AuctionType.Live && i.ClosesAt is null)
            .ToList();

        var closing = open.Except(parked).ToList();

        var lotsClosed         = 0;
        var lotsSold           = 0;
        var winnersCreated     = 0;
        var outstandingCents   = 0;
        var playersWinning     = new HashSet<Guid>();

        foreach (var item in closing)
        {
            // Null when someone else closed it first: theirs to report, not ours.
            var resolved = commit
                ? await CloseItemInternalAsync(item, IsOpen, ct)
                : await ResolveWinnersAsync(item, ct);
            if (resolved is null) continue;

            lotsClosed++;
            if (resolved.Count > 0) lotsSold++;
            winnersCreated += resolved.Count;

            // Pledges are owed at the desk like any win — nothing charges on close.
            outstandingCents += resolved.Sum(r => r.AmountCents);
            foreach (var (playerId, _) in resolved) playersWinning.Add(playerId);
        }

        var withoutCard = playersWinning.Count == 0
            ? 0
            : await _db.Players
                .Where(p => playersWinning.Contains(p.Id) && !p.HasPaymentMethod)
                .CountAsync(ct);

        var liveSessionRunning = await _db.AuctionSessions
            .AnyAsync(s => s.EventId == eventId && s.IsActive, ct);

        if (commit && liveSessionRunning)
            await EndSessionAsync(orgId, eventId, ct);

        if (commit)
        {
            _logger.LogInformation(
                "Auction ended for event {EventId}: {Closed} lots closed ({Sold} sold), "
                + "{Winners} winners owing {Cents}c, {Parked} live lots awaiting award",
                eventId, lotsClosed, lotsSold, winnersCreated, outstandingCents, parked.Count);
        }

        return new AuctionEndSummary
        {
            LotsClosed          = lotsClosed,
            LotsSold            = lotsSold,
            LotsUnsold          = lotsClosed - lotsSold,
            WinnersCreated      = winnersCreated,
            OutstandingCents    = outstandingCents,
            WinnersWithoutCard  = withoutCard,
            LiveSessionEnded    = liveSessionRunning,
            LiveLotsAwaitingAward = parked
                .OrderBy(i => i.Title)
                .Select(i => new ParkedLiveLot
                {
                    ItemId              = i.Id,
                    Title               = i.Title,
                    CurrentHighBidCents = i.CurrentHighBidCents,
                })
                .ToList(),
        };
    }

    /// <summary>
    /// Works out who wins a lot and at what price, WITHOUT writing anything.
    /// Returns one entry per winner — several for a Fund-a-Need, one or none for
    /// a competitive lot.
    ///
    /// Extracted so the End Auction preview can tell the organizer exactly what
    /// closing would produce, using the same code that then produces it. A
    /// preview computed by a parallel implementation would drift, and this is
    /// the number people settle money against.
    /// </summary>
    private async Task<List<(Guid PlayerId, int AmountCents)>> ResolveWinnersAsync(
        AuctionItem item, CancellationToken ct)
    {
        var winners = new List<(Guid, int)>();

        if (item.AuctionType is AuctionType.DonationSilent or AuctionType.DonationLive)
        {
            // Fund-a-Need: everyone who pledged wins, at their own amount.
            var bids = await _db.Bids
                .Where(b => b.AuctionItemId == item.Id)
                .Select(b => new { b.PlayerId, b.AmountCents })
                .ToListAsync(ct);

            winners.AddRange(bids.Select(b => (b.PlayerId, b.AmountCents)));
        }
        else if (AuctionBidRules.UsesProxyBidding(item.AuctionType))
        {
            // Proxy item: the highest max holds it, but it sells at the PUBLIC
            // price the ladder settled on — charging the winner's ceiling would
            // bill them well above the figure the board showed all evening.
            var rows = await _db.Bids
                .Where(b => b.AuctionItemId == item.Id)
                .Select(b => new { b.PlayerId, b.AmountCents, b.PlacedAt })
                .ToListAsync(ct);

            var state = AuctionBidRules.ResolveProxy(
                rows.Select(r => new AuctionBidRules.ProxyBid(r.PlayerId, r.AmountCents, r.PlacedAt)),
                item.StartingBidCents, item.BidIncrementCents);

            if (state.LeaderPlayerId is Guid winnerId)
            {
                // CurrentHighBidCents is kept in step with the ladder on every
                // bid; a buy-now sale overwrites it with the posted price, which
                // ResolveProxy has no way to know about, so prefer the column.
                winners.Add((
                    winnerId,
                    item.CurrentHighBidCents > 0 ? item.CurrentHighBidCents : state.PriceCents));
            }
        }
        else
        {
            // Highest single bid wins; an exact tie goes to whoever got there first.
            var topBid = await _db.Bids
                .Where(b => b.AuctionItemId == item.Id)
                .OrderByDescending(b => b.AmountCents)
                .ThenBy(b => b.PlacedAt)
                .Select(b => new { b.PlayerId, b.AmountCents })
                .FirstOrDefaultAsync(ct);

            if (topBid is not null)
                winners.Add((topBid.PlayerId, topBid.AmountCents));
        }

        return winners;
    }

    /// <summary>
    /// Closes one lot: works out who won, records them, and tells them.
    ///
    /// Deliberately charges nobody. The winner settles at the checkout desk when
    /// they collect the item, so nobody is billed for a lot they never picked
    /// up, a winner with no saved card can still pay, and a 3DS challenge
    /// happens with the cardholder standing there to answer it. Fund-a-Need
    /// pledges settle at the desk too (or in the app) — staff can charge the
    /// card on file there — they just have nothing to collect.
    ///
    /// The timer, End auction and an award can reach the same lot at the same
    /// moment, and each would bill a winner. So <paramref name="mayClose"/> is
    /// asked about the lot as it is once locked, and a lot somebody else has
    /// already closed is left alone: null comes back and nobody is told twice.
    /// </summary>
    private async Task<List<(Guid PlayerId, int AmountCents)>?> CloseItemInternalAsync(
        AuctionItem item, Func<AuctionItem, bool> mayClose, CancellationToken ct)
    {
        var isDonation = item.AuctionType is AuctionType.DonationSilent or AuctionType.DonationLive;

        var resolved = await _db.TakeTurnAsync(WriteTurn.AuctionLot(item.Id), async () =>
        {
            var lot = await LockLotAsync(item.Id, ct);
            if (lot is null || !mayClose(lot)) return null;

            var sold = await ResolveWinnersAsync(lot, ct);
            foreach (var (playerId, amountCents) in sold) AddWinner(lot.Id, playerId, amountCents);

            // A lot nobody bid on has no winner to charge and nothing to hand over.
            // Calling that "Closed" made it indistinguishable from a sold lot, so the
            // organizer had no way to see what failed to sell and could be re-offered.
            lot.Status = sold.Count > 0
                ? AuctionItemStatus.Closed
                : AuctionItemStatus.Unsold;

            await _db.SaveChangesAsync(ct);
            return sold;
        }, ct);
        if (resolved is null) return null;

        if (!string.IsNullOrEmpty(item.Event?.EventCode))
        {
            var winner = await _db.AuctionWinners
                .Where(w => w.AuctionItemId == item.Id)
                .OrderByDescending(w => w.AmountCents)
                .FirstOrDefaultAsync(ct);

            await _realTime.SendItemClosedAsync(
                item.Event.EventCode, item.Id, winner?.AmountCents ?? 0, ct);
        }

        // Everyone pays at checkout, so tell them — a winner what they won, a
        // pledger what they pledged.
        await NotifyWinnersAsync(item, isDonation, ct);
        return resolved;
    }

    private static bool IsOpen(AuctionItem i) =>
        i.Status is AuctionItemStatus.Open or AuctionItemStatus.Extended;

    /// <summary>
    /// Loads a lot and holds its row, as PlaceBidTransactionalAsync does, so a
    /// bid lands either before the sale or not at all. Call inside TakeTurnAsync.
    /// </summary>
    private Task<AuctionItem?> LockLotAsync(Guid itemId, CancellationToken ct) =>
        _db.Database.IsRelational()
            ? _db.AuctionItems
                .FromSqlRaw("SELECT * FROM auction_items WHERE id = {0} FOR UPDATE", itemId)
                .FirstOrDefaultAsync(ct)
            : _db.AuctionItems.FirstOrDefaultAsync(i => i.Id == itemId, ct);

    private void AddWinner(Guid itemId, Guid playerId, int amountCents) =>
        _db.AuctionWinners.Add(new AuctionWinner
        {
            Id            = Guid.NewGuid(),
            AuctionItemId = itemId,
            PlayerId      = playerId,
            AmountCents   = amountCents,
            ChargeStatus  = ChargeStatus.Pending,
            CreatedAt     = DateTime.UtcNow,
        });

    // ── SESSIONS ───────────────────────────────────────────────────────────────

    public async Task<AuctionSessionResponse> StartSessionAsync(
        Guid orgId, Guid eventId, CancellationToken ct)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);

        // End any previous active session
        var active = await _db.AuctionSessions
            .Where(s => s.EventId == eventId && s.IsActive)
            .ToListAsync(ct);
        foreach (var s in active) { s.IsActive = false; s.EndedAt = DateTime.UtcNow; }

        var session = new AuctionSession
        {
            Id        = Guid.NewGuid(),
            EventId   = eventId,
            IsActive  = true,
            StartedAt = DateTime.UtcNow,
        };
        _db.AuctionSessions.Add(session);

        // Buy-now ends on every live lot when the live auction starts (U6, user
        // decision 2026-12-12): from here the room sets the price, and the
        // auctioneer's called amount is not a bid the 75% rule could see.
        var liveLots = await _db.AuctionItems
            .Where(i => i.EventId == eventId && i.AuctionType == AuctionType.Live
                     && i.BuyNowPriceCents != null)
            .ToListAsync(ct);
        foreach (var lot in liveLots) lot.BuyNowPriceCents = null;

        await _db.SaveChangesAsync(ct);

        var evt = await _db.Events.FirstOrDefaultAsync(e => e.Id == eventId, ct);
        if (evt is not null)
            await _realTime.SendLiveAuctionStartedAsync(evt.EventCode, session.Id, ct);

        return MapSession(session);
    }

    /// <summary>
    /// Ends the running live auction session.
    /// </summary>
    /// <remarks>
    /// The organizer's "the auction is over" signal. Until this existed,
    /// IsActive only ever flipped as a side effect of STARTING the next session,
    /// so a finished auction stayed "in progress" on every attendee screen for
    /// the rest of the event. This is deliberately independent of event status:
    /// the round ending and the auction ending are two different moments.
    /// Idempotent — ending an already-ended auction is not an error.
    /// </remarks>
    public async Task<AuctionSessionResponse?> EndSessionAsync(
        Guid orgId, Guid eventId, CancellationToken ct)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);

        var active = await _db.AuctionSessions
            .Where(s => s.EventId == eventId && s.IsActive)
            .ToListAsync(ct);

        if (active.Count == 0) return null;

        var now = DateTime.UtcNow;
        foreach (var s in active)
        {
            s.IsActive       = false;
            s.EndedAt        = now;
            s.CurrentItemId  = null;
        }
        await _db.SaveChangesAsync(ct);

        _logger.LogInformation("Live auction session ended for event {EventId}", eventId);

        // Reuse the advance signal with no item so every attendee screen drops
        // out of "current item" mode rather than freezing on the last lot.
        var evt = await _db.Events.FirstOrDefaultAsync(e => e.Id == eventId, ct);
        if (evt is not null)
            await _realTime.SendLiveItemAdvancedAsync(evt.EventCode, null, ct);

        return MapSession(active[^1]);
    }

    public async Task<AuctionSessionResponse> AdvanceItemAsync(
        Guid orgId, Guid eventId, CancellationToken ct)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);

        var session = await _db.AuctionSessions
            .FirstOrDefaultAsync(s => s.EventId == eventId && s.IsActive, ct)
            ?? throw new NotFoundException("Active AuctionSession for event", eventId);

        // The next open live lot after the current one, in the order the list
        // shows them. Found by place in that list, not by a higher display
        // order: the form starts every lot at 0, so lots usually share one.
        var lots = await _db.AuctionItems
            .AsNoTracking()
            .Where(i => i.EventId == eventId
                     && (i.AuctionType == AuctionType.Live || i.AuctionType == AuctionType.DonationLive))
            .OrderBy(i => i.DisplayOrder).ThenBy(i => i.CreatedAt).ThenBy(i => i.Id)
            .ToListAsync(ct);
        var current  = lots.FindIndex(i => i.Id == session.CurrentItemId);   // -1: start at the top
        var nextItem = lots.Skip(current + 1).FirstOrDefault(IsOpen);

        session.CurrentItemId            = nextItem?.Id;
        session.CurrentCalledAmountCents = nextItem?.StartingBidCents ?? 0;
        session.CurrentBidderCount       = 0;
        await _db.SaveChangesAsync(ct);

        var evt = await _db.Events.FirstOrDefaultAsync(e => e.Id == eventId, ct);
        if (evt is not null)
            await _realTime.SendLiveItemAdvancedAsync(evt.EventCode, session.CurrentItemId, ct);

        return MapSession(session);
    }

    public async Task<AuctionSessionResponse> UpdateCalledAmountAsync(
        Guid orgId, Guid eventId, int amountCents, CancellationToken ct)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);

        var session = await _db.AuctionSessions
            .FirstOrDefaultAsync(s => s.EventId == eventId && s.IsActive, ct)
            ?? throw new NotFoundException("Active AuctionSession for event", eventId);

        session.CurrentCalledAmountCents = amountCents;
        await _db.SaveChangesAsync(ct);

        var evt = await _db.Events.FirstOrDefaultAsync(e => e.Id == eventId, ct);
        if (evt is not null)
            await _realTime.SendAuctionAmountUpdatedAsync(evt.EventCode, session.CurrentItemId, amountCents, ct);

        return MapSession(session);
    }

    public async Task<AuctionSessionResponse?> GetActiveSessionAsync(Guid eventId, CancellationToken ct)
    {
        var session = await _db.AuctionSessions
            .FirstOrDefaultAsync(s => s.EventId == eventId && s.IsActive, ct);
        return session is null ? null : MapSession(session);
    }

    // ── BID HISTORY ────────────────────────────────────────────────────────────

    public async Task<List<PlayerBidHistoryItem>> GetPlayerBidsAsync(
        Guid playerId, string? sessionToken, CancellationToken ct)
    {
        // Authorization: a golfer's history carries their PRIVATE Silent maxima —
        // the ceiling U4's proxy bidding is built on staying secret. Reading it
        // needs the same per-player token PlaceBidAsync requires to write to it.
        // A bad token answers exactly as a bad id does, so this cannot be used to
        // probe which player GUIDs are real.
        var player = await _db.Players.FirstOrDefaultAsync(p => p.Id == playerId, ct)
            ?? throw new NotFoundException("Player", playerId);

        if (!Common.PlayerSessionAuth.Matches(player.SessionToken, sessionToken))
            throw new NotFoundException("Player", playerId);

        var bids = await _db.Bids
            .Include(b => b.AuctionItem)
            .Where(b => b.PlayerId == playerId)
            .OrderByDescending(b => b.PlacedAt)
            .ToListAsync(ct);

        // Winning/Outbid on a proxy item can't be read off the golfer's own row.
        // Their amount is a private ceiling that normally sits ABOVE the public
        // price, so the naive "my amount >= current high" test calls every
        // trailing bidder a winner; and on a tied max both golfers sit exactly at
        // the price while only the earlier one holds the item. Resolve the ladder
        // once per open Silent item instead.
        var openProxyItems = bids
            .Select(b => b.AuctionItem)
            .Where(i => AuctionBidRules.UsesProxyBidding(i.AuctionType)
                     && i.Status is AuctionItemStatus.Open or AuctionItemStatus.Extended)
            .DistinctBy(i => i.Id)
            .ToList();

        var proxyLeaders = await ResolveProxyLeadersAsync(openProxyItems, ct);

        // Only a golfer's standing (highest) max can be the winning one — an
        // earlier, lower bid of their own is superseded, not still in the running.
        var myMaxByItem = bids
            .GroupBy(b => b.AuctionItemId)
            .ToDictionary(g => g.Key, g => g.Max(b => b.AmountCents));

        return bids.Select(b =>
        {
            var isOpen = b.AuctionItem.Status is AuctionItemStatus.Open or AuctionItemStatus.Extended;
            string status;
            if (isOpen)
            {
                status = AuctionBidRules.OpenItemBidStatus(
                    b.AuctionItem.AuctionType, b.AuctionItem.CurrentHighBidCents,
                    b.AmountCents, myMaxByItem[b.AuctionItemId],
                    proxyLeaders.GetValueOrDefault(b.AuctionItemId), playerId);
            }
            else if (AuctionBidRules.IsDonation(b.AuctionItem.AuctionType))
            {
                status = "Charged";
            }
            else
            {
                var didWin = _db.AuctionWinners
                    .Any(w => w.AuctionItemId == b.AuctionItemId && w.PlayerId == playerId);
                status = didWin ? "Won" : "Lost";
            }

            return new PlayerBidHistoryItem
            {
                AuctionItemId = b.AuctionItemId,
                ItemTitle     = b.AuctionItem.Title,
                AuctionType   = b.AuctionItem.AuctionType.ToString(),
                AmountCents   = b.AmountCents,
                Status        = status,
                PlacedAt      = b.PlacedAt,
            };
        }).ToList();
    }

    // ── RAISE HAND (soft paddle) ───────────────────────────────────────────────

    public async Task<int> RaiseHandAsync(Guid eventId, CancellationToken ct)
    {
        // A room raises its hands together; one at a time, or most go uncounted.
        var count = await _db.TakeTurnAsync(WriteTurn.RaisedHands(eventId), async () =>
        {
            var session = await _db.AuctionSessions
                .FirstOrDefaultAsync(s => s.EventId == eventId && s.IsActive, ct)
                ?? throw new NotFoundException("Active AuctionSession for event", eventId);

            session.CurrentBidderCount++;
            await _db.SaveChangesAsync(ct);
            return session.CurrentBidderCount;
        }, ct);

        var evt = await _db.Events.FirstOrDefaultAsync(e => e.Id == eventId, ct);
        if (evt is not null)
            await _realTime.SendBidderCountUpdatedAsync(evt.EventCode, count, ct);

        return count;
    }

    // ── FAILED CHARGE RESOLUTION ───────────────────────────────────────────────

    public async Task<List<FailedChargeResponse>> GetFailedChargesAsync(
        Guid orgId, Guid eventId, CancellationToken ct)
    {
        await VerifyEventOwnershipAsync(orgId, eventId, ct);

        var rows = await _db.AuctionWinners
            .Include(w => w.AuctionItem)
            .Include(w => w.Player)
            .Where(w => w.AuctionItem.EventId == eventId && w.ChargeStatus == ChargeStatus.Failed)
            .ToListAsync(ct);

        return rows.Select(w => new FailedChargeResponse
        {
            WinnerId              = w.Id,
            AuctionItemId         = w.AuctionItemId,
            ItemTitle             = w.AuctionItem.Title,
            PlayerName            = $"{w.Player.FirstName} {w.Player.LastName}",
            PlayerEmail           = w.Player.Email,
            AmountCents           = w.AmountCents,
            StripePaymentIntentId = w.StripePaymentIntentId ?? string.Empty,
            FailedAt              = w.CreatedAt,
        }).ToList();
    }

    public async Task RechargeWinnerAsync(Guid orgId, Guid winnerId, CancellationToken ct)
    {
        var winner = await _db.AuctionWinners
            .Include(w => w.AuctionItem).ThenInclude(i => i.Event)
            .FirstOrDefaultAsync(w => w.Id == winnerId, ct)
            ?? throw new NotFoundException("AuctionWinner", winnerId);

        await VerifyEventOwnershipAsync(orgId, winner.AuctionItem.EventId, ct);

        if (winner.ChargeStatus != ChargeStatus.Failed)
            throw new ValidationException("Only failed charges can be re-attempted.");

        winner.ChargeStatus = ChargeStatus.Pending;
        await _db.SaveChangesAsync(ct);

        try
        {
            await _payments.ChargeWinnerAsync(winnerId, ct);
        }
        catch
        {
            // Back on the failed list, or nobody would know to chase it. Saved
            // even if the organizer closed the page while the card was tried.
            winner.ChargeStatus = ChargeStatus.Failed;
            await _db.SaveChangesAsync(CancellationToken.None);
            throw;
        }
    }

    public async Task WaiveChargeAsync(Guid orgId, Guid winnerId, CancellationToken ct)
    {
        var winner = await _db.AuctionWinners
            .Include(w => w.AuctionItem)
            .FirstOrDefaultAsync(w => w.Id == winnerId, ct)
            ?? throw new NotFoundException("AuctionWinner", winnerId);

        await VerifyEventOwnershipAsync(orgId, winner.AuctionItem.EventId, ct);

        if (winner.ChargeStatus is ChargeStatus.Succeeded or ChargeStatus.Waived)
            throw new ValidationException("Charge is already resolved.");

        winner.ChargeStatus = ChargeStatus.Waived;
        await _db.SaveChangesAsync(ct);
    }

    // ── PRIVATE HELPERS ────────────────────────────────────────────────────────

    /// <summary>
    /// Tells phones in the event that the lot list changed so they refetch it.
    /// Best-effort, after the save (RealTimeService swallows a hub failure).
    /// </summary>
    private async Task BroadcastItemsChangedAsync(Guid eventId, Guid itemId, CancellationToken ct)
    {
        var code = await _db.Events
            .Where(e => e.Id == eventId)
            .Select(e => e.EventCode)
            .FirstOrDefaultAsync(ct);
        if (code is not null)
            await _realTime.SendAuctionItemsChangedAsync(code, itemId, ct);
    }

    private async Task VerifyEventOwnershipAsync(Guid orgId, Guid eventId, CancellationToken ct)
    {
        var exists = await _db.Events.AnyAsync(e => e.Id == eventId && e.OrgId == orgId, ct);
        if (!exists) throw new NotFoundException("Event", eventId);
    }

    private async Task<Domain.Entities.AuctionItem> GetItemOrThrowAsync(
        Guid itemId, Guid eventId, CancellationToken ct)
    {
        var item = await _db.AuctionItems
            .FirstOrDefaultAsync(i => i.Id == itemId && i.EventId == eventId, ct);
        if (item is null) throw new NotFoundException("AuctionItem", itemId);
        return item;
    }

    /// <summary>
    /// Pledges on a Fund-a-Need STACK rather than outbid, so PlaceBidAsync only
    /// writes CurrentHighBidCents for competitive items and the column
    /// stays 0 on a donation item forever. The running total is the sum of the
    /// item's bids — the same reasoning already written out in
    /// EventService.GetAuctionRevenueAsync, and the same query shape.
    /// One query for the whole page: MapItem runs per item, so a lookup inside
    /// the map would be an N+1.
    /// </summary>
    private async Task<Dictionary<Guid, int>> GetDonationTotalsAsync(
        IReadOnlyCollection<Domain.Entities.AuctionItem> items, CancellationToken ct)
    {
        var donationIds = items
            .Where(i => i.AuctionType is AuctionType.DonationSilent or AuctionType.DonationLive)
            .Select(i => i.Id)
            .ToHashSet();

        if (donationIds.Count == 0) return new Dictionary<Guid, int>();

        var pledges = await _db.Bids
            .AsNoTracking()
            .Where(b => donationIds.Contains(b.AuctionItemId))
            .Select(b => new { b.AuctionItemId, b.AmountCents })
            .ToListAsync(ct);

        return pledges
            .GroupBy(b => b.AuctionItemId)
            .ToDictionary(g => g.Key, g => g.Sum(b => b.AmountCents));
    }

    /// <summary>
    /// Maps each proxy item to the golfer currently holding it. One query for the
    /// whole set — the caller has a list of items, so a lookup per item would be
    /// an N+1 (same reasoning as GetDonationTotalsAsync).
    /// </summary>
    private async Task<Dictionary<Guid, Guid?>> ResolveProxyLeadersAsync(
        IReadOnlyCollection<Domain.Entities.AuctionItem> items, CancellationToken ct)
    {
        var leaders = new Dictionary<Guid, Guid?>();
        if (items.Count == 0) return leaders;

        var itemIds = items.Select(i => i.Id).ToHashSet();
        var rows = await _db.Bids
            .AsNoTracking()
            .Where(b => itemIds.Contains(b.AuctionItemId))
            .Select(b => new { b.AuctionItemId, b.PlayerId, b.AmountCents, b.PlacedAt })
            .ToListAsync(ct);

        var byItem = rows.ToLookup(r => r.AuctionItemId);
        foreach (var item in items)
        {
            leaders[item.Id] = AuctionBidRules.ResolveProxy(
                byItem[item.Id].Select(r =>
                    new AuctionBidRules.ProxyBid(r.PlayerId, r.AmountCents, r.PlacedAt)),
                item.StartingBidCents, item.BidIncrementCents).LeaderPlayerId;
        }
        return leaders;
    }

    /// <summary>The photo URL → thumbnail URL map; empty for a missing or unreadable value.</summary>
    private static Dictionary<string, string> ReadThumbnails(string? json)
    {
        if (string.IsNullOrEmpty(json)) return new();
        try { return JsonSerializer.Deserialize<Dictionary<string, string>>(json) ?? new(); }
        catch (JsonException) { return new(); }
    }

    private static AuctionItemResponse MapItem(
        Domain.Entities.AuctionItem i,
        IReadOnlyDictionary<Guid, int>? donationTotals = null)
    {
        var photos = string.IsNullOrEmpty(i.PhotoUrlsJson)
            ? new List<string>()
            : JsonSerializer.Deserialize<List<string>>(i.PhotoUrlsJson) ?? new();
        var thumbs = ReadThumbnails(i.PhotoThumbnailsJson);

        List<int>? denominations = null;
        if (!string.IsNullOrEmpty(i.DonationDenominationsJson))
            denominations = JsonSerializer.Deserialize<List<int>>(i.DonationDenominationsJson);

        return new AuctionItemResponse
        {
            Id                    = i.Id,
            EventId               = i.EventId,
            Title                 = i.Title,
            Description           = i.Description,
            PhotoUrls             = photos,
            PhotoThumbnailUrls    = photos.Select(p => thumbs.GetValueOrDefault(p)).ToList(),
            AuctionType           = i.AuctionType.ToString(),
            Status                = i.Status.ToString(),
            StartingBidCents      = i.StartingBidCents,
            BidIncrementCents     = i.BidIncrementCents,
            // A Fund-a-Need item never has one (U6c), even if an old row still does.
            BuyNowPriceCents      = AuctionBidRules.IsDonation(i.AuctionType) ? null : i.BuyNowPriceCents,
            CurrentHighBidCents   = i.CurrentHighBidCents,
            ClosesAt              = i.ClosesAt,
            MaxExtensionMin       = i.MaxExtensionMin,
            DisplayOrder          = i.DisplayOrder,
            DonationDenominations = denominations,
            MinimumBidCents       = i.MinimumBidCents,
            FairMarketValueCents  = i.FairMarketValueCents,
            GoalCents             = i.GoalCents,
            TotalRaisedCents      = i.AuctionType is AuctionType.DonationSilent
                                                  or AuctionType.DonationLive
                ? (donationTotals is not null
                   && donationTotals.TryGetValue(i.Id, out var pledged) ? pledged : 0)
                : i.CurrentHighBidCents,
        };
    }

    private static AuctionSessionResponse MapSession(AuctionSession s) => new()
    {
        Id                       = s.Id,
        EventId                  = s.EventId,
        IsActive                 = s.IsActive,
        CurrentItemId            = s.CurrentItemId,
        CurrentCalledAmountCents = s.CurrentCalledAmountCents,
        CurrentBidderCount       = s.CurrentBidderCount,
        StartedAt                = s.StartedAt,
        EndedAt                  = s.EndedAt,
    };

    private async Task SendOutbidNotificationAsync(
        Guid playerId, string itemTitle, int newBidCents, CancellationToken ct)
    {
        try
        {
            // Runs after the request has ended (Task.Run from PlaceAsync): use a
            // scope of its own, never the request's pooled DbContext.
            using var scope = _scopes?.CreateScope();
            var db    = scope?.ServiceProvider.GetRequiredService<ApplicationDbContext>() ?? _db;
            var email = scope?.ServiceProvider.GetRequiredService<EmailService>() ?? _email;

            var player = await db.Players.FirstOrDefaultAsync(p => p.Id == playerId, ct);
            if (player is null) return;

            if (!string.IsNullOrEmpty(player.ExpoPushToken))
            {
                await _push.SendAsync(
                    new[] { player.ExpoPushToken },
                    "You've been outbid!",
                    $"Someone bid ${newBidCents / 100.0:F2} on \"{itemTitle}\". Bid again to stay in the lead.",
                    new Dictionary<string, string> { ["type"] = "outbid", ["itemTitle"] = itemTitle },
                    ct);
            }

            var amountFormatted = $"${newBidCents / 100.0:F2}";
            var html = $"""
                <p>Hi {player.FirstName},</p>
                <p>You've been outbid on <strong>{itemTitle}</strong>. The new high bid is <strong>{amountFormatted}</strong>.</p>
                <p>Log back into the app to place a new bid and stay in the lead!</p>
                """;
            await email.SendTransactionalAsync(
                player.Email,
                $"{player.FirstName} {player.LastName}",
                $"You've been outbid on \"{itemTitle}\"",
                html,
                ct);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Outbid notification failed for player {PlayerId}", playerId);
        }
    }

    /// <summary>
    /// Tells everyone who won a lot that they won it, and to settle up at
    /// checkout. Fire-and-forget alongside the close, like the outbid notice —
    /// a dead push token must never hold up closing an auction.
    ///
    /// Before this existed the winner's only notice was the Stripe receipt after
    /// the automatic charge, so a winner whose charge failed (or who had no card)
    /// heard nothing at all.
    /// </summary>
    private async Task NotifyWinnersAsync(AuctionItem item, bool isPledge, CancellationToken ct)
    {
        List<AuctionWinner> winners;
        try
        {
            winners = await _db.AuctionWinners
                .Include(w => w.Player)
                .Where(w => w.AuctionItemId == item.Id && w.CheckedOutAt == null)
                .ToListAsync(ct);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Could not load winners to notify for item {ItemId}", item.Id);
            return;
        }

        foreach (var winner in winners)
        {
            var player = winner.Player;
            if (player is null) continue;

            var amount = $"${winner.AmountCents / 100.0:F2}";

            // A pledger gave money and has nothing to pick up — "you won, collect
            // your item" would be wrong for them.
            var pushTitle = isPledge ? "Thank you for your pledge!" : "You won!";
            var pushBody  = isPledge
                ? $"Your {amount} pledge to \"{item.Title}\" is ready to pay at checkout or in the app."
                : $"You won \"{item.Title}\" for {amount}. Visit checkout to collect and pay.";
            var subject   = isPledge ? $"Your pledge to \"{item.Title}\"" : $"You won \"{item.Title}\"!";
            var bodyHtml  = isPledge
                ? $"""
                    <p>Thank you for pledging <strong>{amount}</strong> to <strong>{item.Title}</strong>.</p>
                    <p>Settle your pledge at the auction checkout desk, or confirm your payment method
                    and pay in the app.</p>
                    """
                : $"""
                    <p>Congratulations — you won <strong>{item.Title}</strong> for <strong>{amount}</strong>.</p>
                    <p>Stop by the auction checkout desk to collect your item and settle up. You can also
                    confirm your payment method in the app before you get there.</p>
                    """;

            try
            {
                if (!string.IsNullOrEmpty(player.ExpoPushToken))
                {
                    await _push.SendAsync(
                        new[] { player.ExpoPushToken },
                        pushTitle,
                        pushBody,
                        new Dictionary<string, string>
                        {
                            ["type"]      = isPledge ? "auctionPledge" : "auctionWon",
                            ["itemTitle"] = item.Title,
                        },
                        ct);
                }

                var html = $"<p>Hi {player.FirstName},</p>{bodyHtml}";
                await _email.SendTransactionalAsync(
                    player.Email,
                    $"{player.FirstName} {player.LastName}",
                    subject,
                    html,
                    ct);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(
                    ex, "Win notification failed for winner {WinnerId}", winner.Id);
            }
        }
    }
}
