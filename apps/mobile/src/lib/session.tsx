import React, {
  createContext, useCallback, useContext, useRef,
  useEffect, useMemo, useState, type ReactNode,
} from 'react';
import type { JoinEventResponse, PendingScore, BatchSyncResponse, SponsorCacheDto } from './api';
import { batchSync, fetchTeamScores, fetchEventStatus, fetchPublicSponsors, joinEvent, EventNotFoundError } from './api';
import { useRouter } from 'expo-router';
import { loadSession, saveSession, clearSession, loadPendingScores, loadUnsyncedScores, saveScore, markScoresSynced, completeStoredHole, reopenHole as reopenStoredHole, loadCompletedHoleNumbers, loadSyncedHoleNumbers, clearPendingScores, mergeServerScores, getDeviceId } from './store';
import { attemptSync } from './backgroundSync';
import { useNetworkTier, POLL_INTERVAL_MS, type NetworkTier } from './useNetworkTier';
import { isForeground, onForeground } from './foregroundPoll';
import { useEventHub, statusFetchDue, type EventStatusPush } from './eventHub';
import { clearQueuedBids, flushBidQueue, loadQueuedBids } from './bidQueue';
import { describeFlushResults } from './bidMessages';
import { notify } from './notify';

const SCORES_PULL_FRESH_MS = 10_000;
const TOKEN_RECOVERY_MS    = 5_000;

/**
 * A session whose token the phone can no longer read (Android drops it if the
 * Keystore key is lost). This phone is already verified, so joining again returns
 * the same token without an email code; otherwise scores could never sync, and
 * leaving the event to rejoin would delete the unsent ones.
 */
async function recoverToken(saved: JoinEventResponse, deviceId: string): Promise<JoinEventResponse> {
  try {
    const fresh = await Promise.race([
      joinEvent(saved.event.eventCode, saved.player.email, deviceId),
      new Promise<null>(r => setTimeout(() => r(null), TOKEN_RECOVERY_MS)),
    ]);
    if (!fresh?.sessionToken) return saved;
    const recovered = { ...saved, sessionToken: fresh.sessionToken };
    await saveSession(recovered);
    return recovered;
  } catch {
    return saved;
  }
}

interface SessionContextValue {
  session:            JoinEventResponse | null;
  deviceId:           string;
  loading:            boolean;
  pendingScores:      PendingScore[];
  completedHoles:     Set<number>;
  /** Holes the server has confirmed. Subset of completedHoles. */
  syncedHoles:        Set<number>;
  syncStatus:         'idle' | 'syncing' | 'error' | 'synced';
  networkTier:        NetworkTier;
  setSession:         (data: JoinEventResponse) => Promise<void>;
  clearSession:       () => Promise<void>;
  upsertScore:        (score: PendingScore) => Promise<void>;
  /** False when the hole couldn't be saved (the golfer has been told). */
  completeHole:       (holeNumber: number) => Promise<boolean>;
  /** Unlock a submitted hole for editing; Hole Complete resubmits it. */
  reopenHole:         (holeNumber: number) => Promise<void>;
  syncScores:         () => Promise<BatchSyncResponse | null>;
  refreshFromServer:  () => Promise<void>;
  /** The desk scanned the scorecard QR: reload the card from the server (see the definition). */
  confirmQrHandover:  () => Promise<void>;
  updateEventStatus:  (status?: string, themeJson?: string | null) => void;
  /** The format's options from the status poll (U8); no-op when unchanged. */
  updateEventRules:   (maxHoleScore?: string, bestBallRule?: string) => void;
  updateSponsors:     (sponsors: SponsorCacheDto[]) => Promise<void>;
  /**
   * Goes up each time the poll applies a SponsorsVersion change (never on the
   * first observation). The version also moves when a hole challenge is added,
   * edited or removed, so screens holding challenges refetch on this.
   */
  sponsorsRevision:   number;
  updatePlayer:      (patch: { isCheckedIn: boolean; hasPaymentMethod: boolean }) => Promise<void>;
  /** The event hub is connected: status, theme and check-in arrive as pushes (PF1). */
  liveConnected:      boolean;
  /** Subscribe to pushed status/theme changes; returns the unsubscribe. */
  onEventStatus:      (fn: (push: EventStatusPush) => void) => () => void;
  /** Why the saved event was dropped (it no longer exists); shown once on Join. */
  endedNotice:        string | null;
  dismissEndedNotice: () => void;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [session,         setSessionState]    = useState<JoinEventResponse | null>(null);
  const [deviceId,        setDeviceId]        = useState('');
  const [loading,         setLoading]         = useState(true);
  const [pendingScores,   setPendingScores]   = useState<PendingScore[]>([]);
  const [completedHoles,  setCompletedHoles]  = useState<Set<number>>(new Set());
  const [syncedHoles,     setSyncedHoles]     = useState<Set<number>>(new Set());
  const [syncStatus,      setSyncStatus]      = useState<'idle' | 'syncing' | 'error' | 'synced'>('idle');
  const [endedNotice,     setEndedNotice]     = useState<string | null>(null);
  const [sponsorsRevision, setSponsorsRevision] = useState(0);
  const networkTier = useNetworkTier();

  // Last SponsorsVersion the foreground poll has seen. Seeded (no refetch) on
  // the first poll after a session loads; a later change triggers one sponsor
  // refetch. null means "not yet observed this session".
  const lastSponsorsVersion = useRef<number | null>(null);
  // When the team scorecard was last pulled from the server (poll or focus), so
  // a scorecard focus right after a poll doesn't fetch the same card again.
  const lastScoresPullMs = useRef(0);
  // The golfer has been told scores aren't saving; cleared by the next good save.
  const saveWarned = useRef(false);
  // PF1: while the event hub is connected the status poll only fetches every
  // HUB_FALLBACK_POLL_MS (eventHub.ts); pushes cover the rest. The poll sets
  // refreshStatus so a push nudge or a (re)connect can run it at once.
  const hubConnectedRef   = useRef(false);
  const lastStatusFetchMs = useRef(0);
  const refreshStatus     = useRef<(() => Promise<void>) | null>(null);
  const statusListeners   = useRef(new Set<(push: EventStatusPush) => void>());

  // The saved event no longer exists on the server. Forget the session but keep
  // any unsynced scores: they're filed by event/team, so if the 404 came from a
  // misconfigured server rather than a deleted event, rejoining brings them back.
  const forgetMissingEvent = useCallback(async () => {
    lastSponsorsVersion.current = null;
    // One session at a time, so whatever is queued belongs to the vanished event.
    await clearQueuedBids().catch(() => {});
    try { await clearSession(); } catch { /* still reset in-memory state */ }
    setSessionState(null);
    setPendingScores([]);
    setCompletedHoles(new Set());
    setSyncedHoles(new Set());
    setSyncStatus('idle');
    setEndedNotice('The event saved on this device is no longer available. Join an event to continue.');
    router.replace('/join');
  }, [router]);

  // Swap the cached sponsor list (in-memory + SQLite) after a mid-event change.
  // The scorecard reads session.sponsors directly, so this repaints it; saving
  // keeps the new list across app restarts until the next join overwrites it.
  const updateSponsors = useCallback(async (sponsors: SponsorCacheDto[]) => {
    let toSave: JoinEventResponse | null = null;
    setSessionState(prev => {
      if (!prev) return prev;
      toSave = { ...prev, sponsors };
      return toSave;
    });
    if (toSave) {
      try { await saveSession(toSave); } catch { /* keep in-memory update on DB failure */ }
    }
  }, []);

  // Merge the golfer's own server-side state (check-in / saved card) from the
  // status poll. Both are set AFTER join — an organizer checks the golfer in at
  // the desk, and a card can be added on another device — so the cached join
  // payload goes stale on its own. Guarded on change so an unchanged tick
  // triggers no re-render and no SQLite write; persisted so a restart doesn't
  // briefly re-lock the auction's bid button.
  const updatePlayer = useCallback(async (
    patch: { isCheckedIn: boolean; hasPaymentMethod: boolean },
  ) => {
    let toSave: JoinEventResponse | null = null;
    setSessionState(prev => {
      if (!prev) return prev;
      if (prev.player.isCheckedIn      === patch.isCheckedIn &&
          prev.player.hasPaymentMethod === patch.hasPaymentMethod) return prev;
      toSave = { ...prev, player: { ...prev.player, ...patch } };
      return toSave;
    });
    if (toSave) {
      try { await saveSession(toSave); } catch { /* keep in-memory update on DB failure */ }
    }
  }, []);

  // Merge a polled status and/or theme into the session. Each arg is guarded on
  // change so an unchanged poll tick returns the same object and triggers no
  // re-render. `undefined` for either means "not provided" (leave as-is); an
  // explicit null theme is a real value (branding cleared → org default).
  //
  // Status used to be withheld mid-round, because Completed once swapped the
  // whole scoring area for an "Event Ended" wall. Completed now keeps the tabs
  // and turns the card read-only (shouldShowTabs), and holding the status back
  // left golfers editing a card the server had stopped accepting: their
  // changes queued, failed to sync, and never reached the organizer.
  const updateEventStatus = useCallback((status?: string, themeJson?: string | null) => {
    setSessionState(prev => {
      if (!prev) return null;
      const statusChanged = status !== undefined && status !== prev.event.status;
      const themeChanged  = themeJson !== undefined && themeJson !== prev.event.themeJson;
      if (!statusChanged && !themeChanged) return prev;
      return {
        ...prev,
        event: {
          ...prev.event,
          status:    statusChanged ? status    : prev.event.status,
          themeJson: themeChanged  ? themeJson! : prev.event.themeJson,
        },
      };
    });
  }, []);

  const updateEventRules = useCallback((maxHoleScore?: string, bestBallRule?: string) => {
    setSessionState(prev => {
      if (!prev) return null;
      const capChanged   = maxHoleScore !== undefined && maxHoleScore !== prev.event.maxHoleScore;
      const ballsChanged = bestBallRule !== undefined && bestBallRule !== prev.event.bestBallRule;
      if (!capChanged && !ballsChanged) return prev;
      return {
        ...prev,
        event: {
          ...prev.event,
          maxHoleScore: capChanged   ? maxHoleScore : prev.event.maxHoleScore,
          bestBallRule: ballsChanged ? bestBallRule : prev.event.bestBallRule,
        },
      };
    });
  }, []);

  useEffect(() => {
    async function init() {
      try {
        const [id, stored] = await Promise.all([getDeviceId(), loadSession()]);
        const saved = stored && !stored.sessionToken ? await recoverToken(stored, id) : stored;
        // Bids queued offline before the app closed — the auction banner reads these.
        await loadQueuedBids().catch(() => {});
        setDeviceId(id);
        if (saved) {
          setSessionState(saved);
          if (saved.team) {
            const [scores, completedNums, syncedNums] = await Promise.all([
              loadPendingScores(saved.event.id, saved.team.id),
              loadCompletedHoleNumbers(saved.event.id, saved.team.id),
              loadSyncedHoleNumbers(saved.event.id, saved.team.id),
            ]);
            setPendingScores(scores);
            setCompletedHoles(new Set(completedNums));
            setSyncedHoles(new Set(syncedNums));
          }
        }
      } catch {
        // Storage unavailable — start fresh with no session
      } finally {
        setLoading(false);
      }
    }
    init();
  }, []);

  // Adaptive foreground polling — interval shrinks/stops based on network tier.
  // Piggybacks on the same backoff/mutex as the OS background task.
  //
  // SPLIT DELIBERATELY (D15). The score half dereferences session.team, so the
  // whole effect used to bail out for any team-less golfer — but the status half
  // below is the ONLY thing that refreshes check-in, theme and sponsors. A guest
  // or unassigned free agent checked in at the desk therefore kept a stale
  // session forever: the auction button stayed locked behind "add a card" and
  // the D8 cardless waiver never reached the device. Rejoining was the only
  // workaround. Keep these two effects separate.
  useEffect(() => {
    if (!session || !session.team || networkTier === 'offline') return;
    let cancelled = false;
    const poll = async (networkChanged = false) => {
      const synced = await attemptSync({ networkChanged });
      // Pull authoritative server scores so admin corrections / resolved
      // conflicts flow back into the local scorecard (preserving unsynced edits).
      const sc     = await fetchTeamScores(session.event.eventCode, session.team!.id);
      if (sc) lastScoresPullMs.current = Date.now();
      const merged = sc ? await mergeServerScores(session.event.id, session.team!.id, sc.holes) : false;
      if (cancelled) return;
      if (synced || merged) {
        const [updated, completedNums, syncedNums] = await Promise.all([
          loadPendingScores(session.event.id, session.team!.id),
          loadCompletedHoleNumbers(session.event.id, session.team!.id),
          loadSyncedHoleNumbers(session.event.id, session.team!.id),
        ]);
        setPendingScores(updated);
        setCompletedHoles(new Set(completedNums));
        setSyncedHoles(new Set(syncedNums));
        setSyncStatus('synced');
      }
    };
    void poll(true);   // this effect reruns when the network comes back or changes
    const id = setInterval(() => { void poll(); }, POLL_INTERVAL_MS[networkTier]);
    return () => { cancelled = true; clearInterval(id); };
  // deps are intentionally limited: poll/POLL_INTERVAL_MS are stable and excluding them avoids restarting the interval on every render
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the closure reads only event.id and team.id, both already deps
  }, [session?.event.id, session?.team?.id, networkTier]);

  // Status / check-in / branding poll — runs for EVERY session, team or not.
  useEffect(() => {
    if (!session || networkTier === 'offline') return;
    let cancelled = false;
    // `force`: first run, back to the foreground, a push nudge or a hub
    // (re)connect. A plain tick fetches only when statusFetchDue says so.
    const poll = async (force = false) => {
      // Status + branding + sponsor refresh — one cheap public-event read per
      // tick. Theme is applied every phase so an admin colour change repaints
      // without a rejoin. Status is applied every phase too: when the round
      // closes (Completed) the server stops taking scores, so the card has to
      // go read-only rather than keep accepting edits that can never sync.
      // Sponsors refetch only when the version bumps; seeds silently on the
      // first observation.
      // Bids confirmed while offline go out first, on reconnect and then every
      // tick until the queue is empty (lib/bidQueue.ts). Never throws.
      void sendQueuedBids();
      // The bid flush above runs regardless (an item may close while the phone
      // is pocketed); the status/branding read is for a screen nobody is
      // looking at, so it waits for the app to come back (onForeground below).
      if (!isForeground()) return;
      if (!force && !statusFetchDue(hubConnectedRef.current, lastStatusFetchMs.current, Date.now())) return;
      lastStatusFetchMs.current = Date.now();
      try {
        const { status, themeJson, sponsorsVersion, player, maxHoleScore, bestBallRule } = await fetchEventStatus(
          session.event.eventCode,
          { playerId: session.player.id, sessionToken: session.sessionToken },
        );
        if (cancelled) return;
        updateEventStatus(status, themeJson);
        // Set after this phone joined? The organizer can still change them
        // until the first score (U8), and the preview should match the server.
        updateEventRules(maxHoleScore, bestBallRule);
        // Check-in happens at the desk after the golfer already joined, so this
        // is the only thing that unlocks cardless auction bidding on-device.
        if (player) await updatePlayer(player);
        if (cancelled) return;
        if (lastSponsorsVersion.current === null) {
          lastSponsorsVersion.current = sponsorsVersion;
        } else if (sponsorsVersion !== lastSponsorsVersion.current) {
          // Session auth lets Draft (test-mode) events serve the list too.
          const fresh = await fetchPublicSponsors(session.event.eventCode, {
            playerId: session.player.id, sessionToken: session.sessionToken,
          });
          if (cancelled) return;
          if (fresh) {
            lastSponsorsVersion.current = sponsorsVersion;
            await updateSponsors(fresh);
            // Hole challenges share the version; the scorecard refetches them.
            if (!cancelled) setSponsorsRevision(r => r + 1);
          }
        }
      } catch (e) {
        // The server has no such event (e.g. an e2e run dropped its database):
        // drop the saved session instead of reopening a ghost every launch.
        // Anything else (offline, 5xx) is transient — retry next tick.
        if (e instanceof EventNotFoundError && !cancelled) await forgetMissingEvent();
      }
    };
    const sendQueuedBids = async () => {
      try {
        const results = await flushBidQueue(session.player.id, session.sessionToken);
        const popup   = describeFlushResults(results);
        if (popup && !cancelled) {
          notify(popup.title, popup.message, undefined, {
            highlights: popup.highlights.map(text => ({ text, kind: 'item' as const })),
            ...(popup.warning && { kind: 'warning' as const }),
          });
        }
      } catch { /* storage hiccup — the bids stay queued for the next tick */ }
    };
    void poll(true);
    // Still ticks at the network-tier rate while the hub is up: the bid-queue
    // flush rides every tick; only the status fetch is gated (statusFetchDue).
    const id = setInterval(() => { void poll(); }, POLL_INTERVAL_MS[networkTier]);
    const stopForeground = onForeground(() => { void poll(true); });
    refreshStatus.current = () => poll(true);
    return () => { cancelled = true; clearInterval(id); stopForeground(); refreshStatus.current = null; };
  // No team in the deps — this half must keep polling for team-less golfers.
  // Safe to omit session and the three mutators: the mutators are
  // useCallback(..., []) and write through setSessionState(prev => ...), so they
  // never read stale state. The closure's own reads — eventCode, player.id — are
  // fixed for an event id, and sessionToken is minted once per player server-side
  // (MobileService.EnsureSessionTokenAsync). If tokens ever start rotating, this
  // poll would keep using a dead one and fail silently in the catch below.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- see the note above — every value this closure reads is fixed for the event id
  }, [session?.event.id, networkTier]);

  const setSession = useCallback(async (data: JoinEventResponse) => {
    lastSponsorsVersion.current = null;   // new event → re-seed on next poll
    lastScoresPullMs.current    = 0;      // new team card → pull on first focus
    setEndedNotice(null);
    try {
      await saveSession(data);
      const scores = data.team
        ? await loadPendingScores(data.event.id, data.team.id)
        : [];
      setSessionState(data);
      setPendingScores(scores);
      setSyncStatus('idle');
    } catch {
      // Persist the session in-memory even if SQLite write fails
      setSessionState(data);
      setPendingScores([]);
      setSyncStatus('idle');
    }
  }, []);

  const dismissEndedNotice = useCallback(() => setEndedNotice(null), []);

  const clear = useCallback(async () => {
    lastSponsorsVersion.current = null;
    try {
      if (session?.team) await clearPendingScores(session.event.id, session.team.id);
      if (session) await clearQueuedBids(session.event.id);
      await clearSession();
    } catch { /* ignore DB errors on clear — we still reset in-memory state */ }
    setSessionState(null);
    setPendingScores([]);
    setCompletedHoles(new Set());
    setSyncedHoles(new Set());
    setSyncStatus('idle');
  }, [session]);

  const upsertScore = useCallback(async (score: PendingScore) => {
    if (!session?.team) return;
    const updated = [
      ...pendingScores.filter(s => s.holeNumber !== score.holeNumber),
      score,
    ].sort((a, b) => a.holeNumber - b.holeNumber);
    setPendingScores(updated);
    setSyncStatus('idle');
    // Re-entering shots un-completes the hole (INSERT OR REPLACE resets completed_at in DB)
    if (completedHoles.has(score.holeNumber)) {
      setCompletedHoles(prev => { const n = new Set(prev); n.delete(score.holeNumber); return n; });
    }
    // The same INSERT OR REPLACE clears synced_at, so the hole owes the server again.
    if (syncedHoles.has(score.holeNumber)) {
      setSyncedHoles(prev => { const n = new Set(prev); n.delete(score.holeNumber); return n; });
    }
    if (await saveScore(session.event.id, session.team.id, score)) {
      saveWarned.current = false;
    } else if (!saveWarned.current) {
      // Once per run of failures: every tap on a stepper saves, and a popup per
      // tap would bury the scorecard.
      saveWarned.current = true;
      notify('Score not saved',
        `Hole ${score.holeNumber} is on the screen but couldn't be saved on this phone. ` +
        'Keep the app open and tap Complete Hole to try again. ' +
        'If it keeps happening, write the score down and tell the event desk.',
        undefined, { kind: 'error' });
    }
  }, [session, pendingScores, completedHoles, syncedHoles]);

  // PF1: the event hub (src/lib/eventHub.ts). Off for offline-mode events and
  // with no network, like the leaderboard's socket.
  const liveConnected = useEventHub(
    session?.event.eventCode,
    session?.player.id,
    !!session && networkTier !== 'offline' && !session.event.offlineMode,
    {
      onStatus: (push) => {
        // Applied like the poll: the round closing reaches the scorecard too.
        updateEventStatus(push.status, push.themeJson);
        statusListeners.current.forEach(fn => fn(push));
      },
      onNudge:     () => { void refreshStatus.current?.(); },
      onConnected: () => { void refreshStatus.current?.(); },
    },
  );
  useEffect(() => { hubConnectedRef.current = liveConnected; }, [liveConnected]);

  const onEventStatus = useCallback((fn: (push: EventStatusPush) => void) => {
    statusListeners.current.add(fn);
    return () => { statusListeners.current.delete(fn); };
  }, []);

  const syncScores = useCallback(async (): Promise<BatchSyncResponse | null> => {
    if (!session?.team) return null;
    setSyncStatus('syncing');
    try {
      const unsynced = await loadUnsyncedScores(session.event.id, session.team.id);
      if (unsynced.length === 0) { setSyncStatus('synced'); return null; }
      const result = await batchSync(
        session.event.id, session.team.id, deviceId, unsynced, session.sessionToken);
      await markScoresSynced(session.event.id, session.team.id, unsynced);
      // A conflict means the server kept its own score for that hole (usually
      // the organizer's) and filed this phone's as a proposal awaiting
      // approval. Pull now so the card shows the server's number and the
      // "waiting for admin approval" notice straight away — until the next
      // poll (up to 30 s) it showed the golfer's number as if accepted.
      if (result.conflicts > 0) {
        const sc = await fetchTeamScores(session.event.eventCode, session.team.id);
        if (sc) {
          lastScoresPullMs.current = Date.now();
          await mergeServerScores(session.event.id, session.team.id, sc.holes);
          setPendingScores(await loadPendingScores(session.event.id, session.team.id));
        }
      }
      // Flip the badge green as soon as the server confirms, rather than waiting
      // for the next poll.
      setSyncedHoles(new Set(await loadSyncedHoleNumbers(session.event.id, session.team.id)));
      setSyncStatus('synced');
      return result;
    } catch {
      setSyncStatus('error');
      return null;
    }
  }, [session, deviceId]);

  // Pull the team's authoritative scorecard from the server and merge admin
  // corrections / resolved conflicts in. Called on a focus from the scorecard
  // screen for an immediate refresh (the foreground poll covers the rest).
  // Skipped when the card was pulled in the last few seconds — switching tabs
  // back to the scorecard otherwise refetched it every time.
  const refreshFromServer = useCallback(async (): Promise<void> => {
    if (!session?.team) return;
    if (Date.now() - lastScoresPullMs.current < SCORES_PULL_FRESH_MS) return;
    const { event, team } = session;
    const sc = await fetchTeamScores(event.eventCode, team.id);
    if (!sc) return;
    lastScoresPullMs.current = Date.now();
    const changed = await mergeServerScores(event.id, team.id, sc.holes);
    if (!changed) return;
    const [updated, completedNums, syncedNums] = await Promise.all([
      loadPendingScores(event.id, team.id),
      loadCompletedHoleNumbers(event.id, team.id),
      loadSyncedHoleNumbers(event.id, team.id),
    ]);
    setPendingScores(updated);
    setCompletedHoles(new Set(completedNums));
    setSyncedHoles(new Set(syncedNums));
  }, [session]);

  // "Admin Has Scanned": the golfer handed the card to the desk by QR. Reload
  // the card from the server so it shows what the organizer now has.
  //
  // After the round closes, sync is shut, so the holes the QR carried would
  // otherwise stay "unpushed local edits" forever: mergeServerScores protects
  // those, so the phone kept its own numbers and its "Not sent" flags whatever
  // the desk decided. The QR delivered them, so they're marked sent first and
  // the server's view (a recorded score, a conflict waiting for approval, or
  // the approved number) replaces them.
  //
  // While scoring is still open the queue is left alone: sync can still
  // deliver those holes itself, and a tap made before the desk actually
  // scanned must not drop them.
  const confirmQrHandover = useCallback(async (): Promise<void> => {
    if (!session?.team) return;
    const { event, team } = session;
    if (event.status === 'Completed') {
      await markScoresSynced(event.id, team.id, await loadPendingScores(event.id, team.id));
    }
    const sc = await fetchTeamScores(event.eventCode, team.id);
    if (sc) {
      lastScoresPullMs.current = Date.now();
      await mergeServerScores(event.id, team.id, sc.holes);
    }
    // Reloaded even when the pull changed nothing: marking holes sent alone
    // has to clear their flags.
    const [updated, completedNums, syncedNums] = await Promise.all([
      loadPendingScores(event.id, team.id),
      loadCompletedHoleNumbers(event.id, team.id),
      loadSyncedHoleNumbers(event.id, team.id),
    ]);
    setPendingScores(updated);
    setCompletedHoles(new Set(completedNums));
    setSyncedHoles(new Set(syncedNums));
  }, [session]);

  const completeHole = useCallback(async (holeNumber: number): Promise<boolean> => {
    if (!session?.team) return false;
    const shown = pendingScores.find(s => s.holeNumber === holeNumber);
    if (!await completeStoredHole(session.event.id, session.team.id, holeNumber, shown)) {
      notify('Hole not submitted',
        `Hole ${holeNumber} couldn't be saved on this phone, so it hasn't been sent. ` +
        'Tap Complete Hole to try again. ' +
        'If it keeps happening, write the score down and tell the event desk.',
        undefined, { kind: 'error' });
      return false;
    }
    saveWarned.current = false;
    setCompletedHoles(prev => new Set([...prev, holeNumber]));
    syncScores(); // release to leaderboard immediately
    return true;
  }, [session, syncScores, pendingScores]);

  const reopenHole = useCallback(async (holeNumber: number): Promise<void> => {
    if (!session?.team) return;
    await reopenStoredHole(session.event.id, session.team.id, holeNumber);
    setCompletedHoles(prev => { const n = new Set(prev); n.delete(holeNumber); return n; });
  }, [session]);

  // Memoize the context value so consumers only re-render when one of these
  // slots actually changes. Without this, every render of SessionProvider
  // (the foreground poll fires every 10–30s) re-runs every useSession() caller.
  const value = useMemo<SessionContextValue>(() => ({
    session, deviceId, loading, pendingScores, completedHoles, syncedHoles, syncStatus, networkTier,
    setSession, clearSession: clear, upsertScore, completeHole, reopenHole, syncScores, refreshFromServer, confirmQrHandover, updateEventStatus, updateEventRules, updateSponsors, sponsorsRevision, updatePlayer,
    liveConnected, onEventStatus,
    endedNotice, dismissEndedNotice,
  }), [
    session, deviceId, loading, pendingScores, completedHoles, syncedHoles, syncStatus, networkTier,
    setSession, clear, upsertScore, completeHole, reopenHole, syncScores, refreshFromServer, confirmQrHandover, updateEventStatus, updateEventRules, updateSponsors, sponsorsRevision, updatePlayer,
    liveConnected, onEventStatus,
    endedNotice, dismissEndedNotice,
  ]);

  return (
    <SessionContext.Provider value={value}>
      {children}
    </SessionContext.Provider>
  );
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be inside SessionProvider');
  return ctx;
}

export { getHoleOrder } from './holeUtils';
