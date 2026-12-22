using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Scores;
using static GolfFundraiserPro.Api.Features.Awards.AwardCalculator;

namespace GolfFundraiserPro.Api.Features.Awards;

/// <summary>
/// Ranks every golfer in a Stroke, Best Ball or Stableford event for the
/// own-ball awards in <see cref="AwardCatalog"/> (problemList AW3). Pure, like
/// <see cref="AwardCalculator"/>: the caller loads only completed,
/// non-conflicted holes.
///
/// In these formats every golfer plays their own ball, so a golfer's count on
/// a hole is their own score. Holes with only a team gross (no golfer's
/// strokes) add nothing. Holes typed at the admin desk as golfer totals count
/// toward everything except the putt awards and greens in regulation, which
/// need the phone's drive/approach/putt split.
///
/// "In a row", "straight after" and "last three holes" follow the order the
/// team played: from its shotgun starting hole round to the one before it.
/// </summary>
public static class OwnBallAwardCalculator
{
    public static Result Compute(
        EventFormat format,
        IReadOnlyList<TeamRow>   teams,
        IReadOnlyList<PlayerRow> players,
        IReadOnlyList<HoleRow>   holes,
        IReadOnlyDictionary<int, int> pars,
        int eventHoles,
        ScoringRules? rules = null)
    {
        rules ??= new ScoringRules(format);
        var teamNames = teams.ToDictionary(t => t.Id, t => t.Name);
        var roster    = players.Where(p => teamNames.ContainsKey(p.TeamId)).ToList();
        var teamOf    = roster.ToDictionary(p => p.Id, p => p.TeamId);
        var order     = teams.ToDictionary(t => t.Id, t => PlayOrder(t.StartingHole, eventHoles));

        // Each golfer's own score per hole.
        var cards = roster.ToDictionary(p => p.Id, _ => new Dictionary<int, FormatScoring.GolferShots>());
        // Best Ball: holes counted, carried alone, and clutch.
        var anchor  = roster.ToDictionary(p => p.Id, _ => 0);
        var carried = roster.ToDictionary(p => p.Id, _ => 0);
        var clutch  = roster.ToDictionary(p => p.Id, _ => 0);

        int scored = 0, noPlayerShots = 0, noSplit = 0;

        foreach (var hole in holes
                     .Where(h => teamNames.ContainsKey(h.TeamId))
                     .GroupBy(h => (h.TeamId, h.HoleNumber))
                     .Select(g => g.First()))
        {
            scored++;
            var shots = hole.Shots
                .Where(kv => teamOf.TryGetValue(kv.Key, out var teamId) && teamId == hole.TeamId)
                .ToList();
            if (shots.Count == 0) { noPlayerShots++; continue; }
            if (!shots.All(kv => kv.Value.Breakdown is not null)) noSplit++;

            foreach (var (playerId, s) in shots) cards[playerId][hole.HoleNumber] = s;

            // The Best Ball awards compare teammates, so a hole only one golfer
            // recorded has no one to beat.
            if (shots.Count < 2) continue;
            var best    = shots.Min(kv => kv.Value.Total);
            var leaders = shots.Where(kv => kv.Value.Total == best).Select(kv => kv.Key).ToList();
            // Anchor: the balls the hole counted (2 best balls, 1-2-3: U8). When
            // every golfer's ball counted there was no one to beat.
            var counted = rules.BallsCounted(hole.HoleNumber);
            if (shots.Count > counted)
                foreach (var id in FormatScoring.CountingPlayers(
                             shots.ToDictionary(kv => kv.Key, kv => kv.Value.Total), counted))
                    anchor[id]++;
            if (leaders.Count == 1) carried[leaders[0]]++;
            if (pars.TryGetValue(hole.HoleNumber, out var par) && leaders.Count == 1 && best <= par
                && shots.All(kv => kv.Key == leaders[0] || kv.Value.Total > par))
                clutch[leaders[0]]++;
        }

        var minHoles = (eventHoles + 1) / 2;
        var stats    = roster.ToDictionary(p => p.Id, p => GolferStats.From(cards[p.Id], order[p.TeamId], pars));

        GolferStats S(PlayerRow p) => stats[p.Id];

        var puttEligible  = roster.Where(p => S(p).SplitHoles >= minHoles).ToList();
        var parEligible   = roster.Where(p => S(p).HolesWithPar >= minHoles).ToList();
        var finishers     = roster.Where(p => S(p).Finish is not null).ToList();
        var comebackKids  = roster.Where(p => S(p).Comeback is not null).ToList();

        var rankings = new Dictionary<string, IReadOnlyList<Entry>>
        {
            [AwardCatalog.FlatStick] = Rank(puttEligible, teamNames, highestWins: false,
                value: p => S(p).PuttsPerHole, tieBreak: p => S(p).SplitHoles,
                display: p => $"{S(p).PuttsPerHole:0.00} putts a hole ({S(p).Putts} in {Plural(S(p).SplitHoles, "hole")})",
                includeZero: true),
            [AwardCatalog.ParMachine] = Count(roster, teamNames, p => S(p).ParOrBetter,
                "hole at par or better", "holes at par or better"),
            [AwardCatalog.BirdieHunter] = Count(roster, teamNames, p => S(p).Birdies,
                "birdie or better", "birdies or better"),
            [AwardCatalog.DanceFloor] = Count(roster, teamNames, p => S(p).Greens,
                "green in regulation", "greens in regulation"),
            [AwardCatalog.NoThreePutts] = Rank(puttEligible, teamNames, highestWins: false,
                value: p => S(p).ThreePutts, tieBreak: p => -S(p).PuttsPerHole,
                display: p => $"{Plural(S(p).ThreePutts, "three-putt")} · {S(p).PuttsPerHole:0.00} putts a hole",
                includeZero: true),
            [AwardCatalog.BounceBack] = Count(roster, teamNames, p => S(p).BounceBacks,
                "bounce-back", "bounce-backs"),
            [AwardCatalog.HotStreak] = Rank(roster, teamNames, highestWins: true,
                value: p => S(p).LongestStreak, tieBreak: p => S(p).ParOrBetter,
                display: p => $"{Plural(S(p).LongestStreak, "hole")} in a row at par or better",
                includeZero: false),
            [AwardCatalog.ComebackKid] = Rank(comebackKids, teamNames, highestWins: true,
                value: p => S(p).Comeback!.Value.Front - S(p).Comeback!.Value.Back, tieBreak: _ => 0,
                display: p =>
                {
                    var (front, back) = S(p).Comeback!.Value;
                    return $"{Plural(front - back, "stroke")} better on the back nine ({ToPar(front)} → {ToPar(back)})";
                },
                includeZero: false),
            [AwardCatalog.StrongFinish] = Rank(finishers, teamNames, highestWins: false,
                value: p => S(p).Finish!.Value.ToPar, tieBreak: _ => 0,
                display: p => $"{ToParWords(S(p).Finish!.Value.ToPar)} on holes {JoinHoles(S(p).Finish!.Value.Holes)}",
                includeZero: true),
            [AwardCatalog.SteadyEddie] = Rank(parEligible, teamNames, highestWins: false,
                value: p => S(p).DoublesOrWorse, tieBreak: p => -S(p).ToParPerHole,
                display: p => $"{Plural(S(p).DoublesOrWorse, "double bogey", "double bogeys")} or worse",
                includeZero: true),
            [AwardCatalog.Snowman] = Rank(roster, teamNames, highestWins: true,
                value: p => S(p).Worst?.Strokes ?? 0, tieBreak: _ => 0,
                display: p => $"{S(p).Worst!.Value.Strokes} on hole {S(p).Worst!.Value.Hole}",
                includeZero: false),
        };

        if (format == EventFormat.Stableford)
            rankings[AwardCatalog.PointsLeader] = Count(roster, teamNames, p => S(p).Points, "point", "points");

        if (format == EventFormat.BestBall)
        {
            rankings[AwardCatalog.Anchor] = Count(roster, teamNames, p => anchor[p.Id],
                "hole counted", "holes counted");
            rankings[AwardCatalog.CarriedTheTeam] = Count(roster, teamNames, p => carried[p.Id],
                "hole carried alone", "holes carried alone");
            rankings[AwardCatalog.Clutch] = Count(roster, teamNames, p => clutch[p.Id],
                "clutch hole", "clutch holes");
        }

        return new Result(rankings, new Coverage(scored, noPlayerShots, noSplit));
    }

    /// <summary>
    /// The holes in the order a team plays them: from its starting hole to the
    /// last, then round from hole 1. A missing or out-of-range start is hole 1.
    /// </summary>
    internal static int[] PlayOrder(int? startingHole, int eventHoles)
    {
        if (eventHoles <= 0) return [];
        var start = startingHole is { } s && s >= 1 && s <= eventHoles ? s : 1;
        return Enumerable.Range(0, eventHoles).Select(i => (start - 1 + i) % eventHoles + 1).ToArray();
    }

    /// <summary>One golfer's numbers across the round.</summary>
    private sealed class GolferStats
    {
        public int    SplitHoles;
        public int    Putts;
        public double PuttsPerHole => SplitHoles == 0 ? 0 : (double)Putts / SplitHoles;
        public int    ThreePutts;
        public int    Greens;
        public int    HolesWithPar;
        public int    ToParTotal;
        public double ToParPerHole => HolesWithPar == 0 ? 0 : (double)ToParTotal / HolesWithPar;
        public int    ParOrBetter;
        public int    Birdies;
        public int    DoublesOrWorse;
        public int    Points;
        public int    BounceBacks;
        public int    LongestStreak;
        public (int Front, int Back)?        Comeback;
        public (int ToPar, int[] Holes)?     Finish;
        public (int Strokes, int Hole)?      Worst;

        public static GolferStats From(
            IReadOnlyDictionary<int, FormatScoring.GolferShots> card, int[] order,
            IReadOnlyDictionary<int, int> pars)
        {
            var g = new GolferStats();

            // To par on a hole, or null when the golfer has no score there or
            // the course has no par for it.
            int? ToParOn(int hole) =>
                card.TryGetValue(hole, out var s) && pars.TryGetValue(hole, out var par) ? s.Total - par : null;

            foreach (var (hole, s) in card)
            {
                if (s.Breakdown is { } b)
                {
                    g.SplitHoles++;
                    g.Putts += b.Putt;
                    if (b.Putt >= 3) g.ThreePutts++;
                }

                if (!pars.TryGetValue(hole, out var par)) continue;
                var toPar = s.Total - par;
                g.HolesWithPar++;
                g.ToParTotal += toPar;
                if (toPar <= 0)  g.ParOrBetter++;
                if (toPar <= -1) g.Birdies++;
                if (toPar >= 2)  g.DoublesOrWorse++;
                g.Points += FormatScoring.StablefordPoints(par, s.Total);
                if (s.Breakdown is { } split && s.Total - split.Putt <= par - 2) g.Greens++;
            }

            // In play order: the worst hole (first one on a tie), streaks and bounce-backs.
            var run = 0;
            int? previous = null;
            foreach (var hole in order)
            {
                if (card.TryGetValue(hole, out var s) && (g.Worst is null || s.Total > g.Worst.Value.Strokes))
                    g.Worst = (s.Total, hole);

                var toPar = ToParOn(hole);
                run = toPar is <= 0 ? run + 1 : 0;
                g.LongestStreak = Math.Max(g.LongestStreak, run);
                if (previous is > 0 && toPar is <= 0) g.BounceBacks++;
                previous = toPar;
            }

            // The front and back nines, when the golfer has a score against par on all eighteen.
            if (order.Length >= 18)
            {
                var front = Enumerable.Range(1, 9).Select(ToParOn).ToList();
                var back  = Enumerable.Range(10, 9).Select(ToParOn).ToList();
                if (front.All(v => v is not null) && back.All(v => v is not null))
                    g.Comeback = (front.Sum(v => v!.Value), back.Sum(v => v!.Value));
            }

            // The team's last three holes, when the golfer scored all three.
            if (order.Length >= 3)
            {
                var last   = order[^3..];
                var finish = last.Select(ToParOn).ToList();
                if (finish.All(v => v is not null))
                    g.Finish = (finish.Sum(v => v!.Value), last);
            }

            return g;
        }
    }

    private static string Plural(int n, string one, string? many = null) =>
        $"{n} {(n == 1 ? one : many ?? one + "s")}";

    /// <summary>"E", "+3", "-2".</summary>
    internal static string ToPar(int toPar) => toPar switch
    {
        0   => "E",
        > 0 => $"+{toPar}",
        _   => toPar.ToString(),
    };

    /// <summary>"Level par", "2 under par", "1 over par".</summary>
    internal static string ToParWords(int toPar) => toPar switch
    {
        0   => "Level par",
        > 0 => $"{toPar} over par",
        _   => $"{-toPar} under par",
    };

    /// <summary>"16, 17 and 18".</summary>
    private static string JoinHoles(int[] holes) =>
        holes.Length <= 1
            ? string.Join("", holes)
            : $"{string.Join(", ", holes[..^1])} and {holes[^1]}";
}
