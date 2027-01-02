using System.Reflection;
using Xunit;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Identity.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Stripe;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Auth;
using GolfFundraiserPro.Api.Features.Emails;
using GolfFundraiserPro.Api.Features.Settings;
using GolfFundraiserPro.Api.Features.SetupRequests;
using GolfFundraiserPro.Api.Features.SuperAdmin;
using WebAPI.Tests.Helpers;
using Event = GolfFundraiserPro.Api.Domain.Entities.Event;
using League = GolfFundraiserPro.Api.Domain.Entities.League;

namespace WebAPI.Tests.Services;

/// <summary>
/// The paid setup service: the offer, an organizer's request and its card
/// payment (applied from a succeeded PaymentIntent, as the webhook and the
/// confirm endpoint do), and the Super Admin moving it through the queue.
/// Stripe is only configured where a test passes a FakeStripe.
/// </summary>
public class SetupRequestServiceTests
{
    private sealed class H
    {
        public ApplicationDbContext Db = null!;
        public PlatformSettingsService Settings = null!;
        public SetupRequestService Service = null!;
        public Guid OrgId;
        public string OwnerId = null!;
        public Guid OtherOrgId;
    }

    private static async Task<H> Build(bool offer = true, FakeStripe? stripe = null)
    {
        var db = InMemoryDbFactory.Create(Guid.NewGuid().ToString(), ignoreTransactions: true);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["JWT_SECRET"] = "test-jwt-secret-that-is-definitely-long-enough-32+", ["STRIPE_SECRET_KEY"] = stripe is null ? null : "sk_test_fake" })
            .Build();
        var users = new UserManager<ApplicationUser>(
            new UserStore<ApplicationUser>(db), Options.Create(new IdentityOptions()), new PasswordHasher<ApplicationUser>(),
            new IUserValidator<ApplicationUser>[] { new UserValidator<ApplicationUser>() },
            new IPasswordValidator<ApplicationUser>[] { new PasswordValidator<ApplicationUser>() },
            new UpperInvariantLookupNormalizer(), new IdentityErrorDescriber(), null!,
            NullLogger<UserManager<ApplicationUser>>.Instance);

        var orgId = Guid.NewGuid();
        var other = Guid.NewGuid();
        db.Organizations.AddRange(
            new Organization { Id = orgId, Name = "Acme Boosters", Slug = "acme" },
            new Organization { Id = other, Name = "Other Club", Slug = "other" });
        await db.SaveChangesAsync();
        var owner = new ApplicationUser { UserName = "owner@example.com", Email = "owner@example.com", DisplayName = "Olive Owner", OrgId = orgId };
        Assert.True((await users.CreateAsync(owner, "Passw0rd!")).Succeeded);

        var settings = new PlatformSettingsService(db, NullLogger<PlatformSettingsService>.Instance);
        if (offer)
            await settings.SaveSetupServiceAsync(new SetupServiceSettingsDto
            {
                Event  = new SetupOfferDto { Enabled = true, PriceCents = 25000, Description = "We build it all." },
                League = new SetupOfferDto { Enabled = true, PriceCents = 15000 },
            }, "admin-1", default);

        var email = new EmailService(db, config, NullLogger<EmailService>.Instance);
        var svc = new SetupRequestService(db, settings, email, users, config, new NullWebHostEnvironment(),
            NullLogger<SetupRequestService>.Instance, stripe?.Api());
        return new H { Db = db, Settings = settings, Service = svc, OrgId = orgId, OwnerId = owner.Id, OtherOrgId = other };
    }

    private static CreateSetupRequestRequest EventAsk(string name = "Spring Gala") => new()
    {
        Kind = SetupRequestKind.Event, ContactPhone = " 555-0100 ",
        Event = new EventSetupDetails
        {
            EventName = name, PreferredDate = new DateOnly(2027, 5, 1), Format = EventFormat.Scramble,
            CourseName = "Pine Valley", ExpectedTeams = 24, EntryFeeCents = 15000, Notes = "Two sponsors, silent auction.",
        },
    };

    private static CreateSetupRequestRequest LeagueAsk() => new()
    {
        Kind = SetupRequestKind.League,
        League = new LeagueSetupDetails
        {
            LeagueName = "Tuesday Nine", Format = LeagueFormat.Stableford, HandicapSystem = HandicapSystem.Club,
            ExpectedMembers = 40, Flights = 2, SeasonStart = new DateOnly(2027, 4, 6), SeasonEnd = new DateOnly(2027, 8, 31),
            RoundDay = DayOfWeek.Tuesday, Holes = 9, DuesCents = 10000,
        },
    };

    private static PaymentIntent Succeeded(Guid requestId, long amount) => new()
    {
        Id = "pi_test_" + requestId.ToString("N")[..8], Status = "succeeded", Amount = amount,
        Metadata = new Dictionary<string, string> { ["setup_request"] = "true", ["setup_request_id"] = requestId.ToString() },
    };

    // ── the offer ────────────────────────────────────────────────────────────

    [Fact]
    public async Task Nothing_is_offered_until_the_Super_Admin_turns_it_on_with_a_price()
    {
        var h = await Build(offer: false);
        var none = await h.Service.GetOfferAsync(default);
        Assert.Null(none.Event);
        Assert.Null(none.League);
        Assert.False(none.CardPaymentAvailable);
        await Assert.ThrowsAsync<ValidationException>(() => h.Service.CreateAsync(h.OrgId, h.OwnerId, EventAsk(), default));

        await h.Settings.SaveSetupServiceAsync(new SetupServiceSettingsDto
        {
            Event = new SetupOfferDto { Enabled = true, PriceCents = 25000, Description = "  Everything.  " },
            League = new SetupOfferDto { Enabled = false, PriceCents = 15000 },
        }, "admin-1", default);
        var offer = await h.Service.GetOfferAsync(default);
        Assert.Equal(new SetupOfferItem(25000, "Everything."), offer.Event);
        Assert.Null(offer.League);
    }

    [Fact]
    public void An_offer_switched_on_needs_a_price_of_at_least_a_dollar()
    {
        var v = new SetupServiceSettingsDtoValidator();
        Assert.False(v.Validate(new SetupServiceSettingsDto { Event = new SetupOfferDto { Enabled = true, PriceCents = 50 } }).IsValid);
        Assert.True(v.Validate(new SetupServiceSettingsDto { Event = new SetupOfferDto { Enabled = false, PriceCents = 0 } }).IsValid);
        Assert.True(v.Validate(new SetupServiceSettingsDto { League = new SetupOfferDto { Enabled = true, PriceCents = 100 } }).IsValid);
    }

    [Fact]
    public void A_request_must_describe_what_it_asks_for()
    {
        var v = new CreateSetupRequestRequestValidator();
        Assert.True(v.Validate(EventAsk()).IsValid);
        Assert.True(v.Validate(LeagueAsk()).IsValid);
        Assert.False(v.Validate(new CreateSetupRequestRequest { Kind = SetupRequestKind.Event }).IsValid);
        Assert.False(v.Validate(EventAsk("")).IsValid);
        var twelve = LeagueAsk(); twelve.League!.Holes = 12;
        Assert.False(v.Validate(twelve).IsValid);
        var backwards = LeagueAsk(); backwards.League!.SeasonEnd = new DateOnly(2027, 1, 1);
        Assert.False(v.Validate(backwards).IsValid);
    }

    // ── the organizer asks and pays ──────────────────────────────────────────

    [Fact]
    public async Task A_request_waits_for_payment_at_todays_price_with_the_organizers_contact()
    {
        var h = await Build();
        var res = await h.Service.CreateAsync(h.OrgId, h.OwnerId, EventAsk(), default);

        Assert.Null(res.ClientSecret);   // no Stripe here: paid by arrangement
        var r = res.Request;
        Assert.Equal(("Event", "AwaitingPayment", "Spring Gala", 25000), (r.Kind, r.Status, r.Title, r.PriceCents));
        Assert.Equal(("Olive Owner", "owner@example.com", "555-0100"), (r.ContactName, r.ContactEmail, r.ContactPhone));
        Assert.Equal("Pine Valley", r.Event!.CourseName);
        Assert.Equal("Acme Boosters", r.OrgName);

        // A later price change doesn't touch it.
        await h.Settings.SaveSetupServiceAsync(new SetupServiceSettingsDto
        {
            Event = new SetupOfferDto { Enabled = true, PriceCents = 99900 }, League = new SetupOfferDto(),
        }, "admin-1", default);
        Assert.Equal(25000, (await h.Service.GetForOrgAsync(h.OrgId, r.Id, default)).PriceCents);
    }

    [Fact]
    public async Task A_card_payment_marks_it_paid_once_and_only_at_the_full_price()
    {
        var h = await Build();
        var id = (await h.Service.CreateAsync(h.OrgId, h.OwnerId, EventAsk(), default)).Request.Id;

        Assert.False(await h.Service.ApplyPaymentAsync(Succeeded(id, 100), default));   // short
        Assert.Equal(SetupRequestStatus.AwaitingPayment, h.Db.SetupRequests.Single().Status);

        Assert.True(await h.Service.ApplyPaymentAsync(Succeeded(id, 25000), default));
        Assert.True(await h.Service.ApplyPaymentAsync(Succeeded(id, 25000), default));   // the webhook after the confirm
        var row = h.Db.SetupRequests.Single();
        Assert.Equal((SetupRequestStatus.Paid, SetupPaymentMethod.Card), (row.Status, row.PaidVia));
        Assert.NotNull(row.PaidAt);

        var other = new PaymentIntent { Id = "pi_x", Status = "succeeded", Amount = 500, Metadata = new() { ["donation"] = "true" } };
        Assert.False(await h.Service.ApplyPaymentAsync(other, default));
        Assert.False(await h.Service.ApplyPaymentAsync(new PaymentIntent { Id = "pi_y", Status = "processing", Amount = 25000,
            Metadata = Succeeded(id, 25000).Metadata }, default));
    }

    [Fact]
    public async Task Paying_by_card_reuses_the_open_payment_and_confirming_it_marks_the_request_paid()
    {
        var stripe = new FakeStripe();
        var h = await Build(stripe: stripe);
        var made = await h.Service.CreateAsync(h.OrgId, h.OwnerId, EventAsk(), default);
        var id = made.Request.Id;
        Assert.Equal("25000", Assert.Single(stripe.Calls).Form["amount"]);

        var again = await h.Service.PayAsync(h.OrgId, id, default);
        Assert.Equal(made.ClientSecret, again.ClientSecret);
        Assert.Single(stripe.Calls, c => c.Method == "POST");

        var pi = h.Db.SetupRequests.Single().StripePaymentIntentId!;
        Dictionary<string, string> meta(Guid r) => new() { ["setup_request"] = "true", ["setup_request_id"] = r.ToString() };
        stripe.Add(pi, new { id = pi, @object = "payment_intent", status = "succeeded", amount = 25000, metadata = meta(id) });
        stripe.Add("pi_other", new { id = "pi_other", @object = "payment_intent", status = "succeeded", amount = 25000, metadata = meta(Guid.NewGuid()) });

        await Assert.ThrowsAsync<ValidationException>(() => h.Service.ConfirmPaymentAsync(h.OrgId, id, "pi_other", default));
        Assert.Equal("Paid", (await h.Service.ConfirmPaymentAsync(h.OrgId, id, pi, default)).Status);
    }

    [Fact]
    public async Task With_Stripe_down_a_request_is_still_taken_and_can_be_paid_later()
    {
        var stripe = new FakeStripe { Down = true };
        var h = await Build(stripe: stripe);
        var made = await h.Service.CreateAsync(h.OrgId, h.OwnerId, EventAsk(), default);
        Assert.Null(made.ClientSecret);
        await Assert.ThrowsAsync<ValidationException>(() => h.Service.PayAsync(h.OrgId, made.Request.Id, default));
        await Assert.ThrowsAsync<ValidationException>(() => h.Service.ConfirmPaymentAsync(h.OrgId, made.Request.Id, "pi_x", default));

        stripe.Down = false;
        Assert.NotNull((await h.Service.PayAsync(h.OrgId, made.Request.Id, default)).ClientSecret);
    }

    [Fact]
    public async Task Cancelling_a_request_stops_its_open_payment_even_if_Stripe_cannot_be_told()
    {
        var stripe = new FakeStripe();
        var h = await Build(stripe: stripe);
        var first = (await h.Service.CreateAsync(h.OrgId, h.OwnerId, EventAsk(), default)).Request.Id;
        await h.Service.CancelByOrganizerAsync(h.OrgId, first, default);
        Assert.EndsWith("/cancel", stripe.Calls[^1].Path);

        var second = (await h.Service.CreateAsync(h.OrgId, h.OwnerId, EventAsk("Fall Gala"), default)).Request.Id;
        stripe.Down = true;
        await h.Service.CancelByOrganizerAsync(h.OrgId, second, default);
        Assert.All(h.Db.SetupRequests.ToList(), r => Assert.Equal(SetupRequestStatus.Cancelled, r.Status));
    }

    [Fact]
    public async Task A_payment_after_cancelling_keeps_it_cancelled_with_a_refund_note()
    {
        var h = await Build();
        var id = (await h.Service.CreateAsync(h.OrgId, h.OwnerId, EventAsk(), default)).Request.Id;
        await h.Service.CancelByOrganizerAsync(h.OrgId, id, default);

        Assert.True(await h.Service.ApplyPaymentAsync(Succeeded(id, 25000), default));
        var row = h.Db.SetupRequests.Single();
        Assert.Equal(SetupRequestStatus.Cancelled, row.Status);
        Assert.Contains("refund it in Stripe", row.AdminNotes);
    }

    [Fact]
    public async Task Organizers_see_only_their_own_requests_without_the_admin_notes_and_cancel_only_unpaid_ones()
    {
        var h = await Build();
        var unpaid = (await h.Service.CreateAsync(h.OrgId, h.OwnerId, EventAsk("A"), default)).Request.Id;
        var paid   = (await h.Service.CreateAsync(h.OrgId, h.OwnerId, LeagueAsk(), default)).Request.Id;
        await h.Service.MarkPaidAsync(paid, new MarkSetupPaidRequest { Via = SetupPaymentMethod.Offline, Note = "Check #1042" }, default);

        await Assert.ThrowsAsync<NotFoundException>(() => h.Service.GetForOrgAsync(h.OtherOrgId, unpaid, default));
        Assert.Empty(await h.Service.ListForOrgAsync(h.OtherOrgId, default));
        var mine = await h.Service.ListForOrgAsync(h.OrgId, default);
        Assert.Equal(2, mine.Count);
        Assert.All(mine, r => Assert.Null(r.AdminNotes));
        Assert.Contains("Check #1042", (await h.Service.ListAllAsync(default)).Single(r => r.Id == paid).AdminNotes);

        await Assert.ThrowsAsync<ValidationException>(() => h.Service.CancelByOrganizerAsync(h.OrgId, paid, default));
        await Assert.ThrowsAsync<NotFoundException>(() => h.Service.CancelByOrganizerAsync(h.OtherOrgId, unpaid, default));
        Assert.Equal("Cancelled", (await h.Service.CancelByOrganizerAsync(h.OrgId, unpaid, default)).Status);
    }

    // ── the Super Admin's queue ──────────────────────────────────────────────

    [Fact]
    public async Task An_event_request_goes_paid_started_completed_and_links_the_orgs_event()
    {
        var h = await Build();
        var id = (await h.Service.CreateAsync(h.OrgId, h.OwnerId, EventAsk(), default)).Request.Id;

        await Assert.ThrowsAsync<ValidationException>(() => h.Service.StartAsync(id, default));   // not paid yet
        await h.Service.MarkPaidAsync(id, new MarkSetupPaidRequest { Via = SetupPaymentMethod.Waived }, default);
        await Assert.ThrowsAsync<ValidationException>(() =>
            h.Service.MarkPaidAsync(id, new MarkSetupPaidRequest { Via = SetupPaymentMethod.Offline }, default));

        Assert.Equal("InProgress", (await h.Service.StartAsync(id, default)).Status);
        Assert.Equal("InProgress", (await h.Service.StartAsync(id, default)).Status);   // resuming is fine

        var theirs = new Event { Id = Guid.NewGuid(), OrgId = h.OrgId, Name = "Spring Gala", EventCode = "GALA0001", ConfigJson = "{}" };
        var others = new Event { Id = Guid.NewGuid(), OrgId = h.OtherOrgId, Name = "Elsewhere", EventCode = "ELSE0001", ConfigJson = "{}" };
        h.Db.Events.AddRange(theirs, others);
        await h.Db.SaveChangesAsync();

        await Assert.ThrowsAsync<ValidationException>(() => h.Service.CompleteAsync(id, new CompleteSetupRequest(), default));
        await Assert.ThrowsAsync<ValidationException>(() => h.Service.CompleteAsync(id, new CompleteSetupRequest { EventId = others.Id }, default));
        var done = await h.Service.CompleteAsync(id, new CompleteSetupRequest { EventId = theirs.Id, Message = "Sponsors are on holes 3 and 7." }, default);

        Assert.Equal(("Completed", (Guid?)theirs.Id, "Waived"), (done.Status, done.EventId, done.PaidVia));
        Assert.NotNull(done.CompletedAt);
        Assert.Contains("Sponsors are on holes 3 and 7.", done.AdminNotes);
        await Assert.ThrowsAsync<ValidationException>(() => h.Service.CancelAsync(id, new CancelSetupRequest(), default));
    }

    [Fact]
    public async Task A_league_request_completes_only_with_one_of_the_orgs_leagues()
    {
        var h = await Build();
        var id = (await h.Service.CreateAsync(h.OrgId, h.OwnerId, LeagueAsk(), default)).Request.Id;
        await h.Service.MarkPaidAsync(id, new MarkSetupPaidRequest(), default);
        await h.Service.StartAsync(id, default);

        var league = new League { Id = Guid.NewGuid(), OrgId = h.OrgId, Name = "Tuesday Nine" };
        h.Db.Leagues.Add(league);
        await h.Db.SaveChangesAsync();

        await Assert.ThrowsAsync<ValidationException>(() =>
            h.Service.CompleteAsync(id, new CompleteSetupRequest { EventId = Guid.NewGuid() }, default));
        var done = await h.Service.CompleteAsync(id, new CompleteSetupRequest { LeagueId = league.Id }, default);
        Assert.Equal(("Completed", (Guid?)league.Id, "Offline"), (done.Status, done.LeagueId, done.PaidVia));
    }

    [Fact]
    public async Task The_Super_Admin_can_enter_a_phoned_in_request_paid_or_waived_but_never_for_the_platform_org()
    {
        var h = await Build(offer: false);
        var waived = await h.Service.AdminCreateAsync(h.OrgId, new AdminCreateSetupRequestRequest
        {
            Request = LeagueAsk(), ContactName = "Pat Caller", ContactEmail = "pat@example.com", PaidVia = SetupPaymentMethod.Waived,
        }, default);
        Assert.Equal(("Paid", "Waived", 0), (waived.Status, waived.PaidVia, waived.PriceCents));

        // No offer price and not paid: a price is needed.
        await Assert.ThrowsAsync<ValidationException>(() => h.Service.AdminCreateAsync(h.OrgId, new AdminCreateSetupRequestRequest
        {
            Request = EventAsk(), ContactName = "Pat", ContactEmail = "pat@example.com",
        }, default));
        var priced = await h.Service.AdminCreateAsync(h.OrgId, new AdminCreateSetupRequestRequest
        {
            Request = EventAsk(), ContactName = "Pat", ContactEmail = "pat@example.com", PriceCents = 20000,
        }, default);
        Assert.Equal(("AwaitingPayment", 20000), (priced.Status, priced.PriceCents));

        var platform = new Organization { Id = Guid.NewGuid(), Name = "GFP", Slug = SuperAdminService.PlatformOrgSlug };
        h.Db.Organizations.Add(platform);
        await h.Db.SaveChangesAsync();
        await Assert.ThrowsAsync<NotFoundException>(() => h.Service.AdminCreateAsync(platform.Id, new AdminCreateSetupRequestRequest
        {
            Request = EventAsk(), ContactName = "Pat", ContactEmail = "pat@example.com", PaidVia = SetupPaymentMethod.Waived,
        }, default));
        Assert.False(new AdminCreateSetupRequestRequestValidator().Validate(new AdminCreateSetupRequestRequest
        {
            Request = EventAsk(), ContactName = "Pat", ContactEmail = "pat@example.com", PaidVia = SetupPaymentMethod.Card,
        }).IsValid);
    }

    [Fact]
    public async Task Cancelling_a_card_paid_request_notes_the_refund_to_make()
    {
        var h = await Build();
        var id = (await h.Service.CreateAsync(h.OrgId, h.OwnerId, EventAsk(), default)).Request.Id;
        await h.Service.ApplyPaymentAsync(Succeeded(id, 25000), default);

        var cancelled = await h.Service.CancelAsync(id, new CancelSetupRequest { Note = "They found a volunteer." }, default);
        Assert.Equal("Cancelled", cancelled.Status);
        Assert.Contains("They found a volunteer. (Refund the card payment in Stripe.)", cancelled.AdminNotes);
    }

    [Fact]
    public void The_queue_is_Super_Admin_only_and_requests_are_for_organizers()
    {
        Assert.Contains("SuperAdmin", typeof(SuperAdminSetupRequestsController).GetCustomAttributes<AuthorizeAttribute>().Select(a => a.Roles));
        Assert.Contains("OrgAdmin", typeof(SetupRequestsController).GetCustomAttributes<AuthorizeAttribute>().Select(a => a.Policy));
    }
}
