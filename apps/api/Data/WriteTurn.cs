using Microsoft.EntityFrameworkCore;

namespace GolfFundraiserPro.Api.Data;

/// <summary>
/// Makes writes that would trample each other take turns (TG1).
///
/// WHY: "look, then save" is only safe one request at a time. Two phones
/// syncing the same new hole both found no row and both added one; six golfers
/// taking a team's last spot all counted three players. Each work item here
/// runs in a transaction that first takes a Postgres advisory lock on its key,
/// so the second request looks only after the first has saved. The lock is
/// released when the transaction ends, however it ends.
///
/// RULES FOR THE WORK PASSED IN
///   • Load everything it uses inside it. Nothing loaded earlier is kept, and
///     the connection's retry may run it again from the start.
///   • Database work only. Send emails, call Stripe and publish live updates
///     after it returns: others are waiting, and a retry would send them twice.
/// </summary>
public static class WriteTurn
{
    /// <summary>Anything that adds or changes a team's scores by hole.</summary>
    public static string TeamScores(Guid teamId) => $"team-scores:{teamId:N}";

    /// <summary>Anything that fills a place: a new team, or a golfer on a team.</summary>
    public static string EventPlaces(Guid eventId) => $"event-places:{eventId:N}";

    /// <summary>A league member's hole scores in one round.</summary>
    public static string LeagueScores(Guid roundId, Guid memberId) =>
        $"league-scores:{roundId:N}:{memberId:N}";

    /// <summary>Anything that sells an auction lot: award, timer, End auction, buy-now.</summary>
    public static string AuctionLot(Guid itemId) => $"auction-lot:{itemId:N}";

    /// <summary>Counting raised hands in an event's live auction.</summary>
    public static string RaisedHands(Guid eventId) => $"raised-hands:{eventId:N}";

    public static async Task<T> TakeTurnAsync<T>(
        this ApplicationDbContext db, string key, Func<Task<T>> work, CancellationToken ct = default)
    {
        // The unit tests' InMemory provider has no locks or transactions.
        // The e2e phase "Simultaneous requests" covers the real path.
        if (!db.Database.IsRelational()) return await work();

        return await db.Database.CreateExecutionStrategy().ExecuteAsync(async () =>
        {
            // The change tracker is not rolled back with a failed attempt.
            db.ChangeTracker.Clear();

            // Read committed (the default) matters: each query after the lock
            // sees what the previous holder saved. Repeatable read would not.
            await using var tx = await db.Database.BeginTransactionAsync(ct);
            await db.Database.ExecuteSqlAsync(
                $"SELECT pg_advisory_xact_lock(hashtextextended({key}, 0))", ct);

            var result = await work();
            await tx.CommitAsync(ct);
            return result;
        });
    }
}
