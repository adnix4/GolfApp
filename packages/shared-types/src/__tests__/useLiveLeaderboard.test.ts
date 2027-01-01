// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hubs, pending, renderHook, resetHubs, step } from './liveHook';

vi.mock('@microsoft/signalr', async () => (await import('./liveHook')).fakeSignalR);

import { useLiveLeaderboard, type LeaderboardFetchResult, type UseLiveLeaderboardOptions } from '../useLiveLeaderboard';
import { HUB_RETRY_DELAYS_MS } from '../hubRetry';

type Row = { gross: number };
type Fetched = LeaderboardFetchResult<Row, { playerId: string }> | null;
const board = (gross: number): Row[] => [{ gross }];

const POLL = 15_000;
const CATCH_UP = 2_500;

let fetchStandings = vi.fn<(code: string) => Promise<Fetched>>();
const open = (extra: Partial<UseLiveLeaderboardOptions<Row, { playerId: string }>> = {}) =>
  renderHook(() => useLiveLeaderboard<Row, { playerId: string }>({
    baseUrl: 'https://api.test', eventCode: 'GOLF1', fetchStandings, ...extra,
  }));

beforeEach(() => {
  vi.useFakeTimers();
  resetHubs();
  fetchStandings = vi.fn(async () => board(4));
});
afterEach(() => { vi.useRealTimers(); });

describe('useLiveLeaderboard', () => {
  it('joins the event, shows the fetched board, and takes pushes without polling', async () => {
    const { result } = await open();
    expect(hubs[0].joins).toEqual(['JoinEvent GOLF1']);
    expect(result.current).toMatchObject({ standings: board(4), connected: true, loading: false });

    await step(() => hubs[0].push('LeaderboardRefreshed', { standings: board(9), individuals: [{ playerId: 'p' }] }));
    expect(result.current).toMatchObject({ standings: board(9), individuals: [{ playerId: 'p' }] });

    const reads = fetchStandings.mock.calls.length;
    await step(undefined, 10 * POLL);
    expect(fetchStandings.mock.calls.length).toBe(reads);
  });

  it('a drop starts the poll; the reconnect rejoins the group and catches up', async () => {
    const { result } = await open();
    await step(() => hubs[0].drop());
    expect(result.current.connected).toBe(false);

    fetchStandings.mockResolvedValue(board(9));
    await step(undefined, POLL);
    expect(result.current.standings).toEqual(board(9));

    // Scored while down and after the last poll: only the catch-up can show it.
    fetchStandings.mockResolvedValue(board(13));
    await step(() => hubs[0].reconnect());
    expect(hubs[0].joins).toHaveLength(2);
    expect(result.current).toMatchObject({ standings: board(13), connected: true });
  });

  it('reads once more after connecting, for a score the API was still caching past', async () => {
    const { result } = await open();
    fetchStandings.mockResolvedValue(board(9));
    await step(undefined, CATCH_UP);
    expect(result.current.standings).toEqual(board(9));
  });

  it('skips that second read once a push has delivered the whole board', async () => {
    const { result } = await open();
    const reads = fetchStandings.mock.calls.length;
    await step(() => hubs[0].push('LeaderboardRefreshed', { standings: board(13) }));
    await step(undefined, CATCH_UP);
    expect(fetchStandings.mock.calls.length).toBe(reads);
    expect(result.current.standings).toEqual(board(13));
  });

  it('is not live until the join succeeds: a refused join keeps polling and retries', async () => {
    resetHubs(hub => { hub.joinResults = [false]; });
    const { result } = await open();
    expect(result.current.connected).toBe(false);

    await step(undefined, HUB_RETRY_DELAYS_MS[0]);
    expect(hubs[0]).toMatchObject({ starts: 2, state: 'Connected' });
    expect(hubs[0].joins).toHaveLength(2);
    expect(result.current.connected).toBe(true);
  });

  it('a join refused on reconnect goes back to polling instead of a silent "live"', async () => {
    const { result } = await open();
    hubs[0].joinResults = [false, false, false, false, false, false];
    await step(() => { hubs[0].drop(); hubs[0].reconnect(); });
    expect(result.current.connected).toBe(false);
    fetchStandings.mockResolvedValue(board(22));
    await step(undefined, POLL);
    expect(result.current.standings).toEqual(board(22));
  });

  it('a read that finishes after a newer push does not put the board back', async () => {
    const slow = pending<Fetched>();
    fetchStandings.mockReturnValue(slow.promise);
    const { result } = await open();
    await step(() => hubs[0].push('LeaderboardRefreshed', { standings: board(13) }));
    await step(() => slow.resolve(board(4)));
    expect(result.current.standings).toEqual(board(13));
  });

  it('a failed read flags an error and keeps the last board; the next good one clears it', async () => {
    const { result } = await open();
    await step(() => hubs[0].drop());
    fetchStandings.mockRejectedValueOnce(new Error('offline'));
    await step(undefined, POLL);
    expect(result.current).toMatchObject({ standings: board(4), error: true, loading: false });
    await step(undefined, POLL);
    expect(result.current.error).toBe(false);
  });

  it('disabled opens no hub and reads only when asked', async () => {
    const { result } = await open({ disabled: true });
    await step(undefined, 10 * POLL);
    expect(hubs).toHaveLength(0);
    expect(fetchStandings).not.toHaveBeenCalled();
    await step(() => result.current.refresh());
    expect(result.current.standings).toEqual(board(4));
  });

  it('passes on status, sponsor and auction pushes, and the hole-in-one alert', async () => {
    const onEventStatusChanged = vi.fn(), onSponsorsChanged = vi.fn(), onAuctionChanged = vi.fn();
    const { result } = await open({ onEventStatusChanged, onSponsorsChanged, onAuctionChanged });
    const alert = { teamName: 'Eagles', playerName: 'Jane', holeNumber: 7 };
    await step(() => {
      hubs[0].push('EventStatusChanged', { status: 'Completed' });
      hubs[0].push('SponsorsChanged', { version: 3 });
      hubs[0].push('BidPlaced', {});
      hubs[0].push('HoleInOneAlert', alert);
    });
    expect(onEventStatusChanged).toHaveBeenCalledWith('Completed');
    expect(onSponsorsChanged).toHaveBeenCalledWith(3);
    expect(onAuctionChanged).toHaveBeenCalledTimes(1);
    expect(result.current.hioAlert).toEqual(alert);
    await step(() => result.current.dismissHioAlert());
    expect(result.current.hioAlert).toBeNull();
  });

  it('unmounting stops the hub, the poll and the retries', async () => {
    const { unmount } = await open();
    await unmount();
    const reads = fetchStandings.mock.calls.length;
    await step(undefined, 10 * POLL);
    expect(hubs[0]).toMatchObject({ starts: 1, state: 'Disconnected' });
    expect(fetchStandings.mock.calls.length).toBe(reads);
  });
});
