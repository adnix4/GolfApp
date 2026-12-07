using System.Reflection;
using Microsoft.AspNetCore.Authorization;
using Xunit;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Awards;
using WebAPI.Tests.Helpers;

namespace WebAPI.Tests.Awards;

/// <summary>
/// AwardsService: catalog defaults, saving names / on-off / winner picks,
/// which holes are read, and the endpoint policies.
/// </summary>
public class AwardsServiceTests
{
    private sealed class Ctx
    {
        public ApplicationDbContext Db = null!;
        public AwardsService Svc = null!;
        public Guid OrgId;
        public Guid EventId;
        public Guid TeamId;
        public Guid Ann;
        public Guid Bob;
    }

    private static Ctx Build(EventFormat format = EventFormat.Scramble)
    {
        var db = InMemoryDbFactory.Create();
        var c = new Ctx
        {
            Db = db, Svc = new AwardsService(db),
            OrgId = Guid.NewGuid(), EventId = Guid.NewGuid(), TeamId = Guid.NewGuid(),
            Ann = Guid.NewGuid(), Bob = Guid.NewGuid(),
        };
        db.Organizations.Add(new Organization { Id = c.OrgId, Name = "Acme", Slug = "acme" });
        db.Events.Add(new Event
        {
            Id = c.EventId, OrgId = c.OrgId, Name = "Gala", EventCode = "AWRD0001",
            Format = format, StartType = EventStartType.Shotgun,
            Holes = 2, Status = EventStatus.Scoring, ConfigJson = "{}",
        });
        db.Teams.Add(new Team { Id = c.TeamId, EventId = c.EventId, Name = "Eagles", MaxPlayers = 4 });
        db.Players.Add(new Player { Id = c.Ann, EventId = c.EventId, TeamId = c.TeamId, FirstName = "Ann", LastName = "Lee", Email = "ann@example.com" });
        db.Players.Add(new Player { Id = c.Bob, EventId = c.EventId, TeamId = c.TeamId, FirstName = "Bob", LastName = "Ray", Email = "bob@example.com" });
        db.SaveChanges();
        return c;
    }

    private static void AddHole(Ctx c, int hole, string shotsJson, bool completed = true, bool conflicted = false)
    {
        c.Db.Scores.Add(new Score
        {
            Id = Guid.NewGuid(), EventId = c.EventId, TeamId = c.TeamId,
            HoleNumber = (short)hole, GrossScore = 4, PlayerShotsJson = shotsJson,
            DeviceId = "dev-test", SubmittedAt = DateTime.UtcNow,
            CompletedAt = completed ? DateTime.UtcNow : null,
            IsConflicted = conflicted,
        });
        c.Db.SaveChanges();
    }

    private static string Shots(Guid ann, (int d, int a, int p) annShots, Guid bob, (int d, int a, int p) bobShots) =>
        $$$"""{"{{{ann}}}":{"drive":{{{annShots.d}}},"approach":{{{annShots.a}}},"putt":{{{annShots.p}}}},"{{{bob}}}":{"drive":{{{bobShots.d}}},"approach":{{{bobShots.a}}},"putt":{{{bobShots.p}}}}}""";

    [Fact]
    public async Task Defaults_apply_when_nothing_is_saved()
    {
        var c = Build();

        var res = await c.Svc.GetAsync(c.OrgId, c.EventId);

        Assert.True(res.Supported);
        Assert.Equal(AwardCatalog.All.Count, res.Awards.Count);
        var enabled = res.Awards.Where(a => a.Enabled).Select(a => a.Key).ToArray();
        Assert.Equal(new[] { AwardCatalog.Mvp, AwardCatalog.BigHitter, AwardCatalog.CupWhisperer, AwardCatalog.GreenMonster }, enabled);
        Assert.Equal("Big Hitter", res.Awards.Single(a => a.Key == AwardCatalog.BigHitter).Name);
    }

    [Fact]
    public async Task Other_orgs_cannot_read_or_save()
    {
        var c = Build();
        await Assert.ThrowsAsync<NotFoundException>(() => c.Svc.GetAsync(Guid.NewGuid(), c.EventId));
        await Assert.ThrowsAsync<NotFoundException>(() =>
            c.Svc.SaveAsync(Guid.NewGuid(), c.EventId, new SaveAwardsRequest()));
    }

    [Fact]
    public async Task Rename_and_enable_round_trip_and_blank_name_means_default()
    {
        var c = Build();

        await c.Svc.SaveAsync(c.OrgId, c.EventId, new SaveAwardsRequest
        {
            Awards =
            [
                new SaveAwardItem { Key = AwardCatalog.BigHitter, Enabled = true, Name = "  Long Ball Larry  " },
                new SaveAwardItem { Key = AwardCatalog.Mvp, Enabled = false, Name = "   " },
                new SaveAwardItem { Key = AwardCatalog.IceVeins, Enabled = true },
            ],
        });
        var res = await c.Svc.GetAsync(c.OrgId, c.EventId);

        var big = res.Awards.Single(a => a.Key == AwardCatalog.BigHitter);
        Assert.Equal("Long Ball Larry", big.Name);
        Assert.Equal("Big Hitter", big.DefaultName);
        var mvp = res.Awards.Single(a => a.Key == AwardCatalog.Mvp);
        Assert.False(mvp.Enabled);
        Assert.Equal("MVP", mvp.Name);
        Assert.True(res.Awards.Single(a => a.Key == AwardCatalog.IceVeins).Enabled);
    }

    [Theory]
    [InlineData("not_an_award")]
    [InlineData("")]
    public async Task Unknown_award_key_is_rejected(string key)
    {
        var c = Build();
        await Assert.ThrowsAsync<ValidationException>(() => c.Svc.SaveAsync(c.OrgId, c.EventId,
            new SaveAwardsRequest { Awards = [new SaveAwardItem { Key = key, Enabled = true }] }));
    }

    [Fact]
    public async Task Duplicate_key_and_long_name_are_rejected()
    {
        var c = Build();
        await Assert.ThrowsAsync<ValidationException>(() => c.Svc.SaveAsync(c.OrgId, c.EventId,
            new SaveAwardsRequest
            {
                Awards = [new SaveAwardItem { Key = AwardCatalog.Mvp }, new SaveAwardItem { Key = AwardCatalog.Mvp }],
            }));
        await Assert.ThrowsAsync<ValidationException>(() => c.Svc.SaveAsync(c.OrgId, c.EventId,
            new SaveAwardsRequest
            {
                Awards = [new SaveAwardItem { Key = AwardCatalog.Mvp, Name = new string('x', AwardCatalog.MaxNameLength + 1) }],
            }));
    }

    [Fact]
    public async Task Winner_pick_must_be_a_golfer_in_the_event()
    {
        var c = Build();
        await Assert.ThrowsAsync<ValidationException>(() => c.Svc.SaveAsync(c.OrgId, c.EventId,
            new SaveAwardsRequest
            {
                Awards = [new SaveAwardItem { Key = AwardCatalog.Mvp, Enabled = true, WinnerPlayerId = Guid.NewGuid() }],
            }));
    }

    [Fact]
    public async Task Leader_wins_a_pick_overrides_and_a_tie_has_no_winner()
    {
        var c = Build();
        // Ann: 2 drives; Bob: 2 putts, 0 drives. Approaches tie at 1 each.
        AddHole(c, 1, Shots(c.Ann, (1, 1, 0), c.Bob, (0, 0, 1)));
        AddHole(c, 2, Shots(c.Ann, (1, 0, 0), c.Bob, (0, 1, 1)));

        var res = await c.Svc.GetAsync(c.OrgId, c.EventId);
        var big = res.Awards.Single(a => a.Key == AwardCatalog.BigHitter);
        Assert.Equal(c.Ann, big.Winner!.PlayerId);
        Assert.False(big.WinnerChosen);
        var green = res.Awards.Single(a => a.Key == AwardCatalog.GreenMonster);
        Assert.True(green.Tied);
        Assert.Null(green.Winner);
        Assert.Equal(2, green.Standings.Count);

        // Pick Bob for both: the tie is settled, and Big Hitter goes to a golfer
        // with no drives (still the organizer's call).
        await c.Svc.SaveAsync(c.OrgId, c.EventId, new SaveAwardsRequest
        {
            Awards =
            [
                new SaveAwardItem { Key = AwardCatalog.GreenMonster, Enabled = true, WinnerPlayerId = c.Bob },
                new SaveAwardItem { Key = AwardCatalog.BigHitter, Enabled = true, WinnerPlayerId = c.Bob },
            ],
        });
        res = await c.Svc.GetAsync(c.OrgId, c.EventId);

        green = res.Awards.Single(a => a.Key == AwardCatalog.GreenMonster);
        Assert.Equal(c.Bob, green.Winner!.PlayerId);
        Assert.True(green.WinnerChosen);
        Assert.False(green.Tied);
        big = res.Awards.Single(a => a.Key == AwardCatalog.BigHitter);
        Assert.Equal(c.Bob, big.Winner!.PlayerId);
        Assert.Null(big.Winner.Rank);
        Assert.Equal("Eagles", big.Winner.TeamName);
    }

    [Fact]
    public async Task A_stale_winner_pick_is_ignored()
    {
        var c = Build();
        var gone = Guid.NewGuid();
        c.Db.Events.Find(c.EventId)!.AwardsConfigJson =
            $$"""[{"key":"mvp","enabled":true,"name":null,"winnerPlayerId":"{{gone}}"}]""";
        c.Db.SaveChanges();

        var mvp = (await c.Svc.GetAsync(c.OrgId, c.EventId)).Awards.Single(a => a.Key == AwardCatalog.Mvp);

        Assert.False(mvp.WinnerChosen);
        Assert.Null(mvp.Winner);
    }

    [Fact]
    public async Task Malformed_stored_config_falls_back_to_defaults()
    {
        var c = Build();
        c.Db.Events.Find(c.EventId)!.AwardsConfigJson = "{not json";
        c.Db.SaveChanges();

        var res = await c.Svc.GetAsync(c.OrgId, c.EventId);

        Assert.True(res.Awards.Single(a => a.Key == AwardCatalog.Mvp).Enabled);
    }

    [Fact]
    public async Task Incomplete_and_conflicted_holes_are_not_read()
    {
        var c = Build();
        AddHole(c, 1, Shots(c.Ann, (1, 0, 0), c.Bob, (0, 1, 1)), completed: false);
        AddHole(c, 2, Shots(c.Ann, (1, 0, 0), c.Bob, (0, 1, 1)), conflicted: true);

        var res = await c.Svc.GetAsync(c.OrgId, c.EventId);

        Assert.Equal(0, res.Coverage.TeamHolesScored);
        Assert.Empty(res.Awards.Single(a => a.Key == AwardCatalog.BigHitter).Standings);
    }

    [Fact]
    public async Task Non_scramble_events_list_awards_but_compute_nothing()
    {
        var c = Build(EventFormat.Stroke);
        AddHole(c, 1, Shots(c.Ann, (1, 1, 1), c.Bob, (1, 1, 2)));

        var res = await c.Svc.GetAsync(c.OrgId, c.EventId);

        Assert.False(res.Supported);
        Assert.Equal(AwardCatalog.All.Count, res.Awards.Count);
        Assert.All(res.Awards, a => Assert.Empty(a.Standings));
    }

    [Fact]
    public void Read_is_EventStaff_and_save_is_OrgAdmin()
    {
        static string? Policy(string method) =>
            typeof(AwardsController).GetMethod(method)!.GetCustomAttribute<AuthorizeAttribute>()?.Policy;

        Assert.Equal("EventStaff", Policy(nameof(AwardsController.Get)));
        Assert.Equal("OrgAdmin", Policy(nameof(AwardsController.Save)));
    }
}
