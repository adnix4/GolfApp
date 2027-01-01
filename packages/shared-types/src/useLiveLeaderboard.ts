'use client';

/**
 * useLiveLeaderboard — SignalR-with-polling-fallback hook for the GFP
 * TournamentHub leaderboard stream.
 *
 * Replaces the ~250 lines of nearly-identical SignalR + polling code that
 * lived in both apps/mobile/app/(scoring)/leaderboard.tsx and
 * apps/web/.../scores/ScoresPoller.tsx.
 *
 * Behavior:
 * - On mount, opens a hub at `${baseUrl}/hubs/tournament` and JoinEvent(eventCode).
 * - Listens for 'LeaderboardRefreshed' { standings, individuals } and 'HoleInOneAlert'.
 *   `individuals` is the per-golfer board, sent only for Stroke Play (U8).
 * - Counts as connected only while it is in the event's group (keepHubStarted).
 * - Runs an HTTP poll fallback (default 15s) whenever the hub is disconnected.
 *   The initial HTTP fetch runs unconditionally so first paint isn't blocked
 *   on SignalR negotiation.
 * - `disabled` short-circuits both transports (used for offline-mode events).
 *   An explicit refresh() still runs — see its comment.
 *
 * Consumers own the rendering. The hook only manages transport + state.
 *
 * The `'use client'` directive at the top of this file is required for
 * Next.js: the @gfp/shared-types barrel re-exports this module, and without
 * the directive the bundler would refuse to import the barrel from any
 * server component (e.g. apps/web/.../page.tsx → EventSidebar → formatCents).
 * The directive is a no-op in non-Next.js consumers (RN/Expo).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import * as signalR from '@microsoft/signalr';
import { AUCTION_HUB_EVENTS, silenceUnhandledHubEvents } from './tournamentHubEvents';
import { keepHubStarted } from './hubRetry';

export interface HoleInOneAlert {
  teamName:   string;
  playerName: string;
  holeNumber: number;
}

/**
 * What a fetcher may return: the team standings alone, or the standings plus
 * the per-golfer board (Stroke Play, U8) from the same response.
 */
export type LeaderboardFetchResult<TStanding, TIndividual> =
  | TStanding[]
  | { standings: TStanding[]; individuals?: TIndividual[] | null };

export interface UseLiveLeaderboardOptions<TStanding, TIndividual = never> {
  /** Base URL of the API, no trailing slash. */
  baseUrl: string;
  /** Event code to join. When undefined, the hook stays idle. */
  eventCode: string | undefined;
  /** Disable both transports (e.g. offline-mode events on mobile). */
  disabled?: boolean;
  /** Initial standings — pass SSR-loaded data so first paint is hydrated. */
  initialStandings?: TStanding[] | null;
  /** Polling interval in ms when SignalR is disconnected. Default 15_000. */
  pollIntervalMs?: number;
  /**
   * Fetch fresh standings over HTTP. Return null when the call fails so the
   * hook can flag an error state without forcing the caller to throw.
   */
  fetchStandings: (eventCode: string) => Promise<LeaderboardFetchResult<TStanding, TIndividual> | null>;
  /**
   * Called when the hub emits 'SponsorsChanged' with the event's new
   * SponsorsVersion. Lets a consumer refetch the sponsor list only when it
   * actually changed, reusing this hook's existing SignalR connection instead
   * of opening a second socket. No-op when omitted.
   */
  onSponsorsChanged?: (version: number) => void;
  /**
   * Called when the hub emits any auction-mutating broadcast (a bid, a pledge,
   * an item closing or extending, the live lot advancing). Same reasoning as
   * onSponsorsChanged: the scoreboard is the busiest public page there is, and
   * opening a second socket per viewer just to keep an auction ticker current
   * would double the connection count for a decorative strip.
   *
   * Deliberately carries no payload — bid broadcasts only ever contained
   * partial data, and under proxy bidding the submitted amount is private. This
   * is an invalidation signal; refetch the public snapshot. Fires once per
   * broadcast, so debounce if a burst matters to you.
   */
  onAuctionChanged?: () => void;
  /**
   * Called when the hub emits 'EventStatusChanged' with the event's new
   * lifecycle status, as the server spells it ("Scoring", "Completed").
   * A board left running through the end of the round needs this to stop
   * claiming it is live and to bring up the winners (AW1) without a reload.
   */
  onEventStatusChanged?: (status: string) => void;
}

export interface UseLiveLeaderboardResult<TStanding, TIndividual = never> {
  /** Latest standings, or null before first successful load. */
  standings: TStanding[] | null;
  /**
   * Latest per-golfer standings — Stroke Play only (U8). Null for team formats
   * and before the first load.
   */
  individuals: TIndividual[] | null;
  /** True until the first standings update lands (HTTP or SignalR). */
  loading: boolean;
  /** True while the hub is connected and in the event's group, so pushes arrive. */
  connected: boolean;
  /** True when the last HTTP poll failed and we have no live socket. */
  error: boolean;
  /** Timestamp of the most recent successful update. */
  lastUpdated: Date | null;
  /** Active hole-in-one announcement, if any. */
  hioAlert: HoleInOneAlert | null;
  /** Manually clear the current HIO alert (e.g. user tapped the dismiss button). */
  dismissHioAlert: () => void;
  /** Force an immediate HTTP fetch. */
  refresh: () => void;
}

const DEFAULT_POLL_MS = 15_000;
/**
 * One more read this long after the hub (re)connects. A score posted while the
 * page was still joining was pushed before it was in the event group, and the
 * API caches the public board for 2 s (LeaderboardCache), so the read on
 * connect can return the board from before it. Once connected the poll stops,
 * so without this the page stays a score behind until the next one lands.
 * Skipped if a push arrived meanwhile: that is the whole board, and this read
 * could be the cached one from before it.
 */
const CATCH_UP_MS = 2_500;

export function useLiveLeaderboard<TStanding, TIndividual = never>(
  opts: UseLiveLeaderboardOptions<TStanding, TIndividual>,
): UseLiveLeaderboardResult<TStanding, TIndividual> {
  const {
    baseUrl, eventCode, disabled = false,
    initialStandings = null,
    pollIntervalMs = DEFAULT_POLL_MS,
    fetchStandings,
    onSponsorsChanged,
    onAuctionChanged,
    onEventStatusChanged,
  } = opts;

  const [standings, setStandings]     = useState<TStanding[] | null>(initialStandings);
  const [individuals, setIndividuals] = useState<TIndividual[] | null>(null);
  const [loading, setLoading]         = useState(initialStandings === null);
  const [connected, setConnected]     = useState(false);
  const [error, setError]             = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(
    initialStandings !== null ? new Date() : null,
  );
  const [hioAlert, setHioAlert]       = useState<HoleInOneAlert | null>(null);

  // Keep the fetcher in a ref so the SignalR effect doesn't re-run when the
  // caller passes a new closure on every render.
  const fetchRef = useRef(fetchStandings);
  useEffect(() => { fetchRef.current = fetchStandings; }, [fetchStandings]);

  // Keep the sponsors-changed callback in a ref too, so passing a fresh closure
  // each render doesn't tear down and rebuild the SignalR connection below.
  const sponsorsChangedRef = useRef(onSponsorsChanged);
  useEffect(() => { sponsorsChangedRef.current = onSponsorsChanged; }, [onSponsorsChanged]);

  const auctionChangedRef = useRef(onAuctionChanged);
  useEffect(() => { auctionChangedRef.current = onAuctionChanged; }, [onAuctionChanged]);

  const statusChangedRef = useRef(onEventStatusChanged);
  useEffect(() => { statusChangedRef.current = onEventStatusChanged; }, [onEventStatusChanged]);

  /**
   * One-shot fetch on an explicit user action (pull to refresh).
   *
   * Deliberately NOT gated on `disabled`. That flag exists to stop background
   * work at a low-connectivity venue — a socket held open and a poll every
   * 30s — not to veto a bounded request the golfer asked for. Vetoing it made
   * an offline-mode event look broken: pulling did nothing, and the screen
   * claimed there were no scores when there were 77.
   */
  // Both fetch paths land here: a bare array is the team standings, an
  // object also carries the per-golfer board.
  // Updates are numbered when they are asked for (a push: when it arrives), and
  // one older than what is on screen is dropped. On a slow connection a read can
  // finish after a push that is newer than it, and would put the board back.
  const askedRef   = useRef(0);
  const appliedRef = useRef(0);
  const applyFetched = useCallback((fresh: LeaderboardFetchResult<TStanding, TIndividual> | null, seq: number) => {
    if (seq < appliedRef.current) return;
    setLoading(false);
    if (!fresh) { setError(true); return; }
    appliedRef.current = seq;
    setLastUpdated(new Date());
    setError(false);
    if (Array.isArray(fresh)) {
      setStandings(fresh);
    } else {
      setStandings(fresh.standings);
      setIndividuals(fresh.individuals ?? null);
    }
  }, []);

  const refresh = useCallback(() => {
    if (!eventCode) return;
    const seq = ++askedRef.current;
    fetchRef.current(eventCode).catch(() => null).then(fresh => applyFetched(fresh, seq));
  }, [eventCode, applyFetched]);

  const dismissHioAlert = useCallback(() => setHioAlert(null), []);

  /** A push has arrived since the hub last went live. */
  const pushedRef = useRef(false);

  // ── SignalR primary transport ───────────────────────────────────────────────
  useEffect(() => {
    if (!eventCode || disabled) return;

    // False once this effect is cleaned up. A stopped hub still fires onclose
    // (and can finish starting) after its replacement is up — React StrictMode
    // mounts twice in dev — and must not mark the live one disconnected.
    let active = true;
    const setLive = (v: boolean) => { if (active) setConnected(v); };

    const hub = new signalR.HubConnectionBuilder()
      .withUrl(`${baseUrl}/hubs/tournament`)
      .withAutomaticReconnect()
      .configureLogging(signalR.LogLevel.Warning)
      .build();

    hub.on('LeaderboardRefreshed', (payload: { standings?: TStanding[]; individuals?: TIndividual[] | null }) => {
      if (!payload?.standings) return;
      appliedRef.current = ++askedRef.current;
      pushedRef.current = true;
      setStandings(payload.standings);
      setIndividuals(payload.individuals ?? null);
      setLastUpdated(new Date());
      setError(false);
      setLoading(false);
    });

    hub.on('HoleInOneAlert', (alert: HoleInOneAlert) => setHioAlert(alert));

    hub.on('SponsorsChanged', (payload: { version?: number }) => {
      sponsorsChangedRef.current?.(payload?.version ?? 0);
    });

    hub.on('EventStatusChanged', (payload: { status?: string }) => {
      if (payload?.status) statusChangedRef.current?.(payload.status);
    });

    // Every auction broadcast collapses to the same "something moved" signal.
    // Registered unconditionally: reading the ref here to decide would freeze
    // the decision at mount, and these handlers are a no-op when no consumer
    // asked for them — the same thing silenceUnhandledHubEvents would install.
    for (const evt of AUCTION_HUB_EVENTS) {
      hub.on(evt, () => { auctionChangedRef.current?.(); });
    }

    // The server also broadcasts ScoreUpdated (per hole) and the check-in events
    // to this same group; this screen only consumes the coalesced
    // LeaderboardRefreshed, so no-op the rest to avoid SignalR "no client method
    // found" warnings on every score.
    silenceUnhandledHubEvents(hub, [
      'LeaderboardRefreshed', 'HoleInOneAlert', 'SponsorsChanged', 'EventStatusChanged',
      ...AUCTION_HUB_EVENTS,
    ]);

    // A failed first start, a refused join, or a drop the automatic reconnect
    // gave up on is retried with backoff (keepHubStarted); the HTTP poll covers
    // the gap. Going live flips `connected`, which triggers the reads below.
    const keeper = keepHubStarted(hub, {
      join:   () => hub.invoke('JoinEvent', eventCode),
      onLive: () => { pushedRef.current = false; setLive(true); },
      onDown: () => setLive(false),
    });

    return () => {
      active = false;
      // keeper.stop() waits for a start in flight to settle first: React
      // StrictMode (dev) mounts -> unmounts -> remounts, and stopping a
      // connection that is still negotiating makes SignalR log "The connection
      // was stopped during negotiation" at error level — indistinguishable in
      // the console from a real negotiation failure.
      void keeper.stop();
    };
  }, [baseUrl, eventCode, disabled]);

  // ── HTTP fallback ──────────────────────────────────────────────────────────
  // Initial fetch fires unconditionally so first paint isn't blocked on the
  // SignalR negotiation handshake. The recurring poll only runs while the
  // hub is disconnected. Each (re)connect reads again now and after
  // CATCH_UP_MS, for the score that landed while the hub was joining.
  useEffect(() => {
    if (!eventCode || disabled) {
      setLoading(false);
      return;
    }

    let cancelled = false;

    async function tick() {
      const seq = ++askedRef.current;
      const fresh = await fetchRef.current(eventCode!).catch(() => null);
      if (!cancelled) applyFetched(fresh, seq);
    }

    tick();
    const id = setInterval(() => { if (!connected) tick(); }, pollIntervalMs);
    const catchUp = connected ? setTimeout(() => { if (!pushedRef.current) tick(); }, CATCH_UP_MS) : undefined;
    return () => {
      cancelled = true;
      clearInterval(id);
      if (catchUp) clearTimeout(catchUp);
    };
  }, [eventCode, disabled, connected, pollIntervalMs, applyFetched]);

  return {
    standings,
    individuals,
    loading,
    connected,
    error,
    lastUpdated,
    hioAlert,
    dismissHioAlert,
    refresh,
  };
}
