/**
 * Test support for the live hooks: a SignalR hub the test drives by hand, and a
 * minimal renderHook (jsdom + react-dom; the repo has no testing-library).
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Behaves like a HubConnection; `calls` records joins for the test to check. */
export class FakeHub {
  state = 'Disconnected';
  starts = 0;
  /** What the next starts / joins do; empty means they succeed. */
  startResults: boolean[] = [];
  joinResults: (boolean | Promise<void>)[] = [];
  joins: string[] = [];
  private handlers = new Map<string, ((p: unknown) => void)[]>();
  private closed: (() => void)[] = [];
  private reconnecting: (() => void)[] = [];
  private reconnected: (() => void)[] = [];

  on(name: string, fn: (p: unknown) => void) {
    this.handlers.set(name, [...(this.handlers.get(name) ?? []), fn]);
  }
  onclose(fn: () => void) { this.closed.push(fn); }
  onreconnecting(fn: () => void) { this.reconnecting.push(fn); }
  onreconnected(fn: () => void) { this.reconnected.push(fn); }

  async start() {
    this.starts++;
    if (!(this.startResults.shift() ?? true)) throw new Error('negotiation failed');
    this.state = 'Connected';
  }
  async stop() {
    if (this.state === 'Disconnected') return;
    this.close();
  }
  async invoke(method: string, code: string) {
    this.joins.push(`${method} ${code}`);
    const result = this.joinResults.shift() ?? true;
    if (result === false) throw new Error('HubException: join refused');
    if (result !== true) await result;
  }

  // ── driven by the test ──
  push(name: string, payload?: unknown) { for (const fn of this.handlers.get(name) ?? []) fn(payload); }
  /** The socket dropped and SignalR is trying to get it back. */
  drop() { this.state = 'Reconnecting'; for (const fn of this.reconnecting) fn(); }
  reconnect() { this.state = 'Connected'; for (const fn of this.reconnected) fn(); }
  /** Closed for good: the automatic reconnect gave up, or stop() was called. */
  close() { this.state = 'Disconnected'; for (const fn of this.closed) fn(); }
}

/** Hubs built through the mocked client, in order. `configure` runs on each. */
export const hubs: FakeHub[] = [];
let configure: (hub: FakeHub) => void = () => {};
export function resetHubs(fn: (hub: FakeHub) => void = () => {}) { hubs.length = 0; configure = fn; }

/** For vi.mock('@microsoft/signalr'). */
export const fakeSignalR = {
  LogLevel: { Warning: 3 },
  HubConnectionBuilder: class {
    withUrl() { return this; }
    withAutomaticReconnect() { return this; }
    configureLogging() { return this; }
    build() { const hub = new FakeHub(); configure(hub); hubs.push(hub); return hub; }
  },
};

/** Runs the hook in a real React root. `result.current` is its latest value. */
export async function renderHook<T>(hook: () => T) {
  const result = { current: undefined as T };
  const root = createRoot(document.createElement('div'));
  function Host() { result.current = hook(); return null; }
  await act(async () => { root.render(createElement(Host)); });
  return { result, unmount: () => act(async () => { root.unmount(); }) };
}

/** Does something, lets the promises settle, and moves the fake clock on. */
export const step = (fn: () => void = () => {}, ms = 0) =>
  act(async () => { fn(); await vi.advanceTimersByTimeAsync(ms); });

/** A promise the test settles itself: a read still on its way. */
export function pending<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
