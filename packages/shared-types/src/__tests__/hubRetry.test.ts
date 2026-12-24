import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  keepHubStarted, jitteredDelay, HUB_RETRY_DELAYS_MS,
  type RetryableHub, type ForegroundSource,
} from '../hubRetry';

/** A hub whose start() results are scripted: true = connects, false = fails. */
function fakeHub(results: boolean[]) {
  let close: ((e?: Error) => void) | undefined;
  const hub = {
    starts: 0,
    stops: 0,
    start: vi.fn(() => {
      hub.starts++;
      const ok = results.shift() ?? false;
      return ok ? Promise.resolve() : Promise.reject(new Error('negotiation failed'));
    }),
    stop: vi.fn(() => { hub.stops++; return Promise.resolve(); }),
    onclose: (cb: (e?: Error) => void) => { close = cb; },
    /** The automatic reconnect gave up (or the hub was stopped). */
    close: () => close?.(),
  };
  return hub satisfies RetryableHub;
}

function fakeForeground(initial = true) {
  let inFront = initial;
  const listeners = new Set<(fg: boolean) => void>();
  const source: ForegroundSource = {
    isForeground: () => inFront,
    subscribe: cb => { listeners.add(cb); return () => listeners.delete(cb); },
  };
  return {
    source,
    listeners,
    set(v: boolean) { inFront = v; for (const l of [...listeners]) l(v); },
  };
}

// random() = 1 makes every delay its full base value, so timings are exact.
const fullDelay = () => 1;

/** Let the start() promise chains settle. */
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('jitteredDelay', () => {
  it('draws from the upper half of the base delay', () => {
    expect(jitteredDelay(10_000, () => 0)).toBe(5_000);
    expect(jitteredDelay(10_000, () => 0.5)).toBe(7_500);
    expect(jitteredDelay(10_000, () => 0.999)).toBeLessThan(10_000);
  });
});

describe('keepHubStarted', () => {
  it('starts once and reports a first (not retried) start', async () => {
    const hub = fakeHub([true]);
    const onStarted = vi.fn();
    keepHubStarted(hub, { onStarted, foreground: fakeForeground().source });
    await settle();
    expect(hub.starts).toBe(1);
    expect(onStarted).toHaveBeenCalledWith(false);
  });

  it('retries a failed first start on the backoff schedule until it connects', async () => {
    const hub = fakeHub([false, false, false, true]);
    const onStarted = vi.fn();
    const onDown = vi.fn();
    keepHubStarted(hub, { onStarted, onDown, random: fullDelay, foreground: fakeForeground().source });
    await settle();
    expect(hub.starts).toBe(1);
    expect(onDown).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(HUB_RETRY_DELAYS_MS[0] - 1);
    expect(hub.starts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(hub.starts).toBe(2);

    await vi.advanceTimersByTimeAsync(HUB_RETRY_DELAYS_MS[1]);
    expect(hub.starts).toBe(3);
    await vi.advanceTimersByTimeAsync(HUB_RETRY_DELAYS_MS[2]);
    expect(hub.starts).toBe(4);
    expect(onStarted).toHaveBeenCalledWith(true);

    // Connected: nothing more is tried.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(hub.starts).toBe(4);
  });

  it('caps the delay at the last step, so a dead API costs one attempt per 2 min', async () => {
    const hub = fakeHub([]);  // never connects
    keepHubStarted(hub, { onStarted: vi.fn(), random: fullDelay, foreground: fakeForeground().source });
    await settle();
    const ramp = HUB_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
    await vi.advanceTimersByTimeAsync(ramp);
    expect(hub.starts).toBe(1 + HUB_RETRY_DELAYS_MS.length);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(hub.starts).toBe(1 + HUB_RETRY_DELAYS_MS.length + 30);
  });

  it('restarts a connection whose automatic reconnect gave up, and resets the backoff after success', async () => {
    const hub = fakeHub([true, false, true, true]);
    const onStarted = vi.fn();
    const onDown = vi.fn();
    keepHubStarted(hub, { onStarted, onDown, random: fullDelay, foreground: fakeForeground().source });
    await settle();

    hub.close();
    expect(onDown).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(HUB_RETRY_DELAYS_MS[0]);  // fails
    await vi.advanceTimersByTimeAsync(HUB_RETRY_DELAYS_MS[1]);  // connects
    expect(hub.starts).toBe(3);
    expect(onStarted).toHaveBeenLastCalledWith(true);

    // A later drop starts again from the first step, not the second.
    hub.close();
    await vi.advanceTimersByTimeAsync(HUB_RETRY_DELAYS_MS[0]);
    expect(hub.starts).toBe(4);
  });

  it('spreads retries out with jitter', async () => {
    const hub = fakeHub([false, true]);
    keepHubStarted(hub, { onStarted: vi.fn(), random: () => 0, foreground: fakeForeground().source });
    await settle();
    await vi.advanceTimersByTimeAsync(HUB_RETRY_DELAYS_MS[0] / 2);
    expect(hub.starts).toBe(2);
  });

  it('does not try while in the background; a due retry runs when the screen is back', async () => {
    const hub = fakeHub([false, true]);
    const fg = fakeForeground(true);
    keepHubStarted(hub, { onStarted: vi.fn(), random: fullDelay, foreground: fg.source });
    await settle();

    fg.set(false);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(hub.starts).toBe(1);

    fg.set(true);
    await settle();
    expect(hub.starts).toBe(2);
  });

  it('coming to the front does not cut a backoff short', async () => {
    const hub = fakeHub([false, true]);
    const fg = fakeForeground(true);
    keepHubStarted(hub, { onStarted: vi.fn(), random: fullDelay, foreground: fg.source });
    await settle();
    fg.set(false);
    fg.set(true);
    await settle();
    expect(hub.starts).toBe(1);
    await vi.advanceTimersByTimeAsync(HUB_RETRY_DELAYS_MS[0]);
    expect(hub.starts).toBe(2);
  });

  it('a screen opened in the background starts its hub when brought to the front', async () => {
    const hub = fakeHub([true]);
    const fg = fakeForeground(false);
    keepHubStarted(hub, { onStarted: vi.fn(), foreground: fg.source });
    await settle();
    expect(hub.starts).toBe(0);
    fg.set(true);
    await settle();
    expect(hub.starts).toBe(1);
  });

  it('stop() ends retrying, ignores the stop-induced close, and stops the hub', async () => {
    const hub = fakeHub([false]);
    const fg = fakeForeground(true);
    const onDown = vi.fn();
    const keeper = keepHubStarted(hub, { onStarted: vi.fn(), onDown, foreground: fg.source });
    await settle();
    expect(onDown).toHaveBeenCalledTimes(1);

    await keeper.stop();
    hub.close();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(hub.starts).toBe(1);
    expect(hub.stops).toBe(1);
    expect(onDown).toHaveBeenCalledTimes(1);
    expect(fg.listeners.size).toBe(0);
  });

  it('stop() waits for a start in flight before stopping the hub', async () => {
    let finish!: () => void;
    const hub = fakeHub([]);
    hub.start.mockImplementationOnce(() => { hub.starts++; return new Promise<void>(r => { finish = r; }); });
    const onStarted = vi.fn();
    const keeper = keepHubStarted(hub, { onStarted, foreground: fakeForeground().source });
    const stopped = keeper.stop();
    await settle();
    expect(hub.stops).toBe(0);
    finish();
    await stopped;
    expect(hub.stops).toBe(1);
    expect(onStarted).not.toHaveBeenCalled();
  });
});
