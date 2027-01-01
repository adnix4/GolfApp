'use client';

/**
 * useLiveAuction — SignalR-with-polling-fallback hook for the GFP auction
 * stream, mirroring useLiveLeaderboard.
 *
 * Why signal-driven refetch (not payload patching):
 * The TournamentHub auction events carry only *partial* data — e.g. BidPlaced
 * sends the raw submitted amount, not the item's resulting currentHighBidCents
 * after increment/proxy logic, and donation totals arrive on a separate
 * AuctionTotalUpdated. Reconstructing each item's authoritative fields from
 * those partial payloads is fragile. Auction traffic is low-frequency (unlike
 * per-hole scores), so instead we treat every auction event as an invalidation
 * signal and refetch the full snapshot (items + live session) over HTTP. The
 * displayed amounts then always match server truth — the same guarantee the
 * leaderboard hook gets from its full-standings 'LeaderboardRefreshed' payload.
 *
 * Behavior:
 * - On mount, opens a hub at `${baseUrl}/hubs/tournament` and JoinEvent(eventCode).
 * - Listens for the auction-mutating events (bids, pledges, totals, called
 *   amount, item closed/extended, live session start/advance, bidder count) and
 *   schedules a coalesced refetch on any of them.
 * - Counts as connected only while it is in the event's group (keepHubStarted).
 * - Runs an HTTP poll fallback (default 15s) whenever the hub is disconnected.
 *   The initial HTTP fetch runs unconditionally so first paint isn't blocked on
 *   SignalR negotiation.
 * - `disabled` short-circuits both transports (used for offline-mode events).
 *
 * Consumers own the rendering. The hook only manages transport + state.
 *
 * The `'use client'` directive matches useLiveLeaderboard — required so the
 * @gfp/shared-types barrel stays importable from Next.js server components. It
 * is a no-op in RN/Expo consumers.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import * as signalR from '@microsoft/signalr';
import { AUCTION_HUB_EVENTS, silenceUnhandledHubEvents } from './tournamentHubEvents';
import { keepHubStarted } from './hubRetry';

export interface UseLiveAuctionOptions<TData> {
  /** Base URL of the API, no trailing slash. */
  baseUrl: string;
  /** Event code to join the hub group. When undefined, the hook stays idle. */
  eventCode: string | undefined;
  /** Disable both transports (e.g. offline-mode events on mobile). */
  disabled?: boolean;
  /** Initial snapshot — pass SSR/cached data so first paint is hydrated. */
  initialData?: TData | null;
  /** Polling interval in ms when SignalR is disconnected. Default 15_000. */
  pollIntervalMs?: number;
  /**
   * Debounce window in ms for coalescing a burst of hub events (a single bid
   * can emit BidPlaced + AuctionTotalUpdated + AuctionExtended) into one
   * refetch. Default 400.
   */
  refetchDebounceMs?: number;
  /**
   * Fetch the full auction snapshot (items + live session). Return null when
   * the call fails so the hook can flag an error state without forcing the
   * caller to throw.
   */
  fetchAuction: (eventCode: string) => Promise<TData | null>;
}

export interface UseLiveAuctionResult<TData> {
  /** Latest snapshot, or null before first successful load. */
  data: TData | null;
  /** True until the first snapshot lands (HTTP or SignalR-triggered refetch). */
  loading: boolean;
  /** True while the hub is connected and in the event's group, so pushes arrive. */
  connected: boolean;
  /** True when the last HTTP fetch failed and we have no live socket. */
  error: boolean;
  /** Timestamp of the most recent successful update. */
  lastUpdated: Date | null;
  /** Force an immediate HTTP fetch. */
  refresh: () => void;
}

const DEFAULT_POLL_MS = 15_000;
const DEFAULT_DEBOUNCE_MS = 400;

/** Auction hub events that change what the Items/Live tabs display. */
const AUCTION_EVENTS = AUCTION_HUB_EVENTS;

export function useLiveAuction<TData>(
  opts: UseLiveAuctionOptions<TData>,
): UseLiveAuctionResult<TData> {
  const {
    baseUrl, eventCode, disabled = false,
    initialData = null,
    pollIntervalMs = DEFAULT_POLL_MS,
    refetchDebounceMs = DEFAULT_DEBOUNCE_MS,
    fetchAuction,
  } = opts;

  const [data, setData]               = useState<TData | null>(initialData);
  const [loading, setLoading]         = useState(initialData === null);
  const [connected, setConnected]     = useState(false);
  const [error, setError]             = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(
    initialData !== null ? new Date() : null,
  );

  // Keep the fetcher in a ref so the SignalR effect doesn't re-run when the
  // caller passes a new closure on every render.
  const fetchRef = useRef(fetchAuction);
  useEffect(() => { fetchRef.current = fetchAuction; }, [fetchAuction]);

  // Reads are numbered as they are sent, and one older than what is on screen is
  // dropped: two can overlap on a slow connection, and the earlier one finishing
  // last would put back a bid that has been beaten.
  const sentRef    = useRef(0);
  const appliedRef = useRef(0);
  const applyFetch = useCallback(async (code: string, wanted: () => boolean = () => true) => {
    const seq = ++sentRef.current;
    const fresh = await fetchRef.current(code).catch(() => null);
    if (!wanted() || seq < appliedRef.current) return;
    setLoading(false);
    if (fresh === null || fresh === undefined) { setError(true); return; }
    appliedRef.current = seq;
    setData(fresh);
    setLastUpdated(new Date());
    setError(false);
  }, []);

  const refresh = useCallback(() => {
    if (!eventCode || disabled) return;
    void applyFetch(eventCode);
  }, [eventCode, disabled, applyFetch]);

  // ── SignalR primary transport ───────────────────────────────────────────────
  // Hub events carry only partial data, so each one schedules a coalesced
  // refetch of the authoritative snapshot rather than patching state directly.
  useEffect(() => {
    if (!eventCode || disabled) return;

    let debounceId: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefetch = () => {
      if (debounceId) clearTimeout(debounceId);
      debounceId = setTimeout(() => { void applyFetch(eventCode); }, refetchDebounceMs);
    };

    // See useLiveLeaderboard: a stopped hub's late onclose must not mark the
    // live one disconnected.
    let active = true;
    const setLive = (v: boolean) => { if (active) setConnected(v); };

    const hub = new signalR.HubConnectionBuilder()
      .withUrl(`${baseUrl}/hubs/tournament`)
      .withAutomaticReconnect()
      .configureLogging(signalR.LogLevel.Warning)
      .build();

    for (const evt of AUCTION_EVENTS) hub.on(evt, scheduleRefetch);
    // Silence the score/leaderboard/etc. broadcasts this screen doesn't use —
    // the shared hub fans them to every group member (see tournamentHubEvents).
    silenceUnhandledHubEvents(hub, AUCTION_EVENTS);

    // A failed first start, a refused join, or a drop the automatic reconnect
    // gave up on is retried with backoff (keepHubStarted); the HTTP poll covers
    // the gap. Going live flips `connected`, which reads the snapshot again
    // below: after the join, so a bid landing in between cannot be missed.
    const keeper = keepHubStarted(hub, {
      join:   () => hub.invoke('JoinEvent', eventCode),
      onLive: () => setLive(true),
      onDown: () => setLive(false),
    });

    return () => {
      active = false;
      if (debounceId) clearTimeout(debounceId);
      // See useLiveLeaderboard: keeper.stop() waits out a start in flight, so
      // StrictMode's double-mount doesn't log a spurious negotiation error.
      void keeper.stop();
    };
  }, [baseUrl, eventCode, disabled, refetchDebounceMs, applyFetch]);

  // ── HTTP fallback ──────────────────────────────────────────────────────────
  // Initial fetch fires unconditionally so first paint isn't blocked on the
  // SignalR negotiation handshake. The recurring poll only runs while the hub
  // is disconnected.
  useEffect(() => {
    if (!eventCode || disabled) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    const tick = () => { void applyFetch(eventCode, () => !cancelled); };

    tick();
    const id = setInterval(() => { if (!connected) tick(); }, pollIntervalMs);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [eventCode, disabled, connected, pollIntervalMs, applyFetch]);

  return { data, loading, connected, error, lastUpdated, refresh };
}
