import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Platform } from 'react-native';

// The phone's whole score sequence (TG6): restore, edit, send, pull, merge, poll.
// The real SessionStore, store.ts, backgroundSync and web storage run here; only
// the server is replaced.

const { server, notify } = vi.hoisted(() => ({
  server: {
    batchSync: vi.fn(), fetchTeamScores: vi.fn(), fetchEventStatus: vi.fn(),
    fetchPublicSponsors: vi.fn(), joinEvent: vi.fn(), placeBid: vi.fn(),
  },
  notify: vi.fn(),
}));
vi.mock('../lib/api', () => ({
  ...server,
  EventNotFoundError: class EventNotFoundError extends Error {},
}));
vi.mock('../lib/notify', () => ({ notify }));
vi.mock('expo-task-manager', () => ({ defineTask: vi.fn(), isTaskRegisteredAsync: vi.fn() }));
vi.mock('expo-background-task', () => ({ BackgroundTaskResult: { Success: 1, Failed: 2 } }));

import { SessionStore } from '../lib/sessionStore';
import { __resetSyncState } from '../lib/backgroundSync';
import { EventNotFoundError, type JoinEventResponse } from '../lib/api';
import { getDb } from '../lib/db';

const JOINED = {
  event:  { id: 'ev1', eventCode: 'GALA0001', status: 'Active', themeJson: null, holes: 18 },
  team:   { id: 'tm1', players: [] },
  player: { id: 'p1', email: 'gale@example.com', isCheckedIn: false, hasPaymentMethod: false },
  sponsors: [], sessionToken: 'tok',
} as unknown as JoinEventResponse;

const STATUS = { status: 'Scoring', themeJson: null, sponsorsVersion: 1 };

/** The server's card: what it was sent, unless the desk set a hole. */
let card: Map<number, { grossScore: number; isConflicted: boolean }>;
const deskSets = (hole: number, grossScore: number, isConflicted = false) => card.set(hole, { grossScore, isConflicted });
const cardNow  = () => ({ teamId: 'tm1', holes: [...card].map(([holeNumber, h]) => ({ holeNumber, putts: null, ...h })) });

let at = Date.parse('2027-01-01T12:00:00Z');
const shot = (holeNumber: number, grossScore: number) => ({ holeNumber, grossScore, putts: null, clientTimestampMs: ++at });

/** A promise opened from outside, to hold a request mid-air. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>(r => { open = r; });
  return { open, opened };
}
const settle = () => new Promise(r => setTimeout(r, 20));

const shown = (s: SessionStore) => Object.fromEntries(s.getState().pendingScores.map(p => [p.holeNumber, p.grossScore]));
const unsent = (s: SessionStore) => {
  const { completedHoles, syncedHoles } = s.getState();
  return [...completedHoles].filter(h => !syncedHoles.has(h));
};
/** What the phone would have after being closed and opened again. */
async function restarted() { const s = new SessionStore(); await s.restore(); return s; }
async function joined(data = JOINED) { const s = new SessionStore(); await s.restore(); await s.setSession(data); return s; }

beforeAll(() => {
  (Platform as { OS: string }).OS = 'web';
  const m = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, v); },
    removeItem: (k: string) => { m.delete(k); },
    clear: () => m.clear(),
  };
});

beforeEach(() => {
  localStorage.clear();
  __resetSyncState();
  vi.resetAllMocks();
  card = new Map();
  server.batchSync.mockImplementation(async (_e, _t, _d, scores: { holeNumber: number; grossScore: number }[]) => {
    for (const s of scores) deskSets(s.holeNumber, s.grossScore);
    return { accepted: scores.length, conflicts: 0, conflictDetails: [] };
  });
  server.fetchTeamScores.mockImplementation(async () => cardNow());
  server.fetchEventStatus.mockResolvedValue(STATUS);
});
afterEach(() => { vi.useRealTimers(); });

describe('reopening the app', () => {
  it('brings back the session, every hole, and which ones are not sent', async () => {
    const s = await joined();
    await s.upsertScore(shot(1, 4));
    await s.completeHole(1);
    await settle();
    server.batchSync.mockRejectedValue(new Error('offline'));
    await s.upsertScore(shot(2, 5));
    await s.completeHole(2);
    await s.upsertScore(shot(3, 3));
    await settle();

    const again = await restarted();

    expect(again.getState()).toMatchObject({ loading: false, deviceId: s.getState().deviceId });
    expect(again.getState().session?.sessionToken).toBe('tok');
    expect(shown(again)).toEqual({ 1: 4, 2: 5, 3: 3 });
    expect([...again.getState().completedHoles]).toEqual([1, 2]);
    expect(unsent(again)).toEqual([2]);
  });

  it('remembers that scoring opened, for a phone that restarts with no signal', async () => {
    const s = await joined();
    s.applyPush({ status: 'Scoring', themeJson: '{"primary":"#123456"}' });
    await settle();
    expect((await restarted()).getState().session?.event).toMatchObject({ status: 'Scoring', themeJson: '{"primary":"#123456"}' });
  });

  it('gets a lost token back without an email code', async () => {
    await joined({ ...JOINED, sessionToken: '' });
    server.joinEvent.mockResolvedValue({ sessionToken: 'fresh' });
    expect((await restarted()).getState().session?.sessionToken).toBe('fresh');
    expect(server.joinEvent).toHaveBeenCalledWith('GALA0001', 'gale@example.com', expect.any(String));
  });

  it('starts empty when storage cannot be read', async () => {
    const db = await getDb();
    const read = vi.spyOn(db, 'getFirstAsync').mockRejectedValue(new Error('disk'));
    const s = await restarted();
    read.mockRestore();
    expect(s.getState()).toMatchObject({ loading: false, session: null });
  });
});

describe('joining', () => {
  it('shows the holes an earlier visit left here, finished ones as finished', async () => {
    const s = await joined();
    server.batchSync.mockRejectedValue(new Error('offline'));
    await s.upsertScore(shot(7, 4));
    await s.completeHole(7);
    await settle();

    const rejoined = new SessionStore();
    await rejoined.setSession(JOINED);
    expect(shown(rejoined)).toEqual({ 7: 4 });
    expect(unsent(rejoined)).toEqual([7]);
  });

  it('shows nothing of the previous event', async () => {
    const s = await joined();
    await s.upsertScore(shot(1, 4));
    await s.completeHole(1);
    await settle();
    await s.setSession({ ...JOINED, event: { ...JOINED.event, id: 'ev2' }, team: { ...JOINED.team, id: 'tm2' } } as JoinEventResponse);
    expect(shown(s)).toEqual({});
    expect(s.getState().completedHoles.size + s.getState().syncedHoles.size).toBe(0);
  });

  it('leaving deletes the event and its scores', async () => {
    const s = await joined();
    await s.upsertScore(shot(1, 4));
    await s.clear();
    expect(s.getState().session).toBeNull();
    const again = await restarted();
    expect(again.getState().session).toBeNull();
    await again.setSession(JOINED);
    expect(shown(again)).toEqual({});
  });
});

describe('scoring', () => {
  it('a finished hole is sent at once; one being played is not', async () => {
    const s = await joined();
    await s.upsertScore(shot(1, 4));
    await s.upsertScore(shot(2, 6));
    await s.completeHole(1);
    await settle();
    expect(server.batchSync.mock.calls.map(c => c[3].map((p: { holeNumber: number }) => p.holeNumber))).toEqual([[1]]);
    expect([...s.getState().syncedHoles]).toEqual([1]);
    expect(s.getState().syncStatus).toBe('synced');
  });

  it('editing a sent hole makes it owed again until it is completed', async () => {
    const s = await joined();
    await s.upsertScore(shot(1, 4));
    await s.completeHole(1);
    await settle();
    await s.reopenHole(1);
    await s.upsertScore(shot(1, 5));
    expect(s.getState().completedHoles.has(1) || s.getState().syncedHoles.has(1)).toBe(false);
    await s.completeHole(1);
    await settle();
    expect(card.get(1)?.grossScore).toBe(5);
  });

  it('a conflict shows the desk’s number and the waiting notice straight away', async () => {
    const s = await joined();
    server.batchSync.mockImplementation(async () => {
      deskSets(4, 6, true);
      return { accepted: 0, conflicts: 1, conflictDetails: [] };
    });
    await s.upsertScore(shot(4, 3));
    await s.completeHole(4);
    await settle();
    expect(s.getState().pendingScores).toMatchObject([{ holeNumber: 4, grossScore: 6, conflict: true }]);
  });

  it('a slow failure of an earlier hole does not hide that everything was sent', async () => {
    const s = await joined();
    const slow = gate();
    server.batchSync.mockImplementationOnce(async () => { await slow.opened; throw new Error('timeout'); });
    await s.upsertScore(shot(1, 4));
    await s.completeHole(1);
    await s.upsertScore(shot(2, 4));
    await s.completeHole(2);
    await settle();
    slow.open();
    await settle();
    expect(unsent(s)).toEqual([]);
    expect(s.getState().syncStatus).toBe('synced');
  });

  it('a score the phone cannot save stays on the screen through a refresh', async () => {
    const s = await joined();
    deskSets(9, 4);
    const db = await getDb();
    const broken = vi.spyOn(db, 'runAsync').mockRejectedValue(new Error('disk full'));
    await s.upsertScore(shot(1, 5));
    expect(notify).toHaveBeenCalledTimes(1);
    broken.mockRestore();
    await s.refreshFromServer();
    expect(shown(s)).toEqual({ 1: 5, 9: 4 });
  });
});

describe('merging the server’s card', () => {
  it('takes a desk correction and keeps the golfer’s unsent holes', async () => {
    const s = await joined();
    await s.upsertScore(shot(1, 4));
    await s.completeHole(1);
    await settle();
    await s.upsertScore(shot(2, 7));
    deskSets(1, 5);
    deskSets(2, 3);
    vi.setSystemTime(Date.now() + 60_000);
    await s.refreshFromServer();
    expect(shown(s)).toEqual({ 1: 5, 2: 7 });
  });

  it('does not overwrite a tap made while it is merging', async () => {
    const s = await joined();
    for (let h = 1; h <= 18; h++) deskSets(h, 4);
    const merging = s.refreshFromServer();
    // Lands between the merge's read and its writes, wherever that falls.
    for (let i = 0; i < 12; i++) await Promise.resolve();
    const tap = s.upsertScore(shot(18, 9));
    await Promise.all([merging, tap]);
    expect(shown(s)[18]).toBe(9);
    expect(shown(await restarted())[18]).toBe(9);
  });

  it('ignores a card fetched before the phone’s own hole arrived', async () => {
    const s = await joined();
    await s.upsertScore(shot(1, 4));
    await s.completeHole(1);
    await settle();
    vi.setSystemTime(Date.now() + 60_000);

    const slow = gate();
    const old  = cardNow();
    server.fetchTeamScores.mockImplementationOnce(async () => { await slow.opened; return old; });
    const pulling = s.refreshFromServer();
    await s.reopenHole(1);
    await s.upsertScore(shot(1, 6));
    await s.completeHole(1);
    await settle();
    slow.open();
    await pulling;
    expect(shown(s)).toEqual({ 1: 6 });
  });

  it('is skipped when the card was pulled seconds ago', async () => {
    const s = await joined();
    await s.refreshFromServer();
    await s.refreshFromServer();
    expect(server.fetchTeamScores).toHaveBeenCalledTimes(1);
  });

  it('never lands on another event', async () => {
    const s = await joined();
    const slow = gate();
    server.fetchTeamScores.mockImplementationOnce(async () => { await slow.opened; deskSets(1, 4); return cardNow(); });
    const pulling = s.refreshFromServer();
    await s.clear();
    slow.open();
    await pulling;
    expect(shown(s)).toEqual({});
    await s.setSession(JOINED);
    expect(shown(s)).toEqual({});
  });
});

describe('handing the card over by QR', () => {
  it('after the round, the desk’s numbers replace holes that could not be sent', async () => {
    const s = await joined();
    server.batchSync.mockRejectedValue(new Error('closed'));
    await s.upsertScore(shot(1, 4));
    await s.completeHole(1);
    s.updateEventStatus('Completed');
    deskSets(1, 5);
    await s.confirmQrHandover();
    expect(shown(s)).toEqual({ 1: 5 });
    expect(unsent(s)).toEqual([]);
  });

  it('while scoring is open, an unsent hole stays queued', async () => {
    const s = await joined();
    server.batchSync.mockRejectedValue(new Error('offline'));
    await s.upsertScore(shot(1, 4));
    await s.completeHole(1);
    deskSets(1, 5);
    await s.confirmQrHandover();
    expect(shown(s)).toEqual({ 1: 4 });
    expect(unsent(s)).toEqual([1]);
  });
});

describe('score polling', () => {
  it('sends what was waiting, then stops when told to', async () => {
    const s = await joined();
    server.batchSync.mockRejectedValueOnce(new Error('offline'));
    await s.upsertScore(shot(1, 4));
    await s.completeHole(1);
    await settle();
    expect(s.getState().syncStatus).toBe('error');

    const stop = s.startScorePolling(30);
    await settle();
    expect(unsent(s)).toEqual([]);
    expect(s.getState().syncStatus).toBe('synced');
    await new Promise(r => setTimeout(r, 60));
    const polls = server.fetchTeamScores.mock.calls.length;
    expect(polls).toBeGreaterThan(1);
    stop();
    await new Promise(r => setTimeout(r, 80));
    expect(server.fetchTeamScores.mock.calls.length).toBe(polls);
  });

  it('a desk correction does not claim the unsent holes were synced', async () => {
    const s = await joined();
    server.batchSync.mockRejectedValue(new Error('offline'));
    await s.upsertScore(shot(1, 4));
    await s.completeHole(1);
    deskSets(9, 5);
    const stop = s.startScorePolling(60_000);
    await settle();
    stop();
    expect(shown(s)).toEqual({ 1: 4, 9: 5 });
    expect(s.getState().syncStatus).not.toBe('synced');   // that turns the Sync button off
  });

  it('holes delivered while the network was changing are not left "Not sent"', async () => {
    const s = await joined();
    server.batchSync.mockRejectedValueOnce(new Error('offline'));
    await s.upsertScore(shot(1, 4));
    await s.completeHole(1);
    await settle();
    const slow = gate();
    server.batchSync.mockImplementationOnce(async () => { await slow.opened; deskSets(1, 4); return { accepted: 1, conflicts: 0, conflictDetails: [] }; });

    const stop = s.startScorePolling(60_000);
    await settle();
    stop();
    const stopNext = s.startScorePolling(60_000);
    slow.open();
    await settle();
    stopNext();
    expect(unsent(s)).toEqual([]);
  });

  it('a request stuck on the old network does not hold the next one up', async () => {
    const s = await joined();
    server.batchSync.mockRejectedValueOnce(new Error('offline'));
    await s.upsertScore(shot(1, 4));
    await s.completeHole(1);
    await settle();
    const dead = gate();
    server.batchSync.mockImplementationOnce(async () => { await dead.opened; throw new Error('timeout'); });

    s.startScorePolling(60_000)();
    await settle();
    const stop = s.startScorePolling(60_000);   // the signal is back
    await settle();
    dead.open();
    await settle();
    stop();
    expect(card.get(1)?.grossScore).toBe(4);
  });

  it('does nothing for a golfer with no team', async () => {
    const s = await joined({ ...JOINED, team: undefined } as unknown as JoinEventResponse);
    s.startScorePolling(10)();
    await settle();
    expect(server.fetchTeamScores).not.toHaveBeenCalled();
  });
});

describe('status polling', () => {
  it('a guest with no team still learns they are checked in', async () => {
    const s = await joined({ ...JOINED, team: undefined } as unknown as JoinEventResponse);
    server.fetchEventStatus.mockResolvedValue({ ...STATUS, player: { isCheckedIn: true, hasPaymentMethod: false } });
    s.startStatusPolling(60_000);
    await settle();
    expect(s.getState().session).toMatchObject({ event: { status: 'Scoring' }, player: { isCheckedIn: true } });
    expect((await restarted()).getState().session?.player.isCheckedIn).toBe(true);
  });

  it('an unchanged answer repaints nothing', async () => {
    const s = await joined();
    const stop = s.startStatusPolling(60_000);
    await settle();
    const before = s.getState();
    s.refreshStatus();
    await settle();
    stop();
    expect(server.fetchEventStatus).toHaveBeenCalledTimes(2);
    expect(s.getState()).toBe(before);
  });

  it('fetches sponsors when their version moves, not on the first look', async () => {
    const s = await joined();
    const stop = s.startStatusPolling(60_000);
    await settle();
    expect(server.fetchPublicSponsors).not.toHaveBeenCalled();
    server.fetchEventStatus.mockResolvedValue({ ...STATUS, sponsorsVersion: 2 });
    server.fetchPublicSponsors.mockResolvedValue([{ id: 'sp1' }]);
    s.refreshStatus();
    await settle();
    stop();
    expect(s.getState()).toMatchObject({ sponsorsRevision: 1, session: { sponsors: [{ id: 'sp1' }] } });
  });

  it('stops when told to, and an answer still on its way changes nothing', async () => {
    const s = await joined();
    const slow = gate();
    server.fetchEventStatus.mockImplementationOnce(async () => { await slow.opened; return STATUS; });
    const stop = s.startStatusPolling(10);
    stop();
    slow.open();
    await settle();
    s.refreshStatus();
    await settle();
    expect(server.fetchEventStatus).toHaveBeenCalledTimes(1);
    expect(s.getState().session?.event.status).toBe('Active');
  });

  it('an event that is gone is dropped, its unsent scores kept for a rejoin', async () => {
    const left = vi.fn();
    const s = new SessionStore(left);
    await s.setSession(JOINED);
    await s.upsertScore(shot(1, 4));
    server.fetchEventStatus.mockRejectedValue(new EventNotFoundError('GALA0001'));
    s.startStatusPolling(60_000);
    await settle();
    expect(left).toHaveBeenCalledTimes(1);
    expect(s.getState()).toMatchObject({ session: null, endedNotice: expect.stringContaining('no longer available') });
    const again = await restarted();
    expect(again.getState().session).toBeNull();
    await again.setSession(JOINED);
    expect(shown(again)).toEqual({ 1: 4 });
  });

  it('any other failure is left for the next tick', async () => {
    const s = await joined();
    server.fetchEventStatus.mockRejectedValue(new Error('503'));
    s.startStatusPolling(60_000)();
    await settle();
    expect(s.getState().session).not.toBeNull();
  });
});
