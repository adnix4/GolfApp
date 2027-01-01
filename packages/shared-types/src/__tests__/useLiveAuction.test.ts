// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hubs, pending, renderHook, resetHubs, step } from './liveHook';

vi.mock('@microsoft/signalr', async () => (await import('./liveHook')).fakeSignalR);

import { useLiveAuction } from '../useLiveAuction';

type Lots = { high: number };
const POLL = 15_000;
const DEBOUNCE = 400;

let fetchAuction = vi.fn<(code: string) => Promise<Lots | null>>();
const open = (disabled = false) => renderHook(() => useLiveAuction<Lots>({
  baseUrl: 'https://api.test', eventCode: 'GOLF1', fetchAuction, disabled,
}));

beforeEach(() => {
  vi.useFakeTimers();
  resetHubs();
  fetchAuction = vi.fn(async () => ({ high: 100 }));
});
afterEach(() => { vi.useRealTimers(); });

describe('useLiveAuction', () => {
  it('reads the lots once for a burst of pushes, and does not poll while live', async () => {
    const { result } = await open();
    expect(result.current).toMatchObject({ data: { high: 100 }, connected: true, loading: false });
    const reads = fetchAuction.mock.calls.length;
    fetchAuction.mockResolvedValue({ high: 125 });
    await step(() => { hubs[0].push('BidPlaced', {}); hubs[0].push('AuctionTotalUpdated', {}); });
    await step(undefined, DEBOUNCE);
    expect(result.current.data).toEqual({ high: 125 });
    await step(undefined, 10 * POLL);
    expect(fetchAuction.mock.calls.length).toBe(reads + 1);
  });

  it('a bid placed while the page is still joining shows once it has joined', async () => {
    const join = pending<void>();
    resetHubs(hub => { hub.joinResults = [join.promise]; });
    const { result } = await open();
    await step(undefined, DEBOUNCE * 2);
    expect(result.current.connected).toBe(false);
    // Outside the group still, so this bid is never pushed here.
    fetchAuction.mockResolvedValue({ high: 125 });
    await step(() => join.resolve());
    expect(result.current).toMatchObject({ data: { high: 125 }, connected: true });
  });

  it('a drop starts the poll; the reconnect rejoins and catches up', async () => {
    const { result } = await open();
    await step(() => hubs[0].drop());
    fetchAuction.mockResolvedValue({ high: 125 });
    await step(undefined, POLL);
    expect(result.current).toMatchObject({ data: { high: 125 }, connected: false });
    fetchAuction.mockResolvedValue({ high: 150 });
    await step(() => hubs[0].reconnect());
    expect(hubs[0].joins).toHaveLength(2);
    expect(result.current).toMatchObject({ data: { high: 150 }, connected: true });
  });

  it('a refused join keeps polling', async () => {
    resetHubs(hub => { hub.joinResults = Array<boolean>(9).fill(false); });
    const { result } = await open();
    fetchAuction.mockResolvedValue({ high: 125 });
    await step(undefined, POLL);
    expect(result.current).toMatchObject({ data: { high: 125 }, connected: false });
  });

  it('an older read finishing last does not put a beaten bid back', async () => {
    const { result } = await open();
    const slow = pending<Lots | null>();
    fetchAuction.mockReturnValueOnce(slow.promise).mockResolvedValue({ high: 150 });
    await step(() => result.current.refresh());
    await step(() => result.current.refresh());
    await step(() => slow.resolve({ high: 125 }));
    expect(result.current.data).toEqual({ high: 150 });
  });

  it('a failed read flags an error and keeps the lots', async () => {
    const { result } = await open();
    fetchAuction.mockResolvedValueOnce(null);
    await step(() => result.current.refresh());
    expect(result.current).toMatchObject({ data: { high: 100 }, error: true });
  });

  it('disabled opens no hub and never reads', async () => {
    const { result } = await open(true);
    await step(() => result.current.refresh(), 10 * POLL);
    expect(hubs).toHaveLength(0);
    expect(fetchAuction).not.toHaveBeenCalled();
    expect(result.current.loading).toBe(false);
  });
});
