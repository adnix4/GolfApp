using Xunit;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Awards;
using GolfFundraiserPro.Api.Features.Scores;
using static GolfFundraiserPro.Api.Features.Awards.AwardCalculator;

namespace WebAPI.Tests.Awards;

/// <summary>
/// OwnBallAwardCalculator (AW3): the Stroke / Best Ball / Stableford awards,
/// read from each golfer's own strokes, in the order the team played.
/// </summary>
public class OwnBallAwardCalculatorTests
{
    private static FormatScoring.GolferShots Split(int drive, int approach, int putt) =>
        new(drive + approach + putt, new FormatScoring.ShotBreakdown(drive, approach, putt));

    private static FormatScoring.GolferShots Total(int total) => new(total, null);

    /// <summary>A par-4 score with the given putts: drive, then approaches, then putts.</summary>
    private static FormatScoring.GolferShots Strokes(int total, int putts = 2) =>
        Split(1, Math.Max(0, total - 1 - putts), putts);

    private static HoleRow Hole(Guid teamId, int hole, params (Guid Player, FormatScoring.GolferShots Shots)[] shots) =>
        new(teamId, hole, shots.ToDictionary(s => s.Player, s => s.Shots));

    private static (TeamRow Team, PlayerRow[] Players) Team(string name, int size, int? start = null)
    {
        var team = new TeamRow(Guid.NewGuid(), name, start);
        var players = Enumerable.Range(1, size)
            .Select(i => new PlayerRow(Guid.NewGuid(), $"{name} {i}", team.Id))
            .ToArray();
        return (team, players);
    }

    private static Dictionary<int, int> Par4s(int holes) =>
        Enumerable.Range(1, holes).ToDictionary(h => h, _ => 4);

    private static Result Run(
        EventFormat format, IEnumerable<(TeamRow Team, PlayerRow[] Players)> teams, IEnumerable<HoleRow> holes,
        int eventHoles, IReadOnlyDictionary<int, int>? pars = null)
    {
        var list = teams.ToList();
        return OwnBallAwardCalculator.Compute(format,
            list.Select(t => t.Team).ToList(),
            list.SelectMany(t => t.Players).ToList(),
            holes.ToList(), pars ?? Par4s(eventHoles), eventHoles);
    }

    /// <summary>One golfer's round: a score on each listed hole, two putts each.</summary>
    private static IEnumerable<HoleRow> Card(Guid teamId, Guid playerId, IReadOnlyDictionary<int, int> scores) =>
        scores.Select(kv => Hole(teamId, kv.Key, (playerId, Strokes(kv.Value))));

    // ── Play order ───────────────────────────────────────────────────────────

    [Fact]
    public void Play_order_starts_at_the_shotgun_hole_and_wraps()
    {
        Assert.Equal(new[] { 16, 17, 18, 1, 2 }, OwnBallAwardCalculator.PlayOrder(16, 18)[..5]);
        Assert.Equal(Enumerable.Range(1, 9), OwnBallAwardCalculator.PlayOrder(null, 9));
        Assert.Equal(1, OwnBallAwardCalculator.PlayOrder(12, 9)[0]);
    }

    [Fact]
    public void Hot_streak_runs_across_the_wrap_and_a_missing_hole_breaks_it()
    {
        // Starting on 17: 17, 18, 1 at par, then a bogey on 2.
        var a = Team("Wrap", 1, start: 17);
        // Starting on 1: pars on 1, 2 and 4, but nothing recorded on 3.
        var b = Team("Gap", 1);

        var holes = Card(a.Team.Id, a.Players[0].Id, new Dictionary<int, int> { [17] = 4, [18] = 4, [1] = 4, [2] = 5 })
            .Concat(Card(b.Team.Id, b.Players[0].Id, new Dictionary<int, int> { [1] = 4, [2] = 4, [4] = 4 }));

        var streak = Run(EventFormat.Stroke, [a, b], holes, 18).Rankings[AwardCatalog.HotStreak];

        Assert.Equal(a.Players[0].Id, streak[0].PlayerId);
        Assert.Equal(3, streak[0].Value);
        Assert.Equal("3 holes in a row at par or better", streak[0].Display);
        Assert.Equal(2, streak.Single(e => e.PlayerId == b.Players[0].Id).Value);
    }

    [Fact]
    public void Bounce_back_needs_the_very_next_hole_played()
    {
        var t = Team("T", 1);
        // Bogey 1 → par 2 (bounce). Double 3 → nothing on 4 → birdie 5 (no bounce).
        var holes = Card(t.Team.Id, t.Players[0].Id, new Dictionary<int, int> { [1] = 5, [2] = 4, [3] = 6, [5] = 3 });

        var bounce = Run(EventFormat.Stroke, [t], holes, 5).Rankings[AwardCatalog.BounceBack];

        Assert.Equal("1 bounce-back", Assert.Single(bounce).Display);
    }

    [Fact]
    public void Strong_finish_reads_the_teams_last_three_holes()
    {
        // Shotgun from 10: the last three holes played are 7, 8 and 9.
        var t = Team("T", 2, start: 10);
        var scores = Enumerable.Range(1, 18).ToDictionary(h => h, h => h switch { 7 => 3, 8 => 4, 9 => 4, 18 => 3, _ => 5 });
        var holes = Card(t.Team.Id, t.Players[0].Id, scores)
            // The teammate missed hole 8, so has no finish to rank.
            .Concat(Card(t.Team.Id, t.Players[1].Id, scores.Where(kv => kv.Key != 8).ToDictionary()))
            .GroupBy(h => h.HoleNumber)
            .Select(g => new HoleRow(t.Team.Id, g.Key, g.SelectMany(h => h.Shots).ToDictionary()));

        var finish = Run(EventFormat.Stroke, [t], holes, 18).Rankings[AwardCatalog.StrongFinish];

        var only = Assert.Single(finish);
        Assert.Equal(t.Players[0].Id, only.PlayerId);
        Assert.Equal("1 under par on holes 7, 8 and 9", only.Display);
    }

    [Fact]
    public void Comeback_compares_the_nines_and_needs_all_eighteen()
    {
        var t = Team("T", 1);
        // Front: four bogeys (+4). Back: one bogey (+1).
        var scores = Enumerable.Range(1, 18).ToDictionary(h => h, h => h is 1 or 2 or 3 or 4 or 10 ? 5 : 4);

        var full = Run(EventFormat.Stroke, [t], Card(t.Team.Id, t.Players[0].Id, scores), 18)
            .Rankings[AwardCatalog.ComebackKid];
        Assert.Equal("3 strokes better on the back nine (+4 → +1)", Assert.Single(full).Display);

        scores.Remove(18);
        var partial = Run(EventFormat.Stroke, [t], Card(t.Team.Id, t.Players[0].Id, scores), 18)
            .Rankings[AwardCatalog.ComebackKid];
        Assert.Empty(partial);
    }

    // ── Putts and greens ─────────────────────────────────────────────────────

    [Fact]
    public void Flat_stick_needs_putts_on_half_the_holes_and_ranks_the_fewest()
    {
        var t = Team("T", 3);
        var holes = new[]
        {
            // A: 1 putt then 2 putts → 1.50. B: 2 and 2 → 2.00.
            Hole(t.Team.Id, 1, (t.Players[0].Id, Split(1, 2, 1)), (t.Players[1].Id, Split(1, 1, 2)), (t.Players[2].Id, Split(1, 2, 1))),
            Hole(t.Team.Id, 2, (t.Players[0].Id, Split(1, 1, 2)), (t.Players[1].Id, Split(1, 1, 2)), (t.Players[2].Id, Total(4))),
            // C has putts on only 1 hole of 4 (holes 2-4 typed as totals or missing).
            Hole(t.Team.Id, 3, (t.Players[0].Id, Total(4)), (t.Players[1].Id, Total(4))),
        };

        var flat = Run(EventFormat.Stroke, [t], holes, 4).Rankings[AwardCatalog.FlatStick];

        Assert.Equal(new[] { t.Players[0].Id, t.Players[1].Id }, flat.Select(e => e.PlayerId));
        Assert.Equal("1.50 putts a hole (3 in 2 holes)", flat[0].Display);
    }

    [Fact]
    public void Fewest_three_putts_ties_go_to_fewer_putts()
    {
        var t = Team("T", 2);
        var holes = new[]
        {
            Hole(t.Team.Id, 1, (t.Players[0].Id, Split(1, 1, 2)), (t.Players[1].Id, Split(1, 2, 1))),
            Hole(t.Team.Id, 2, (t.Players[0].Id, Split(1, 1, 2)), (t.Players[1].Id, Split(1, 1, 2))),
        };

        var noThree = Run(EventFormat.Stroke, [t], holes, 2).Rankings[AwardCatalog.NoThreePutts];

        Assert.Equal(t.Players[1].Id, noThree[0].PlayerId);
        Assert.Equal(1, noThree[0].Rank);
        Assert.Equal(2, noThree[1].Rank);
        Assert.Equal("0 three-putts · 1.50 putts a hole", noThree[0].Display);
    }

    [Fact]
    public void A_green_in_regulation_is_on_in_par_minus_two()
    {
        var t = Team("T", 2);
        var holes = new[]
        {
            // A: on in 2, two putts (GIR). B: on in 3, one putt (par, but no GIR).
            Hole(t.Team.Id, 1, (t.Players[0].Id, Split(1, 1, 2)), (t.Players[1].Id, Split(1, 2, 1))),
        };

        var greens = Run(EventFormat.Stroke, [t], holes, 1).Rankings[AwardCatalog.DanceFloor];

        Assert.Equal("1 green in regulation", Assert.Single(greens).Display);
        Assert.Equal(t.Players[0].Id, greens[0].PlayerId);
    }

    [Fact]
    public void Desk_totals_count_toward_par_awards_but_not_putts()
    {
        var t = Team("T", 1);
        var holes = new[] { Hole(t.Team.Id, 1, (t.Players[0].Id, Total(3))) };

        var result = Run(EventFormat.Stroke, [t], holes, 1);

        Assert.Single(result.Rankings[AwardCatalog.BirdieHunter]);
        Assert.Empty(result.Rankings[AwardCatalog.FlatStick]);
        Assert.Equal(1, result.Coverage.TeamHolesWithoutShotSplit);
    }

    // ── Scores against par ───────────────────────────────────────────────────

    [Fact]
    public void Steady_eddie_counts_doubles_and_breaks_ties_on_score()
    {
        var t = Team("T", 2);
        var holes = new[]
        {
            Hole(t.Team.Id, 1, (t.Players[0].Id, Strokes(5)), (t.Players[1].Id, Strokes(4))),
            Hole(t.Team.Id, 2, (t.Players[0].Id, Strokes(4)), (t.Players[1].Id, Strokes(4))),
        };

        var steady = Run(EventFormat.Stroke, [t], holes, 2).Rankings[AwardCatalog.SteadyEddie];

        Assert.Equal(t.Players[1].Id, steady[0].PlayerId);
        Assert.Equal(2, steady[1].Rank);
        Assert.Equal("0 double bogeys or worse", steady[0].Display);
    }

    [Fact]
    public void Snowman_is_the_highest_single_hole()
    {
        var t = Team("T", 2);
        var holes = new[]
        {
            Hole(t.Team.Id, 1, (t.Players[0].Id, Strokes(6)), (t.Players[1].Id, Strokes(5))),
            Hole(t.Team.Id, 2, (t.Players[0].Id, Strokes(4)), (t.Players[1].Id, Strokes(8))),
        };

        var snowman = Run(EventFormat.Stroke, [t], holes, 2).Rankings[AwardCatalog.Snowman];

        Assert.Equal("8 on hole 2", snowman[0].Display);
        Assert.Equal(t.Players[1].Id, snowman[0].PlayerId);
    }

    [Fact]
    public void Stableford_points_follow_the_rules_table_and_only_stableford_gets_them()
    {
        var t = Team("T", 1);
        // Birdie 3 pts, par 2, double bogey 0 → 5.
        var holes = Card(t.Team.Id, t.Players[0].Id, new Dictionary<int, int> { [1] = 3, [2] = 4, [3] = 6 });

        var stableford = Run(EventFormat.Stableford, [t], holes, 3);
        Assert.Equal("5 points", Assert.Single(stableford.Rankings[AwardCatalog.PointsLeader]).Display);

        Assert.False(Run(EventFormat.Stroke, [t], holes, 3).Rankings.ContainsKey(AwardCatalog.PointsLeader));
    }

    // ── Best Ball ────────────────────────────────────────────────────────────

    [Fact]
    public void Best_ball_anchor_carried_and_clutch()
    {
        var t = Team("T", 3);
        var (a, b, c) = (t.Players[0].Id, t.Players[1].Id, t.Players[2].Id);
        var holes = new[]
        {
            // A and B tie on 4: both anchor, nobody carried, no clutch (B made par too).
            Hole(t.Team.Id, 1, (a, Strokes(4)), (b, Strokes(4)), (c, Strokes(6))),
            // A alone with par while B and C bogey: anchor, carried and clutch.
            Hole(t.Team.Id, 2, (a, Strokes(4)), (b, Strokes(5)), (c, Strokes(5))),
            // C alone with bogey: carried, but bogey isn't clutch.
            Hole(t.Team.Id, 3, (a, Strokes(6)), (b, Strokes(6)), (c, Strokes(5))),
            // Only B recorded: no one to beat, so no Best Ball credit.
            Hole(t.Team.Id, 4, (b, Strokes(3))),
        };

        var r = Run(EventFormat.BestBall, [t], holes, 4).Rankings;

        Assert.Equal("2 holes counted", r[AwardCatalog.Anchor].Single(e => e.PlayerId == a).Display);
        Assert.Equal(1, r[AwardCatalog.Anchor].Single(e => e.PlayerId == b).Value);
        Assert.Equal(new[] { 1.0, 1.0 }, r[AwardCatalog.CarriedTheTeam].Select(e => e.Value));
        Assert.DoesNotContain(r[AwardCatalog.CarriedTheTeam], e => e.PlayerId == b);
        Assert.Equal(a, Assert.Single(r[AwardCatalog.Clutch]).PlayerId);

        Assert.False(Run(EventFormat.Stroke, [t], holes, 4).Rankings.ContainsKey(AwardCatalog.Anchor));
    }

    [Fact]
    public void Anchor_follows_the_balls_a_hole_counts()
    {
        // 2 best balls of 3 (U8): the two lowest anchor. A tie for the second
        // counting place anchors everyone tied; a hole where every ball counted
        // has no one to beat.
        var t = Team("T", 3);
        var (a, b, c) = (t.Players[0].Id, t.Players[1].Id, t.Players[2].Id);
        var holes = new[]
        {
            Hole(t.Team.Id, 1, (a, Strokes(4)), (b, Strokes(5)), (c, Strokes(6))),
            Hole(t.Team.Id, 2, (a, Strokes(4)), (b, Strokes(5)), (c, Strokes(5))),
            Hole(t.Team.Id, 3, (a, Strokes(6)), (c, Strokes(3))),
        };
        var list  = new[] { t };
        var rules = new ScoringRules(EventFormat.BestBall, BestBall: BestBallRule.Two);

        var r = OwnBallAwardCalculator.Compute(EventFormat.BestBall,
            list.Select(x => x.Team).ToList(), list.SelectMany(x => x.Players).ToList(),
            holes.ToList(), Par4s(3), 3, rules).Rankings;

        double Anchored(Guid id) => r[AwardCatalog.Anchor].SingleOrDefault(e => e.PlayerId == id)?.Value ?? 0;
        Assert.Equal(2, Anchored(a));
        Assert.Equal(2, Anchored(b));
        Assert.Equal(1, Anchored(c));
    }

    [Fact]
    public void Every_offered_award_has_a_ranking()
    {
        var t = Team("T", 2);
        var holes = Card(t.Team.Id, t.Players[0].Id, Enumerable.Range(1, 18).ToDictionary(h => h, _ => 4));

        foreach (var format in new[] { EventFormat.Stroke, EventFormat.BestBall, EventFormat.Stableford })
        {
            var rankings = Run(format, [t], holes, 18).Rankings;
            foreach (var def in AwardCatalog.ForEvent(format, 18))
                Assert.True(rankings.ContainsKey(def.Key), $"{format} is missing {def.Key}");
        }
    }
}
