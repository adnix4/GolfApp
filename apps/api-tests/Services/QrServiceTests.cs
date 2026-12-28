using MaxLengthAttribute = System.ComponentModel.DataAnnotations.MaxLengthAttribute;
using System.Reflection;
using Xunit;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Players;
using GolfFundraiserPro.Api.Features.QR;
using WebAPI.Tests.Helpers;

namespace WebAPI.Tests.Services;

/// <summary>
/// QrService.GetAllAsync resolves each player check-in QR back to its golfer
/// with one roster query (it used to look players up one at a time), and the
/// signed player check-in token round-trips, fits its column, and rejects
/// tampering (D23, TT12). GenerateAsync and ScanAsync are covered end to end (T4).
/// </summary>
public class QrServiceTests
{
    [Fact]
    public async Task GetAll_names_every_player_checkin_qr()
    {
        var db      = InMemoryDbFactory.Create();
        var orgId   = Guid.NewGuid();
        var eventId = Guid.NewGuid();
        db.Organizations.Add(new Organization { Id = orgId, Name = "Acme", Slug = "acme" });
        db.Events.Add(new Event
        {
            Id = eventId, OrgId = orgId, Name = "Gala", EventCode = "GALA0001",
            Format = EventFormat.Scramble, StartType = EventStartType.Shotgun,
            Holes = 18, Status = EventStatus.Registration, ConfigJson = "{}",
        });
        var names = new[] { ("Ava", "Stone"), ("Ben", "Hart"), ("Cy", "Moss") };
        foreach (var (first, last) in names)
        {
            db.Players.Add(new Player
            {
                Id = Guid.NewGuid(), EventId = eventId, FirstName = first, LastName = last,
                Email = $"{first.ToLowerInvariant()}@example.com",
            });
        }
        await db.SaveChangesAsync();

        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["JWT_SECRET"] = new string('k', 64) })
            .Build();
        var svc = new QrService(db, config,
            new PlayerService(db, new NullRealTimeService(), NullLogger<PlayerService>.Instance),
            NullLogger<QrService>.Instance);

        await svc.GenerateAsync(orgId, eventId, new GenerateQrRequest { GenerateForAllPlayers = true });
        var all = await svc.GetAllAsync(orgId, eventId);

        var checkins = all.Where(q => q.QrType == nameof(QrType.PlayerCheckin)).ToList();
        Assert.Equal(3, checkins.Count);
        Assert.All(checkins, q => Assert.NotNull(q.PlayerId));
        Assert.Equal(
            names.Select(n => $"{n.Item1} {n.Item2}").OrderBy(n => n),
            checkins.Select(q => q.PlayerName).OrderBy(n => n));
    }

    // ── Event-level QRs and scanning (T4) ─────────────────────────────────────

    private sealed record Ctx(QrService Svc, ApplicationDbContext Db, Guid OrgId, Guid EventId, Guid PlayerId);

    private static async Task<Ctx> SeedAsync(EventStatus status = EventStatus.Active)
    {
        var db = InMemoryDbFactory.Create();
        var (orgId, eventId, teamId, playerId) = (Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid());
        db.Organizations.Add(new Organization { Id = orgId, Name = "Acme", Slug = "acme" });
        db.Events.Add(new Event
        {
            Id = eventId, OrgId = orgId, Name = "Gala", EventCode = "GALA0001",
            Format = EventFormat.Scramble, StartType = EventStartType.Shotgun,
            Holes = 18, Status = status, ConfigJson = "{}",
        });
        db.Teams.Add(new Team { Id = teamId, EventId = eventId, Name = "Eagles" });
        db.Players.Add(new Player
        {
            Id = playerId, EventId = eventId, TeamId = teamId,
            FirstName = "Ava", LastName = "Stone", Email = "ava@example.com",
        });
        await db.SaveChangesAsync();
        db.ChangeTracker.Clear();

        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["JWT_SECRET"] = Secret, ["APP_BASE_URL"] = "https://web.example/",
            })
            .Build();
        var svc = new QrService(db, config,
            new PlayerService(db, new NullRealTimeService(), NullLogger<PlayerService>.Instance),
            NullLogger<QrService>.Instance);
        return new Ctx(svc, db, orgId, eventId, playerId);
    }

    [Fact]
    public async Task Generate_defaults_to_join_leaderboard_and_donation()
    {
        var c = await SeedAsync();

        var res = await c.Svc.GenerateAsync(c.OrgId, c.EventId, new GenerateQrRequest());

        Assert.Equal(3, res.Count);
        Assert.Equal(
            new[] { "Donation", "EventJoin", "Leaderboard" },
            res.Created.Select(q => q.QrType).OrderBy(t => t));
        Assert.All(res.Created, q => Assert.Contains("<svg", q.SvgData));
    }

    [Fact]
    public async Task Generate_again_replaces_rather_than_duplicates()
    {
        var c = await SeedAsync();
        var request = new GenerateQrRequest { GenerateForAllPlayers = true };

        var first = await c.Svc.GenerateAsync(c.OrgId, c.EventId, request);
        await c.Svc.GenerateAsync(c.OrgId, c.EventId, request);

        var stored = c.Db.QrCodes.ToList();
        Assert.Equal(4, stored.Count);
        Assert.Empty(stored.Select(q => q.Id).Intersect(first.Created.Select(q => q.Id)));
    }

    [Fact]
    public async Task Generate_refuses_another_orgs_event()
    {
        var c = await SeedAsync();
        await Assert.ThrowsAsync<NotFoundException>(() =>
            c.Svc.GenerateAsync(Guid.NewGuid(), c.EventId, new GenerateQrRequest()));
        Assert.Empty(c.Db.QrCodes);
    }

    // Each URL must be a page apps/web really has: these get printed. Every type
    // used to share the event code as its token, so all but one scanned as another.
    [Theory]
    [InlineData(QrType.EventJoin,     "https://web.example/e/acme/GALA0001")]
    [InlineData(QrType.Leaderboard,   "https://web.example/e/acme/GALA0001/scores")]
    [InlineData(QrType.Donation,      "https://web.example/e/acme/GALA0001")]
    [InlineData(QrType.HoleChallenge, "https://web.example/e/acme/GALA0001")]
    [InlineData(QrType.AppDownload,   "https://web.example/e/acme/GALA0001/join")]
    public async Task Scan_redirects_each_type_to_its_own_page(QrType type, string url)
    {
        var c = await SeedAsync();
        var all = await c.Svc.GenerateAsync(c.OrgId, c.EventId, new GenerateQrRequest
        {
            Types = [QrType.EventJoin, QrType.Leaderboard, QrType.Donation, QrType.HoleChallenge, QrType.AppDownload],
        });
        Assert.Equal(5, all.Created.Select(q => q.Token).Distinct().Count());

        var scan = await c.Svc.ScanAsync(all.Created.Single(q => q.QrType == type.ToString()).Token);

        Assert.Equal("redirect", scan.Action);
        Assert.Equal(url, scan.RedirectUrl);
        Assert.Equal("Gala", scan.EventName);
        Assert.Equal(type switch
        {
            QrType.EventJoin     => "Redirecting to event registration.",
            QrType.Leaderboard   => "Redirecting to leaderboard.",
            QrType.Donation      => "Redirecting to donation page.",
            QrType.HoleChallenge => "Redirecting to hole challenge.",
            _                    => "Redirecting to app download.",
        }, scan.Message);
    }

    [Fact]
    public async Task Scan_reads_an_old_shared_token_as_the_join_code()
    {
        var c = await SeedAsync();
        foreach (var type in new[] { QrType.Donation, QrType.Leaderboard, QrType.EventJoin })
            c.Db.QrCodes.Add(new QrCode { Id = Guid.NewGuid(), EventId = c.EventId, QrType = type, Token = "GALA0001" });
        await c.Db.SaveChangesAsync();

        var scan = await c.Svc.ScanAsync("GALA0001");

        Assert.Equal("Redirecting to event registration.", scan.Message);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]   // never stored, e.g. emailed directly: the signature alone counts
    public async Task Scan_checks_a_golfer_in_once(bool stored)
    {
        var c = await SeedAsync();
        if (stored) await c.Svc.GenerateAsync(c.OrgId, c.EventId, new GenerateQrRequest { Types = [QrType.PlayerCheckin] });
        var token = QrService.BuildPlayerCheckinToken(c.PlayerId, c.EventId, Secret);

        var first = await c.Svc.ScanAsync(token);
        var again = await c.Svc.ScanAsync(token);

        Assert.Equal("checked_in", first.Action);
        Assert.Equal(("Ava Stone", "Eagles", "Gala"), (first.PlayerName, first.TeamName, first.EventName));
        Assert.Equal("already_in", again.Action);
        Assert.Equal(CheckInStatus.CheckedIn, c.Db.Players.Single().CheckInStatus);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]   // used to be swallowed into "not recognised or has expired"
    public async Task Scan_says_why_check_in_is_closed(bool stored)
    {
        var c = await SeedAsync(EventStatus.Registration);
        if (stored) await c.Svc.GenerateAsync(c.OrgId, c.EventId, new GenerateQrRequest { Types = [QrType.PlayerCheckin] });

        var ex = await Assert.ThrowsAsync<ValidationException>(() =>
            c.Svc.ScanAsync(QrService.BuildPlayerCheckinToken(c.PlayerId, c.EventId, Secret)));

        Assert.Contains("Active or Scoring", ex.Message);
        Assert.NotEqual(CheckInStatus.CheckedIn, c.Db.Players.Single().CheckInStatus);
    }

    [Fact]
    public async Task Scan_rejects_blank_unknown_and_foreign_tokens()
    {
        var c = await SeedAsync();
        await Assert.ThrowsAsync<ValidationException>(() => c.Svc.ScanAsync(" "));
        foreach (var token in new[]
        {
            "NOPE0000",
            QrService.BuildPlayerCheckinToken(Guid.NewGuid(), c.EventId, Secret),               // no such golfer
            QrService.BuildPlayerCheckinToken(c.PlayerId, c.EventId, Secret.Replace('k', 'j')), // forged
        })
        {
            var ex = await Assert.ThrowsAsync<ValidationException>(() => c.Svc.ScanAsync(token));
            Assert.Contains("not recognised", ex.Message);
        }
        Assert.NotEqual(CheckInStatus.CheckedIn, c.Db.Players.Single().CheckInStatus);
    }

    private const string Secret = "kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk";

    [Fact]
    public void Checkin_token_round_trips()
    {
        var playerId = Guid.NewGuid();
        var eventId  = Guid.NewGuid();

        var token = QrService.BuildPlayerCheckinToken(playerId, eventId, Secret);

        Assert.Equal((playerId, eventId), QrService.ParsePlayerCheckinToken(token, Secret));
    }

    [Fact]
    public void Checkin_token_fits_the_token_column()
    {
        // EF InMemory ignores MaxLength, so the 142-char token passed every test
        // and 500'd on Postgres. Check the length against the attribute itself.
        var max = typeof(QrCode).GetProperty(nameof(QrCode.Token))!
            .GetCustomAttribute<MaxLengthAttribute>()!.Length;

        var token = QrService.BuildPlayerCheckinToken(Guid.NewGuid(), Guid.NewGuid(), Secret);

        Assert.Equal(66, token.Length);
        Assert.True(token.Length <= max, $"token is {token.Length} chars, column is {max}");
    }

    [Fact]
    public void Checkin_token_rejects_a_tampered_or_foreign_token()
    {
        var token = QrService.BuildPlayerCheckinToken(Guid.NewGuid(), Guid.NewGuid(), Secret);
        var (pay, sig) = (token.Split('.')[0], token.Split('.')[1]);
        var otherPay = QrService.BuildPlayerCheckinToken(Guid.NewGuid(), Guid.NewGuid(), Secret).Split('.')[0];
        var flipped  = (sig[0] == 'A' ? "B" : "A") + sig[1..];

        Assert.Throws<ValidationException>(() =>
            QrService.ParsePlayerCheckinToken(token, Secret.Replace('k', 'j')));
        Assert.Throws<ValidationException>(() =>
            QrService.ParsePlayerCheckinToken($"{otherPay}.{sig}", Secret));
        Assert.Throws<ValidationException>(() =>
            QrService.ParsePlayerCheckinToken($"{pay}.{flipped}", Secret));
        Assert.Throws<ValidationException>(() =>
            QrService.ParsePlayerCheckinToken($"{pay}.{sig[..^2]}", Secret));
        Assert.Throws<ValidationException>(() =>
            QrService.ParsePlayerCheckinToken($"{pay}.{sig}.x", Secret));
        Assert.Throws<ValidationException>(() =>
            QrService.ParsePlayerCheckinToken("not a token", Secret));
    }
}
