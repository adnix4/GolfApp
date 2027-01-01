using MaxLengthAttribute = System.ComponentModel.DataAnnotations.MaxLengthAttribute;
using System.Reflection;
using Xunit;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.QR;
using WebAPI.Tests.Helpers;

namespace WebAPI.Tests.Services;

/// <summary>
/// QrService.GetAllAsync resolves each player check-in QR back to its golfer
/// with one roster query (it used to look players up one at a time), and the
/// signed player check-in token round-trips, fits its column, and rejects
/// tampering (D23, TT12). GenerateAsync and ScanAsync are covered end to end (T4).
/// Only signed-in staff act on a check-in QR (QR1).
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
        var svc = new QrService(db, config, NullLogger<QrService>.Instance);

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
        var svc = new QrService(db, config, NullLogger<QrService>.Instance);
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

    // An anonymous GET must never check anyone in: a link preview would (QR1).
    [Theory]
    [InlineData(true,  "event staff")]
    [InlineData(false, "not recognised")]   // never stored, as in the app and emails
    public async Task The_public_scan_checks_nobody_in(bool stored, string message)
    {
        var c = await SeedAsync();
        if (stored) await c.Svc.GenerateAsync(c.OrgId, c.EventId, new GenerateQrRequest { Types = [QrType.PlayerCheckin] });

        var ex = await Assert.ThrowsAsync<ValidationException>(() =>
            c.Svc.ScanAsync(CheckInToken.Build(c.PlayerId, c.EventId, Secret)));

        Assert.Contains(message, ex.Message);
        Assert.NotEqual(CheckInStatus.CheckedIn, c.Db.Players.Single().CheckInStatus);
    }

    [Fact]
    public async Task Scan_rejects_blank_and_unknown_tokens()
    {
        var c = await SeedAsync();
        await Assert.ThrowsAsync<ValidationException>(() => c.Svc.ScanAsync(" "));
        var ex = await Assert.ThrowsAsync<ValidationException>(() => c.Svc.ScanAsync("NOPE0000"));
        Assert.Contains("not recognised", ex.Message);
    }

    // ── Staff scanning a golfer's code (QR1) ──────────────────────────────────

    [Fact]
    public async Task Staff_lookup_names_the_golfer_without_checking_them_in()
    {
        var c = await SeedAsync();

        var found = await c.Svc.FindGolferAsync(c.OrgId, c.EventId, CheckInToken.Build(c.PlayerId, c.EventId, Secret));

        Assert.Equal((c.PlayerId, "Ava", "Eagles"), (found.Player.Id, found.Player.FirstName, found.TeamName));
        Assert.Equal("Pending", found.Player.CheckInStatus);
        Assert.Equal(CheckInStatus.Pending, c.Db.Players.Single().CheckInStatus);
    }

    [Fact]
    public async Task Staff_lookup_finds_a_guest_with_no_team()
    {
        var c = await SeedAsync();
        c.Db.Players.Single().TeamId = null;
        await c.Db.SaveChangesAsync();

        var found = await c.Svc.FindGolferAsync(c.OrgId, c.EventId, CheckInToken.Build(c.PlayerId, c.EventId, Secret));

        Assert.Null(found.TeamName);
    }

    [Fact]
    public async Task Staff_lookup_refuses_forged_foreign_and_removed_golfers()
    {
        var c = await SeedAsync();
        Task Find(string token, Guid? orgId = null) => c.Svc.FindGolferAsync(orgId ?? c.OrgId, c.EventId, token);

        await Assert.ThrowsAsync<ValidationException>(() => Find(CheckInToken.Build(c.PlayerId, c.EventId, Secret.Replace('k', 'j'))));
        await Assert.ThrowsAsync<ValidationException>(() => Find("GALA0001"));
        var other = await Assert.ThrowsAsync<ValidationException>(() => Find(CheckInToken.Build(c.PlayerId, Guid.NewGuid(), Secret)));
        Assert.Contains("different event", other.Message);
        await Assert.ThrowsAsync<NotFoundException>(() => Find(CheckInToken.Build(Guid.NewGuid(), c.EventId, Secret)));
        // Another organization's staff get the same answer as for no such event.
        await Assert.ThrowsAsync<NotFoundException>(() => Find(CheckInToken.Build(c.PlayerId, c.EventId, Secret), Guid.NewGuid()));
    }

    [Fact]
    public async Task The_emailed_image_is_drawn_only_for_a_signed_token()
    {
        var c = await SeedAsync();

        var png = c.Svc.GetCheckInQrPng(CheckInToken.Build(c.PlayerId, c.EventId, Secret));

        Assert.Equal(new byte[] { 0x89, 0x50, 0x4E, 0x47 }, png[..4]);
        Assert.Throws<ValidationException>(() => c.Svc.GetCheckInQrPng("https://evil.example"));
    }

    private const string Secret = "kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk";

    [Fact]
    public void Checkin_token_round_trips()
    {
        var playerId = Guid.NewGuid();
        var eventId  = Guid.NewGuid();

        var token = CheckInToken.Build(playerId, eventId, Secret);

        Assert.Equal((playerId, eventId), CheckInToken.Parse(token, Secret));
    }

    [Fact]
    public void Checkin_token_fits_the_token_column()
    {
        // EF InMemory ignores MaxLength, so the 142-char token passed every test
        // and 500'd on Postgres. Check the length against the attribute itself.
        var max = typeof(QrCode).GetProperty(nameof(QrCode.Token))!
            .GetCustomAttribute<MaxLengthAttribute>()!.Length;

        var token = CheckInToken.Build(Guid.NewGuid(), Guid.NewGuid(), Secret);

        Assert.Equal(66, token.Length);
        Assert.True(token.Length <= max, $"token is {token.Length} chars, column is {max}");
    }

    [Fact]
    public void Checkin_token_rejects_a_tampered_or_foreign_token()
    {
        var token = CheckInToken.Build(Guid.NewGuid(), Guid.NewGuid(), Secret);
        var (pay, sig) = (token.Split('.')[0], token.Split('.')[1]);
        var otherPay = CheckInToken.Build(Guid.NewGuid(), Guid.NewGuid(), Secret).Split('.')[0];
        var flipped  = (sig[0] == 'A' ? "B" : "A") + sig[1..];

        Assert.Throws<ValidationException>(() =>
            CheckInToken.Parse(token, Secret.Replace('k', 'j')));
        Assert.Throws<ValidationException>(() =>
            CheckInToken.Parse($"{otherPay}.{sig}", Secret));
        Assert.Throws<ValidationException>(() =>
            CheckInToken.Parse($"{pay}.{flipped}", Secret));
        Assert.Throws<ValidationException>(() =>
            CheckInToken.Parse($"{pay}.{sig[..^2]}", Secret));
        Assert.Throws<ValidationException>(() =>
            CheckInToken.Parse($"{pay}.{sig}.x", Secret));
        Assert.Throws<ValidationException>(() =>
            CheckInToken.Parse("not a token", Secret));
    }
}
