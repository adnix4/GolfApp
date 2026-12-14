using Xunit;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Configuration;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Auction;
using GolfFundraiserPro.Api.Features.Emails;
using GolfFundraiserPro.Api.Features.Notifications;
using GolfFundraiserPro.Api.Features.Payments;
using WebAPI.Tests.Helpers;

namespace WebAPI.Tests;

/// <summary>
/// Unit/integration tests for AuctionService.UpdateItemAsync's auction-type rule:
/// the type may change only while the item is still Open with no bids. Uses an
/// in-memory DB.
/// </summary>
public class AuctionItemUpdateTests
{
    private static (AuctionService svc, ApplicationDbContext db) Build(NullRealTimeService? realTime = null)
    {
        var db = InMemoryDbFactory.Create();
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["JWT_SECRET"] = "test-secret" })
            .Build();
        var payments = new PaymentsService(db, config, NullLogger<PaymentsService>.Instance);
        var email    = new EmailService(db, config, NullLogger<EmailService>.Instance);
        var push     = new PushNotificationService(new NullHttpClientFactory(), NullLogger<PushNotificationService>.Instance);
        var svc      = new AuctionService(db, realTime ?? new NullRealTimeService(), payments, email, push,
                                          new FakeFileStorage(), NullLogger<AuctionService>.Instance);
        return (svc, db);
    }

    private static (Guid orgId, Guid eventId) SeedEvent(ApplicationDbContext db)
    {
        var orgId   = Guid.NewGuid();
        var eventId = Guid.NewGuid();
        db.Organizations.Add(new Organization { Id = orgId, Name = "Org", Slug = "org" });
        db.Events.Add(new Event
        {
            Id = eventId, OrgId = orgId, Name = "Gala", EventCode = "AUCTUPD",
            Format = EventFormat.Scramble, StartType = EventStartType.Shotgun,
            Holes = 18, Status = EventStatus.Active, ConfigJson = "{}",
        });
        return (orgId, eventId);
    }

    private static AuctionItem AddItem(ApplicationDbContext db, Guid eventId,
        AuctionType type = AuctionType.Silent, AuctionItemStatus status = AuctionItemStatus.Open)
    {
        var item = new AuctionItem
        {
            Id = Guid.NewGuid(), EventId = eventId, Title = "Test Item", Description = "",
            PhotoUrlsJson = "[]", AuctionType = type, Status = status,
            StartingBidCents = 1000, BidIncrementCents = 500, CurrentHighBidCents = 0,
            MaxExtensionMin = 10, FairMarketValueCents = 1000, CreatedAt = DateTime.UtcNow,
        };
        db.AuctionItems.Add(item);
        return item;
    }

    [Fact]
    public async Task Changes_type_when_open_with_no_bids()
    {
        var (svc, db) = Build();
        var (orgId, eventId) = SeedEvent(db);
        var item = AddItem(db, eventId, AuctionType.Silent);
        await db.SaveChangesAsync();

        var result = await svc.UpdateItemAsync(orgId, eventId, item.Id,
            new UpdateAuctionItemRequest { AuctionType = "Live" }, CancellationToken.None);

        Assert.Equal("Live", result.AuctionType);
        var stored = await db.AuctionItems.FindAsync(item.Id);
        Assert.Equal(AuctionType.Live, stored!.AuctionType);
    }

    [Fact]
    public async Task Rejects_type_change_when_item_has_bids()
    {
        var (svc, db) = Build();
        var (orgId, eventId) = SeedEvent(db);
        var item = AddItem(db, eventId, AuctionType.Silent);
        item.CurrentHighBidCents = 5000;
        db.Bids.Add(new Bid
        {
            Id = Guid.NewGuid(), AuctionItemId = item.Id, PlayerId = Guid.NewGuid(),
            AmountCents = 5000, PlacedAt = DateTime.UtcNow,
        });
        await db.SaveChangesAsync();

        var ex = await Assert.ThrowsAsync<ValidationException>(() =>
            svc.UpdateItemAsync(orgId, eventId, item.Id,
                new UpdateAuctionItemRequest { AuctionType = "Live" }, CancellationToken.None));
        Assert.Contains("already has bids", ex.Message);

        var stored = await db.AuctionItems.FindAsync(item.Id);
        Assert.Equal(AuctionType.Silent, stored!.AuctionType); // unchanged
    }

    [Fact]
    public async Task Rejects_type_change_when_item_closed()
    {
        var (svc, db) = Build();
        var (orgId, eventId) = SeedEvent(db);
        var item = AddItem(db, eventId, AuctionType.Silent, AuctionItemStatus.Closed);
        await db.SaveChangesAsync();

        var ex = await Assert.ThrowsAsync<ValidationException>(() =>
            svc.UpdateItemAsync(orgId, eventId, item.Id,
                new UpdateAuctionItemRequest { AuctionType = "Live" }, CancellationToken.None));
        Assert.Contains("closed or awarded", ex.Message);
    }

    [Fact]
    public async Task Allows_other_edits_on_a_bid_on_item_when_type_is_unchanged()
    {
        var (svc, db) = Build();
        var (orgId, eventId) = SeedEvent(db);
        var item = AddItem(db, eventId, AuctionType.Silent);
        item.CurrentHighBidCents = 5000;
        db.Bids.Add(new Bid
        {
            Id = Guid.NewGuid(), AuctionItemId = item.Id, PlayerId = Guid.NewGuid(),
            AmountCents = 5000, PlacedAt = DateTime.UtcNow,
        });
        await db.SaveChangesAsync();

        // Resends the same type (as the admin form always does) plus a title edit.
        var result = await svc.UpdateItemAsync(orgId, eventId, item.Id,
            new UpdateAuctionItemRequest { Title = "Renamed", AuctionType = "Silent" },
            CancellationToken.None);

        Assert.Equal("Renamed", result.Title);
        Assert.Equal("Silent", result.AuctionType);
    }

    // ── Fund-a-Need takes no buy-now price (U6c, 2026-12-11) ─────────────────

    [Theory]
    [InlineData("DonationSilent")]
    [InlineData("DonationLive")]
    public async Task Create_rejects_a_buy_now_price_on_fund_a_need(string type)
    {
        var (svc, db) = Build();
        var (orgId, eventId) = SeedEvent(db);
        await db.SaveChangesAsync();

        var ex = await Assert.ThrowsAsync<ValidationException>(() =>
            svc.CreateItemAsync(orgId, eventId, new CreateAuctionItemRequest
            {
                Title = "Fund a Need", AuctionType = type, StartingBidCents = 0,
                BidIncrementCents = 100, BuyNowPriceCents = 50000,
            }, CancellationToken.None));
        Assert.Contains("can't have a buy-now price", ex.Message);
        Assert.Empty(db.AuctionItems);
    }

    [Fact]
    public async Task Create_keeps_a_buy_now_price_on_a_silent_lot()
    {
        var (svc, db) = Build();
        var (orgId, eventId) = SeedEvent(db);
        await db.SaveChangesAsync();

        var result = await svc.CreateItemAsync(orgId, eventId, new CreateAuctionItemRequest
        {
            Title = "Golf Trip", AuctionType = "Silent", StartingBidCents = 10000,
            BidIncrementCents = 500, BuyNowPriceCents = 50000,
        }, CancellationToken.None);
        Assert.Equal(50000, result.BuyNowPriceCents);
    }

    [Fact]
    public async Task Update_rejects_a_buy_now_price_on_fund_a_need()
    {
        var (svc, db) = Build();
        var (orgId, eventId) = SeedEvent(db);
        var item = AddItem(db, eventId, AuctionType.DonationSilent);
        await db.SaveChangesAsync();

        await Assert.ThrowsAsync<ValidationException>(() =>
            svc.UpdateItemAsync(orgId, eventId, item.Id,
                new UpdateAuctionItemRequest { BuyNowPriceCents = 50000 }, CancellationToken.None));
        Assert.Null((await db.AuctionItems.FindAsync(item.Id))!.BuyNowPriceCents);
    }

    [Fact]
    public async Task A_buy_now_price_left_on_fund_a_need_is_hidden_and_cleared_on_edit()
    {
        var (svc, db) = Build();
        var (orgId, eventId) = SeedEvent(db);
        var item = AddItem(db, eventId, AuctionType.DonationLive);
        item.BuyNowPriceCents = 50000; // saved before the rule
        await db.SaveChangesAsync();

        var result = await svc.UpdateItemAsync(orgId, eventId, item.Id,
            new UpdateAuctionItemRequest { Title = "Fund the Course Fund" }, CancellationToken.None);

        Assert.Null(result.BuyNowPriceCents);
        Assert.Null((await db.AuctionItems.FindAsync(item.Id))!.BuyNowPriceCents);
    }

    [Fact]
    public async Task Switching_a_lot_to_fund_a_need_drops_its_buy_now_price()
    {
        var (svc, db) = Build();
        var (orgId, eventId) = SeedEvent(db);
        var item = AddItem(db, eventId, AuctionType.Silent);
        item.BuyNowPriceCents = 50000;
        await db.SaveChangesAsync();

        var result = await svc.UpdateItemAsync(orgId, eventId, item.Id,
            new UpdateAuctionItemRequest { AuctionType = "DonationSilent" }, CancellationToken.None);

        Assert.Equal("DonationSilent", result.AuctionType);
        Assert.Null(result.BuyNowPriceCents);
    }

    // ── Buy-now withdrawn at 75% (U6, 2026-12-11) ────────────────────────────

    private static void AddBid(ApplicationDbContext db, Guid itemId, int amountCents)
        => db.Bids.Add(new Bid
        {
            Id = Guid.NewGuid(), AuctionItemId = itemId, PlayerId = Guid.NewGuid(),
            AmountCents = amountCents, PlacedAt = DateTime.UtcNow,
        });

    [Fact]
    public async Task Refuses_a_buy_now_price_the_bidding_has_passed_75_percent_of()
    {
        var (svc, db) = Build();
        var (orgId, eventId) = SeedEvent(db);
        var item = AddItem(db, eventId, AuctionType.Silent);
        AddBid(db, item.Id, 7500);   // a private maximum at 75% of $100
        await db.SaveChangesAsync();

        var ex = await Assert.ThrowsAsync<ValidationException>(() =>
            svc.UpdateItemAsync(orgId, eventId, item.Id,
                new UpdateAuctionItemRequest { BuyNowPriceCents = 10000 }, CancellationToken.None));
        Assert.Contains("75%", ex.Message);
        Assert.Null((await db.AuctionItems.FindAsync(item.Id))!.BuyNowPriceCents);
    }

    [Fact]
    public async Task Allows_a_buy_now_price_still_above_the_bidding()
    {
        var (svc, db) = Build();
        var (orgId, eventId) = SeedEvent(db);
        var item = AddItem(db, eventId, AuctionType.Live);
        AddBid(db, item.Id, 7499);
        await db.SaveChangesAsync();

        var result = await svc.UpdateItemAsync(orgId, eventId, item.Id,
            new UpdateAuctionItemRequest { BuyNowPriceCents = 10000 }, CancellationToken.None);
        Assert.Equal(10000, result.BuyNowPriceCents);
    }

    // ── Buy-now ends on live lots when the live auction starts (U6, 2026-12-12) ──

    [Fact]
    public async Task Starting_the_live_auction_withdraws_buy_now_on_live_lots_only()
    {
        var (svc, db) = Build();
        var (orgId, eventId) = SeedEvent(db);
        var live   = AddItem(db, eventId, AuctionType.Live);
        var silent = AddItem(db, eventId, AuctionType.Silent);
        live.BuyNowPriceCents   = 50000;
        silent.BuyNowPriceCents = 50000;
        await db.SaveChangesAsync();

        await svc.StartSessionAsync(orgId, eventId, CancellationToken.None);

        Assert.Null((await db.AuctionItems.FindAsync(live.Id))!.BuyNowPriceCents);
        Assert.Equal(50000, (await db.AuctionItems.FindAsync(silent.Id))!.BuyNowPriceCents);
    }

    [Fact]
    public async Task A_live_lot_cannot_get_a_buy_now_back_while_the_live_auction_runs()
    {
        var (svc, db) = Build();
        var (orgId, eventId) = SeedEvent(db);
        var live = AddItem(db, eventId, AuctionType.Live);
        await db.SaveChangesAsync();
        await svc.StartSessionAsync(orgId, eventId, CancellationToken.None);

        var ex = await Assert.ThrowsAsync<ValidationException>(() =>
            svc.UpdateItemAsync(orgId, eventId, live.Id,
                new UpdateAuctionItemRequest { BuyNowPriceCents = 50000 }, CancellationToken.None));
        Assert.Contains("live auction has started", ex.Message);

        await Assert.ThrowsAsync<ValidationException>(() =>
            svc.CreateItemAsync(orgId, eventId, new CreateAuctionItemRequest
            {
                Title = "Late Lot", AuctionType = "Live", StartingBidCents = 10000,
                BidIncrementCents = 500, BuyNowPriceCents = 50000,
            }, CancellationToken.None));
    }

    [Fact]
    public async Task A_silent_lot_keeps_its_buy_now_rules_during_the_live_auction()
    {
        var (svc, db) = Build();
        var (orgId, eventId) = SeedEvent(db);
        var silent = AddItem(db, eventId, AuctionType.Silent);
        await db.SaveChangesAsync();
        await svc.StartSessionAsync(orgId, eventId, CancellationToken.None);

        var result = await svc.UpdateItemAsync(orgId, eventId, silent.Id,
            new UpdateAuctionItemRequest { BuyNowPriceCents = 50000 }, CancellationToken.None);
        Assert.Equal(50000, result.BuyNowPriceCents);
    }

    /// <summary>Records AuctionItemsChanged broadcasts.</summary>
    private sealed class ItemsChangedSpy : NullRealTimeService
    {
        public List<(string Code, Guid ItemId)> Sent { get; } = new();
        public override Task SendAuctionItemsChangedAsync(
            string eventCode, Guid itemId, CancellationToken ct = default)
        {
            Sent.Add((eventCode, itemId));
            return Task.CompletedTask;
        }
    }

    // Phones only refetched the lot list on a bid or a pull-to-refresh, so an
    // organizer's edit (a new buy-now price, a new close time) never reached an
    // open bid sheet.
    [Fact]
    public async Task Edit_and_remove_tell_phones_the_lot_list_changed()
    {
        var spy = new ItemsChangedSpy();
        var (svc, db) = Build(spy);
        var (orgId, eventId) = SeedEvent(db);
        var item = AddItem(db, eventId);
        await db.SaveChangesAsync();

        await svc.UpdateItemAsync(orgId, eventId, item.Id,
            new UpdateAuctionItemRequest { BuyNowPriceCents = 40000 }, CancellationToken.None);
        await svc.DeleteItemAsync(orgId, eventId, item.Id, CancellationToken.None);

        Assert.Equal(new[] { ("AUCTUPD", item.Id), ("AUCTUPD", item.Id) }, spy.Sent);
    }

    [Fact]
    public async Task A_refused_edit_broadcasts_nothing()
    {
        var spy = new ItemsChangedSpy();
        var (svc, db) = Build(spy);
        var (orgId, eventId) = SeedEvent(db);
        var item = AddItem(db, eventId, AuctionType.DonationSilent);
        await db.SaveChangesAsync();

        await Assert.ThrowsAsync<ValidationException>(() =>
            svc.UpdateItemAsync(orgId, eventId, item.Id,
                new UpdateAuctionItemRequest { BuyNowPriceCents = 40000 }, CancellationToken.None));
        Assert.Empty(spy.Sent);
    }
}
