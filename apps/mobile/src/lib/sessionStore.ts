import type { BatchSyncResponse, JoinEventResponse, PendingScore, SponsorCacheDto } from './api';
import { batchSync, EventNotFoundError, fetchEventStatus, fetchPublicSponsors, fetchTeamScores, joinEvent } from './api';
import {
  clearPendingScores, clearSession, completeStoredHole, getDeviceId, loadCard, loadSession, loadUnsyncedScores,
  markScoresSynced, mergeServerScores, reopenHole, saveScore, saveSession, type StoredCard,
} from './store';
import { attemptSync } from './backgroundSync';
import { clearQueuedBids, flushBidQueue, loadQueuedBids } from './bidQueue';
import { describeFlushResults } from './bidMessages';
import { statusFetchDue, type EventStatusPush } from './eventHub';
import { isForeground, onForeground } from './foregroundPoll';
import { notify } from './notify';

const SCORES_PULL_FRESH_MS = 10_000;
const TOKEN_RECOVERY_MS    = 5_000;

export interface SessionState {
  session:          JoinEventResponse | null;
  deviceId:         string;
  loading:          boolean;
  pendingScores:    PendingScore[];
  completedHoles:   Set<number>;
  /** Holes the server has confirmed. Subset of completedHoles. */
  syncedHoles:      Set<number>;
  syncStatus:       'idle' | 'syncing' | 'error' | 'synced';
  /** Why the saved event was dropped (it no longer exists); shown once on Join. */
  endedNotice:      string | null;
  /**
   * Goes up each time the poll applies a SponsorsVersion change (never on the
   * first observation). The version also moves when a hole challenge is added,
   * edited or removed, so screens holding challenges refetch on this.
   */
  sponsorsRevision: number;
}

/** Whose scorecard an async step started on; it must not touch another one. */
interface Card { eventId: string; eventCode: string; teamId: string }

const EMPTY_CARD = { pendingScores: [], completedHoles: new Set<number>(), syncedHoles: new Set<number>() };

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

/**
 * The joined event and its scorecard: what is on screen, what is stored, and the
 * order in which the two meet the server. No React, so the whole sequence can be
 * tested; SessionProvider (session.tsx) only subscribes to it.
 */
export class SessionStore {
  private state: SessionState = {
    session: null, deviceId: '', loading: true, ...EMPTY_CARD,
    syncStatus: 'idle', endedNotice: null, sponsorsRevision: 0,
  };
  private readonly listeners       = new Set<() => void>();
  private readonly statusListeners = new Set<(push: EventStatusPush) => void>();

  /** Session writes run one at a time, so an older one can't land last. */
  private writes: Promise<unknown> = Promise.resolve();
  /** Counts taps, so a card read from storage never replaces a newer tap. */
  private edits = 0;
  /** Counts scores delivered, so a card fetched before one isn't merged after it. */
  private deliveries = 0;
  private syncRun    = 0;
  /** The golfer has been told scores aren't saving; cleared by the next good save. */
  private saveWarned = false;
  /**
   * When the team scorecard was last pulled from the server (poll or focus), so
   * a scorecard focus right after a poll doesn't fetch the same card again.
   */
  private lastPullMs = 0;
  /** SponsorsVersion last seen. null: not yet observed, so the next poll only notes it. */
  private lastSponsorsVersion: number | null = null;
  // PF1: while the event hub is connected the status poll only fetches every
  // HUB_FALLBACK_POLL_MS (eventHub.ts); pushes cover the rest. A push nudge or
  // a (re)connect runs the poll at once through refreshStatus.
  private hubConnected      = false;
  private lastStatusFetchMs = 0;
  private statusPoll: (() => Promise<void>) | null = null;

  /** `onEventGone`: the saved event no longer exists, so leave its screens. */
  constructor(private readonly onEventGone: () => void = () => {}) {}

  // ── Reading ────────────────────────────────────────────────────────────────

  readonly getState = (): SessionState => this.state;

  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  /** Subscribe to pushed status/theme changes; returns the unsubscribe. */
  readonly onEventStatus = (fn: (push: EventStatusPush) => void): (() => void) => {
    this.statusListeners.add(fn);
    return () => { this.statusListeners.delete(fn); };
  };

  private set(patch: Partial<SessionState>): void {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach(fn => fn());
  }

  private card(): Card | null {
    const s = this.state.session;
    return s?.team ? { eventId: s.event.id, eventCode: s.event.eventCode, teamId: s.team.id } : null;
  }

  private isOpen(card: Card): boolean {
    const now = this.card();
    return now?.eventId === card.eventId && now.teamId === card.teamId;
  }

  // ── The session ────────────────────────────────────────────────────────────

  /** Bring back what the phone had when it was closed. */
  readonly restore = async (): Promise<void> => {
    try {
      const [deviceId, stored] = await Promise.all([getDeviceId(), loadSession()]);
      const session = stored && !stored.sessionToken ? await recoverToken(stored, deviceId) : stored;
      // Bids queued offline before the app closed: the auction banner reads these.
      await loadQueuedBids().catch(() => {});
      this.set({ deviceId, session });
      await this.reloadCard();
    } catch {
      // Storage unavailable: start fresh with no session
    } finally {
      this.set({ loading: false });
    }
  };

  /** Join an event, or save changes to the joined one. */
  readonly setSession = async (data: JoinEventResponse): Promise<void> => {
    this.lastSponsorsVersion = null;   // new event → re-seed on next poll
    this.lastPullMs          = 0;      // new team card → pull on first focus
    // Kept in memory even if the write fails.
    await this.write(() => saveSession(data));
    const open = this.card();
    const same = open?.eventId === data.event.id && open.teamId === data.team?.id;
    this.set({ session: data, syncStatus: 'idle', endedNotice: null, ...(same ? {} : EMPTY_CARD) });
    // An event joined before may have holes stored here, some not sent yet.
    await this.reloadCard();
  };

  /** Leave the event. Its scores go too; the golfer has confirmed (confirmLeave.ts). */
  readonly clear = async (): Promise<void> => {
    const { session } = this.state;
    const card = this.card();
    this.forget();
    try {
      if (card) await clearPendingScores(card.eventId, card.teamId);
      if (session) await clearQueuedBids(session.event.id);
    } catch { /* the in-memory state is already reset */ }
    await this.write(clearSession);
  };

  /**
   * The saved event no longer exists on the server. Forget the session but keep
   * any unsynced scores: they're filed by event/team, so if the 404 came from a
   * misconfigured server rather than a deleted event, rejoining brings them back.
   */
  private async dropMissingEvent(): Promise<void> {
    this.forget('The event saved on this device is no longer available. Join an event to continue.');
    this.onEventGone();
    // One session at a time, so whatever is queued belongs to the vanished event.
    await clearQueuedBids().catch(() => {});
    await this.write(clearSession);
  }

  private forget(endedNotice: string | null = null): void {
    this.lastSponsorsVersion = null;
    this.set({ session: null, ...EMPTY_CARD, syncStatus: 'idle', endedNotice });
  }

  readonly dismissEndedNotice = (): void => this.set({ endedNotice: null });

  /** Never rejects: what is on screen stays right when storage fails. */
  private write(job: () => Promise<void>): Promise<void> {
    const run = this.writes.then(job).catch(() => {});
    this.writes = run;
    return run;
  }

  /**
   * Change the saved session. `change` returns the same object when nothing
   * moved, so an unchanged poll tick repaints nothing and writes nothing.
   * Stored as well as shown: a phone that restarts without a signal has only
   * this to go by.
   */
  private async patch(change: (s: JoinEventResponse) => JoinEventResponse): Promise<void> {
    const before = this.state.session;
    if (!before) return;
    const session = change(before);
    if (session === before) return;
    this.set({ session });
    await this.write(async () => {
      if (this.state.session) await saveSession(this.state.session);
    });
  }

  /**
   * A polled or pushed status and/or theme. `undefined` means "not provided"
   * (leave as-is); a null theme is a real value (branding cleared → org default).
   *
   * Status used to be withheld mid-round, because Completed once swapped the
   * whole scoring area for an "Event Ended" wall. Completed now keeps the tabs
   * and turns the card read-only (shouldShowTabs), and holding the status back
   * left golfers editing a card the server had stopped accepting: their
   * changes queued, failed to sync, and never reached the organizer.
   */
  readonly updateEventStatus = (status?: string, themeJson?: string | null): void => {
    void this.patch(s => {
      const next = { ...s.event, status: status ?? s.event.status, themeJson: themeJson === undefined ? s.event.themeJson : themeJson };
      return next.status === s.event.status && next.themeJson === s.event.themeJson ? s : { ...s, event: next };
    });
  };

  /** The format's options (U8): the organizer can change them until the first score. */
  private updateEventRules(maxHoleScore?: string, bestBallRule?: string): void {
    void this.patch(s => {
      const next = { ...s.event, maxHoleScore: maxHoleScore ?? s.event.maxHoleScore, bestBallRule: bestBallRule ?? s.event.bestBallRule };
      return next.maxHoleScore === s.event.maxHoleScore && next.bestBallRule === s.event.bestBallRule ? s : { ...s, event: next };
    });
  }

  /**
   * The golfer's own server-side state. Both are set AFTER join (checked in at
   * the desk, a card added on another device), so the joined copy goes stale.
   * Stored so a restart doesn't briefly lock the auction's bid button again.
   */
  private updatePlayer(p: { isCheckedIn: boolean; hasPaymentMethod: boolean }): Promise<void> {
    return this.patch(s =>
      s.player.isCheckedIn === p.isCheckedIn && s.player.hasPaymentMethod === p.hasPaymentMethod
        ? s : { ...s, player: { ...s.player, ...p } });
  }

  private updateSponsors(sponsors: SponsorCacheDto[]): Promise<void> {
    return this.patch(s => ({ ...s, sponsors }));
  }

  // ── The scorecard ──────────────────────────────────────────────────────────

  /** Show what is stored. A tap made while it was being read is kept. */
  private async reloadCard(): Promise<void> {
    const card = this.card();
    if (!card) return;
    let edits: number;
    let stored: StoredCard;
    do {
      edits  = this.edits;
      stored = await loadCard(card.eventId, card.teamId);
      if (!this.isOpen(card)) return;
    } while (edits !== this.edits);

    // A hole the phone couldn't save is only on the screen: leave it there.
    const keep = (n: number) => !stored.unsaved.has(n);
    this.set({
      pendingScores: [
        ...stored.scores.filter(s => keep(s.holeNumber)),
        ...this.state.pendingScores.filter(s => !keep(s.holeNumber)),
      ].sort((a, b) => a.holeNumber - b.holeNumber),
      completedHoles: new Set(stored.completed.filter(keep)),
      syncedHoles:    new Set(stored.synced.filter(keep)),
    });
  }

  /** "Synced" only when no submitted hole is still waiting to go. */
  private showSyncedIfSent(): void {
    const { completedHoles, syncedHoles } = this.state;
    const owed = [...completedHoles].some(h => !syncedHoles.has(h));
    if (!owed) this.set({ syncStatus: 'synced' });
    else if (this.state.syncStatus === 'synced') this.set({ syncStatus: 'idle' });
  }

  /** Merge the server's card into the stored one. True when something changed. */
  private async pull(card: Card): Promise<boolean> {
    for (;;) {
      const before = this.deliveries;
      const sc = await fetchTeamScores(card.eventCode, card.teamId);
      if (!sc || !this.isOpen(card)) return false;
      // A hole was delivered meanwhile, so this copy may hold its old number.
      if (before !== this.deliveries) continue;
      this.lastPullMs = Date.now();
      return mergeServerScores(card.eventId, card.teamId, sc.holes);
    }
  }

  readonly upsertScore = async (score: PendingScore): Promise<void> => {
    const card = this.card();
    if (!card) return;
    this.edits++;
    const { pendingScores, completedHoles, syncedHoles } = this.state;
    const without = (holes: Set<number>) => new Set([...holes].filter(h => h !== score.holeNumber));
    this.set({
      pendingScores: [...pendingScores.filter(s => s.holeNumber !== score.holeNumber), score]
        .sort((a, b) => a.holeNumber - b.holeNumber),
      // Re-entering shots un-completes the hole, and it owes the server again:
      // the stored row loses completed_at and synced_at the same way.
      completedHoles: without(completedHoles),
      syncedHoles:    without(syncedHoles),
      syncStatus:     'idle',
    });
    if (await saveScore(card.eventId, card.teamId, score)) {
      this.saveWarned = false;
    } else if (!this.saveWarned) {
      // Once per run of failures: every tap on a stepper saves, and a popup per
      // tap would bury the scorecard.
      this.saveWarned = true;
      notify('Score not saved',
        `Hole ${score.holeNumber} is on the screen but couldn't be saved on this phone. ` +
        'Keep the app open and tap Complete Hole to try again. ' +
        'If it keeps happening, write the score down and tell the event desk.',
        undefined, { kind: 'error' });
    }
  };

  /** False when the hole couldn't be saved (the golfer has been told). */
  readonly completeHole = async (holeNumber: number): Promise<boolean> => {
    const card = this.card();
    if (!card) return false;
    const shown = this.state.pendingScores.find(s => s.holeNumber === holeNumber);
    if (!await completeStoredHole(card.eventId, card.teamId, holeNumber, shown)) {
      notify('Hole not submitted',
        `Hole ${holeNumber} couldn't be saved on this phone, so it hasn't been sent. ` +
        'Tap Complete Hole to try again. ' +
        'If it keeps happening, write the score down and tell the event desk.',
        undefined, { kind: 'error' });
      return false;
    }
    this.saveWarned = false;
    if (!this.isOpen(card)) return true;
    this.edits++;
    this.set({ completedHoles: new Set([...this.state.completedHoles, holeNumber]) });
    void this.syncScores();   // release to leaderboard immediately
    return true;
  };

  /** Unlock a submitted hole for editing; Hole Complete resubmits it. */
  readonly reopenHole = async (holeNumber: number): Promise<void> => {
    const card = this.card();
    if (!card) return;
    await reopenHole(card.eventId, card.teamId, holeNumber);
    if (!this.isOpen(card)) return;
    this.edits++;
    this.set({ completedHoles: new Set([...this.state.completedHoles].filter(h => h !== holeNumber)) });
  };

  /** Send every submitted hole now. Null when there was nothing to send, or it failed. */
  readonly syncScores = async (): Promise<BatchSyncResponse | null> => {
    const card = this.card();
    const { session, deviceId } = this.state;
    if (!card || !session) return null;
    // Holes finished close together overlap. Only the last one speaks for the card.
    const run    = ++this.syncRun;
    const latest = () => run === this.syncRun && this.isOpen(card);
    this.set({ syncStatus: 'syncing' });
    try {
      const unsynced = await loadUnsyncedScores(card.eventId, card.teamId);
      if (unsynced.length === 0) {
        if (latest()) this.set({ syncStatus: 'synced' });
        return null;
      }
      const result = await batchSync(card.eventId, card.teamId, deviceId, unsynced, session.sessionToken);
      await markScoresSynced(card.eventId, card.teamId, unsynced);
      this.deliveries++;
      // A conflict means the server kept its own score for that hole (usually
      // the organizer's) and filed this phone's as a proposal awaiting
      // approval. Pull now so the card shows the server's number and the
      // "waiting for admin approval" notice straight away.
      if (result.conflicts > 0) await this.pull(card);
      await this.reloadCard();
      if (latest()) this.showSyncedIfSent();
      return result;
    } catch {
      if (latest()) this.set({ syncStatus: 'error' });
      return null;
    }
  };

  /**
   * Pull admin corrections / resolved conflicts in when the scorecard is
   * opened. Skipped when the card was pulled in the last few seconds: switching
   * tabs back to the scorecard otherwise refetched it every time.
   */
  readonly refreshFromServer = async (): Promise<void> => {
    const card = this.card();
    if (!card || Date.now() - this.lastPullMs < SCORES_PULL_FRESH_MS) return;
    if (await this.pull(card)) await this.reloadCard();
  };

  /**
   * "Admin Has Scanned": the golfer handed the card to the desk by QR. Reload
   * the card from the server so it shows what the organizer now has.
   *
   * After the round closes, sync is shut, so the holes the QR carried would
   * otherwise stay "unpushed local edits" forever: mergeServerScores protects
   * those, so the phone kept its own numbers and its "Not sent" flags whatever
   * the desk decided. The QR delivered them, so they're marked sent first and
   * the server's view (a recorded score, a conflict waiting for approval, or
   * the approved number) replaces them.
   *
   * While scoring is still open the queue is left alone: sync can still
   * deliver those holes itself, and a tap made before the desk actually
   * scanned must not drop them.
   */
  readonly confirmQrHandover = async (): Promise<void> => {
    const card = this.card();
    if (!card) return;
    if (this.state.session?.event.status === 'Completed') {
      await markScoresSynced(card.eventId, card.teamId, (await loadCard(card.eventId, card.teamId)).scores);
    }
    await this.pull(card);
    // Reloaded even when the pull changed nothing: marking holes sent alone
    // has to clear their flags.
    await this.reloadCard();
  };

  // ── Polling ────────────────────────────────────────────────────────────────
  // Two polls, SPLIT DELIBERATELY (D15). The score half needs a team, and when
  // they were one poll it was skipped for every team-less golfer, along with the
  // status half: the ONLY thing that refreshes check-in, theme and sponsors. A
  // guest checked in at the desk kept a stale session forever. Keep them apart.

  /**
   * Send and fetch scores now and every `everyMs` until stopped. Call it again
   * when the network comes back or changes: the first run skips the backoff.
   * Shares its mutex and backoff with the OS background task.
   */
  readonly startScorePolling = (everyMs: number): (() => void) => {
    const card = this.card();
    if (!card) return () => {};
    let stopped = false;
    const tick = async (networkChanged = false) => {
      try {
        const synced = await attemptSync({ networkChanged });
        if (synced) this.deliveries++;
        // Authoritative server scores, so admin corrections / resolved conflicts
        // reach the local scorecard (preserving unsynced edits).
        const merged = !stopped && await this.pull(card);
        // Even if stopped meanwhile: the next poll finds nothing left to send
        // and would leave the delivered holes marked "Not sent".
        if ((synced || merged) && this.isOpen(card)) {
          await this.reloadCard();
          this.showSyncedIfSent();
        }
      } catch { /* storage hiccup: the next tick tries again */ }
    };
    void tick(true);
    const id = setInterval(() => { void tick(); }, everyMs);
    return () => { stopped = true; clearInterval(id); };
  };

  /** Status, check-in, branding, sponsors and queued bids. Runs for EVERY session, team or not. */
  readonly startStatusPolling = (everyMs: number): (() => void) => {
    const { session } = this.state;
    if (!session) return () => {};
    // All fixed for a joined event: the token is minted once per player.
    const code = session.event.eventCode;
    const auth = { playerId: session.player.id, sessionToken: session.sessionToken };
    let stopped = false;

    // `force`: first run, back to the foreground, a push nudge or a hub
    // (re)connect. A plain tick fetches only when statusFetchDue says so.
    const tick = async (force = false) => {
      // Bids confirmed while offline go out first, on reconnect and then every
      // tick until the queue is empty (lib/bidQueue.ts). Never throws.
      void sendQueuedBids();
      // The bid flush above runs regardless (an item may close while the phone
      // is pocketed); the status read is for a screen nobody is looking at, so
      // it waits for the app to come back (onForeground below).
      if (!isForeground()) return;
      if (!force && !statusFetchDue(this.hubConnected, this.lastStatusFetchMs, Date.now())) return;
      this.lastStatusFetchMs = Date.now();
      try {
        const s = await fetchEventStatus(code, auth);
        if (stopped) return;
        this.updateEventStatus(s.status, s.themeJson);
        this.updateEventRules(s.maxHoleScore, s.bestBallRule);
        if (s.player) await this.updatePlayer(s.player);
        if (stopped) return;
        if (this.lastSponsorsVersion === null) {
          this.lastSponsorsVersion = s.sponsorsVersion;
        } else if (s.sponsorsVersion !== this.lastSponsorsVersion) {
          // Session auth lets Draft (test-mode) events serve the list too.
          const fresh = await fetchPublicSponsors(code, auth);
          if (stopped || !fresh) return;
          this.lastSponsorsVersion = s.sponsorsVersion;
          await this.updateSponsors(fresh);
          // Hole challenges share the version; the scorecard refetches them.
          if (!stopped) this.set({ sponsorsRevision: this.state.sponsorsRevision + 1 });
        }
      } catch (e) {
        // The server has no such event (e.g. an e2e run dropped its database):
        // drop the saved session instead of reopening a ghost every launch.
        // Anything else (offline, 5xx) is transient: retry next tick.
        if (e instanceof EventNotFoundError && !stopped) await this.dropMissingEvent();
      }
    };
    const sendQueuedBids = async () => {
      try {
        const popup = describeFlushResults(await flushBidQueue(auth.playerId, auth.sessionToken));
        if (popup && !stopped) {
          notify(popup.title, popup.message, undefined, {
            highlights: popup.highlights.map(text => ({ text, kind: 'item' as const })),
            ...(popup.warning && { kind: 'warning' as const }),
          });
        }
      } catch { /* storage hiccup: the bids stay queued for the next tick */ }
    };

    void tick(true);
    const id = setInterval(() => { void tick(); }, everyMs);
    const stopForeground = onForeground(() => { void tick(true); });
    const now = () => tick(true);
    this.statusPoll = now;
    return () => {
      stopped = true;
      clearInterval(id);
      stopForeground();
      if (this.statusPoll === now) this.statusPoll = null;
    };
  };

  /** The event hub asked for a fresh status, or has just (re)connected. */
  readonly refreshStatus = (): void => { void this.statusPoll?.(); };

  readonly setHubConnected = (connected: boolean): void => { this.hubConnected = connected; };

  /** A status pushed by the hub. Applied like the poll: the round closing reaches the scorecard too. */
  readonly applyPush = (push: EventStatusPush): void => {
    this.updateEventStatus(push.status, push.themeJson);
    this.statusListeners.forEach(fn => fn(push));
  };
}
