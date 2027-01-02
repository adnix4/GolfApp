using System.Text.Json;
using Xunit;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using GolfFundraiserPro.Api.Common;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Emails;
using GolfFundraiserPro.Api.Features.Mobile;
using GolfFundraiserPro.Api.Features.QR;
using WebAPI.Tests.Helpers;

namespace WebAPI.Tests.Mobile;

/// <summary>
/// Tests for MobileService: the join flow, offline batch sync (incl. the
/// anti-injection session-token gate + conflict detection), the scorecard pull,
/// and the self-service profile edit (IDOR protection). In-memory EF Core, same
/// pattern as ScoreServiceIntegrationTests.
/// </summary>
public class MobileServiceTests
{
    private sealed class CapturingRealTime : NullRealTimeService
    {
        public int LeaderboardPublishes { get; private set; }
        public override Task PublishLeaderboardAsync(
            string eventCode, Guid eventId,
            IEnumerable<(Guid TeamId, string TeamName, short HoleNumber, short GrossScore)> acceptedScores,
            CancellationToken ct = default)
        {
            LeaderboardPublishes++;
            return Task.CompletedTask;
        }
    }

    /// <summary>Delivers to a list, so a test can count what reached the golfer.</summary>
    private sealed class InboxEmail(ApplicationDbContext db, IConfiguration config)
        : EmailService(db, config, NullLogger<EmailService>.Instance)
    {
        public List<string> Sent { get; } = [];
        /// <summary>Set to make every send fail this way.</summary>
        public Exception? Failure { get; set; }
        public override Task SendTransactionalAsync(
            string toEmail, string toName, string subject, string htmlBody, CancellationToken ct = default)
        {
            if (Failure is not null) return Task.FromException(Failure);
            Sent.Add(toEmail);
            return Task.CompletedTask;
        }
    }

    private sealed class World
    {
        public InboxEmail Inbox = null!;
        public ApplicationDbContext Db = null!;
        public MobileService Svc = null!;
        public CapturingRealTime Rt = null!;
        public Guid EventId;
        public Guid TeamId;
        public Guid PlayerId;
        public string PlayerEmail = "golfer@example.com";
        public string SessionToken = "session-token-123";
        public const string Code = "ABCD1234";
    }

    /// <summary>
    /// Seeds org + event (Scoring) + team + one team-assigned player with a session
    /// token. The player is pre-verified for the default deviceId ("mobile-app") so
    /// join tests that aren't about email verification get the full payload in one
    /// call; pass verifiedDevice: false to exercise the A3 verification challenge.
    /// The optional bypassCode wires JoinVerification:TestBypassCode into config.
    /// </summary>
    private const string JwtSecret = "test-secret";

    private static World Seed(
        EventStatus status = EventStatus.Scoring,
        bool mintToken = true,
        bool verifiedDevice = true,
        string? bypassCode = null)
    {
        var db = InMemoryDbFactory.Create();
        var rt = new CapturingRealTime();
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["JWT_SECRET"] = JwtSecret,
                ["JoinVerification:TestBypassCode"] = bypassCode,
            })
            .Build();
        var inbox = new InboxEmail(db, config);
        var w = new World
        {
            Db = db, Rt = rt,
            EventId = Guid.NewGuid(), TeamId = Guid.NewGuid(), PlayerId = Guid.NewGuid(),
            Inbox = inbox,
            Svc = new MobileService(db, rt, inbox, config, NullLogger<MobileService>.Instance,
                emailCap: new EmailCapLimiter(new ServiceCollection().BuildServiceProvider(), NullLogger<EmailCapLimiter>.Instance)),
        };

        db.Organizations.Add(new Organization { Id = Guid.NewGuid(), Name = "Test Org", Slug = "test" });
        var orgId = db.Organizations.Local.First().Id;

        db.Events.Add(new Event
        {
            Id = w.EventId, OrgId = orgId, Name = "Test Event", EventCode = World.Code,
            Format = EventFormat.Scramble, StartType = EventStartType.Shotgun,
            Holes = 18, Status = status, ConfigJson = "{}",
        });
        db.Teams.Add(new Team { Id = w.TeamId, EventId = w.EventId, Name = "Eagles", MaxPlayers = 4 });
        db.Players.Add(new Player
        {
            Id = w.PlayerId, EventId = w.EventId, TeamId = w.TeamId,
            FirstName = "Pat", LastName = "Golfer", Email = w.PlayerEmail,
            SessionToken = mintToken ? w.SessionToken : null,
            VerifiedDeviceId = verifiedDevice ? "mobile-app" : null,
        });
        db.SaveChanges();
        return w;
    }

    private static PendingScoreInput Pending(short hole, short gross, string? shots = null) =>
        new() { HoleNumber = hole, GrossScore = gross, PlayerShotsJson = shots };

    /// <summary>A playerShots map as the phone posts it — each value a total or a breakdown.</summary>
    private static Dictionary<string, JsonElement> PhoneShots(params (Guid Player, object Value)[] golfers) =>
        golfers.ToDictionary(g => g.Player.ToString(), g => JsonSerializer.SerializeToElement(g.Value));

    // ── UpdateSelfAsync — IDOR protection ─────────────────────────────────────────

    [Fact]
    public async Task UpdateSelf_applies_edits_with_a_valid_token()
    {
        var w = Seed();
        var dto = await w.Svc.UpdateSelfAsync(w.PlayerId, new UpdateSelfRequest
        {
            SessionToken = w.SessionToken, FirstName = "  Sam  ", LastName = "Smith", Phone = " (555) 867-5309 ",
        });

        Assert.Equal("Sam", dto.FirstName);     // trimmed
        Assert.Equal("Smith", dto.LastName);
        Assert.Equal("5558675309", dto.Phone);  // returned so Edit Profile can show it
        // Edit Profile replaces the phone's copy of the golfer with this answer.
        Assert.Equal(CheckInToken.Build(w.PlayerId, w.EventId, JwtSecret), dto.CheckInCode);
        var p = w.Db.Players.Single(p => p.Id == w.PlayerId);
        Assert.Equal("5558675309", p.Phone);     // stored as 10 digits
    }

    [Fact]
    public async Task UpdateSelf_rejects_a_malformed_phone_and_saves_nothing()
    {
        var w = Seed();
        await Assert.ThrowsAsync<ValidationException>(() => w.Svc.UpdateSelfAsync(w.PlayerId, new UpdateSelfRequest
        {
            SessionToken = w.SessionToken, FirstName = "Sam", Phone = "555-1234",
        }));

        var p = w.Db.Players.Single(p => p.Id == w.PlayerId);
        Assert.NotEqual("Sam", p.FirstName);
    }

    [Fact]
    public async Task UpdateSelf_clears_the_phone_with_an_empty_string()
    {
        var w = Seed();
        await w.Svc.UpdateSelfAsync(w.PlayerId, new UpdateSelfRequest { SessionToken = w.SessionToken, Phone = "5558675309" });
        await w.Svc.UpdateSelfAsync(w.PlayerId, new UpdateSelfRequest { SessionToken = w.SessionToken, Phone = "" });

        Assert.Null(w.Db.Players.Single(p => p.Id == w.PlayerId).Phone);
    }

    [Fact]
    public async Task UpdateSelf_leaves_unspecified_fields_unchanged()
    {
        var w = Seed();
        await w.Svc.UpdateSelfAsync(w.PlayerId, new UpdateSelfRequest
        {
            SessionToken = w.SessionToken, FirstName = "Sam", // LastName/Phone null
        });

        var p = w.Db.Players.Single(p => p.Id == w.PlayerId);
        Assert.Equal("Sam", p.FirstName);
        Assert.Equal("Golfer", p.LastName); // untouched
    }

    [Fact]
    public async Task UpdateSelf_rejects_a_wrong_token_with_NotFound_no_leak()
    {
        var w = Seed();
        await Assert.ThrowsAsync<NotFoundException>(() =>
            w.Svc.UpdateSelfAsync(w.PlayerId, new UpdateSelfRequest { SessionToken = "wrong", FirstName = "Hacker" }));

        Assert.Equal("Pat", w.Db.Players.Single(p => p.Id == w.PlayerId).FirstName); // not mutated
    }

    [Fact]
    public async Task UpdateSelf_fails_closed_when_player_has_no_token()
    {
        var w = Seed(mintToken: false);
        await Assert.ThrowsAsync<NotFoundException>(() =>
            w.Svc.UpdateSelfAsync(w.PlayerId, new UpdateSelfRequest { SessionToken = "anything", FirstName = "X" }));
    }

    [Fact]
    public async Task UpdateSelf_throws_NotFound_for_unknown_player()
    {
        var w = Seed();
        await Assert.ThrowsAsync<NotFoundException>(() =>
            w.Svc.UpdateSelfAsync(Guid.NewGuid(), new UpdateSelfRequest { SessionToken = w.SessionToken }));
    }

    // ── BatchSyncAsync — anti-injection token gate ────────────────────────────────

    private BatchSyncRequest SyncReq(World w, string token, string device, params PendingScoreInput[] scores) =>
        new() { EventId = w.EventId, TeamId = w.TeamId, SessionToken = token, DeviceId = device, Scores = scores.ToList() };

    [Fact]
    public async Task BatchSync_inserts_new_scores_with_a_valid_team_token()
    {
        var w = Seed();
        var res = await w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-A", Pending(1, 4), Pending(2, 5)));

        Assert.Equal(2, res.Accepted);
        Assert.Equal(0, res.Conflicts);
        Assert.Equal(2, w.Db.Scores.Count(s => s.TeamId == w.TeamId));
        Assert.Equal(ScoreSource.MobileSync, w.Db.Scores.First().Source);
    }

    [Fact]
    public async Task BatchSync_rejects_a_wrong_session_token_with_NotFound()
    {
        var w = Seed();
        await Assert.ThrowsAsync<NotFoundException>(() =>
            w.Svc.BatchSyncAsync(SyncReq(w, "not-the-token", "dev-A", Pending(1, 4))));

        Assert.Empty(w.Db.Scores); // nothing injected
    }

    [Fact]
    public async Task BatchSync_rejects_a_token_from_another_team()
    {
        var w = Seed();
        // A player on a different team with a different token.
        var otherTeam = Guid.NewGuid();
        w.Db.Teams.Add(new Team { Id = otherTeam, EventId = w.EventId, Name = "Birdies", MaxPlayers = 4 });
        w.Db.Players.Add(new Player
        {
            Id = Guid.NewGuid(), EventId = w.EventId, TeamId = otherTeam,
            FirstName = "Other", LastName = "Player", Email = "other@example.com",
            SessionToken = "other-team-token",
        });
        w.Db.SaveChanges();

        await Assert.ThrowsAsync<NotFoundException>(() =>
            w.Svc.BatchSyncAsync(SyncReq(w, "other-team-token", "dev-A", Pending(1, 4))));
    }

    [Fact]
    public async Task BatchSync_same_device_resync_overwrites()
    {
        var w = Seed();
        await w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-A", Pending(1, 4)));
        var res = await w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-A", Pending(1, 6)));

        Assert.Equal(1, res.Accepted);
        Assert.Equal(0, res.Conflicts);
        var score = w.Db.Scores.Single(s => s.TeamId == w.TeamId && s.HoleNumber == 1);
        Assert.Equal((short)6, score.GrossScore);
    }

    [Fact]
    public async Task BatchSync_different_device_same_value_is_accepted()
    {
        var w = Seed();
        await w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-A", Pending(1, 4)));
        var res = await w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-B", Pending(1, 4)));

        Assert.Equal(1, res.Accepted);
        Assert.Equal(0, res.Conflicts);
    }

    [Fact]
    public async Task BatchSync_different_device_different_value_flags_a_conflict()
    {
        var w = Seed();
        await w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-A", Pending(1, 4)));
        var res = await w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-B", Pending(1, 7)));

        Assert.Equal(0, res.Accepted);
        Assert.Equal(1, res.Conflicts);
        var score = w.Db.Scores.Single(s => s.TeamId == w.TeamId && s.HoleNumber == 1);
        Assert.Equal((short)4, score.GrossScore);   // authoritative value kept
        Assert.True(score.IsConflicted);
        Assert.Equal((short)7, score.ProposedScore); // golfer's value surfaced
    }

    // The desk imports a scorecard QR under the phone's card ID, not its device ID.
    [Theory]
    [InlineData("card-A", 1, 0, 6)]   // the phone that showed the card corrects its own hole
    [InlineData("card-B", 0, 1, 4)]   // another phone is still a conflict
    [InlineData(null, 0, 1, 4)]
    [InlineData("", 0, 1, 4)]
    public async Task BatchSync_recognises_a_hole_imported_from_its_own_QR(
        string? cardId, int accepted, int conflicts, short gross)
    {
        var w = Seed();
        w.Db.Scores.Add(new Score
        {
            Id = Guid.NewGuid(), EventId = w.EventId, TeamId = w.TeamId, HoleNumber = 1, GrossScore = 4,
            DeviceId = "card-A", Source = ScoreSource.QrTransfer, SubmittedAt = DateTime.UtcNow,
        });
        w.Db.SaveChanges();

        var res = await w.Svc.BatchSyncAsync(
            SyncReq(w, w.SessionToken, "dev-A", Pending(1, 6)) with { CardId = cardId });

        Assert.Equal((accepted, conflicts), (res.Accepted, res.Conflicts));
        Assert.Equal(gross, w.Db.Scores.Single().GrossScore);
    }

    [Fact]
    public async Task BatchSync_skips_out_of_range_holes()
    {
        var w = Seed();
        var res = await w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-A", Pending(0, 4), Pending(19, 4), Pending(5, 4)));

        Assert.Equal(1, res.Accepted); // only hole 5 within 1..18
        Assert.Single(w.Db.Scores);
    }

    [Fact]
    public async Task BatchSync_publishes_leaderboard_only_when_scores_are_accepted()
    {
        var w = Seed();
        await w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-A", Pending(1, 4)));
        Assert.Equal(1, w.Rt.LeaderboardPublishes);

        // A pure-conflict sync accepts nothing -> no publish.
        await w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-B", Pending(1, 7)));
        Assert.Equal(1, w.Rt.LeaderboardPublishes);
    }

    [Fact]
    public async Task BatchSync_rejects_when_event_not_active_or_scoring()
    {
        var w = Seed(status: EventStatus.Registration);
        await Assert.ThrowsAsync<ValidationException>(() =>
            w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-A", Pending(1, 4))));
    }

    [Fact]
    public async Task BatchSync_allows_draft_event_test_mode()
    {
        var w = Seed(status: EventStatus.Draft);
        var res = await w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-A", Pending(1, 4)));
        Assert.Equal(1, res.Accepted);
    }

    [Fact]
    public async Task BatchSync_throws_NotFound_for_unknown_event()
    {
        var w = Seed();
        var req = new BatchSyncRequest
        {
            EventId = Guid.NewGuid(), TeamId = w.TeamId, SessionToken = w.SessionToken,
            Scores = new() { Pending(1, 4) },
        };
        await Assert.ThrowsAsync<NotFoundException>(() => w.Svc.BatchSyncAsync(req));
    }

    [Fact]
    public async Task BatchSync_throws_NotFound_for_unknown_team()
    {
        var w = Seed();
        var req = new BatchSyncRequest
        {
            EventId = w.EventId, TeamId = Guid.NewGuid(), SessionToken = w.SessionToken,
            Scores = new() { Pending(1, 4) },
        };
        await Assert.ThrowsAsync<NotFoundException>(() => w.Svc.BatchSyncAsync(req));
    }

    // ── JoinAsync ─────────────────────────────────────────────────────────────────

    [Fact]
    public async Task Join_returns_team_payload_and_mints_a_session_token()
    {
        var w = Seed(mintToken: false);
        var res = await w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = w.PlayerEmail });

        Assert.False(string.IsNullOrEmpty(res.SessionToken));
        Assert.NotNull(res.Team);
        Assert.Equal(w.PlayerId, res.Player.Id);
        // token persisted to the player
        Assert.Equal(res.SessionToken, w.Db.Players.Single(p => p.Id == w.PlayerId).SessionToken);
    }

    [Fact]
    public async Task Join_payload_carries_check_in_and_card_state_for_self_and_teammates()
    {
        // The mobile auction screen gates its bid button on exactly these two
        // fields; a teammate projection that silently defaulted them to false
        // would misreport the roster.
        var w = Seed();
        var mate = new Player
        {
            Id = Guid.NewGuid(), EventId = w.EventId, TeamId = w.TeamId,
            FirstName = "Sam", LastName = "Teammate", Email = "sam@example.com",
            HasPaymentMethod = true, CheckInStatus = CheckInStatus.CheckedIn,
        };
        var self = w.Db.Players.Single(p => p.Id == w.PlayerId);
        self.CheckInStatus    = CheckInStatus.CheckedIn;
        self.HasPaymentMethod = false;
        w.Db.Players.Add(mate);
        w.Db.SaveChanges();

        var res = await w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = w.PlayerEmail });

        Assert.True(res.Player.IsCheckedIn);
        Assert.False(res.Player.HasPaymentMethod);
        // Your own check-in code only: nobody can show up with a teammate's.
        Assert.Equal(CheckInToken.Build(w.PlayerId, w.EventId, JwtSecret), res.Player.CheckInCode);
        Assert.All(res.Team!.Players, p => Assert.Null(p.CheckInCode));

        var mateDto = res.Team!.Players.Single(p => p.Id == mate.Id);
        Assert.True(mateDto.IsCheckedIn);
        Assert.True(mateDto.HasPaymentMethod);
    }

    [Fact]
    public async Task Join_reports_a_pending_golfer_as_not_checked_in()
    {
        var w = Seed();  // seeded player defaults to Pending / no card
        var res = await w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = w.PlayerEmail });

        Assert.False(res.Player.IsCheckedIn);
        Assert.False(res.Player.HasPaymentMethod);
    }

    [Fact]
    public async Task Join_reuses_an_existing_session_token()
    {
        var w = Seed(); // token already minted
        var res = await w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = w.PlayerEmail });
        Assert.Equal(w.SessionToken, res.SessionToken);
    }

    [Fact]
    public async Task Join_matches_email_case_insensitively_and_lowercases_code()
    {
        var w = Seed();
        var res = await w.Svc.JoinAsync(World.Code.ToLowerInvariant(),
            new JoinEventRequest { Email = w.PlayerEmail.ToUpperInvariant() });
        Assert.Equal(w.PlayerId, res.Player.Id);
    }

    [Fact]
    public async Task Join_rejects_cancelled_event()
    {
        var w = Seed(status: EventStatus.Cancelled);
        await Assert.ThrowsAsync<ValidationException>(() =>
            w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = w.PlayerEmail }));
    }

    [Fact]
    public async Task Join_is_allowed_after_the_round_completes()
    {
        // The round ending is not the fundraiser ending — the auction runs on into
        // the banquet, and the auction API has no event-status coupling at all.
        // Refusing to join here would lock a late guest out of bidding entirely.
        var w = Seed(status: EventStatus.Completed);

        var res = await w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = w.PlayerEmail });

        Assert.False(string.IsNullOrEmpty(res.SessionToken));
        Assert.Equal(w.PlayerId, res.Player.Id);
    }

    [Fact]
    public async Task Guest_joins_straight_in_rather_than_waiting_for_a_team()
    {
        // A guest is team-less by design, not by queue position — unlike a free
        // agent there is nothing to await, so the app must not park them on the
        // "waiting for assignment" screen (which never persists the session).
        var w = Seed(status: EventStatus.Scoring);
        var guest = new Player
        {
            Id = Guid.NewGuid(), EventId = w.EventId, TeamId = null,
            FirstName = "Sam", LastName = "Guest", Email = "guest@example.com",
            RegistrationType = RegistrationType.Attendee,
            VerifiedDeviceId = "mobile-app",
        };
        w.Db.Players.Add(guest);
        w.Db.SaveChanges();

        var res = await w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = "guest@example.com" });

        Assert.True(res.IsGuest);
        Assert.False(res.AwaitingAssignment);
        Assert.Null(res.Team);
        Assert.False(string.IsNullOrEmpty(res.SessionToken));
    }

    [Fact]
    public async Task Free_agent_is_still_blocked_once_the_round_starts()
    {
        // The guest exemption must not weaken the guard for golfers, who really
        // do need a team before they can score.
        var w = Seed(status: EventStatus.Scoring);
        var agent = new Player
        {
            Id = Guid.NewGuid(), EventId = w.EventId, TeamId = null,
            FirstName = "Free", LastName = "Agent", Email = "agent@example.com",
            RegistrationType = RegistrationType.FreeAgent,
            VerifiedDeviceId = "mobile-app",
        };
        w.Db.Players.Add(agent);
        w.Db.SaveChanges();

        await Assert.ThrowsAsync<ValidationException>(() =>
            w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = "agent@example.com" }));
    }

    [Fact]
    public async Task Join_unknown_email_throws_NotFound()
    {
        var w = Seed();
        await Assert.ThrowsAsync<NotFoundException>(() =>
            w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = "nobody@example.com" }));
    }

    [Fact]
    public async Task Join_unknown_event_code_throws_NotFound()
    {
        var w = Seed();
        await Assert.ThrowsAsync<NotFoundException>(() =>
            w.Svc.JoinAsync("ZZZZ9999", new JoinEventRequest { Email = w.PlayerEmail }));
    }

    [Fact]
    public async Task Join_free_agent_in_registration_awaits_assignment()
    {
        var w = Seed(status: EventStatus.Registration);
        // Free agent: no team, email stored lowercase (the lookup lowercases the input).
        w.Db.Players.Add(new Player
        {
            Id = Guid.NewGuid(), EventId = w.EventId, TeamId = null,
            FirstName = "Free", LastName = "Agent", Email = "free@example.com",
            VerifiedDeviceId = "mobile-app",
        });
        w.Db.SaveChanges();

        var res = await w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = "free@example.com" });

        Assert.True(res.AwaitingAssignment);
        Assert.Null(res.Team);
        Assert.False(string.IsNullOrEmpty(res.SessionToken));
    }

    [Fact]
    public async Task Join_free_agent_after_scoring_starts_is_blocked()
    {
        var w = Seed(status: EventStatus.Scoring);
        w.Db.Players.Add(new Player
        {
            Id = Guid.NewGuid(), EventId = w.EventId, TeamId = null,
            FirstName = "Free", LastName = "Agent", Email = "free@example.com",
        });
        w.Db.SaveChanges();

        await Assert.ThrowsAsync<ValidationException>(() =>
            w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = "free@example.com" }));
    }

    [Fact]
    public async Task Join_reflects_offlineMode_from_event_config()
    {
        var w = Seed();
        w.Db.Events.Single(e => e.Id == w.EventId).ConfigJson = "{\"offlineMode\":true}";
        w.Db.SaveChanges();

        var res = await w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = w.PlayerEmail });
        Assert.True(res.Event.OfflineMode);
    }

    // ── JoinAsync — A3 email verification ─────────────────────────────────────────

    [Fact]
    public async Task Join_from_unverified_device_challenges_instead_of_minting_a_token()
    {
        var w = Seed(mintToken: false, verifiedDevice: false);
        var res = await w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = w.PlayerEmail });

        Assert.True(res.VerificationRequired);
        Assert.True(string.IsNullOrEmpty(res.SessionToken)); // no capability handed out

        var p = w.Db.Players.Single(p => p.Id == w.PlayerId);
        Assert.Null(p.SessionToken);                          // token NOT minted
        Assert.Matches(@"^\d{6}$", p.VerificationCode);       // 6-digit code stored
        Assert.NotNull(p.VerificationExpiresAt);
        Assert.True(p.VerificationExpiresAt > DateTime.UtcNow);
    }

    [Fact]
    public async Task Join_with_the_emailed_code_verifies_and_returns_the_payload()
    {
        var w = Seed(mintToken: false, verifiedDevice: false);
        await w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = w.PlayerEmail, DeviceId = "dev-1" });
        var code = w.Db.Players.Single(p => p.Id == w.PlayerId).VerificationCode!;

        var res = await w.Svc.JoinAsync(World.Code, new JoinEventRequest
        {
            Email = w.PlayerEmail, DeviceId = "dev-1", VerificationCode = code,
        });

        Assert.False(res.VerificationRequired);
        Assert.False(string.IsNullOrEmpty(res.SessionToken));

        var p = w.Db.Players.Single(p => p.Id == w.PlayerId);
        Assert.Equal("dev-1", p.VerifiedDeviceId); // device remembered
        Assert.Null(p.VerificationCode);           // one-time code consumed

        // Rejoin from the SAME device skips the challenge entirely
        var again = await w.Svc.JoinAsync(World.Code, new JoinEventRequest
        {
            Email = w.PlayerEmail, DeviceId = "dev-1",
        });
        Assert.False(again.VerificationRequired);
        Assert.Equal(res.SessionToken, again.SessionToken);
    }

    [Fact]
    public async Task Join_with_a_wrong_code_throws_and_counts_the_attempt()
    {
        var w = Seed(verifiedDevice: false);
        await w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = w.PlayerEmail });

        await Assert.ThrowsAsync<ValidationException>(() =>
            w.Svc.JoinAsync(World.Code, new JoinEventRequest
            {
                Email = w.PlayerEmail, VerificationCode = "000001",
            }));

        var p = w.Db.Players.Single(p => p.Id == w.PlayerId);
        Assert.Equal((short)1, p.VerificationAttempts);
        Assert.NotNull(p.VerificationCode); // still pending — golfer can retry
    }

    [Fact]
    public async Task Join_invalidates_the_code_after_too_many_wrong_attempts()
    {
        var w = Seed(verifiedDevice: false);
        await w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = w.PlayerEmail });
        var realCode = w.Db.Players.Single(p => p.Id == w.PlayerId).VerificationCode!;
        var wrong = realCode == "000001" ? "000002" : "000001";

        for (var i = 0; i < 5; i++)
            await Assert.ThrowsAsync<ValidationException>(() =>
                w.Svc.JoinAsync(World.Code, new JoinEventRequest
                {
                    Email = w.PlayerEmail, VerificationCode = wrong,
                }));

        // 6th try hits the attempt limit and invalidates the pending code —
        // even the REAL code no longer works until a new one is requested.
        await Assert.ThrowsAsync<ValidationException>(() =>
            w.Svc.JoinAsync(World.Code, new JoinEventRequest
            {
                Email = w.PlayerEmail, VerificationCode = realCode,
            }));
        Assert.Null(w.Db.Players.Single(p => p.Id == w.PlayerId).VerificationCode);
    }

    // ── EA7: code emails can't be used to flood an inbox ──────────────────────────

    private static Player Golfer(World w) => w.Db.Players.Single(p => p.Id == w.PlayerId);

    /// <summary>Moves the last code email into the past, as waiting does.</summary>
    private static void LetTimePass(World w, TimeSpan by)
    {
        Golfer(w).VerificationExpiresAt -= by;
        w.Db.SaveChanges();
    }

    [Fact]
    public async Task Join_sends_one_code_however_often_it_is_asked_within_a_minute()
    {
        var w   = Seed(verifiedDevice: false);
        var ask = new JoinEventRequest { Email = w.PlayerEmail };
        var first = await w.Svc.JoinAsync(World.Code, ask);
        var code  = Golfer(w).VerificationCode!;
        Golfer(w).VerificationAttempts = 3;

        for (var i = 0; i < 5; i++)
        {
            var again = await w.Svc.JoinAsync(World.Code, ask);
            Assert.True(again.VerificationRequired);
            Assert.InRange(again.VerificationResendSeconds!.Value, 1, 60);
        }

        Assert.Null(first.VerificationResendSeconds);
        Assert.Single(w.Inbox.Sent);
        Assert.Equal((short)3, Golfer(w).VerificationAttempts); // no fresh guesses
        var joined = await w.Svc.JoinAsync(World.Code, ask with { VerificationCode = code });
        Assert.False(joined.VerificationRequired);              // the emailed code still works
    }

    [Fact]
    public async Task Join_sends_a_new_code_once_the_minute_has_passed()
    {
        var w   = Seed(verifiedDevice: false);
        var ask = new JoinEventRequest { Email = w.PlayerEmail };
        await w.Svc.JoinAsync(World.Code, ask);
        LetTimePass(w, TimeSpan.FromSeconds(61));

        var again = await w.Svc.JoinAsync(World.Code, ask);

        Assert.Null(again.VerificationResendSeconds);
        Assert.Equal(2, w.Inbox.Sent.Count);
    }

    [Fact]
    public async Task Join_makes_a_guesser_wait_for_the_next_code()
    {
        var w   = Seed(verifiedDevice: false);
        var ask = new JoinEventRequest { Email = w.PlayerEmail };
        await w.Svc.JoinAsync(World.Code, ask);
        var wrong = ask with { VerificationCode = Golfer(w).VerificationCode == "000001" ? "000002" : "000001" };
        for (var i = 0; i < 6; i++)
            await Assert.ThrowsAsync<ValidationException>(() => w.Svc.JoinAsync(World.Code, wrong));

        await Assert.ThrowsAsync<ValidationException>(() => w.Svc.JoinAsync(World.Code, ask));
        Assert.Single(w.Inbox.Sent);

        LetTimePass(w, TimeSpan.FromSeconds(61));
        Assert.True((await w.Svc.JoinAsync(World.Code, ask)).VerificationRequired);
        Assert.Equal(2, w.Inbox.Sent.Count);
    }

    [Fact]
    public async Task Join_stops_emailing_an_address_after_the_hourly_cap()
    {
        var w   = Seed(verifiedDevice: false);
        var ask = new JoinEventRequest { Email = w.PlayerEmail };
        for (var i = 0; i < EmailCapLimiter.JoinCodesPerHour; i++)
        {
            await w.Svc.JoinAsync(World.Code, ask);
            LetTimePass(w, TimeSpan.FromSeconds(61));
        }

        // The last code is still live, so the golfer can go on and type it.
        var capped = await w.Svc.JoinAsync(World.Code, ask);
        Assert.True(capped.VerificationResendSeconds > 60);

        LetTimePass(w, TimeSpan.FromMinutes(10));
        await Assert.ThrowsAsync<ValidationException>(() => w.Svc.JoinAsync(World.Code, ask));
        Assert.Equal(EmailCapLimiter.JoinCodesPerHour, w.Inbox.Sent.Count);
    }

    [Fact]
    public async Task Join_allows_an_immediate_resend_when_the_email_failed()
    {
        var w   = Seed(verifiedDevice: false);
        var ask = new JoinEventRequest { Email = w.PlayerEmail };
        w.Inbox.Failure = new InvalidOperationException("SendGrid error (401)");
        // More failures than the hourly cap: a refused email must not count toward it.
        for (var i = 0; i <= EmailCapLimiter.JoinCodesPerHour; i++)
        {
            var ex = await Assert.ThrowsAsync<ValidationException>(() => w.Svc.JoinAsync(World.Code, ask));
            Assert.Contains("couldn't email your code", ex.Message);
        }

        w.Inbox.Failure = null;
        var again = await w.Svc.JoinAsync(World.Code, ask);

        Assert.True(again.VerificationRequired);
        Assert.Null(again.VerificationResendSeconds);
        Assert.Single(w.Inbox.Sent);
    }

    [Fact]
    public async Task Join_keeps_the_code_already_emailed_when_a_resend_is_refused()
    {
        var w   = Seed(verifiedDevice: false);
        var ask = new JoinEventRequest { Email = w.PlayerEmail };
        await w.Svc.JoinAsync(World.Code, ask);
        var emailed = Golfer(w).VerificationCode!;
        Golfer(w).VerificationAttempts = 3;
        LetTimePass(w, TimeSpan.FromSeconds(61));

        w.Inbox.Failure = new InvalidOperationException("SendGrid error (429)");
        await Assert.ThrowsAsync<ValidationException>(() => w.Svc.JoinAsync(World.Code, ask));

        Assert.Equal((short)3, Golfer(w).VerificationAttempts); // no fresh guesses either
        Assert.False((await w.Svc.JoinAsync(World.Code, ask with { VerificationCode = emailed })).VerificationRequired);
    }

    [Fact]
    public async Task Join_keeps_the_new_code_when_the_send_timed_out_because_it_may_still_arrive()
    {
        var w   = Seed(verifiedDevice: false);
        var ask = new JoinEventRequest { Email = w.PlayerEmail };
        w.Inbox.Failure = new TaskCanceledException();
        await Assert.ThrowsAsync<ValidationException>(() => w.Svc.JoinAsync(World.Code, ask));

        var late = Golfer(w).VerificationCode!;
        Assert.False((await w.Svc.JoinAsync(World.Code, ask with { VerificationCode = late })).VerificationRequired);
    }

    [Fact]
    public async Task Join_still_asks_for_a_code_when_the_send_fails_but_the_test_bypass_is_set()
    {
        var w = Seed(verifiedDevice: false, bypassCode: "999999");
        w.Inbox.Failure = new InvalidOperationException("SENDGRID_API_KEY not configured.");

        var res = await w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = w.PlayerEmail });

        Assert.True(res.VerificationRequired);
    }

    [Fact]
    public async Task Join_rejects_an_expired_code()
    {
        var w = Seed(verifiedDevice: false);
        await w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = w.PlayerEmail });

        var p = w.Db.Players.Single(p => p.Id == w.PlayerId);
        var code = p.VerificationCode!;
        p.VerificationExpiresAt = DateTime.UtcNow.AddMinutes(-1);
        w.Db.SaveChanges();

        await Assert.ThrowsAsync<ValidationException>(() =>
            w.Svc.JoinAsync(World.Code, new JoinEventRequest
            {
                Email = w.PlayerEmail, VerificationCode = code,
            }));
    }

    [Fact]
    public async Task Join_accepts_the_test_bypass_code_when_configured()
    {
        var w = Seed(mintToken: false, verifiedDevice: false, bypassCode: "999999");

        var res = await w.Svc.JoinAsync(World.Code, new JoinEventRequest
        {
            Email = w.PlayerEmail, DeviceId = "dev-1", VerificationCode = "999999",
        });

        Assert.False(res.VerificationRequired);
        Assert.False(string.IsNullOrEmpty(res.SessionToken));
        Assert.Equal("dev-1", w.Db.Players.Single(p => p.Id == w.PlayerId).VerifiedDeviceId);
    }

    [Fact]
    public async Task Join_rejects_the_test_bypass_code_when_not_configured()
    {
        var w = Seed(verifiedDevice: false); // no bypass in config (production posture)
        await Assert.ThrowsAsync<ValidationException>(() =>
            w.Svc.JoinAsync(World.Code, new JoinEventRequest
            {
                Email = w.PlayerEmail, VerificationCode = "999999",
            }));
    }

    [Fact]
    public async Task Join_skips_verification_for_draft_test_mode_events()
    {
        var w = Seed(status: EventStatus.Draft, mintToken: false, verifiedDevice: false);
        var res = await w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = w.PlayerEmail });

        Assert.False(res.VerificationRequired);
        Assert.False(string.IsNullOrEmpty(res.SessionToken));
    }

    [Fact]
    public async Task Join_challenges_an_unverified_free_agent_before_minting_a_token()
    {
        var w = Seed(status: EventStatus.Registration);
        var freeAgentId = Guid.NewGuid();
        w.Db.Players.Add(new Player
        {
            Id = freeAgentId, EventId = w.EventId, TeamId = null,
            FirstName = "Free", LastName = "Agent", Email = "free@example.com",
        });
        w.Db.SaveChanges();

        var res = await w.Svc.JoinAsync(World.Code, new JoinEventRequest { Email = "free@example.com" });

        Assert.True(res.VerificationRequired);
        Assert.False(res.AwaitingAssignment);
        Assert.Null(w.Db.Players.Single(p => p.Id == freeAgentId).SessionToken);
    }

    // ── GetTeamScoresAsync ────────────────────────────────────────────────────────

    [Fact]
    public async Task GetTeamScores_returns_holes_in_order_with_conflict_state()
    {
        var w = Seed();
        await w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-A", Pending(3, 5), Pending(1, 4)));
        await w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-B", Pending(1, 7))); // conflict on hole 1

        var res = await w.Svc.GetTeamScoresAsync(World.Code, w.TeamId);

        Assert.Equal(new short[] { 1, 3 }, res.Holes.Select(h => h.HoleNumber).ToArray());
        var hole1 = res.Holes.First(h => h.HoleNumber == 1);
        Assert.True(hole1.IsConflicted);
        Assert.Equal((short)7, hole1.ProposedScore);
    }

    [Fact]
    public async Task GetTeamScores_returns_each_golfers_breakdown_or_admin_total()
    {
        var w = Seed();
        var other = Guid.NewGuid();
        await w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-A",
            new PendingScoreInput
            {
                HoleNumber  = 1,
                GrossScore  = 1,
                PlayerShots = PhoneShots(
                    (w.PlayerId, new { drive = 1, approach = 1, putt = 1 }),
                    (other, 2)),              // organizer total the phone kept as is
            },
            Pending(2, 4)));                  // no breakdown at all

        var res = await w.Svc.GetTeamScoresAsync(World.Code, w.TeamId);

        var hole1 = res.Holes.Single(h => h.HoleNumber == 1);
        Assert.Equal((short)5, hole1.GrossScore);   // scramble: 3 + 2, recomputed
        // Serialized as the phone reads it.
        var wire = JsonSerializer.Serialize(hole1.PlayerShots);
        Assert.Equal(
            $$"""{"{{w.PlayerId}}":{"drive":1,"approach":1,"putt":1},"{{other}}":2}""",
            wire);
        Assert.Null(res.Holes.Single(h => h.HoleNumber == 2).PlayerShots);
    }

    [Fact]
    public async Task BatchSync_stores_the_breakdown_canonically_and_drops_bad_golfers()
    {
        var w = Seed();
        var bad = Guid.NewGuid();
        await w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-A", new PendingScoreInput
        {
            HoleNumber  = 1,
            GrossScore  = 99,
            PlayerShots = PhoneShots(
                (w.PlayerId, new { putt = 2, drive = 1, approach = 1 }),
                (bad, new { drive = -3, approach = 0, putt = 0 })),
        }));

        var row = w.Db.Scores.Single(s => s.TeamId == w.TeamId);
        Assert.Equal($$$"""{"{{{w.PlayerId}}}":{"drive":1,"approach":1,"putt":2}}""", row.PlayerShotsJson);
        Assert.Equal((short)4, row.GrossScore);
    }

    [Fact]
    public async Task BatchSync_resplitting_an_admin_total_without_changing_it_is_not_a_conflict()
    {
        // Mobile "Edit" on an organizer-entered golfer opens the same total as
        // a drive/approach split. Same gross -> accepted, no approval needed.
        var w = Seed();
        w.Db.Scores.Add(new Score
        {
            Id = Guid.NewGuid(), EventId = w.EventId, TeamId = w.TeamId, HoleNumber = 1,
            GrossScore = 4, PlayerShotsJson = $$"""{"{{w.PlayerId}}":4}""",
            DeviceId = "admin-desk", Source = ScoreSource.AdminEntry, SubmittedAt = DateTime.UtcNow,
        });
        w.Db.SaveChanges();

        var res = await w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-A", new PendingScoreInput
        {
            HoleNumber  = 1,
            GrossScore  = 4,
            PlayerShots = PhoneShots((w.PlayerId, new { drive = 1, approach = 3, putt = 0 })),
        }));

        Assert.Equal(1, res.Accepted);
        Assert.Equal(0, res.Conflicts);
        var row = w.Db.Scores.Single(s => s.TeamId == w.TeamId);
        Assert.False(row.IsConflicted);
        Assert.Contains("\"approach\":3", row.PlayerShotsJson);
    }

    [Fact]
    public async Task GetTeamScores_unknown_event_throws_NotFound()
    {
        var w = Seed();
        await Assert.ThrowsAsync<NotFoundException>(() => w.Svc.GetTeamScoresAsync("ZZZZ9999", w.TeamId));
    }

    [Fact]
    public async Task GetTeamScores_team_not_in_event_throws_NotFound()
    {
        var w = Seed();
        await Assert.ThrowsAsync<NotFoundException>(() => w.Svc.GetTeamScoresAsync(World.Code, Guid.NewGuid()));
    }

    // ── ListActiveEventsAsync ─────────────────────────────────────────────────────

    [Fact]
    public async Task ListActiveEvents_includes_open_statuses_and_excludes_draft_completed()
    {
        var w = Seed(status: EventStatus.Active);
        var orgId = w.Db.Organizations.Local.First().Id;
        w.Db.Events.Add(new Event
        {
            Id = Guid.NewGuid(), OrgId = orgId, Name = "Draft One", EventCode = "DRFT0001",
            Format = EventFormat.Scramble, StartType = EventStartType.Shotgun, Holes = 18,
            Status = EventStatus.Draft, ConfigJson = "{}",
        });
        w.Db.SaveChanges();

        var list = await w.Svc.ListActiveEventsAsync();

        Assert.Contains(list, e => e.Id == w.EventId);
        Assert.DoesNotContain(list, e => e.Name == "Draft One");
    }

    // ── U8: format-aware sync ─────────────────────────────────────────────────────

    [Fact]
    public async Task BatchSync_reads_the_breakdown_the_phone_actually_sends()
    {
        // The app posts `playerShots: { id: n }` (an object), not the
        // playerShotsJson string. Before U8 nothing bound it, so every phone
        // breakdown was dropped.
        var w = Seed();
        w.Db.Events.Single(e => e.Id == w.EventId).Format = EventFormat.BestBall;
        w.Db.SaveChanges();
        var other = Guid.NewGuid();

        var res = await w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-A", new PendingScoreInput
        {
            HoleNumber  = 1,
            GrossScore  = 9,     // an old build's scramble-style sum
            PlayerShots = PhoneShots((w.PlayerId, 4), (other, 5)),
        }));

        Assert.Equal(1, res.Accepted);
        var row = w.Db.Scores.Single(s => s.TeamId == w.TeamId);
        Assert.Equal(4, row.GrossScore);                     // lowest ball
        Assert.Contains(w.PlayerId.ToString(), row.PlayerShotsJson);
    }

    [Fact]
    public async Task BatchSync_accepts_a_foursome_aggregate_above_the_old_single_ball_cap()
    {
        var w = Seed();
        w.Db.Events.Single(e => e.Id == w.EventId).Format = EventFormat.Stroke;
        w.Db.SaveChanges();

        var res = await w.Svc.BatchSyncAsync(SyncReq(w, w.SessionToken, "dev-A", new PendingScoreInput
        {
            HoleNumber  = 1,
            GrossScore  = 24,
            PlayerShots = PhoneShots(Enumerable.Range(0, 4).Select(_ => (Guid.NewGuid(), (object)6)).ToArray()),
        }));

        Assert.Equal(1, res.Accepted);
        Assert.Equal(24, w.Db.Scores.Single(s => s.TeamId == w.TeamId).GrossScore);
    }
}
