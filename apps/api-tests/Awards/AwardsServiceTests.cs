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
        Assert.Equal(AwardCatalog.ForEvent(EventFormat.Scramble, 2).Select(d => d.Key), res.Awards.Select(a => a.Key));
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

    // ── FORMATS (AW3) ────────────────────────────────────────────────────────

    /// <summary>Gives the event a course where every hole is a par 4.</summary>
    private static void AddPars(Ctx c, int holes = 2)
    {
        var courseId = Guid.NewGuid();
        var course = new Course { Id = courseId, OrgId = c.OrgId, Name = "Links" };
        for (short h = 1; h <= holes; h++)
            course.Holes.Add(new CourseHole { Id = Guid.NewGuid(), CourseId = courseId, HoleNumber = h, Par = 4 });
        c.Db.Courses.Add(course);
        c.Db.Events.Find(c.EventId)!.CourseId = courseId;
        c.Db.SaveChanges();
    }

    [Theory]
    [InlineData(EventFormat.Scramble,   AwardCatalog.Mvp,          AwardCatalog.FlatStick)]
    [InlineData(EventFormat.Stroke,     AwardCatalog.FlatStick,    AwardCatalog.Mvp)]
    [InlineData(EventFormat.Stroke,     AwardCatalog.ParMachine,   AwardCatalog.Anchor)]
    [InlineData(EventFormat.Stroke,     AwardCatalog.Snowman,      AwardCatalog.PointsLeader)]
    [InlineData(EventFormat.BestBall,   AwardCatalog.Anchor,       AwardCatalog.PointsLeader)]
    [InlineData(EventFormat.BestBall,   AwardCatalog.FlatStick,    AwardCatalog.BigHitter)]
    [InlineData(EventFormat.Stableford, AwardCatalog.PointsLeader, AwardCatalog.Clutch)]
    [InlineData(EventFormat.Stableford, AwardCatalog.HotStreak,    AwardCatalog.Cheerleader)]
    public async Task Each_format_lists_only_its_own_awards(EventFormat format, string offered, string hidden)
    {
        var c = Build(format);

        var res = await c.Svc.GetAsync(c.OrgId, c.EventId);

        Assert.True(res.Supported);
        Assert.Contains(res.Awards, a => a.Key == offered);
        Assert.DoesNotContain(res.Awards, a => a.Key == hidden);
    }

    [Fact]
    public async Task Comeback_Kid_is_offered_only_on_18_hole_events()
    {
        var nine = Build(EventFormat.Stroke);
        Assert.DoesNotContain((await nine.Svc.GetAsync(nine.OrgId, nine.EventId)).Awards,
            a => a.Key == AwardCatalog.ComebackKid);

        var full = Build(EventFormat.Stroke);
        full.Db.Events.Find(full.EventId)!.Holes = 18;
        full.Db.SaveChanges();
        Assert.Contains((await full.Svc.GetAsync(full.OrgId, full.EventId)).Awards,
            a => a.Key == AwardCatalog.ComebackKid);
    }

    [Fact]
    public async Task Match_play_offers_no_player_awards()
    {
        var c = Build(EventFormat.Match);

        var res = await c.Svc.GetAsync(c.OrgId, c.EventId);

        Assert.False(res.Supported);
        Assert.Empty(res.Awards);
    }

    [Fact]
    public async Task Stroke_events_rank_golfers_on_their_own_strokes()
    {
        var c = Build(EventFormat.Stroke);
        AddPars(c);
        // Ann: 4 (par, 1 putt) and 3 (birdie, 1 putt). Bob: 5 and 6, two-putting.
        AddHole(c, 1, Shots(c.Ann, (1, 2, 1), c.Bob, (1, 2, 2)));
        AddHole(c, 2, Shots(c.Ann, (1, 1, 1), c.Bob, (1, 3, 2)));

        var res = await c.Svc.GetAsync(c.OrgId, c.EventId);

        var flat = res.Awards.Single(a => a.Key == AwardCatalog.FlatStick);
        Assert.Equal(c.Ann, flat.Winner!.PlayerId);
        Assert.Equal("1.00 putts a hole (2 in 2 holes)", flat.Winner.Display);
        Assert.Equal(c.Ann, res.Awards.Single(a => a.Key == AwardCatalog.BirdieHunter).Winner!.PlayerId);
        var par = res.Awards.Single(a => a.Key == AwardCatalog.ParMachine);
        Assert.Equal("2 holes at par or better", par.Winner!.Display);
    }

    [Fact]
    public async Task Saving_an_award_from_another_format_is_rejected()
    {
        var c = Build(EventFormat.Stroke);

        var ex = await Assert.ThrowsAsync<ValidationException>(() => c.Svc.SaveAsync(c.OrgId, c.EventId,
            new SaveAwardsRequest { Awards = [new SaveAwardItem { Key = AwardCatalog.Mvp, Enabled = true }] }));
        Assert.Contains("MVP", ex.Message);
    }

    [Fact]
    public async Task Switching_format_and_back_keeps_each_formats_settings()
    {
        var c = Build();
        await c.Svc.SaveAsync(c.OrgId, c.EventId, new SaveAwardsRequest
        {
            Awards = [new SaveAwardItem { Key = AwardCatalog.Workhorse, Enabled = true, Name = "Grinder" }],
        });

        c.Db.Events.Find(c.EventId)!.Format = EventFormat.Stroke;
        c.Db.SaveChanges();
        await c.Svc.SaveAsync(c.OrgId, c.EventId, new SaveAwardsRequest
        {
            Awards = [new SaveAwardItem { Key = AwardCatalog.Snowman, Enabled = true }],
        });

        c.Db.Events.Find(c.EventId)!.Format = EventFormat.Scramble;
        c.Db.SaveChanges();
        var res = await c.Svc.GetAsync(c.OrgId, c.EventId);

        var workhorse = res.Awards.Single(a => a.Key == AwardCatalog.Workhorse);
        Assert.True(workhorse.Enabled);
        Assert.Equal("Grinder", workhorse.Name);
    }

    [Fact]
    public void Read_is_EventStaff_and_save_is_OrgAdmin()
    {
        static string? Policy(string method) =>
            typeof(AwardsController).GetMethod(method)!.GetCustomAttribute<AuthorizeAttribute>()?.Policy;

        Assert.Equal("EventStaff", Policy(nameof(AwardsController.Get)));
        Assert.Equal("OrgAdmin", Policy(nameof(AwardsController.Save)));
        Assert.NotNull(typeof(AwardsController).GetMethod(nameof(AwardsController.GetPublic))!
            .GetCustomAttribute<AllowAnonymousAttribute>());
    }

    // ── PUBLIC WINNERS (AW1) ──────────────────────────────────────────────────

    private static void SetStatus(Ctx c, EventStatus status)
    {
        c.Db.Events.Find(c.EventId)!.Status = status;
        c.Db.SaveChanges();
    }

    private static Guid AddChallenge(Ctx c, short? hole, string description)
    {
        var id = Guid.NewGuid();
        c.Db.HoleChallenges.Add(new HoleChallenge
        {
            Id = id, EventId = c.EventId, HoleNumber = hole,
            ChallengeType = ChallengeType.ClosestToPin, Description = description,
            SponsorName = "Acme Golf",
        });
        c.Db.SaveChanges();
        return id;
    }

    private static void AddResult(Ctx c, Guid challengeId, bool winner, Guid? playerId, float value)
    {
        c.Db.ChallengeResults.Add(new ChallengeResult
        {
            Id = Guid.NewGuid(), ChallengeId = challengeId, TeamId = c.TeamId,
            PlayerId = playerId, ResultValue = value, IsWinner = winner,
        });
        c.Db.SaveChanges();
    }

    [Theory]
    [InlineData(EventStatus.Draft)]
    [InlineData(EventStatus.Cancelled)]
    public async Task Public_winners_404_for_draft_and_cancelled(EventStatus status)
    {
        var c = Build();
        SetStatus(c, status);

        await Assert.ThrowsAsync<NotFoundException>(() => c.Svc.GetPublicAsync("AWRD0001"));
        await Assert.ThrowsAsync<NotFoundException>(() => c.Svc.GetPublicAsync("NOPE0000"));
    }

    [Theory]
    [InlineData(EventStatus.Registration)]
    [InlineData(EventStatus.Active)]
    [InlineData(EventStatus.Scoring)]
    public async Task Public_winners_stay_hidden_until_completed(EventStatus status)
    {
        var c = Build();
        SetStatus(c, status);
        AddHole(c, 1, Shots(c.Ann, (1, 1, 0), c.Bob, (0, 0, 1)));
        AddResult(c, AddChallenge(c, 1, "Closest to the Pin"), winner: true, c.Ann, 3.5f);

        var res = await c.Svc.GetPublicAsync("awrd0001");

        Assert.False(res.Final);
        Assert.Empty(res.Awards);
        Assert.Empty(res.Challenges);
    }

    [Fact]
    public async Task Public_awards_are_enabled_winners_only_no_ties_or_standings()
    {
        var c = Build();
        // Ann: 2 drives (Big Hitter); Bob: 2 putts (Cup Whisperer); approaches tie (Green Monster).
        AddHole(c, 1, Shots(c.Ann, (1, 1, 0), c.Bob, (0, 0, 1)));
        AddHole(c, 2, Shots(c.Ann, (1, 0, 0), c.Bob, (0, 1, 1)));
        // Disable Cup Whisperer and rename Big Hitter; Workhorse stays off (its default).
        await c.Svc.SaveAsync(c.OrgId, c.EventId, new SaveAwardsRequest
        {
            Awards =
            [
                new SaveAwardItem { Key = AwardCatalog.CupWhisperer, Enabled = false },
                new SaveAwardItem { Key = AwardCatalog.BigHitter, Enabled = true, Name = "Long Ball" },
            ],
        });
        SetStatus(c, EventStatus.Completed);

        var res = await c.Svc.GetPublicAsync("AWRD0001");

        Assert.True(res.Final);
        var keys = res.Awards.Select(a => a.Key).ToList();
        Assert.Contains(AwardCatalog.BigHitter, keys);
        Assert.DoesNotContain(AwardCatalog.CupWhisperer, keys);   // disabled
        Assert.DoesNotContain(AwardCatalog.GreenMonster, keys);   // tied, nobody picked
        Assert.DoesNotContain(AwardCatalog.Workhorse, keys);      // off by default
        var big = res.Awards.Single(a => a.Key == AwardCatalog.BigHitter);
        Assert.Equal("Long Ball", big.Name);
        Assert.Equal("Ann Lee", big.PlayerName);
        Assert.Equal("Eagles", big.TeamName);
        Assert.False(string.IsNullOrEmpty(big.Display));
    }

    [Fact]
    public async Task Public_pick_outside_the_ranking_shows_no_figure()
    {
        var c = Build();
        AddHole(c, 1, Shots(c.Ann, (1, 1, 0), c.Bob, (0, 0, 1)));
        await c.Svc.SaveAsync(c.OrgId, c.EventId, new SaveAwardsRequest
        {
            Awards = [new SaveAwardItem { Key = AwardCatalog.BigHitter, Enabled = true, WinnerPlayerId = c.Bob }],
        });
        SetStatus(c, EventStatus.Completed);

        var big = (await c.Svc.GetPublicAsync("AWRD0001")).Awards.Single(a => a.Key == AwardCatalog.BigHitter);

        Assert.Equal("Bob Ray", big.PlayerName);
        Assert.Null(big.Display);
    }

    [Fact]
    public async Task Public_challenges_list_winners_only_in_hole_order()
    {
        var c = Build();
        var allDay = AddChallenge(c, null, "Hole in One");
        var hole2  = AddChallenge(c, 2, "Longest Drive");
        var hole1  = AddChallenge(c, 1, "Closest to the Pin");
        AddChallenge(c, 3, "No winner yet");
        AddResult(c, hole1, winner: false, c.Bob, 9f);    // a recorded result, not the winner
        AddResult(c, hole1, winner: true, c.Ann, 3.5f);
        AddResult(c, hole2, winner: true, null, 280f);    // team credit, no golfer
        AddResult(c, allDay, winner: true, c.Bob, 0f);
        SetStatus(c, EventStatus.Completed);

        var res = await c.Svc.GetPublicAsync("AWRD0001");

        Assert.Equal(new[] { "Closest to the Pin", "Longest Drive", "Hole in One" },
            res.Challenges.Select(x => x.Description).ToArray());
        var first = res.Challenges[0];
        Assert.Equal("Ann Lee", first.PlayerName);
        Assert.Equal(3.5f, first.Value);
        Assert.Equal("Eagles", first.TeamName);
        Assert.Equal("Acme Golf", first.SponsorName);
        Assert.Equal("ClosestToPin", first.ChallengeType);
        Assert.Null(res.Challenges[1].PlayerName);
    }

    [Fact]
    public async Task Public_stroke_event_announces_own_ball_winners()
    {
        var c = Build(EventFormat.Stroke);
        AddPars(c);
        AddHole(c, 1, Shots(c.Ann, (1, 2, 1), c.Bob, (1, 2, 2)));
        AddHole(c, 2, Shots(c.Ann, (1, 1, 1), c.Bob, (1, 3, 2)));
        SetStatus(c, EventStatus.Completed);

        var res = await c.Svc.GetPublicAsync("AWRD0001");

        var flat = res.Awards.Single(a => a.Key == AwardCatalog.FlatStick);
        Assert.Equal("Ann Lee", flat.PlayerName);
        Assert.DoesNotContain(res.Awards, a => a.Key == AwardCatalog.Mvp);
    }

    [Fact]
    public async Task Public_match_play_shows_challenge_winners_but_no_player_awards()
    {
        var c = Build(EventFormat.Match);
        AddHole(c, 1, Shots(c.Ann, (1, 1, 1), c.Bob, (1, 1, 2)));
        AddResult(c, AddChallenge(c, 1, "Closest to the Pin"), winner: true, c.Ann, 3.5f);
        SetStatus(c, EventStatus.Completed);

        var res = await c.Svc.GetPublicAsync("AWRD0001");

        Assert.True(res.Final);
        Assert.Empty(res.Awards);
        Assert.Single(res.Challenges);
    }
}
