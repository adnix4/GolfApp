using Xunit;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Configuration;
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
/// The public lot list personalized with the caller's own standing (U7i).
///
/// The phone used to fetch the golfer's whole bid history after every auction
/// refresh just to colour its cards; the list now carries <c>Mine</c> itself.
/// What these pin: the standing matches what the history says, the private
/// Silent maximum only ever goes back to the golfer who set it, and an anonymous
/// or badly-authenticated caller gets exactly the old anonymous list.
/// </summary>
public class AuctionItemStandingTests
{
    private sealed class Ctx
    {
        public AuctionService Svc = null!;
        public ApplicationDbContext Db = null!;
        public Guid EventId;
    }

    private static Ctx Build()
    {
        var db = InMemoryDbFactory.Create();
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["JWT_SECRET"] = "test-secret" })
            .Build();
        var svc = new AuctionService(db, new NullRealTimeService(),
            new PaymentsService(db, config, NullLogger<PaymentsService>.Instance),
            new EmailService(db, config, NullLogger<EmailService>.Instance),
            new PushNotificationService(new NullHttpClientFactory(), NullLogger<PushNotificationService>.Instance),
            new FakeFileStorage(), NullLogger<AuctionService>.Instance);

        var orgId = Guid.NewGuid();
        var eventId = Guid.NewGuid();
        db.Organizations.Add(new Organization { Id = orgId, Name = "Org", Slug = "org" });
        db.Events.Add(new Event
        {
            Id = eventId, OrgId = orgId, Name = "Gala", EventCode = "STANDNG1",
            Format = EventFormat.Scramble, StartType = EventStartType.Shotgun,
            Holes = 18, Status = EventStatus.Active, ConfigJson = "{}",
        });
        db.SaveChanges();
        return new Ctx { Svc = svc, Db = db, EventId = eventId };
    }

    private static Player AddPlayer(Ctx c, string token, Guid? eventId = null)
    {
        var p = new Player
        {
            Id = Guid.NewGuid(), EventId = eventId ?? c.EventId,
            FirstName = "Dana", LastName = "Bidder", Email = $"{Guid.NewGuid()}@t.com",
            CheckInStatus = CheckInStatus.CheckedIn, RegistrationType = RegistrationType.FullTeam,
            SessionToken = token,
        };
        c.Db.Players.Add(p);
        return p;
    }

    private static AuctionItem AddItem(Ctx c, AuctionType type, int currentHighCents, string title = "Lot")
    {
        var item = new AuctionItem
        {
            Id = Guid.NewGuid(), EventId = c.EventId, Title = title, Description = "",
            PhotoUrlsJson = "[]", AuctionType = type, Status = AuctionItemStatus.Open,
            StartingBidCents = 1000, BidIncrementCents = 500, CurrentHighBidCents = currentHighCents,
            MaxExtensionMin = 10, FairMarketValueCents = 1000, CreatedAt = DateTime.UtcNow,
        };
        c.Db.AuctionItems.Add(item);
        return item;
    }

    private static void AddBid(Ctx c, AuctionItem item, Player p, int cents, int minutesAgo)
        => c.Db.Bids.Add(new Bid
        {
            Id = Guid.NewGuid(), AuctionItemId = item.Id, PlayerId = p.Id,
            AmountCents = cents, PlacedAt = DateTime.UtcNow.AddMinutes(-minutesAgo),
        });

    /// <summary>
    /// A Silent lot where Ann leads on a $65 max over Bob's $40 (public price $45),
    /// and a lot Ann never touched.
    /// </summary>
    private static async Task<(Ctx c, Player ann, Player bob, AuctionItem silent, AuctionItem untouched)> SeedSilentAsync()
    {
        var c = Build();
        var ann = AddPlayer(c, "tok-ann");
        var bob = AddPlayer(c, "tok-bob");
        var silent = AddItem(c, AuctionType.Silent, 4500, "Signed Flag");
        var untouched = AddItem(c, AuctionType.Silent, 0, "Golf Lesson");
        AddBid(c, silent, bob, 4000, minutesAgo: 10);
        AddBid(c, silent, ann, 3000, minutesAgo: 9);   // Ann's earlier, superseded max
        AddBid(c, silent, ann, 6500, minutesAgo: 5);
        await c.Db.SaveChangesAsync();
        return (c, ann, bob, silent, untouched);
    }

    [Fact]
    public async Task Anonymous_callers_get_no_standing()
    {
        var (c, _, _, _, _) = await SeedSilentAsync();

        var items = await c.Svc.GetPublicItemsAsync(c.EventId);

        Assert.Equal(2, items.Count);
        Assert.All(items, i => Assert.Null(i.Mine));
    }

    [Fact]
    public async Task The_leader_sees_their_own_private_max_and_Winning()
    {
        var (c, ann, _, silent, untouched) = await SeedSilentAsync();

        var items = await c.Svc.GetPublicItemsAsync(c.EventId, ann.Id, "tok-ann");

        var lot = items.Single(i => i.Id == silent.Id);
        Assert.NotNull(lot.Mine);
        Assert.Equal(6500, lot.Mine!.AmountCents);        // the ceiling, not the $45 price
        Assert.Equal("Winning", lot.Mine.Status);
        Assert.Null(items.Single(i => i.Id == untouched.Id).Mine);
    }

    [Fact]
    public async Task A_trailing_proxy_bidder_reads_Outbid_even_though_their_max_tops_nothing_public()
    {
        var (c, _, bob, silent, _) = await SeedSilentAsync();

        var items = await c.Svc.GetPublicItemsAsync(c.EventId, bob.Id, "tok-bob");

        var mine = items.Single(i => i.Id == silent.Id).Mine;
        Assert.Equal(4000, mine!.AmountCents);
        Assert.Equal("Outbid", mine.Status);
    }

    [Fact]
    public async Task A_wrong_or_missing_token_gets_the_anonymous_list_and_no_maxima()
    {
        var (c, ann, _, _, _) = await SeedSilentAsync();

        foreach (var token in new[] { "tok-wrong", "tok-bob", "", null })
        {
            var items = await c.Svc.GetPublicItemsAsync(c.EventId, ann.Id, token);
            Assert.All(items, i => Assert.Null(i.Mine));
        }
        // A token with no player id is not an identity either.
        Assert.All(await c.Svc.GetPublicItemsAsync(c.EventId, null, "tok-ann"), i => Assert.Null(i.Mine));
    }

    [Fact]
    public async Task A_golfer_from_another_event_gets_no_standing_here()
    {
        var (c, _, _, silent, _) = await SeedSilentAsync();
        var otherEvent = Guid.NewGuid();
        c.Db.Events.Add(new Event
        {
            Id = otherEvent, OrgId = c.Db.Organizations.Single().Id, Name = "Other", EventCode = "OTHER001",
            Format = EventFormat.Scramble, StartType = EventStartType.Shotgun,
            Holes = 18, Status = EventStatus.Active, ConfigJson = "{}",
        });
        var stranger = AddPlayer(c, "tok-x", otherEvent);
        AddBid(c, silent, stranger, 9000, minutesAgo: 1);   // even with a bid row on this lot
        await c.Db.SaveChangesAsync();

        var items = await c.Svc.GetPublicItemsAsync(c.EventId, stranger.Id, "tok-x");

        Assert.All(items, i => Assert.Null(i.Mine));
    }

    [Fact]
    public async Task The_list_and_the_bid_history_agree_on_every_lot()
    {
        // The card colour now comes from the list and the My Bids tab from the
        // history; if they ever disagreed a golfer would see Winning on one tab
        // and Outbid on the other.
        var (c, ann, bob, _, _) = await SeedSilentAsync();
        var live = AddItem(c, AuctionType.Live, 7000, "Weekend Away");
        var fan  = AddItem(c, AuctionType.DonationSilent, 0, "Fund a Need");
        AddBid(c, live, ann, 6000, minutesAgo: 4);
        AddBid(c, live, bob, 7000, minutesAgo: 3);
        AddBid(c, fan, ann, 2500, minutesAgo: 2);
        AddBid(c, fan, ann, 1000, minutesAgo: 1);
        await c.Db.SaveChangesAsync();

        foreach (var (player, token) in new[] { (ann, "tok-ann"), (bob, "tok-bob") })
        {
            var items   = await c.Svc.GetPublicItemsAsync(c.EventId, player.Id, token);
            var history = await c.Svc.GetPlayerBidsAsync(player.Id, token, default);

            foreach (var item in items.Where(i => i.Mine is not null))
            {
                // The standing row: the golfer's top amount, latest on a tie.
                var rows = history.Where(h => h.AuctionItemId == item.Id).ToList();
                var top  = rows.OrderByDescending(h => h.AmountCents).ThenByDescending(h => h.PlacedAt).First();
                // A bid lot shows the top bid; a Fund-a-Need lot the pledges summed.
                var expected = item.AuctionType.StartsWith("Donation") ? rows.Sum(h => h.AmountCents) : top.AmountCents;
                Assert.Equal(expected, item.Mine!.AmountCents);
                Assert.Equal(top.Status, item.Mine.Status);
            }
        }

        var annItems = await c.Svc.GetPublicItemsAsync(c.EventId, ann.Id, "tok-ann");
        Assert.Equal("Outbid",  annItems.Single(i => i.Id == live.Id).Mine!.Status);
        Assert.Equal("Pledged", annItems.Single(i => i.Id == fan.Id).Mine!.Status);
        var bobItems = await c.Svc.GetPublicItemsAsync(c.EventId, bob.Id, "tok-bob");
        Assert.Equal("Winning", bobItems.Single(i => i.Id == live.Id).Mine!.Status);
    }

    [Fact]
    public async Task A_Fund_a_Need_lot_reports_the_total_pledged_not_the_largest_pledge()
    {
        // Pledges stack (standing rule U4), so "You Pledged" must be the sum: a
        // golfer who gave $25 then $100 has given $125, not $100.
        var c = Build();
        var ann = AddPlayer(c, "tok-ann");
        var bob = AddPlayer(c, "tok-bob");
        var fan = AddItem(c, AuctionType.DonationLive, 0, "Fund a Need");
        AddBid(c, fan, ann, 2500, minutesAgo: 3);
        AddBid(c, fan, ann, 10000, minutesAgo: 2);
        AddBid(c, fan, bob, 5000, minutesAgo: 1);   // someone else's pledge is not hers
        await c.Db.SaveChangesAsync();

        var mine = (await c.Svc.GetPublicItemsAsync(c.EventId, ann.Id, "tok-ann")).Single().Mine;

        Assert.Equal(12500, mine!.AmountCents);
        Assert.Equal("Pledged", mine.Status);
    }
}
