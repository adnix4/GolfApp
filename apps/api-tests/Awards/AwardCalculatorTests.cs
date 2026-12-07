using Xunit;
using GolfFundraiserPro.Api.Features.Awards;
using GolfFundraiserPro.Api.Features.Scores;
using static GolfFundraiserPro.Api.Features.Awards.AwardCalculator;

namespace WebAPI.Tests.Awards;

/// <summary>
/// AwardCalculator: each award's metric, the team-size weighting on MVP and
/// Cheerleader, ties, and which holes each award may read.
/// </summary>
public class AwardCalculatorTests
{
    private static readonly IReadOnlyDictionary<int, int> NoPars = new Dictionary<int, int>();

    private static FormatScoring.GolferShots Split(int drive, int approach, int putt) =>
        new(drive + approach + putt, new FormatScoring.ShotBreakdown(drive, approach, putt));

    private static FormatScoring.GolferShots Total(int total) => new(total, null);

    private static HoleRow Hole(Guid teamId, int hole, params (Guid Player, FormatScoring.GolferShots Shots)[] shots) =>
        new(teamId, hole, shots.ToDictionary(s => s.Player, s => s.Shots));

    /// <summary>A team with <paramref name="size"/> named golfers.</summary>
    private static (TeamRow Team, PlayerRow[] Players) Team(string name, int size)
    {
        var team = new TeamRow(Guid.NewGuid(), name);
        var players = Enumerable.Range(1, size)
            .Select(i => new PlayerRow(Guid.NewGuid(), $"{name} {i}", team.Id))
            .ToArray();
        return (team, players);
    }

    private static Result Run(
        IEnumerable<(TeamRow Team, PlayerRow[] Players)> teams, IEnumerable<HoleRow> holes,
        int eventHoles = 2, IReadOnlyDictionary<int, int>? pars = null)
    {
        var list = teams.ToList();
        return Compute(
            list.Select(t => t.Team).ToList(),
            list.SelectMany(t => t.Players).ToList(),
            holes.ToList(), pars ?? NoPars, eventHoles);
    }

    // ── MVP weighting ────────────────────────────────────────────────────────

    [Fact]
    public void Mvp_weights_share_by_team_size_so_a_bigger_team_can_win()
    {
        // 4-player team: golfer A used 7 of 20 shots = 35% → 1.40.
        var four = Team("Four", 4);
        // 2-player team: golfer B used 6 of 10 shots = 60% → 1.20.
        var two  = Team("Two", 2);

        var holes = new[]
        {
            Hole(four.Team.Id, 1, (four.Players[0].Id, Total(4)), (four.Players[1].Id, Total(6))),
            Hole(four.Team.Id, 2, (four.Players[0].Id, Total(3)), (four.Players[2].Id, Total(4)), (four.Players[3].Id, Total(3))),
            Hole(two.Team.Id, 1, (two.Players[0].Id, Total(3)), (two.Players[1].Id, Total(2))),
            Hole(two.Team.Id, 2, (two.Players[0].Id, Total(3)), (two.Players[1].Id, Total(2))),
        };

        var mvp = Run([four, two], holes).Rankings[AwardCatalog.Mvp];

        Assert.Equal(four.Players[0].Id, mvp[0].PlayerId);
        Assert.Equal(1.40, mvp[0].Value, 4);
        Assert.Equal(1, mvp[0].Rank);
        var b = mvp.Single(e => e.PlayerId == two.Players[0].Id);
        Assert.Equal(1.20, b.Value, 4);
        Assert.Equal("1.40× fair share · 35% of a 4-player team (7 of 20 shots)", mvp[0].Display);
    }

    [Fact]
    public void A_teammate_with_no_shots_still_counts_toward_team_size()
    {
        // 3 on the roster, only two ever had a shot used: 5 of 10 = 50% × 3 = 1.50.
        var t = Team("Trio", 3);
        var holes = new[]
        {
            Hole(t.Team.Id, 1, (t.Players[0].Id, Total(3)), (t.Players[1].Id, Total(2))),
            Hole(t.Team.Id, 2, (t.Players[0].Id, Total(2)), (t.Players[1].Id, Total(3))),
        };

        var result = Run([t], holes);

        Assert.All(result.Rankings[AwardCatalog.Mvp], e => Assert.Equal(1.50, e.Value, 4));
        // The shut-out golfer is the Cheerleader at 0.
        var cheer = result.Rankings[AwardCatalog.Cheerleader];
        Assert.Equal(t.Players[2].Id, cheer[0].PlayerId);
        Assert.Equal(0, cheer[0].Value);
    }

    [Fact]
    public void Single_player_teams_are_left_out_of_the_share_awards()
    {
        var solo = Team("Solo", 1);
        var holes = new[]
        {
            Hole(solo.Team.Id, 1, (solo.Players[0].Id, Total(4))),
            Hole(solo.Team.Id, 2, (solo.Players[0].Id, Total(4))),
        };

        var result = Run([solo], holes);

        Assert.Empty(result.Rankings[AwardCatalog.Mvp]);
        Assert.Empty(result.Rankings[AwardCatalog.Cheerleader]);
        Assert.Single(result.Rankings[AwardCatalog.Workhorse]); // raw counts still apply
    }

    [Fact]
    public void Share_awards_need_half_the_holes_completed()
    {
        var t = Team("Early", 2);
        // 18-hole event, only 8 holes in: below the 9-hole bar.
        var holes = Enumerable.Range(1, 8)
            .Select(h => Hole(t.Team.Id, h, (t.Players[0].Id, Total(3)), (t.Players[1].Id, Total(1))))
            .ToList();

        Assert.Empty(Run([t], holes, eventHoles: 18).Rankings[AwardCatalog.Mvp]);

        holes.Add(Hole(t.Team.Id, 9, (t.Players[0].Id, Total(3)), (t.Players[1].Id, Total(1))));
        Assert.NotEmpty(Run([t], holes, eventHoles: 18).Rankings[AwardCatalog.Mvp]);
    }

    [Fact]
    public void Mvp_tie_on_weighted_share_is_broken_by_raw_shots_used()
    {
        // Both golfers end at 1.50, but A used 6 shots (of 12) and B 3 (of 6).
        var a = Team("A", 3);
        var b = Team("B", 3);
        var holes = new[]
        {
            Hole(a.Team.Id, 1, (a.Players[0].Id, Total(3)), (a.Players[1].Id, Total(3))),
            Hole(a.Team.Id, 2, (a.Players[0].Id, Total(3)), (a.Players[1].Id, Total(3))),
            Hole(b.Team.Id, 1, (b.Players[0].Id, Total(2)), (b.Players[1].Id, Total(1))),
            Hole(b.Team.Id, 2, (b.Players[0].Id, Total(1)), (b.Players[1].Id, Total(2))),
        };

        var mvp = Run([a, b], holes).Rankings[AwardCatalog.Mvp];

        // A's two golfers (6 shots each) share rank 1; B's (3 each) share rank 3.
        Assert.Equal(new[] { 1, 1, 3, 3 }, mvp.Select(e => e.Rank).ToArray());
        Assert.All(mvp.Take(2), e => Assert.Equal(a.Team.Id, e.TeamId));
    }

    // ── Shot-type awards ─────────────────────────────────────────────────────

    [Fact]
    public void Drive_approach_and_putt_awards_count_the_split()
    {
        var t = Team("T", 2);
        var (ann, bob) = (t.Players[0], t.Players[1]);
        var holes = new[]
        {
            Hole(t.Team.Id, 1, (ann.Id, Split(1, 0, 2)), (bob.Id, Split(0, 1, 0))),
            Hole(t.Team.Id, 2, (ann.Id, Split(1, 1, 0)), (bob.Id, Split(0, 1, 1))),
        };

        var r = Run([t], holes).Rankings;

        Assert.Equal(ann.Id, r[AwardCatalog.BigHitter].Single().PlayerId);      // 2 drives; Bob 0 is omitted
        Assert.Equal("2 drives used", r[AwardCatalog.BigHitter][0].Display);
        Assert.Equal(bob.Id, r[AwardCatalog.GreenMonster][0].PlayerId);         // 2 approaches vs 1
        Assert.Equal(ann.Id, r[AwardCatalog.CupWhisperer][0].PlayerId);         // 2 putts vs 1
        Assert.Equal(ann.Id, r[AwardCatalog.Workhorse][0].PlayerId);            // 5 shots vs 3
    }

    [Fact]
    public void Admin_typed_totals_count_for_totals_awards_but_not_the_split_awards()
    {
        var t = Team("T", 2);
        var holes = new[]
        {
            Hole(t.Team.Id, 1, (t.Players[0].Id, Total(4)), (t.Players[1].Id, Split(1, 0, 0))),
        };

        var result = Run([t], holes, eventHoles: 1);

        Assert.Equal(t.Players[0].Id, result.Rankings[AwardCatalog.Workhorse][0].PlayerId);
        Assert.Equal(t.Players[1].Id, result.Rankings[AwardCatalog.BigHitter].Single().PlayerId);
        Assert.Empty(result.Rankings[AwardCatalog.CupWhisperer]);
        Assert.Equal(1, result.Coverage.TeamHolesWithoutShotSplit);
    }

    [Fact]
    public void Ice_veins_counts_team_one_putts_holed_by_the_golfer()
    {
        var t = Team("T", 2);
        var holes = new[]
        {
            Hole(t.Team.Id, 1, (t.Players[0].Id, Split(1, 1, 1)), (t.Players[1].Id, Split(0, 1, 0))), // one-putt: P0
            Hole(t.Team.Id, 2, (t.Players[0].Id, Split(1, 1, 1)), (t.Players[1].Id, Split(0, 0, 1))), // two putts: nobody
            Hole(t.Team.Id, 3, (t.Players[0].Id, Split(1, 1, 0)), (t.Players[1].Id, Split(0, 0, 1))), // one-putt: P1
            Hole(t.Team.Id, 4, (t.Players[0].Id, Split(1, 0, 1)), (t.Players[1].Id, Split(0, 1, 0))), // one-putt: P0
        };

        var ice = Run([t], holes, eventHoles: 4).Rankings[AwardCatalog.IceVeins];

        Assert.Equal(t.Players[0].Id, ice[0].PlayerId);
        Assert.Equal(2, ice[0].Value);
        Assert.Equal(1, ice[1].Value);
    }

    [Fact]
    public void Swiss_army_knife_needs_all_three_on_one_hole()
    {
        var t = Team("T", 2);
        var holes = new[]
        {
            Hole(t.Team.Id, 1, (t.Players[0].Id, Split(1, 1, 1)), (t.Players[1].Id, Split(0, 1, 0))),
            Hole(t.Team.Id, 2, (t.Players[0].Id, Split(1, 1, 0)), (t.Players[1].Id, Split(0, 0, 2))),
        };

        var swiss = Run([t], holes).Rankings[AwardCatalog.SwissArmyKnife];

        Assert.Equal(t.Players[0].Id, swiss.Single().PlayerId);
        Assert.Equal(1, swiss[0].Value);
    }

    [Fact]
    public void Birdie_maker_counts_shots_on_holes_under_par_and_is_empty_without_pars()
    {
        var t = Team("T", 2);
        var holes = new[]
        {
            Hole(t.Team.Id, 1, (t.Players[0].Id, Split(1, 1, 0)), (t.Players[1].Id, Split(0, 0, 1))), // 3 on a par 4: birdie
            Hole(t.Team.Id, 2, (t.Players[0].Id, Split(1, 0, 1)), (t.Players[1].Id, Split(0, 2, 0))), // 4 on a par 4: par
        };
        var pars = new Dictionary<int, int> { [1] = 4, [2] = 4 };

        var birdie = Run([t], holes, pars: pars).Rankings[AwardCatalog.BirdieMaker];
        Assert.Equal(t.Players[0].Id, birdie[0].PlayerId);
        Assert.Equal(2, birdie[0].Value);
        Assert.Equal(1, birdie[1].Value);

        Assert.Empty(Run([t], holes).Rankings[AwardCatalog.BirdieMaker]);
    }

    // ── Ties and data hygiene ───────────────────────────────────────────────

    [Fact]
    public void Equal_counts_share_a_rank()
    {
        var t = Team("T", 3);
        var holes = new[]
        {
            Hole(t.Team.Id, 1, (t.Players[0].Id, Split(1, 0, 0)), (t.Players[1].Id, Split(1, 0, 0)), (t.Players[2].Id, Split(0, 0, 1))),
        };

        var drives = Run([t], holes, eventHoles: 1).Rankings[AwardCatalog.BigHitter];

        Assert.Equal(2, drives.Count);
        Assert.All(drives, e => Assert.Equal(1, e.Rank));
    }

    [Fact]
    public void Shots_credited_to_a_golfer_not_on_that_team_are_ignored()
    {
        var a = Team("A", 2);
        var b = Team("B", 2);
        var stranger = Guid.NewGuid();
        var holes = new[]
        {
            // b.Players[0] appears on A's card (moved teams); a stranger too.
            Hole(a.Team.Id, 1, (a.Players[0].Id, Split(1, 0, 0)), (b.Players[0].Id, Split(1, 2, 0)), (stranger, Split(1, 0, 0))),
        };

        var r = Run([a, b], holes, eventHoles: 1);

        Assert.Equal(a.Players[0].Id, r.Rankings[AwardCatalog.BigHitter].Single().PlayerId);
        Assert.Empty(r.Rankings[AwardCatalog.GreenMonster]);
    }

    [Fact]
    public void Gross_only_holes_count_for_nothing_and_are_reported()
    {
        var t = Team("T", 2);
        var holes = new[]
        {
            Hole(t.Team.Id, 1),
            Hole(t.Team.Id, 2, (t.Players[0].Id, Split(1, 1, 1))),
        };

        var r = Run([t], holes);

        Assert.Equal(2, r.Coverage.TeamHolesScored);
        Assert.Equal(1, r.Coverage.TeamHolesWithoutPlayerShots);
        Assert.Equal(0, r.Coverage.TeamHolesWithoutShotSplit);
        Assert.Equal(3, r.Rankings[AwardCatalog.Workhorse][0].Value);
    }
}
