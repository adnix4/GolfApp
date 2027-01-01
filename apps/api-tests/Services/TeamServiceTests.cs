using Xunit;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using GolfFundraiserPro.Api.Common;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Payments;
using GolfFundraiserPro.Api.Features.Teams;
using WebAPI.Tests.Helpers;

namespace WebAPI.Tests.Services;

/// <summary>
/// Tests for TeamService: full-team registration (+invite token), invite join
/// (expiry/full/token guards), free-agent registration, manual assignment, and the
/// snake-draft auto-pair. Most tests leave the entry fee unset to skip Stripe;
/// the "Entry fee resilience" group sets a fee WITHOUT a Stripe key to prove
/// registration survives payment-rail failure (A8).
/// </summary>
public class TeamServiceTests
{
    private const string Secret = "test-jwt-secret-that-is-definitely-long-enough-32+";

    private sealed class Ctx
    {
        public ApplicationDbContext Db = null!;
        public TeamService Svc = null!;
        public Guid OrgId;
        public Guid EventId;
    }

    private static Ctx Build(
        EventStatus status = EventStatus.Registration, string configJson = "{}",
        DateTime? startAt = null, string? webBaseUrl = null)
    {
        var db = InMemoryDbFactory.Create();
        var settings = new Dictionary<string, string?> { ["JWT_SECRET"] = Secret };
        if (webBaseUrl is not null) settings["WEB_BASE_URL"] = webBaseUrl;
        var config = new ConfigurationBuilder().AddInMemoryCollection(settings).Build();
        var orgId = Guid.NewGuid();
        var eventId = Guid.NewGuid();
        db.Organizations.Add(new Organization { Id = orgId, Name = "Acme", Slug = "acme" });
        db.Events.Add(new Event
        {
            Id = eventId, OrgId = orgId, Name = "Gala", EventCode = "GALA0001",
            Format = EventFormat.Scramble, StartType = EventStartType.Shotgun,
            Holes = 18, Status = status, ConfigJson = configJson, StartAt = startAt,
        });
        db.SaveChanges();
        var payments = new PaymentsService(db, config, NullLogger<PaymentsService>.Instance);
        return new Ctx { Db = db, Svc = new TeamService(db, config, payments, new NullRealTimeService(), NullLogger<TeamService>.Instance), OrgId = orgId, EventId = eventId };
    }

    private static PlayerInput P(string last, string? email = null) =>
        new() { FirstName = "P", LastName = last, Email = email ?? $"{last.ToLower()}@x.com" };

    // ── Welcome email cap (EA7) ─────────────────────────────────────────────────

    private sealed class InboxEmail(ApplicationDbContext db, IConfiguration config)
        : GolfFundraiserPro.Api.Features.Emails.EmailService(
            db, config, NullLogger<GolfFundraiserPro.Api.Features.Emails.EmailService>.Instance)
    {
        public List<string> Sent { get; } = [];
        public override bool IsConfigured => true;
        public override Task SendTransactionalAsync(
            string toEmail, string toName, string subject, string htmlBody, CancellationToken ct = default)
        {
            Sent.Add(toEmail);
            return Task.CompletedTask;
        }
    }

    [Fact]
    public async Task Welcome_emails_to_one_address_stop_at_the_daily_cap()
    {
        var c      = Build(status: EventStatus.Registration);
        var config = new ConfigurationBuilder().AddInMemoryCollection(
            new Dictionary<string, string?> { ["JWT_SECRET"] = "test-secret" }).Build();
        var inbox  = new InboxEmail(c.Db, config);
        var cap    = new EmailCapLimiter(
            new Microsoft.Extensions.DependencyInjection.ServiceCollection().BuildServiceProvider(),
            NullLogger<EmailCapLimiter>.Instance);
        var svc    = new TeamService(c.Db, config,
            new PaymentsService(c.Db, config, NullLogger<PaymentsService>.Instance),
            new NullRealTimeService(), NullLogger<TeamService>.Instance, inbox, cap);
        var evt    = c.Db.Events.Single();
        var victim = new Player { Id = Guid.NewGuid(), EventId = evt.Id, FirstName = "V", LastName = "V", Email = "victim@x.com" };

        for (var i = 0; i < EmailCapLimiter.WelcomesPerDay + 3; i++)
            await svc.SendJoinWelcomeAsync(evt, [victim], CancellationToken.None);
        await svc.SendJoinWelcomeAsync(evt,
            [new Player { Id = Guid.NewGuid(), EventId = evt.Id, FirstName = "O", LastName = "O", Email = "other@x.com" }],
            CancellationToken.None);

        Assert.Equal(EmailCapLimiter.WelcomesPerDay, inbox.Sent.Count(e => e == "victim@x.com"));
        Assert.Contains("other@x.com", inbox.Sent); // one address's cap is its own
    }

    // ── Register full team ──────────────────────────────────────────────────────

    [Fact]
    public async Task RegisterTeam_creates_team_players_and_invite_when_not_full()
    {
        var c = Build();
        var res = await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "Bogeys", MaxPlayers = 4, Players = new() { P("Capt"), P("Two") },
        });

        Assert.Equal("Bogeys", res.Team.Name);
        Assert.Equal(2, res.Team.Players.Count);
        Assert.NotNull(res.Team.CaptainPlayerId);
        Assert.True(res.Team.HasInviteLink);    // 2 of 4 -> invite generated
        Assert.NotNull(res.InviteUrl);
    }

    // ── Invite link: shareable, and good until the round starts ─────────────────

    [Fact]
    public async Task Invite_url_is_absolute_and_uses_the_org_slug()
    {
        // It leaves the app in a text message, so a relative path or the org's
        // GUID (the slug was never loaded) is useless to the teammate.
        var c = Build(webBaseUrl: "https://golf.example.org/");
        var res = await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "Linkers", MaxPlayers = 4, Players = new() { P("Capt") },
        });

        var token = c.Db.Teams.Single().InviteToken!;
        Assert.Equal($"https://golf.example.org/e/acme/GALA0001/join?token={Uri.EscapeDataString(token)}", res.InviteUrl);
    }

    [Fact]
    public async Task Invite_url_falls_back_to_the_local_web_server()
    {
        var c = Build();
        var res = await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "Local", MaxPlayers = 4, Players = new() { P("Capt") },
        });
        Assert.StartsWith("https://golffundraiser.pro/e/acme/GALA0001/join?token=", res.InviteUrl);
    }

    [Fact]
    public async Task Invite_lasts_until_the_event_starts()
    {
        var start = DateTime.UtcNow.AddDays(21);
        var c = Build(startAt: start);
        var res = await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "EarlyBirds", MaxPlayers = 4, Players = new() { P("Capt") },
        });

        Assert.Equal(start, res.InviteExpiresAt!.Value, precision: TimeSpan.FromSeconds(1));
        Assert.Equal(start, c.Db.Teams.Single().InviteExpiresAt!.Value, precision: TimeSpan.FromSeconds(1));
    }

    [Fact]
    public void Invite_expiry_falls_back_when_the_event_has_no_future_start()
    {
        var now = new DateTime(2026, 10, 16, 12, 0, 0, DateTimeKind.Utc);
        var fallback = now.Add(TeamService.UndatedInviteLifetime);

        Assert.Equal(fallback, TeamService.InviteExpiry(new Event { StartAt = null }, now));
        Assert.Equal(fallback, TeamService.InviteExpiry(new Event { StartAt = now.AddHours(-1) }, now));
        Assert.Equal(now.AddDays(3), TeamService.InviteExpiry(new Event { StartAt = now.AddDays(3) }, now));
    }

    [Fact]
    public async Task Invite_preview_by_token_shows_the_team_and_open_spots()
    {
        var c = Build();
        await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "Previewed", MaxPlayers = 4, Players = new() { P("Capt"), P("Two") },
        });
        var token = c.Db.Teams.Single().InviteToken!;

        var preview = await c.Svc.GetInvitePreviewAsync(c.EventId, token);

        Assert.Equal("Previewed", preview.TeamName);
        Assert.Equal(2, preview.SpotsRemaining);
        Assert.False(preview.IsFull);
        Assert.Equal(new[] { "P C.", "P T." }, preview.PlayerNames.OrderBy(n => n));
    }

    [Fact]
    public async Task Join_keeps_the_joiners_phone_and_handicap()
    {
        var c = Build();
        await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "Detailed", MaxPlayers = 4, Players = new() { P("Capt") },
        });
        var token = c.Db.Teams.Single().InviteToken!;

        await c.Svc.JoinTeamAsync(c.OrgId, c.EventId, new JoinTeamRequest
        {
            InviteToken = token,
            Player = new() { FirstName = "Jo", LastName = "Joiner", Email = "jo@x.com", Phone = "5558675309", HandicapIndex = 14.2 },
        });

        var jo = c.Db.Players.Single(p => p.Email == "jo@x.com");
        Assert.Equal("5558675309", jo.Phone);
        Assert.Equal(14.2, jo.HandicapIndex);
        Assert.Equal(RegistrationType.IndividualJoin, jo.RegistrationType);
    }

    [Fact]
    public async Task RegisterTeam_full_roster_has_no_invite()
    {
        var c = Build();
        var res = await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "Full", MaxPlayers = 2, Players = new() { P("A"), P("B") },
        });
        Assert.False(res.Team.HasInviteLink);
        Assert.Null(res.InviteUrl);
        Assert.Null(res.InviteExpiresAt);
    }

    [Fact]
    public async Task RegisterTeam_email_already_in_event_throws_Conflict()
    {
        var c = Build();
        // First registration claims the email; a later team re-using it must conflict.
        await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "First", Players = new() { P("A", "dup@x.com") },
        });

        await Assert.ThrowsAsync<ConflictException>(() =>
            c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
            {
                TeamName = "Second", Players = new() { P("B", "dup@x.com") },
            }));
    }

    [Fact]
    public async Task RegisterTeam_more_players_than_max_throws_Validation()
    {
        var c = Build();
        await Assert.ThrowsAsync<ValidationException>(() =>
            c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
            {
                TeamName = "Over", MaxPlayers = 1, Players = new() { P("A"), P("B") },
            }));
    }

    [Fact]
    public async Task RegisterTeam_on_completed_event_throws_Validation()
    {
        var c = Build(EventStatus.Completed);
        await Assert.ThrowsAsync<ValidationException>(() =>
            c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
            {
                TeamName = "Late", Players = new() { P("A") },
            }));
    }

    // ── Entry fee resilience (A8) ────────────────────────────────────────────────
    // No STRIPE_SECRET_KEY is configured in these tests, so PaymentIntent creation
    // throws — registration must still succeed with a null client secret (the
    // mobile app then shows "pay at event check-in").

    private const string FeeConfig = "{\"entryFeeCents\":5000,\"freeAgentEnabled\":true}";

    [Fact]
    public async Task RegisterTeam_with_fee_survives_stripe_failure()
    {
        var c = Build(configJson: FeeConfig);
        var res = await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "NoRail", MaxPlayers = 4, Players = new() { P("Capt"), P("Two") },
        });

        Assert.Equal(2, res.Team.Players.Count);          // registration went through
        Assert.Null(res.EntryFeeClientSecret);            // no online payment available
        Assert.Equal(10000, res.EntryFeeCents);           // 2 golfers × 5000¢ still reported
        Assert.Equal(5000, res.EntryFeePerPlayerCents);
    }

    [Fact]
    public async Task JoinTeam_with_fee_survives_stripe_failure()
    {
        var c = Build(configJson: FeeConfig);
        await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "NoRailJoin", MaxPlayers = 4, Players = new() { P("Capt") },
        });
        var token = c.Db.Teams.Single().InviteToken!;

        var res = await c.Svc.JoinTeamAsync(c.OrgId, c.EventId, new JoinTeamRequest
        {
            InviteToken = token, Player = P("Joiner"),
        });

        Assert.Equal(2, res.Team.Players.Count);
        Assert.Null(res.EntryFeeClientSecret);
        Assert.Equal(5000, res.EntryFeeCents);            // joiner owes their own share
    }

    [Fact]
    public async Task RegisterFreeAgent_with_fee_survives_stripe_failure()
    {
        var c = Build(configJson: FeeConfig);
        var res = await c.Svc.RegisterFreeAgentAsync(c.OrgId, c.EventId,
            new RegisterFreeAgentRequest { Player = P("Solo") });

        Assert.NotNull(res.Player);
        Assert.Null(res.EntryFeeClientSecret);
        Assert.Equal(5000, res.EntryFeeCents);
    }

    // ── Join via invite ───────────────────────────────────────────────────────────

    [Fact]
    public async Task JoinTeam_adds_player_with_a_valid_invite()
    {
        var c = Build();
        var reg = await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "Joinable", MaxPlayers = 4, Players = new() { P("Capt") },
        });
        var token = c.Db.Teams.Single().InviteToken!;

        var res = await c.Svc.JoinTeamAsync(c.OrgId, c.EventId, new JoinTeamRequest
        {
            InviteToken = token, Player = P("Newbie"),
        });

        Assert.Equal(2, res.Team.Players.Count);
    }

    [Fact]
    public async Task JoinTeam_clears_invite_when_team_becomes_full()
    {
        var c = Build();
        await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "AlmostFull", MaxPlayers = 2, Players = new() { P("Capt") },
        });
        var token = c.Db.Teams.Single().InviteToken!;

        await c.Svc.JoinTeamAsync(c.OrgId, c.EventId, new JoinTeamRequest { InviteToken = token, Player = P("Last") });

        Assert.Null(c.Db.Teams.Single().InviteToken); // cleared once full
    }

    [Fact]
    public async Task JoinTeam_keeps_invite_while_spots_remain()
    {
        var c = Build();
        await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "TwoOfFour", MaxPlayers = 4, Players = new() { P("Capt"), P("Mate") },
        });
        var token = c.Db.Teams.Single().InviteToken!;

        await c.Svc.JoinTeamAsync(c.OrgId, c.EventId, new JoinTeamRequest { InviteToken = token, Player = P("Third") });

        // 3 of 4 — the last golfer still needs the link
        Assert.Equal(token, c.Db.Teams.Single().InviteToken);
    }

    [Fact]
    public async Task JoinTeam_with_expired_invite_throws_Validation()
    {
        var c = Build();
        await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "Expired", MaxPlayers = 4, Players = new() { P("Capt") },
        });
        var team = c.Db.Teams.Single();
        var token = team.InviteToken!;
        team.InviteExpiresAt = DateTime.UtcNow.AddHours(-1); // stored expiry in the past
        await c.Db.SaveChangesAsync();

        await Assert.ThrowsAsync<ValidationException>(() =>
            c.Svc.JoinTeamAsync(c.OrgId, c.EventId, new JoinTeamRequest { InviteToken = token, Player = P("X") }));
    }

    // ── Free agent ────────────────────────────────────────────────────────────────

    [Fact]
    public async Task RegisterFreeAgent_blocked_when_not_enabled()
    {
        var c = Build(configJson: "{}");
        await Assert.ThrowsAsync<ValidationException>(() =>
            c.Svc.RegisterFreeAgentAsync(c.OrgId, c.EventId, new RegisterFreeAgentRequest { Player = P("Solo") }));
    }

    [Fact]
    public async Task RegisterFreeAgent_succeeds_when_enabled()
    {
        var c = Build(configJson: "{\"freeAgentEnabled\":true}");
        var res = await c.Svc.RegisterFreeAgentAsync(c.OrgId, c.EventId, new RegisterFreeAgentRequest { Player = P("Solo") });
        Assert.NotNull(res.Player);
        Assert.Null(res.Player!.TeamId);
    }

    // ── Assign + auto-pair ──────────────────────────────────────────────────────

    [Fact]
    public async Task AssignFreeAgent_to_full_team_throws_Validation()
    {
        var c = Build(configJson: "{\"freeAgentEnabled\":true}");
        var team = await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "Full", MaxPlayers = 1, Players = new() { P("A") },
        });
        var fa = await c.Svc.RegisterFreeAgentAsync(c.OrgId, c.EventId, new RegisterFreeAgentRequest { Player = P("Solo") });

        await Assert.ThrowsAsync<ValidationException>(() =>
            c.Svc.AssignFreeAgentAsync(c.OrgId, c.EventId, new AssignFreeAgentRequest
            {
                PlayerId = fa.Player!.Id, TeamId = team.Team.Id,
            }));
    }

    [Fact]
    public async Task AssignFreeAgent_unknown_or_assigned_player_throws_NotFound()
    {
        var c = Build();
        var team = await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "T", MaxPlayers = 4, Players = new() { P("A") },
        });
        await Assert.ThrowsAsync<NotFoundException>(() =>
            c.Svc.AssignFreeAgentAsync(c.OrgId, c.EventId, new AssignFreeAgentRequest
            {
                PlayerId = Guid.NewGuid(), TeamId = team.Team.Id,
            }));
    }

    [Fact]
    public async Task AutoPair_groups_free_agents_into_new_teams()
    {
        var c = Build(configJson: "{\"freeAgentEnabled\":true}");
        for (int i = 0; i < 4; i++)
            await c.Svc.RegisterFreeAgentAsync(c.OrgId, c.EventId, new RegisterFreeAgentRequest { Player = P($"Agent{i}") });

        var res = await c.Svc.AutoPairAsync(c.OrgId, c.EventId, new AutoPairRequest
        {
            PlayersPerTeam = 2, FillExistingTeams = false, TeamNamePrefix = "Auto",
        });

        Assert.Equal(4, res.AgentsAssigned);
        Assert.Equal(2, res.TeamsCreated);
        Assert.All(c.Db.Players, p => Assert.NotNull(p.TeamId));
    }

    [Fact]
    public async Task AutoPair_leaves_a_lone_agent_unassigned()
    {
        var c = Build(configJson: "{\"freeAgentEnabled\":true}");
        for (int i = 0; i < 3; i++)
            await c.Svc.RegisterFreeAgentAsync(c.OrgId, c.EventId, new RegisterFreeAgentRequest { Player = P($"Agent{i}") });

        var res = await c.Svc.AutoPairAsync(c.OrgId, c.EventId, new AutoPairRequest
        {
            PlayersPerTeam = 2, FillExistingTeams = false, TeamNamePrefix = "Auto",
        });

        // 3 agents, teams of 2 -> one team of 2, one leftover stays unassigned (need >=2).
        Assert.Equal(2, res.AgentsAssigned);
        Assert.Single(res.Unassigned);
    }

    [Fact]
    public async Task AutoPair_with_no_agents_reports_zero()
    {
        var c = Build();
        var res = await c.Svc.AutoPairAsync(c.OrgId, c.EventId, new AutoPairRequest());
        Assert.Equal(0, res.AgentsAssigned);
    }

    // ── Delete team guard ───────────────────────────────────────────────────────

    [Fact]
    public async Task DeleteTeam_with_players_throws_Validation()
    {
        var c = Build();
        var reg = await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "HasPlayers", Players = new() { P("A") },
        });
        await Assert.ThrowsAsync<ValidationException>(() =>
            c.Svc.DeleteTeamAsync(c.OrgId, c.EventId, reg.Team.Id));
    }

    // ── Team check-in ───────────────────────────────────────────────────────────

    private sealed class CapturingRealTime : NullRealTimeService
    {
        public int CheckInBroadcasts;
        public IReadOnlyCollection<Guid> LastPlayerIds = [];
        public override Task SendCheckInUpdatedAsync(
            string eventCode, Guid eventId, IReadOnlyCollection<Guid> playerIds, CancellationToken ct = default)
        {
            CheckInBroadcasts++;
            LastPlayerIds = playerIds;
            return Task.CompletedTask;
        }
    }

    /// <summary>
    /// Builds in Registration (teams can only be created there without walk-up
    /// enabled) with a capturing real-time stub. Call Activate before check-in,
    /// which is Active-only — the same order a real event follows.
    /// </summary>
    private static (Ctx Ctx, CapturingRealTime Rt) BuildForCheckIn()
    {
        var c  = Build(EventStatus.Registration);
        var rt = new CapturingRealTime();
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["JWT_SECRET"] = Secret })
            .Build();
        var payments = new PaymentsService(c.Db, config, NullLogger<PaymentsService>.Instance);
        c.Svc = new TeamService(c.Db, config, payments, rt, NullLogger<TeamService>.Instance);
        return (c, rt);
    }

    private static void Activate(Ctx c)
    {
        c.Db.Events.Single(e => e.Id == c.EventId).Status = EventStatus.Active;
        c.Db.SaveChanges();
    }

    [Fact]
    public async Task CheckInTeam_checks_in_every_golfer_on_the_roster()
    {
        // The auction's saved-card waiver keys off the PLAYER's check-in status,
        // so a team-only flip would leave the whole roster unable to bid.
        var (c, _) = BuildForCheckIn();
        var reg = await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "Bandits", Players = new() { P("A"), P("B"), P("C") },
        });
        Activate(c);

        await c.Svc.CheckInTeamAsync(c.OrgId, c.EventId, reg.Team.Id);

        var players = c.Db.Players.Where(p => p.TeamId == reg.Team.Id).ToList();
        Assert.Equal(3, players.Count);
        Assert.All(players, p => Assert.Equal(CheckInStatus.CheckedIn, p.CheckInStatus));
        Assert.All(players, p => Assert.NotNull(p.CheckInAt));
        Assert.Equal(CheckInStatus.Complete, c.Db.Teams.Single(t => t.Id == reg.Team.Id).CheckInStatus);
    }

    [Fact]
    public async Task CheckInTeam_broadcasts_and_is_repeatable()
    {
        var (c, rt) = BuildForCheckIn();
        var reg = await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "Bandits", Players = new() { P("A"), P("B") },
        });
        Activate(c);

        await c.Svc.CheckInTeamAsync(c.OrgId, c.EventId, reg.Team.Id);
        var stamps = c.Db.Players.Where(p => p.TeamId == reg.Team.Id)
            .Select(p => p.CheckInAt).ToList();
        Assert.Equal(1, rt.CheckInBroadcasts);
        // Names every golfer, so each phone knows the check-in was its own (PF1).
        Assert.Equal(
            c.Db.Players.Where(p => p.TeamId == reg.Team.Id).Select(p => p.Id).OrderBy(id => id).ToList(),
            rt.LastPlayerIds.OrderBy(id => id).ToList());

        // Re-tapping the button must not error or re-stamp anyone.
        await c.Svc.CheckInTeamAsync(c.OrgId, c.EventId, reg.Team.Id);
        Assert.Equal(stamps, c.Db.Players.Where(p => p.TeamId == reg.Team.Id)
            .Select(p => p.CheckInAt).ToList());
    }

    [Fact]
    public async Task CheckInTeam_is_rejected_before_the_day_of_the_event()
    {
        var c = Build(EventStatus.Registration);
        var reg = await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "Early", Players = new() { P("A") },
        });
        await Assert.ThrowsAsync<ValidationException>(() =>
            c.Svc.CheckInTeamAsync(c.OrgId, c.EventId, reg.Team.Id));
    }

    [Fact]
    public async Task CheckInTeam_still_works_once_the_round_has_started()
    {
        // The organizer can open scoring with teams outstanding (the admin gate
        // has an override for no-shows), so a late team must still be checkable.
        var (c, _) = BuildForCheckIn();
        var reg = await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "Latecomers", Players = new() { P("A"), P("B") },
        });
        c.Db.Events.Single(e => e.Id == c.EventId).Status = EventStatus.Scoring;
        c.Db.SaveChanges();

        await c.Svc.CheckInTeamAsync(c.OrgId, c.EventId, reg.Team.Id);

        Assert.All(
            c.Db.Players.Where(p => p.TeamId == reg.Team.Id).ToList(),
            p => Assert.Equal(CheckInStatus.CheckedIn, p.CheckInStatus));
    }

    // ── Entry fee: the team's paid state is derived from its golfers ───────────
    // teams.entry_fee_paid is written but never read. It used to be OR-ed into
    // the response, which made it sticky: once true the team reported paid no
    // matter what its roster had actually paid, so Registration and Fundraising
    // gave different answers for the same event.

    [Fact]
    public async Task MarkFeePaid_records_the_fee_against_every_golfer()
    {
        var c   = Build(configJson: FeeConfig);
        var reg = await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "Payers", MaxPlayers = 4, Players = new() { P("A"), P("B") },
        });

        var team = await c.Svc.MarkFeePaidAsync(c.OrgId, c.EventId, reg.Team.Id);

        Assert.True(team.EntryFeePaid);
        Assert.Equal(2, team.PlayersPaid);
        Assert.All(
            c.Db.Players.Where(p => p.TeamId == reg.Team.Id).ToList(),
            p => Assert.Equal(5000, p.EntryFeePaidCents));
    }

    [Fact]
    public async Task Team_is_not_paid_when_the_legacy_flag_is_set_but_no_golfer_has_paid()
    {
        // Exactly the pre-Phase14 shape: the migration added the per-golfer
        // columns at a default of 0 and backfilled nothing, so every team marked
        // paid before it carries a true flag over an entirely unpaid roster.
        var c   = Build(configJson: FeeConfig);
        var reg = await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "Legacy", MaxPlayers = 4, Players = new() { P("A"), P("B") },
        });
        c.Db.Teams.Single(t => t.Id == reg.Team.Id).EntryFeePaid = true;
        c.Db.SaveChanges();

        var team = await c.Svc.GetTeamAsync(c.OrgId, c.EventId, reg.Team.Id);

        Assert.False(team.EntryFeePaid);
        Assert.Equal(0, team.PlayersPaid);
    }

    [Fact]
    public async Task A_golfer_assigned_after_the_team_paid_makes_the_team_unpaid_again()
    {
        var c   = Build(configJson: FeeConfig);
        var reg = await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "Growing", MaxPlayers = 4, Players = new() { P("A"), P("B") },
        });
        await c.Svc.MarkFeePaidAsync(c.OrgId, c.EventId, reg.Team.Id);

        var agent = await c.Svc.RegisterFreeAgentAsync(c.OrgId, c.EventId,
            new RegisterFreeAgentRequest { Player = P("Late", "late@x.com") });
        var team = await c.Svc.AssignFreeAgentAsync(c.OrgId, c.EventId, new AssignFreeAgentRequest
        {
            PlayerId = agent.Player!.Id, TeamId = reg.Team.Id,
        });

        // The newcomer has paid nothing, so the roster is no longer fully paid
        // and the organizer gets the Mark All Paid action back.
        Assert.False(team.EntryFeePaid);
        Assert.Equal(2, team.PlayersPaid);
        Assert.Equal(3, team.Players.Count);
    }

    [Fact]
    public async Task Marking_paid_again_covers_only_the_golfer_who_still_owes()
    {
        var c   = Build(configJson: FeeConfig);
        var reg = await c.Svc.RegisterTeamAsync(c.OrgId, c.EventId, new RegisterTeamRequest
        {
            TeamName = "Topup", MaxPlayers = 4, Players = new() { P("A"), P("B") },
        });
        await c.Svc.MarkFeePaidAsync(c.OrgId, c.EventId, reg.Team.Id);
        var paidAt = c.Db.Players.First(p => p.TeamId == reg.Team.Id).EntryFeePaidAt;

        var agent = await c.Svc.RegisterFreeAgentAsync(c.OrgId, c.EventId,
            new RegisterFreeAgentRequest { Player = P("Late", "late2@x.com") });
        await c.Svc.AssignFreeAgentAsync(c.OrgId, c.EventId, new AssignFreeAgentRequest
        {
            PlayerId = agent.Player!.Id, TeamId = reg.Team.Id,
        });

        var team = await c.Svc.MarkFeePaidAsync(c.OrgId, c.EventId, reg.Team.Id);

        Assert.True(team.EntryFeePaid);
        Assert.Equal(3, team.PlayersPaid);
        // The already-paid golfers keep their original timestamp — re-marking is
        // not a re-charge, so it must not rewrite settled history.
        Assert.Equal(paidAt, c.Db.Players.First(p => p.TeamId == reg.Team.Id).EntryFeePaidAt);
    }

    [Fact]
    public async Task An_empty_team_never_reads_as_paid()
    {
        var c = Build(configJson: FeeConfig);
        var id = Guid.NewGuid();
        c.Db.Teams.Add(new Team
        {
            Id = id, EventId = c.EventId, Name = "Empty", MaxPlayers = 4, EntryFeePaid = true,
        });
        c.Db.SaveChanges();

        var team = await c.Svc.GetTeamAsync(c.OrgId, c.EventId, id);

        Assert.False(team.EntryFeePaid);
        Assert.Equal(0, team.PlayersPaid);
    }
}
