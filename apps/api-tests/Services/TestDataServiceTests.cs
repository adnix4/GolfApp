using Xunit;
using Microsoft.Extensions.Logging.Abstractions;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Events;
using GolfFundraiserPro.Api.Features.Scores;
using WebAPI.Tests.Helpers;

namespace WebAPI.Tests.Services;

/// <summary>
/// TestDataService: the organizer's "Seed Test Data" / "Clear" buttons (T4).
/// Seeding must give a playable board; clearing must take every test row and
/// nothing real, scoped to the one event. InMemory ignores foreign keys, so
/// the Restrict FK bug (a challenge result left on a test team made the team
/// delete fail on Postgres) is pinned here by asserting the blocking rows go;
/// the Postgres failure itself was reproduced against a running API.
/// </summary>
public class TestDataServiceTests
{
    private sealed class Ctx
    {
        public ApplicationDbContext Db = null!;
        public TestDataService Svc = null!;
        public Guid OrgId, EventId, ChallengeId, RealTeamId, RealPlayerId, ItemId;
    }

    private static Ctx Build(EventStatus status = EventStatus.Registration, bool withCourse = true)
    {
        var db = InMemoryDbFactory.Create();
        var c  = new Ctx { Db = db, Svc = new TestDataService(db, NullLogger<TestDataService>.Instance),
                           OrgId = Guid.NewGuid(), EventId = Guid.NewGuid() };
        db.Organizations.Add(new Organization { Id = c.OrgId, Name = "Acme", Slug = "acme" });

        Guid? courseId = null;
        if (withCourse)
        {
            courseId = Guid.NewGuid();
            db.Courses.Add(new Course { Id = courseId.Value, OrgId = c.OrgId, Name = "Links", Address = "1", City = "A", State = "TX", Zip = "1" });
            // Nine holes, pars 3-5, so a seeded score is always par ± 1 of its own hole.
            short[] pars = [4, 5, 3, 4, 4, 3, 5, 4, 4];
            for (short h = 1; h <= 9; h++)
                db.CourseHoles.Add(new CourseHole { Id = Guid.NewGuid(), CourseId = courseId.Value, HoleNumber = h, Par = pars[h - 1], HandicapIndex = h });
        }
        db.Events.Add(new Event
        {
            Id = c.EventId, OrgId = c.OrgId, Name = "Gala", EventCode = "GALA0001",
            Format = EventFormat.Scramble, StartType = EventStartType.Shotgun,
            Holes = 9, Status = status, ConfigJson = "{}", CourseId = courseId,
        });
        c.ChallengeId = Guid.NewGuid();
        db.HoleChallenges.Add(new HoleChallenge { Id = c.ChallengeId, EventId = c.EventId, HoleNumber = 7, ChallengeType = ChallengeType.ClosestToPin, Description = "CTP" });

        // A real team, golfer, score, donation, auction item and bid: never touched.
        c.RealTeamId = Guid.NewGuid(); c.RealPlayerId = Guid.NewGuid(); c.ItemId = Guid.NewGuid();
        db.Teams.Add(new Team { Id = c.RealTeamId, EventId = c.EventId, Name = "Real Team", MaxPlayers = 4 });
        db.Players.Add(new Player { Id = c.RealPlayerId, EventId = c.EventId, TeamId = c.RealTeamId, FirstName = "Rita", LastName = "Real", Email = "rita@example.com" });
        db.Scores.Add(new Score { Id = Guid.NewGuid(), EventId = c.EventId, TeamId = c.RealTeamId, HoleNumber = 1, GrossScore = 4, DeviceId = "d", Source = ScoreSource.AdminEntry });
        db.Donations.Add(new Donation { Id = Guid.NewGuid(), EventId = c.EventId, DonorName = "Real Donor", AmountCents = 1000 });
        db.AuctionItems.Add(new AuctionItem { Id = c.ItemId, EventId = c.EventId, Title = "Driver", Description = "", PhotoUrlsJson = "[]", PhotoThumbnailsJson = "[]", StartingBidCents = 100, BidIncrementCents = 100 });
        db.Bids.Add(new Bid { Id = Guid.NewGuid(), AuctionItemId = c.ItemId, PlayerId = c.RealPlayerId, AmountCents = 500 });
        db.ChallengeResults.Add(new ChallengeResult { Id = Guid.NewGuid(), ChallengeId = c.ChallengeId, TeamId = c.RealTeamId, ResultValue = 12, RecordedAt = DateTime.UtcNow });
        db.SaveChanges();
        return c;
    }

    private static void AssertRealRowsKept(Ctx c)
    {
        Assert.Single(c.Db.Teams.Where(t => !t.IsTest));
        Assert.Single(c.Db.Players.Where(p => !p.IsTest));
        Assert.Single(c.Db.Scores.Where(s => !s.IsTest));
        Assert.Single(c.Db.Donations.Where(d => !d.IsTest));
        Assert.Single(c.Db.Bids);
        Assert.Single(c.Db.ChallengeResults.Where(r => r.TeamId == c.RealTeamId));
    }

    [Fact]
    public async Task Seed_builds_a_full_scored_field_and_turns_test_mode_on()
    {
        var c = Build();
        var sum = await c.Svc.SeedTestDataAsync(c.OrgId, c.EventId);

        Assert.Equal(8, sum.TeamsCount);
        Assert.Equal(32, sum.PlayersCount);
        Assert.Equal(8 * 9, sum.ScoresCount);       // every hole of the course
        Assert.Equal(5, sum.DonationsCount);
        Assert.Equal(4, sum.ChallengeResultsCount); // first four test teams, one challenge
        Assert.True(c.Db.Events.Single().IsTestMode);

        var pars = c.Db.CourseHoles.ToDictionary(h => (int)h.HoleNumber, h => (int)h.Par);
        var test = c.Db.Scores.Where(s => s.IsTest).ToList();
        // Completed, or the board (which counts finished holes only) is empty.
        Assert.All(test, s => Assert.NotNull(s.CompletedAt));
        Assert.All(test, s => Assert.InRange(s.GrossScore - pars[s.HoleNumber], -1, 1));
        // Emails are unique per run, so a second seed never collides.
        Assert.Equal(32, c.Db.Players.Where(p => p.IsTest).Select(p => p.Email).Distinct().Count());
        AssertRealRowsKept(c);
    }

    [Fact]
    public async Task Seed_without_a_course_scores_every_event_hole_at_par_four()
    {
        var c = Build(withCourse: false);
        await c.Svc.SeedTestDataAsync(c.OrgId, c.EventId);
        var test = c.Db.Scores.Where(s => s.IsTest).ToList();
        Assert.Equal(8 * 9, test.Count);
        Assert.All(test, s => Assert.InRange((int)s.GrossScore, 3, 5));
    }

    private static async Task<(Ctx C, List<Score> Scores)> SeedAs(EventFormat format, string config = "{}")
    {
        var c   = Build();
        var evt = c.Db.Events.Single();
        evt.Format = format;
        evt.ConfigJson = config;
        c.Db.SaveChanges();
        await c.Svc.SeedTestDataAsync(c.OrgId, c.EventId);
        return (c, c.Db.Scores.Where(s => s.IsTest).ToList());
    }

    [Theory]
    [InlineData(EventFormat.Stroke, "{}")]
    [InlineData(EventFormat.Stableford, "{\"maxHoleScore\":\"DoubleBogey\"}")]
    [InlineData(EventFormat.BestBall, "{}")]
    [InlineData(EventFormat.BestBall, "{\"bestBallRule\":\"OneTwoThree\"}")]
    public async Task Seed_gives_every_golfer_a_ball_and_the_team_row_the_formats_total(EventFormat format, string config)
    {
        var (c, scores) = await SeedAs(format, config);
        var rules  = ScoringRules.For(format, config);
        var pars   = c.Db.CourseHoles.ToDictionary(h => (int)h.HoleNumber, h => (int)h.Par);
        var roster = c.Db.Players.Where(p => p.IsTest).ToLookup(p => p.TeamId!.Value, p => p.Id);

        Assert.Equal(8 * 9, scores.Count);
        Assert.All(scores, s =>
        {
            var par   = pars[s.HoleNumber];
            var shots = FormatScoring.ParseShotDetail(s.PlayerShotsJson);
            Assert.Equal(roster[s.TeamId].Order(), shots.Keys.Order());
            Assert.All(shots.Values, v =>
            {
                Assert.NotNull(v.Breakdown);   // the putt and GIR awards need the split
                Assert.InRange(v.Total - par, -1, 2);
            });
            Assert.Equal(
                FormatScoring.TeamHoleGross(rules, s.HoleNumber, par, FormatScoring.ParseShots(s.PlayerShotsJson), 0),
                s.GrossScore);
        });
    }

    [Fact]
    public async Task Seed_credits_each_scramble_shot_to_a_golfer()
    {
        var (_, scores) = await SeedAs(EventFormat.Scramble);
        Assert.All(scores, s =>
        {
            var shots = FormatScoring.ParseShotDetail(s.PlayerShotsJson).Values;
            Assert.Equal(s.GrossScore, shots.Sum(v => v.Total));
            Assert.Equal(1, shots.Sum(v => v.Breakdown!.Drive));
        });
    }

    [Fact]
    public async Task Seed_leaves_match_play_with_a_team_score_only()
    {
        var (_, scores) = await SeedAs(EventFormat.Match);
        Assert.All(scores, s => Assert.Null(s.PlayerShotsJson));
        Assert.All(scores, s => Assert.InRange((int)s.GrossScore, 2, 6));
    }

    [Theory]
    [InlineData(EventStatus.Active)]
    [InlineData(EventStatus.Scoring)]
    [InlineData(EventStatus.Completed)]
    public async Task Seed_is_refused_once_the_event_is_under_way(EventStatus status)
    {
        var c = Build(status);
        await Assert.ThrowsAsync<ValidationException>(() => c.Svc.SeedTestDataAsync(c.OrgId, c.EventId));
        Assert.False(c.Db.Teams.Any(t => t.IsTest));
    }

    [Fact]
    public async Task Clear_registration_takes_the_roster_its_scores_and_the_results_on_it()
    {
        var c = Build();
        await c.Svc.SeedTestDataAsync(c.OrgId, c.EventId);
        // Recorded with test mode off: not marked IsTest, but it names a test team,
        // and on Postgres it blocked deleting that team (TeamId is Restrict).
        var testTeam = c.Db.Teams.First(t => t.IsTest);
        c.Db.ChallengeResults.Add(new ChallengeResult { Id = Guid.NewGuid(), ChallengeId = c.ChallengeId, TeamId = testTeam.Id, ResultValue = 3, RecordedAt = DateTime.UtcNow });
        c.Db.SaveChanges();

        var sum = await c.Svc.ClearRegistrationAndScoringAsync(c.OrgId, c.EventId);

        Assert.Equal(0, sum.TeamsCount + sum.PlayersCount + sum.ScoresCount + sum.ChallengeResultsCount);
        Assert.False(c.Db.ChallengeResults.Any(r => r.TeamId == testTeam.Id));
        Assert.Equal(5, sum.DonationsCount);         // donations are "clear all" only
        Assert.True(c.Db.Events.Single().IsTestMode); // still testing
        AssertRealRowsKept(c);
    }

    [Fact]
    public async Task Clear_registration_takes_auction_rows_by_a_test_golfer()
    {
        var c = Build();
        await c.Svc.SeedTestDataAsync(c.OrgId, c.EventId);
        var golfer = c.Db.Players.First(p => p.IsTest);
        // An organizer practising the live auction awards a lot to a test golfer.
        c.Db.Bids.Add(new Bid { Id = Guid.NewGuid(), AuctionItemId = c.ItemId, PlayerId = golfer.Id, AmountCents = 900 });
        c.Db.AuctionWinners.Add(new AuctionWinner { Id = Guid.NewGuid(), AuctionItemId = c.ItemId, PlayerId = golfer.Id, AmountCents = 900 });
        c.Db.SaveChanges();

        await c.Svc.ClearRegistrationAndScoringAsync(c.OrgId, c.EventId);

        Assert.False(c.Db.Bids.Any(b => b.PlayerId == golfer.Id));
        Assert.False(c.Db.AuctionWinners.Any());
        AssertRealRowsKept(c);
    }

    [Fact]
    public async Task Clear_all_takes_every_test_row_and_turns_test_mode_off()
    {
        var c = Build();
        await c.Svc.SeedTestDataAsync(c.OrgId, c.EventId);

        var sum = await c.Svc.ClearAllTestDataAsync(c.OrgId, c.EventId);

        Assert.Equal(0, sum.TotalCount);
        Assert.False(c.Db.Events.Single().IsTestMode);
        AssertRealRowsKept(c);
    }

    [Fact]
    public async Task Clearing_one_event_leaves_another_events_test_data()
    {
        var c = Build();
        await c.Svc.SeedTestDataAsync(c.OrgId, c.EventId);
        var otherId = Guid.NewGuid();
        c.Db.Events.Add(new Event { Id = otherId, OrgId = c.OrgId, Name = "Other", EventCode = "OTHR0001",
            Format = EventFormat.Scramble, StartType = EventStartType.Shotgun, Holes = 9, Status = EventStatus.Registration, ConfigJson = "{}" });
        c.Db.SaveChanges();
        await c.Svc.SeedTestDataAsync(c.OrgId, otherId);

        await c.Svc.ClearAllTestDataAsync(c.OrgId, c.EventId);

        var other = await c.Svc.GetSummaryAsync(c.OrgId, otherId);
        Assert.Equal(8, other.TeamsCount);
        Assert.Equal(32, other.PlayersCount);
        Assert.Equal(5, other.DonationsCount);
    }

    [Fact]
    public async Task Another_orgs_event_is_not_found()
    {
        var c = Build();
        var stranger = Guid.NewGuid();
        await Assert.ThrowsAsync<NotFoundException>(() => c.Svc.SeedTestDataAsync(stranger, c.EventId));
        await Assert.ThrowsAsync<NotFoundException>(() => c.Svc.ClearAllTestDataAsync(stranger, c.EventId));
        await Assert.ThrowsAsync<NotFoundException>(() => c.Svc.ClearRegistrationAndScoringAsync(stranger, c.EventId));
        await Assert.ThrowsAsync<NotFoundException>(() => c.Svc.ToggleTestModeAsync(stranger, c.EventId, true));
        Assert.False(c.Db.Teams.Any(t => t.IsTest));
    }
}
