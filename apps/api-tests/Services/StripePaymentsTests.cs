using System.Text;
using System.Text.Json;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Auction;
using GolfFundraiserPro.Api.Features.Emails;
using GolfFundraiserPro.Api.Features.Notifications;
using GolfFundraiserPro.Api.Features.Payments;
using GolfFundraiserPro.Api.Features.Teams;
using GolfFundraiserPro.Api.Features.Webhooks;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using WebAPI.Tests.Helpers;
using Xunit;
using Event = GolfFundraiserPro.Api.Domain.Entities.Event;

namespace WebAPI.Tests.Services;

/// <summary>
/// What happens to people's money when Stripe says yes, says no, wants the
/// cardholder, loses its answer, or isn't there (TG5). FakeStripe answers in
/// Stripe's own format, and counts what was really charged.
/// </summary>
public class StripePaymentsTests
{
    private sealed class Inbox(ApplicationDbContext db, IConfiguration config)
        : EmailService(db, config, NullLogger<EmailService>.Instance)
    {
        public List<string> Subjects { get; } = [];
        public override Task SendTransactionalAsync(string to, string name, string subject, string html, CancellationToken ct = default)
        { Subjects.Add(subject); return Task.CompletedTask; }
    }

    /// <summary>One request's worth of services. Two of them share a database, as two desks do.</summary>
    private sealed class Desk
    {
        public required ApplicationDbContext Db;
        public required PaymentsService Payments;
        public required AuctionCheckoutService Checkout;
        public required AuctionService Auction;
        public required StripeWebhookController Webhook;
        public required Inbox Inbox;
    }

    private sealed class Venue
    {
        public readonly FakeStripe Stripe = new();
        public readonly string DbName = Guid.NewGuid().ToString();
        public readonly Guid OrgId = Guid.NewGuid(), EventId = Guid.NewGuid(), PlayerId = Guid.NewGuid(), WinnerId = Guid.NewGuid();

        public Desk NewDesk()
        {
            var db       = InMemoryDbFactory.Create(DbName);
            var config   = FakeStripe.Config();
            var payments = new PaymentsService(db, config, NullLogger<PaymentsService>.Instance, Stripe.Api());
            var inbox    = new Inbox(db, config);
            var push     = new PushNotificationService(new NullHttpClientFactory(), NullLogger<PushNotificationService>.Instance);
            return new Desk
            {
                Db = db, Payments = payments, Inbox = inbox,
                Checkout = new AuctionCheckoutService(db, payments, NullLogger<AuctionCheckoutService>.Instance),
                Auction  = new AuctionService(db, new NullRealTimeService(), payments, inbox, push, new FakeFileStorage(), NullLogger<AuctionService>.Instance),
                Webhook  = new StripeWebhookController(db, config, inbox, payments, new NullWebHostEnvironment { EnvironmentName = "Development" },
                    NullLogger<StripeWebhookController>.Instance),
            };
        }

        public Task<SettleCheckoutResult> SettleAsync(Desk desk, SettlementMethod method = SettlementMethod.Card) =>
            desk.Checkout.SettleAsync(OrgId, EventId, PlayerId, new SettleCheckoutRequest { Method = method }, null);

        /// <summary>The winner's line as the database has it now.</summary>
        public async Task<AuctionWinner> LineAsync() => await NewDesk().Db.AuctionWinners.AsNoTracking().SingleAsync();
    }

    /// <summary>Dana won a $50 lot and has a card saved.</summary>
    private static async Task<Venue> VenueAsync()
    {
        var v  = new Venue();
        var db = v.NewDesk().Db;
        db.Organizations.Add(new Organization { Id = v.OrgId, Name = "Org", Slug = "org" });
        db.Events.Add(new Event
        {
            Id = v.EventId, OrgId = v.OrgId, Name = "Gala", EventCode = "STRIPE01", Format = EventFormat.Scramble,
            StartType = EventStartType.Shotgun, Holes = 18, Status = EventStatus.Completed, ConfigJson = "{}",
        });
        db.Players.Add(new Player
        {
            Id = v.PlayerId, EventId = v.EventId, FirstName = "Dana", LastName = "Winner", Email = "dana@example.com",
            SessionToken = "tok", StripeCustomerId = "cus_dana", HasPaymentMethod = true,
            CheckInStatus = CheckInStatus.CheckedIn, RegistrationType = RegistrationType.FullTeam,
        });
        db.StripeCustomers.Add(new StripeCustomer
        {
            Id = Guid.NewGuid(), PlayerId = v.PlayerId, StripeCustomerId = "cus_dana", StripePaymentMethodId = "pm_dana", CreatedAt = DateTime.UtcNow,
        });
        var item = new AuctionItem
        {
            Id = Guid.NewGuid(), EventId = v.EventId, Title = "Putter", Description = "", PhotoUrlsJson = "[]",
            AuctionType = AuctionType.Silent, Status = AuctionItemStatus.Closed, CreatedAt = DateTime.UtcNow,
        };
        db.AuctionItems.Add(item);
        db.AuctionWinners.Add(new AuctionWinner
        {
            Id = v.WinnerId, AuctionItemId = item.Id, PlayerId = v.PlayerId, AmountCents = 5000,
            ChargeStatus = ChargeStatus.Pending, CreatedAt = DateTime.UtcNow,
        });
        await db.SaveChangesAsync();
        return v;
    }

    // ── charging a winner's card ──────────────────────────────────────────────

    [Fact]
    public async Task A_good_card_is_charged_what_is_owed_and_the_line_is_paid()
    {
        var v = await VenueAsync();

        var result = await v.SettleAsync(v.NewDesk());

        Assert.Equal((1, 0, 5000), (result.Settled, result.Failed, result.SettledCents));
        Assert.Equal([5000], v.Stripe.Charged);
        var form = Assert.Single(v.Stripe.Calls).Form;
        Assert.Equal(("cus_dana", "pm_dana", "True", v.WinnerId.ToString()),
            (form["customer"], form["payment_method"], form["off_session"], form["metadata[winner_id]"]));
        var line = await v.LineAsync();
        Assert.Equal((ChargeStatus.Succeeded, SettlementMethod.Card), (line.ChargeStatus, line.SettlementMethod));
        Assert.StartsWith("pi_", line.StripePaymentIntentId);
    }

    [Theory]
    [InlineData("declined")]
    [InlineData("authentication_required")]
    public async Task A_refused_card_leaves_the_line_owed_and_a_later_try_charges_once(string refusal)
    {
        var v = await VenueAsync();
        v.Stripe.NextCharge = refusal;

        Assert.Equal(1, (await v.SettleAsync(v.NewDesk())).Failed);
        Assert.Equal(ChargeStatus.Failed, (await v.LineAsync()).ChargeStatus);

        // Stripe repeats its answer to a repeated key, so a real retry needs a new one.
        v.Stripe.NextCharge = "ok";
        Assert.Equal(1, (await v.SettleAsync(v.NewDesk())).Settled);
        Assert.Equal([5000], v.Stripe.Charged);
    }

    [Theory]
    [InlineData("declined", "declined")]
    [InlineData("authentication_required", "approve")]
    public async Task Retrying_a_refused_card_says_why_in_plain_words_and_stays_listed(string refusal, string says)
    {
        var v = await VenueAsync();
        v.Stripe.NextCharge = refusal;
        await v.SettleAsync(v.NewDesk());

        var desk = v.NewDesk();
        var ex   = await Assert.ThrowsAsync<ValidationException>(() => desk.Auction.RechargeWinnerAsync(v.OrgId, v.WinnerId, default));

        Assert.Contains(says, ex.Message);
        Assert.Single(await v.NewDesk().Auction.GetFailedChargesAsync(v.OrgId, v.EventId, default));
    }

    [Fact]
    public async Task With_Stripe_down_nothing_is_lost_and_the_next_try_works()
    {
        var v = await VenueAsync();
        v.Stripe.Down = true;

        Assert.Equal(1, (await v.SettleAsync(v.NewDesk())).Failed);
        var ex = await Assert.ThrowsAsync<ValidationException>(() => v.NewDesk().Auction.RechargeWinnerAsync(v.OrgId, v.WinnerId, default));
        Assert.Contains("try again", ex.Message);
        Assert.Equal(ChargeStatus.Failed, (await v.LineAsync()).ChargeStatus);

        v.Stripe.Down = false;
        await v.NewDesk().Auction.RechargeWinnerAsync(v.OrgId, v.WinnerId, default);
        Assert.Equal(ChargeStatus.Succeeded, (await v.LineAsync()).ChargeStatus);
    }

    [Fact]
    public async Task A_charge_whose_answer_was_lost_is_not_made_again()
    {
        var v = await VenueAsync();
        v.Stripe.LoseAnswers = true;
        Assert.Equal(1, (await v.SettleAsync(v.NewDesk())).Failed);

        v.Stripe.LoseAnswers = false;
        Assert.Equal(1, (await v.SettleAsync(v.NewDesk())).Settled);
        Assert.Equal([5000], v.Stripe.Charged);
    }

    [Fact]
    public async Task Two_desks_charging_the_same_winner_at_once_charge_once()
    {
        var v = await VenueAsync();
        var (waiting, both) = (0, new TaskCompletionSource());
        v.Stripe.Before = async _ =>
        {
            if (Interlocked.Increment(ref waiting) == 2) both.SetResult();
            await both.Task.WaitAsync(TimeSpan.FromSeconds(10));
        };

        await Task.WhenAll(v.SettleAsync(v.NewDesk()), v.SettleAsync(v.NewDesk()));

        Assert.Equal([5000], v.Stripe.Charged);
        Assert.Equal(ChargeStatus.Succeeded, (await v.LineAsync()).ChargeStatus);
    }

    [Fact]
    public async Task A_line_paid_meanwhile_is_neither_charged_nor_relabelled()
    {
        // Two lots, so the second desk takes cash for one while the card runs on the other.
        var v = await VenueAsync();
        var setup = v.NewDesk().Db;
        var first = await setup.AuctionWinners.SingleAsync();
        setup.AuctionWinners.Add(new AuctionWinner
        {
            Id = Guid.NewGuid(), AuctionItemId = first.AuctionItemId, PlayerId = v.PlayerId, AmountCents = 700,
            ChargeStatus = ChargeStatus.Pending, CreatedAt = DateTime.UtcNow,
        });
        await setup.SaveChangesAsync();
        v.Stripe.Before = async call =>
        {
            v.Stripe.Before = null;
            var other = v.NewDesk().Db;
            foreach (var w in await other.AuctionWinners.ToListAsync())
                if (w.Id.ToString() != call.Form["metadata[winner_id]"])
                    (w.ChargeStatus, w.SettlementMethod) = (ChargeStatus.Succeeded, SettlementMethod.Cash);
            await other.SaveChangesAsync();
        };

        Assert.Equal(1, (await v.SettleAsync(v.NewDesk())).Settled);

        Assert.Single(v.Stripe.Charged);
        var lines = await v.NewDesk().Db.AuctionWinners.AsNoTracking().ToListAsync();
        Assert.Equal([SettlementMethod.Card, SettlementMethod.Cash], lines.Select(l => l.SettlementMethod!.Value).Order());
    }

    [Fact]
    public async Task A_charge_still_processing_is_not_called_paid()
    {
        var v = await VenueAsync();
        v.Stripe.NextCharge = "processing";

        var result = await v.SettleAsync(v.NewDesk());

        Assert.Equal((0, 1), (result.Settled, result.Failed));
        Assert.NotEqual(ChargeStatus.Succeeded, (await v.LineAsync()).ChargeStatus);
    }

    [Theory]
    [InlineData("processing", 1, 0)]                // still with the bank: wait
    [InlineData("succeeded", 1, 1)]                 // went through meanwhile
    [InlineData("requires_payment_method", 2, 1)]   // refused in the end: a new charge
    public async Task Trying_again_after_a_slow_charge_looks_at_how_it_ended_first(string ended, int charges, int settled)
    {
        var v = await VenueAsync();
        v.Stripe.NextCharge = "processing";
        await v.SettleAsync(v.NewDesk());
        var id = (await v.LineAsync()).StripePaymentIntentId!;
        v.Stripe.Add(id, new { id, @object = "payment_intent", status = ended, amount = 5000 });
        v.Stripe.NextCharge = "ok";

        Assert.Equal(settled, (await v.SettleAsync(v.NewDesk())).Settled);

        Assert.Equal(charges, v.Stripe.Calls.Count(c => c.Method == "POST"));
    }

    // ── what Stripe tells us later ────────────────────────────────────────────

    private static async Task DeliverAsync(Desk desk, string type, object obj)
    {
        var json = JsonSerializer.Serialize(new
        {
            id = $"evt_{Guid.NewGuid():N}", @object = "event", api_version = "2024-06-20", created = 1_800_000_000, livemode = false,
            pending_webhooks = 1, request = new { id = (string?)null, idempotency_key = (string?)null }, type, data = new { @object = obj },
        });
        desk.Webhook.ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() };
        desk.Webhook.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(json));
        Assert.IsType<OkResult>(await desk.Webhook.HandleWebhook(default));
    }

    private static object Intent(Venue v, string status, string id = "pi_late") => new
    {
        id, @object = "payment_intent", status, amount = 5000,
        metadata = new Dictionary<string, string> { ["winner_id"] = v.WinnerId.ToString() },
    };

    [Theory]
    [InlineData(SettlementMethod.Cash)]
    [InlineData(SettlementMethod.Card)]
    public async Task News_of_an_earlier_decline_does_not_undo_a_payment(SettlementMethod paidBy)
    {
        var v = await VenueAsync();
        v.Stripe.NextCharge = "declined";
        await v.SettleAsync(v.NewDesk());
        v.Stripe.NextCharge = "ok";
        await v.SettleAsync(v.NewDesk(), paidBy);

        await DeliverAsync(v.NewDesk(), "payment_intent.payment_failed", Intent(v, "requires_payment_method"));

        Assert.Equal(ChargeStatus.Succeeded, (await v.LineAsync()).ChargeStatus);
    }

    [Fact]
    public async Task A_redelivered_success_sends_one_receipt()
    {
        var v = await VenueAsync();
        var desk = v.NewDesk();

        for (var i = 0; i < 3; i++) await DeliverAsync(desk, "payment_intent.succeeded", Intent(v, "succeeded", "pi_paid"));

        Assert.Single(desk.Inbox.Subjects);
        var line = await v.LineAsync();
        Assert.Equal((ChargeStatus.Succeeded, SettlementMethod.Card, "pi_paid"),
            (line.ChargeStatus, line.SettlementMethod, line.StripePaymentIntentId));
    }

    /// <summary>Refunds are made in Stripe and not recorded here yet (see D24 in problemList).</summary>
    [Fact]
    public async Task A_refund_made_in_Stripe_is_accepted_and_changes_nothing()
    {
        var v = await VenueAsync();
        await v.SettleAsync(v.NewDesk());
        var paid = await v.LineAsync();

        await DeliverAsync(v.NewDesk(), "charge.refunded", new
        {
            id = "ch_1", @object = "charge", amount = 5000, amount_refunded = 5000, refunded = true, payment_intent = paid.StripePaymentIntentId,
        });

        Assert.Equal(ChargeStatus.Succeeded, (await v.LineAsync()).ChargeStatus);
    }

    // ── saving a card ─────────────────────────────────────────────────────────

    private static object Setup(string status, Guid playerId) => new
    {
        id = "seti_1", @object = "setup_intent", status, customer = "cus_new", payment_method = "pm_new",
        metadata = new Dictionary<string, string> { ["player_id"] = playerId.ToString() },
    };

    [Fact]
    public async Task A_confirmed_card_is_saved_for_the_golfer_who_entered_it()
    {
        var v = await VenueAsync();
        v.Stripe.Add("seti_1", Setup("succeeded", v.PlayerId));
        v.Stripe.Add("pm_new", new { id = "pm_new", @object = "payment_method", card = new { brand = "visa", last4 = "4242" } });

        await v.NewDesk().Payments.ConfirmSetupAsync(v.PlayerId, "seti_1", "tok");

        var card = await v.NewDesk().Db.StripeCustomers.SingleAsync();
        Assert.Equal(("cus_new", "pm_new", "4242"), (card.StripeCustomerId, card.StripePaymentMethodId, card.CardLast4));
    }

    [Fact]
    public async Task Another_golfers_card_setup_cannot_be_claimed()
    {
        var v = await VenueAsync();
        v.Stripe.Add("seti_1", Setup("succeeded", Guid.NewGuid()));
        v.Stripe.Add("pm_new", new { id = "pm_new", @object = "payment_method" });

        await Assert.ThrowsAsync<ValidationException>(() => v.NewDesk().Payments.ConfirmSetupAsync(v.PlayerId, "seti_1", "tok"));

        Assert.Equal("pm_dana", (await v.NewDesk().Db.StripeCustomers.SingleAsync()).StripePaymentMethodId);
    }

    [Fact]
    public async Task Saving_a_card_with_Stripe_down_says_so_plainly()
    {
        var v = await VenueAsync();
        v.Stripe.Down = true;

        foreach (var attempt in new Func<Task>[]
                 {
                     () => v.NewDesk().Payments.CreateSetupIntentAsync(v.PlayerId, "tok"),
                     () => v.NewDesk().Payments.ConfirmSetupAsync(v.PlayerId, "seti_1", "tok"),
                 })
            Assert.StartsWith("Cards can't be saved right now.", (await Assert.ThrowsAsync<ValidationException>(attempt)).Message);
    }

    // ── entry fees and donations ──────────────────────────────────────────────

    [Fact]
    public async Task The_entry_fee_covers_every_golfer_registered_and_confirming_it_marks_them_paid()
    {
        var v = await VenueAsync();
        var desk = v.NewDesk();
        var mate = new Player { Id = Guid.NewGuid(), EventId = v.EventId, FirstName = "M", LastName = "M", Email = "m@example.com" };
        desk.Db.Players.Add(mate);
        await desk.Db.SaveChangesAsync();

        var secret = await desk.Payments.CreateEntryFeePaymentIntentAsync([v.PlayerId, mate.Id], 7500, "Gala");

        Assert.EndsWith("_secret", secret);
        var form = Assert.Single(v.Stripe.Calls).Form;
        Assert.Equal("15000", form["amount"]);

        v.Stripe.Add("pi_fee", new
        {
            id = "pi_fee", @object = "payment_intent", status = "succeeded", amount = 15000,
            metadata = form.Where(f => f.Key.StartsWith("metadata[")).ToDictionary(f => f.Key[9..^1], f => f.Value),
        });
        Assert.True(await v.NewDesk().Payments.ConfirmEntryFeeAsync("pi_fee"));
        Assert.All(await v.NewDesk().Db.Players.ToListAsync(), p => Assert.Equal(7500, p.EntryFeePaidCents));
    }

    [Fact]
    public async Task With_Stripe_down_a_team_still_registers_and_pays_at_the_desk()
    {
        var v = await VenueAsync();
        var desk = v.NewDesk();
        var evt = await desk.Db.Events.SingleAsync();
        (evt.Status, evt.ConfigJson) = (EventStatus.Registration, "{\"entryFeeCents\":7500}");
        await desk.Db.SaveChangesAsync();
        v.Stripe.Down = true;
        var teams = new TeamService(desk.Db, FakeStripe.Config(), desk.Payments, new NullRealTimeService(), NullLogger<TeamService>.Instance);

        var res = await teams.RegisterTeamAsync(v.OrgId, v.EventId, new RegisterTeamRequest
        {
            TeamName = "Bogeys", MaxPlayers = 4,
            Players = [new() { FirstName = "C", LastName = "C", Email = "c@example.com" }],
        });

        Assert.NotEmpty(v.Stripe.Calls);   // it did try
        Assert.Null(res.EntryFeeClientSecret);
        Assert.Equal("Bogeys", (await v.NewDesk().Db.Teams.SingleAsync()).Name);
    }

    [Fact]
    public async Task With_Stripe_down_a_donor_is_told_and_a_payment_is_not_confirmed()
    {
        var v = await VenueAsync();
        v.Stripe.Down = true;
        var gift = new Donation { Id = Guid.NewGuid(), EventId = v.EventId, DonorName = "D", DonorEmail = "d@example.com", AmountCents = 2500 };

        var donate = await Assert.ThrowsAsync<ValidationException>(() => v.NewDesk().Payments.CreateDonationPaymentIntentAsync(gift, "Gala"));
        Assert.Contains("temporarily unavailable", donate.Message);
        foreach (var confirm in new Func<Task>[]
                 {
                     () => v.NewDesk().Payments.ConfirmDonationAsync("pi_x"),
                     () => v.NewDesk().Payments.ConfirmEntryFeeAsync("pi_x"),
                 })
            Assert.Equal("Payment could not be verified.", (await Assert.ThrowsAsync<ValidationException>(confirm)).Message);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    public async Task Confirming_a_payment_with_no_Stripe_key_is_refused_not_a_server_error(string? key)
    {
        var v   = await VenueAsync();
        var svc = new PaymentsService(v.NewDesk().Db, FakeStripe.Config(key), NullLogger<PaymentsService>.Instance);

        await Assert.ThrowsAsync<ValidationException>(() => svc.ConfirmEntryFeeAsync("pi_x"));
        await Assert.ThrowsAsync<ValidationException>(() => svc.ConfirmDonationAsync("pi_x"));
    }
}
