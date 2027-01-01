/**
 * Keeps a SignalR hub connection started, and in its event's group, for as long
 * as a screen wants it.
 *
 * `withAutomaticReconnect()` only covers a connection that was up and dropped,
 * and gives up about 42 s after the drop (retries at 0, 2, 10, 30 s). A first
 * start() that fails (API restarting, no signal at the venue, a proxy hiccup)
 * is never retried at all. Before this, either case left the screen polling for
 * as long as it stayed open, and the phone's event hub off for the rest of the
 * round.
 *
 * This retries both, on a schedule meant to cost the API and the phone little:
 * - Backoff with jitter: 2 s, 5 s, 15 s, 30 s, 60 s, then every 2 min, each
 *   delay drawn from its upper half, so a field of phones coming back after an
 *   API restart arrives spread out instead of in one burst. Reset after a
 *   successful start.
 * - One timer at a time, and no attempt while the page or app is in the
 *   background. A retry that falls due there waits and runs as soon as the
 *   screen is in front again; coming to the front never shortens a backoff
 *   that has not run out.
 * - The screens keep their HTTP poll while the hub is down, so retrying slowly
 *   costs freshness of seconds, not minutes.
 *
 * The screen is told it is live only once it has JOINED the event's group. A
 * connection that is up but outside the group hears nothing, and the server can
 * refuse the join (it writes to the Redis backplane). Screens used to go live
 * on connect and ignore a failed join: the board said "Live", no push ever
 * came, and the poll that would have covered it was off. A refused join now
 * closes the connection and goes back through the same backoff.
 */

/** The parts of a HubConnection used here (a structural type, so tests can fake it). */
export interface RetryableHub {
  /** SignalR's HubConnectionState, whose values are these words. */
  readonly state: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  onclose(callback: (error?: Error) => void): void;
  onreconnecting(callback: (error?: Error) => void): void;
  onreconnected(callback: (connectionId?: string) => void): void;
}

/** Whether the screen is in front, and a way to hear when that changes. */
export interface ForegroundSource {
  isForeground(): boolean;
  /** Calls back with the new state on each change; returns an unsubscribe. */
  subscribe(callback: (foreground: boolean) => void): () => void;
}

/** Delays before each retry; the last repeats. */
export const HUB_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 60_000, 120_000];

/** A delay drawn from the upper half of `base`: [base / 2, base). */
export function jitteredDelay(base: number, random: () => number = Math.random): number {
  return Math.round(base / 2 + random() * (base / 2));
}

/**
 * The slice of `document` used here, read off globalThis: packages built
 * without the DOM lib (packages/ui) type-check this file too.
 */
interface VisibilityDocument {
  visibilityState?: string;
  addEventListener?(type: 'visibilitychange', listener: () => void): void;
  removeEventListener?(type: 'visibilitychange', listener: () => void): void;
}
const visibilityDocument = (): VisibilityDocument | undefined =>
  (globalThis as { document?: VisibilityDocument }).document;

/** Browser visibility; on React Native (no document) always in front. */
const documentForeground: ForegroundSource = {
  isForeground: () => visibilityDocument()?.visibilityState !== 'hidden',
  subscribe: callback => {
    const doc = visibilityDocument();
    if (!doc?.addEventListener || !doc.removeEventListener) return () => {};
    const onChange = () => callback(doc.visibilityState !== 'hidden');
    doc.addEventListener('visibilitychange', onChange);
    return () => doc.removeEventListener?.('visibilitychange', onChange);
  },
};

let defaultForeground: ForegroundSource = documentForeground;

/**
 * Replaces the default foreground source for every hub. The native mobile app
 * calls this once with an AppState-based source (React Native has no document).
 */
export function setHubForegroundSource(source: ForegroundSource): void {
  defaultForeground = source;
}

export interface KeepHubStartedOptions {
  /** Joins the event's group. Run after every start and every reconnect. */
  join: () => Promise<unknown>;
  /**
   * Connected and joined: pushes arrive from here on. Anything pushed before
   * this was missed, so read the current state now.
   */
  onLive: () => void;
  /** Not live (any more): a start failed, or the connection dropped or closed. */
  onDown?: () => void;
  delaysMs?: readonly number[];
  random?: () => number;
  foreground?: ForegroundSource;
}

export interface HubKeeper {
  /** Stops retrying and stops the hub (after any start in flight settles). */
  stop(): Promise<void>;
}

export function keepHubStarted(hub: RetryableHub, options: KeepHubStartedOptions): HubKeeper {
  const delays     = options.delaysMs?.length ? options.delaysMs : HUB_RETRY_DELAYS_MS;
  const random     = options.random ?? Math.random;
  const foreground = options.foreground ?? defaultForeground;

  let active = true;
  let failures = 0;
  let everStarted = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let waitingForFront = false;
  // Settles (never rejects) when the start in flight does; stop() waits on it,
  // because stopping mid-negotiation logs an error-level "stopped during
  // negotiation" that reads like a real failure.
  let inFlight: Promise<void> = Promise.resolve();

  const schedule = () => {
    if (!active || timer || waitingForFront) return;
    const base = delays[Math.min(failures, delays.length - 1)];
    failures++;
    timer = setTimeout(attempt, jitteredDelay(base, random));
  };

  function attempt() {
    timer = null;
    if (!active) return;
    if (!foreground.isForeground()) { waitingForFront = true; return; }
    inFlight = hub.start().then(
      () => {
        if (!active) return;
        everStarted = true;
        return enter();
      },
      () => {
        if (!active) return;
        options.onDown?.();
        schedule();
      },
    );
  }

  // The backoff resets only here, so a server that connects but refuses the
  // join is not retried every couple of seconds.
  async function enter() {
    try {
      await options.join();
    } catch {
      // Dropped mid-join: the automatic reconnect or onclose already has it.
      if (active && hub.state === 'Connected') void hub.stop().catch(() => {});
      return;
    }
    if (!active) return;
    failures = 0;
    options.onLive();
  }

  hub.onreconnecting(() => { if (active) options.onDown?.(); });
  // A reconnect is a new connection to the server: it is in no group yet.
  hub.onreconnected(() => { if (active) inFlight = enter(); });

  // Fires only for a connection that had started: a dropped one whose
  // automatic reconnect gave up, one whose join was refused (enter), or one
  // stopped (ignored once inactive).
  hub.onclose(() => {
    if (!active || !everStarted) return;
    options.onDown?.();
    schedule();
  });

  const unsubscribe = foreground.subscribe(inFront => {
    if (inFront && waitingForFront && active) {
      waitingForFront = false;
      attempt();
    }
  });

  attempt();

  return {
    stop() {
      active = false;
      if (timer) { clearTimeout(timer); timer = null; }
      unsubscribe();
      return inFlight.then(() => hub.stop()).catch(() => {});
    },
  };
}
