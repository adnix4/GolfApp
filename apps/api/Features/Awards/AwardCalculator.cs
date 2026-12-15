using GolfFundraiserPro.Api.Features.Scores;

namespace GolfFundraiserPro.Api.Features.Awards;

/// <summary>
/// Ranks every golfer in a Scramble event for each award in
/// <see cref="AwardCatalog"/>. Pure: the caller loads the rows (only
/// completed, non-conflicted holes; see AwardsService), so tests drive it
/// directly.
///
/// A golfer's count on a hole is the number of their shots the team used.
/// Holes where only a team gross was typed (no per-golfer shots) add nothing.
/// Holes where a golfer's shots are a plain total (typed at the admin desk)
/// count toward the total-based awards but not the drive/approach/putt ones.
/// </summary>
public static class AwardCalculator
{
    /// <param name="StartingHole">The shotgun hole the team began on; null = hole 1. Own-ball awards read holes in play order.</param>
    public sealed record TeamRow(Guid Id, string Name, int? StartingHole = null);
    public sealed record PlayerRow(Guid Id, string Name, Guid TeamId);
    public sealed record HoleRow(Guid TeamId, int HoleNumber, IReadOnlyDictionary<Guid, FormatScoring.GolferShots> Shots);

    /// <summary>One golfer's place on one award.</summary>
    public sealed record Entry(
        Guid   PlayerId,
        string PlayerName,
        Guid   TeamId,
        string TeamName,
        int    Rank,
        double Value,
        string Display);

    /// <summary>How much of the card the awards could read.</summary>
    public sealed record Coverage(
        int TeamHolesScored,
        int TeamHolesWithoutPlayerShots,
        int TeamHolesWithoutShotSplit);

    public sealed record Result(
        IReadOnlyDictionary<string, IReadOnlyList<Entry>> Rankings,
        Coverage Coverage);

    /// <summary>Per-golfer tallies the metrics read.</summary>
    private sealed class Tally
    {
        public int ShotsUsed;
        public int Drives;
        public int Approaches;
        public int Putts;
        public int OnePuttHoles;
        public int BirdieShots;
        public int SwissHoles;
    }

    /// <summary>Per-team tallies for the share awards.</summary>
    private sealed class TeamTally
    {
        public int ShotsUsed;
        public int HolesWithShots;
    }

    public static Result Compute(
        IReadOnlyList<TeamRow>   teams,
        IReadOnlyList<PlayerRow> players,
        IReadOnlyList<HoleRow>   holes,
        IReadOnlyDictionary<int, int> pars,
        int eventHoles)
    {
        var teamNames = teams.ToDictionary(t => t.Id, t => t.Name);
        var roster    = players.Where(p => teamNames.ContainsKey(p.TeamId)).ToList();
        var teamSize  = roster.GroupBy(p => p.TeamId).ToDictionary(g => g.Key, g => g.Count());
        var teamOf    = roster.ToDictionary(p => p.Id, p => p.TeamId);

        var tallies     = roster.ToDictionary(p => p.Id, _ => new Tally());
        var teamTallies = teams.ToDictionary(t => t.Id, _ => new TeamTally());

        int scored = 0, noPlayerShots = 0, noSplit = 0;

        // One row per team per hole; a duplicate would double-count.
        foreach (var hole in holes
                     .Where(h => teamNames.ContainsKey(h.TeamId))
                     .GroupBy(h => (h.TeamId, h.HoleNumber))
                     .Select(g => g.First()))
        {
            scored++;
            // Only golfers on this team's roster: shots credited to anyone
            // else (moved team, deleted) have no one to award.
            var shots = hole.Shots
                .Where(kv => teamOf.TryGetValue(kv.Key, out var teamId) && teamId == hole.TeamId)
                .ToList();
            if (shots.Count == 0) { noPlayerShots++; continue; }

            var holeTotal  = shots.Sum(kv => kv.Value.Total);
            var fullySplit = shots.All(kv => kv.Value.Breakdown is not null);
            if (!fullySplit) noSplit++;

            var team = teamTallies[hole.TeamId];
            team.ShotsUsed += holeTotal;
            team.HolesWithShots++;

            var birdieHole = pars.TryGetValue(hole.HoleNumber, out var par) && holeTotal <= par - 1;
            var teamPutts  = fullySplit ? shots.Sum(kv => kv.Value.Breakdown!.Putt) : -1;

            foreach (var (playerId, s) in shots)
            {
                var t = tallies[playerId];
                t.ShotsUsed += s.Total;
                if (birdieHole) t.BirdieShots += s.Total;

                if (s.Breakdown is not { } b) continue;
                t.Drives     += b.Drive;
                t.Approaches += b.Approach;
                t.Putts      += b.Putt;
                if (b.Drive > 0 && b.Approach > 0 && b.Putt > 0) t.SwissHoles++;
                if (teamPutts == 1 && b.Putt == 1) t.OnePuttHoles++;
            }
        }

        // Share awards need a card worth reading: at least half the holes, and
        // a teammate to share with (a solo golfer is 100% by definition).
        var minHoles = (eventHoles + 1) / 2;
        bool ShareEligible(PlayerRow p) =>
            teamSize[p.TeamId] >= 2
            && teamTallies[p.TeamId].HolesWithShots >= minHoles
            && teamTallies[p.TeamId].ShotsUsed > 0;

        double Weighted(PlayerRow p) =>
            (double)tallies[p.Id].ShotsUsed / teamTallies[p.TeamId].ShotsUsed * teamSize[p.TeamId];

        string ShareDisplay(PlayerRow p)
        {
            var used = tallies[p.Id].ShotsUsed;
            var all  = teamTallies[p.TeamId].ShotsUsed;
            var pct  = (int)Math.Round(100.0 * used / all, MidpointRounding.AwayFromZero);
            return $"{Weighted(p):0.00}× fair share · {pct}% of a {teamSize[p.TeamId]}-player team ({used} of {all} shots)";
        }

        var shareEligible = roster.Where(ShareEligible).ToList();

        var rankings = new Dictionary<string, IReadOnlyList<Entry>>
        {
            [AwardCatalog.Mvp] = Rank(shareEligible, teamNames, highestWins: true,
                value: Weighted, tieBreak: p => tallies[p.Id].ShotsUsed, display: ShareDisplay,
                includeZero: false),
            [AwardCatalog.Cheerleader] = Rank(shareEligible, teamNames, highestWins: false,
                value: Weighted, tieBreak: p => -tallies[p.Id].ShotsUsed, display: ShareDisplay,
                includeZero: true),
            [AwardCatalog.BigHitter] = Count(roster, teamNames, p => tallies[p.Id].Drives, "drive used", "drives used"),
            [AwardCatalog.CupWhisperer] = Count(roster, teamNames, p => tallies[p.Id].Putts, "putt used", "putts used"),
            [AwardCatalog.GreenMonster] = Count(roster, teamNames, p => tallies[p.Id].Approaches, "approach shot used", "approach shots used"),
            [AwardCatalog.Workhorse] = Count(roster, teamNames, p => tallies[p.Id].ShotsUsed, "shot used", "shots used"),
            [AwardCatalog.IceVeins] = Count(roster, teamNames, p => tallies[p.Id].OnePuttHoles, "one-putt hole", "one-putt holes"),
            [AwardCatalog.BirdieMaker] = Count(roster, teamNames, p => tallies[p.Id].BirdieShots, "shot on birdie holes", "shots on birdie holes"),
            [AwardCatalog.SwissArmyKnife] = Count(roster, teamNames, p => tallies[p.Id].SwissHoles, "hole with drive, approach and putt", "holes with drive, approach and putt"),
        };

        return new Result(rankings, new Coverage(scored, noPlayerShots, noSplit));
    }

    internal static IReadOnlyList<Entry> Count(
        IEnumerable<PlayerRow> roster, IReadOnlyDictionary<Guid, string> teamNames,
        Func<PlayerRow, int> count, string one, string many) =>
        Rank(roster, teamNames, highestWins: true,
            value: p => count(p), tieBreak: _ => 0,
            display: p => $"{count(p)} {(count(p) == 1 ? one : many)}",
            includeZero: false);

    /// <summary>
    /// Orders golfers best-first. Golfers equal on value and tie-break share a
    /// rank (1, 1, 3 …). A higher tie-break is better whichever way the value
    /// runs. Both are compared to four decimals so two equal weighted shares
    /// that differ only by floating-point noise still tie.
    /// </summary>
    internal static IReadOnlyList<Entry> Rank(
        IEnumerable<PlayerRow> roster, IReadOnlyDictionary<Guid, string> teamNames,
        bool highestWins, Func<PlayerRow, double> value, Func<PlayerRow, double> tieBreak,
        Func<PlayerRow, string> display, bool includeZero)
    {
        var rows = roster
            .Select(p => (Player: p, Value: Math.Round(value(p), 4), Tie: Math.Round(tieBreak(p), 4)))
            .Where(r => includeZero || r.Value > 0)
            .ToList();

        var ordered = (highestWins
                ? rows.OrderByDescending(r => r.Value).ThenByDescending(r => r.Tie)
                : rows.OrderBy(r => r.Value).ThenByDescending(r => r.Tie))
            .ThenBy(r => r.Player.Name, StringComparer.OrdinalIgnoreCase)
            .ToList();

        var entries = new List<Entry>(ordered.Count);
        for (var i = 0; i < ordered.Count; i++)
        {
            var r    = ordered[i];
            var rank = i > 0 && ordered[i - 1].Value == r.Value && ordered[i - 1].Tie == r.Tie
                ? entries[i - 1].Rank
                : i + 1;
            entries.Add(new Entry(
                r.Player.Id, r.Player.Name, r.Player.TeamId, teamNames[r.Player.TeamId],
                rank, r.Value, display(r.Player)));
        }
        return entries;
    }
}
