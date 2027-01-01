namespace GolfFundraiserPro.Api.Features.RealTime;

/// <summary>
/// Abstraction over RealTimeService so AuctionService and ScoreService can be
/// tested without a real SignalR hub or Redis connection.
/// </summary>
public interface IRealTimeService
{
    Task PublishScoreAsync(
        string eventCode, Guid eventId, Guid teamId,
        short holeNumber, short grossScore, string teamName,
        CancellationToken ct = default);

    Task PublishLeaderboardAsync(
        string eventCode, Guid eventId,
        IEnumerable<(Guid TeamId, string TeamName, short HoleNumber, short GrossScore)> acceptedScores,
        CancellationToken ct = default);

    /// <summary>
    /// Check-in count changed. `playerIds` names who was just checked in, so a
    /// golfer's phone refetches its own status only when the change is its own
    /// (the group hears every check-in; player ids are already public on the
    /// per-golfer leaderboard).
    /// </summary>
    Task SendCheckInUpdatedAsync(
        string eventCode, Guid eventId, IReadOnlyCollection<Guid> playerIds, CancellationToken ct = default);

    // The auction messages carry no player id: every client in the event gets
    // them, and they only mean "refetch". Who bid or won is answered by the
    // authorized endpoints (EA14).
    Task SendBidPlacedAsync(
        string eventCode, Guid itemId, int amountCents,
        bool isDonation, CancellationToken ct = default);

    Task SendAuctionExtendedAsync(
        string eventCode, Guid itemId, DateTime newClosesAt, CancellationToken ct = default);

    Task SendItemClosedAsync(
        string eventCode, Guid itemId, int finalAmountCents,
        CancellationToken ct = default);

    Task SendLiveAuctionStartedAsync(
        string eventCode, Guid sessionId, CancellationToken ct = default);

    Task SendLiveItemAdvancedAsync(
        string eventCode, Guid? itemId, CancellationToken ct = default);

    Task SendPledgeReceivedAsync(
        string eventCode, Guid itemId, int amountCents,
        CancellationToken ct = default);

    Task SendAuctionTotalUpdatedAsync(
        string eventCode, Guid itemId, int totalCents, CancellationToken ct = default);

    Task SendAuctionAmountUpdatedAsync(
        string eventCode, Guid? itemId, int amountCents, CancellationToken ct = default);

    Task SendBidderCountUpdatedAsync(
        string eventCode, int count, CancellationToken ct = default);

    /// <summary>
    /// An organizer added, edited, removed or re-photographed a lot. Carries
    /// only the item id: phones refetch the item list, as for every other
    /// auction broadcast. Before this, an edit (a new buy-now price, a new
    /// close time) reached an open phone only on a pull-to-refresh.
    /// </summary>
    Task SendAuctionItemsChangedAsync(
        string eventCode, Guid itemId, CancellationToken ct = default);

    /// <summary>
    /// Announces that an event's sponsor set changed. Carries the new
    /// SponsorsVersion so clients can ignore stale/duplicate signals and
    /// refetch the sponsor list only when their cached version is behind.
    /// </summary>
    Task SendSponsorsChangedAsync(
        string eventCode, int version, CancellationToken ct = default);

    /// <summary>
    /// Announces an event's lifecycle status or resolved theme changed. Carries
    /// both, as GET /pub/events/{code}/status reports them, so a device applies
    /// the change without a request: the waiting screen opens scoring and every
    /// screen repaints its brand. Phones used to learn this only by polling
    /// that endpoint every 15–60 s (problemList PF1).
    /// </summary>
    Task SendEventStatusChangedAsync(
        string eventCode, string status, string? themeJson, CancellationToken ct = default);
}
