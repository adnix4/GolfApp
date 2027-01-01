import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── in-memory SQLite mock ──────────────────────────────────────────────────────
// Mock ../lib/db to avoid expo-sqlite native module resolution.
// We implement enough of the SQLiteDatabase interface to let store.ts run
// real JavaScript logic against in-memory state.

const { mockDb } = vi.hoisted(() => {
  const kv   = new Map<string, string>();                          // event_cache rows
  const scores = new Map<string, Record<string, unknown>>();      // pending_scores rows keyed by id

  const mockDb = {
    execAsync: vi.fn().mockResolvedValue(undefined),

    runAsync: vi.fn().mockImplementation(async (sql: string, params: unknown[]) => {
      const s = sql.toUpperCase();
      let changes = 0;

      if (s.includes('EVENT_CACHE') && s.includes('INSERT')) {
        kv.set(params[0] as string, params[1] as string);

      } else if (s.includes('EVENT_CACHE') && s.includes('DELETE')) {
        kv.delete(params[0] as string);

      } else if (s.includes('PENDING_SCORES') && s.includes('INSERT')) {
        const id = params[0] as string;
        scores.set(id, {
          id,
          event_id:      params[1],
          team_id:       params[2],
          hole_number:   params[3],
          gross_score:   params[4],
          putts:         params[5],
          player_shots:  params[6],
          created_at:    params[7],
          synced_at:     null,
          sync_attempts: 0,
          completed_at:  null,
        });

      } else if (s.includes('PENDING_SCORES') && s.includes('SET COMPLETED_AT')) {
        const [ts, eid, tid, holeNum] = params as [string, string, string, number];
        for (const row of scores.values()) {
          if (row.event_id === eid && row.team_id === tid && row.hole_number === holeNum) {
            (row as Record<string, unknown>).completed_at = ts;
            changes++;
          }
        }

      } else if (s.includes('PENDING_SCORES') && s.includes('SYNC_ATTEMPTS')) {
        const [eid, tid] = [params[0] as string, params[1] as string];
        for (const row of scores.values()) {
          if (row.event_id === eid && row.team_id === tid && row.synced_at === null && row.completed_at != null)
            (row as Record<string, unknown>).sync_attempts = (row.sync_attempts as number) + 1;
        }

      } else if (s.includes('PENDING_SCORES') && s.includes('SYNCED_AT')) {
        // markScoresSynced: one row, only if unchanged since it was sent.
        const [ts, id, eid, createdAt] = params as [string, string, string, string];
        const row = scores.get(id);
        if (row && row.event_id === eid && row.created_at === createdAt && row.synced_at === null)
          (row as Record<string, unknown>).synced_at = ts;

      } else if (s.includes('PENDING_SCORES') && s.includes('DELETE')) {
        const [eid, tid] = params as [string, string];
        for (const [k, row] of scores) {
          if (row.event_id === eid && row.team_id === tid) scores.delete(k);
        }
      }
      return { changes };
    }),

    getFirstAsync: vi.fn().mockImplementation(async (sql: string, params: unknown[]) => {
      const s = sql.trim().toUpperCase();
      if (s.includes('FROM EVENT_CACHE')) {
        const val = kv.get(params[0] as string);
        return val !== undefined ? { value: val } : null;
      }
      return null;
    }),

    getAllAsync: vi.fn().mockImplementation(async (sql: string, params: unknown[]) => {
      const s = sql.trim().toUpperCase();
      if (s.includes('FROM PENDING_SCORES')) {
        const [eid, tid] = params as [string, string];
        const rows       = [...scores.values()].filter(r => r.event_id === eid && r.team_id === tid);
        const onlyUnsynced  = s.includes('SYNCED_AT IS NULL');
        const onlyCompleted = s.includes('COMPLETED_AT IS NOT NULL');
        return rows
          .filter(r => !onlyUnsynced  || r.synced_at === null)
          .filter(r => !onlyCompleted || r.completed_at != null)
          .sort((a, b) => (a.hole_number as number) - (b.hole_number as number));
      }
      return [];
    }),

    // expose internals so individual tests can inspect state
    _kv:     kv,
    _scores: scores,
  };

  return { mockDb };
});

const { secure } = vi.hoisted(() => ({
  secure: { items: new Map<string, string>(), options: [] as unknown[], broken: false },
}));
vi.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'after-first-unlock',
  setItemAsync: async (k: string, v: string, o: unknown) => {
    if (secure.broken) throw new Error('keystore');
    secure.options.push(o);
    secure.items.set(k, v);
  },
  getItemAsync:    async (k: string) => secure.items.get(k) ?? null,
  deleteItemAsync: async (k: string) => { secure.items.delete(k); },
}));

vi.mock('../lib/db', () => ({
  getDb: vi.fn().mockResolvedValue(mockDb),
}));

import {
  getDeviceId, saveSession, loadSession, clearSession,
  upsertPendingScore, loadPendingScores, loadUnsyncedScores,
  markHoleComplete, reopenHole, loadCompletedHoleNumbers,
  markScoresSynced, incrementSyncAttempts, clearPendingScores,
  saveScore, completeStoredHole,
} from '../lib/store';
import { __resetSessionTokenCache } from '../lib/sessionToken';

import type { JoinEventResponse } from '../lib/api';

const SESSION: JoinEventResponse = {
  event:   { id: 'ev1', name: 'Charity Cup', eventCode: 'ABCD1234', holes: 18,
              format: 'Scramble', startType: 'Shotgun', status: 'Active', startAt: null,
              logoUrl: null, themeJson: null, missionStatement: null, is501c3: false, offlineMode: false },
  team:    { id: 'tm1', name: 'Eagles', players: [], startingHole: null, teeTime: null },
  player:  { id: 'pl1', firstName: 'Alice', lastName: 'Smith', email: 'a@b.com', hasPaymentMethod: false, isCheckedIn: false },
  org:     { id: 'org1', name: 'Test Org', slug: 'test-org', logoUrl: null, themeJson: null },
  course:  null,
  sponsors: [],
  sessionToken: 'tok-1',
};

const SCORE = {
  holeNumber: 1, grossScore: 4, putts: 2,
  clientTimestampMs: 1_700_000_000_000,
};

beforeEach(() => {
  mockDb._kv.clear();
  mockDb._scores.clear();
  secure.items.clear();
  secure.options.length = 0;
  secure.broken = false;
  __resetSessionTokenCache();
  vi.clearAllMocks();
});

// ── getDeviceId ───────────────────────────────────────────────────────────────

describe('getDeviceId', () => {
  it('generates and stores a device ID on first call', async () => {
    const id = await getDeviceId();
    expect(id).toMatch(/^mob-[0-9a-f]{8}-[0-9a-f-]{27}$/);
    expect(mockDb._kv.has('gfp:deviceId')).toBe(true);
  });

  it('returns the same ID on subsequent calls', async () => {
    const id1 = await getDeviceId();
    const id2 = await getDeviceId();
    expect(id1).toBe(id2);
  });
});

describe('getDeviceId on an existing install', () => {
  it('keeps the old-style ID, so nobody has to verify again (EA9)', async () => {
    mockDb._kv.set('gfp:deviceId', 'mob-1700000000000-abc123');
    expect(await getDeviceId()).toBe('mob-1700000000000-abc123');
  });
});

// ── Session token storage (EA10) ──────────────────────────────────────────────

describe('session token', () => {
  const row = () => mockDb._kv.get('gfp:session')!;

  it('is kept out of SQLite and comes back after a restart', async () => {
    await saveSession(SESSION);
    expect(row()).not.toContain('tok-1');
    __resetSessionTokenCache();
    expect((await loadSession())?.sessionToken).toBe('tok-1');
  });

  it('can be read while the phone is locked, for background sync', async () => {
    await saveSession(SESSION);
    expect(secure.options).toEqual([{ keychainAccessible: 'after-first-unlock' }]);
  });

  it('moves out of a row saved by an older build without signing out', async () => {
    mockDb._kv.set('gfp:session', JSON.stringify(SESSION));
    expect((await loadSession())?.sessionToken).toBe('tok-1');
    expect(row()).not.toContain('tok-1');
    __resetSessionTokenCache();
    expect((await loadSession())?.sessionToken).toBe('tok-1');
  });

  it('stays in the row when the secure store refuses it', async () => {
    secure.broken = true;
    await saveSession(SESSION);
    __resetSessionTokenCache();
    expect((await loadSession())?.sessionToken).toBe('tok-1');
  });

  it('survives a save that carries no token', async () => {
    await saveSession(SESSION);
    await saveSession({ ...SESSION, sessionToken: '' });
    expect((await loadSession())?.sessionToken).toBe('tok-1');
  });

  it('is deleted with the session', async () => {
    await saveSession(SESSION);
    await clearSession();
    expect(secure.items.size).toBe(0);
  });
});

// ── Failed score saves (EA6) ──────────────────────────────────────────────────

describe('when SQLite refuses a score', () => {
  const fail = (times: number) => {
    for (let i = 0; i < times; i++) mockDb.runAsync.mockRejectedValueOnce(new Error('disk full'));
  };
  const queued = async () => (await loadUnsyncedScores('ev1', 'tm1')).map(s => s.grossScore);

  it('retries once by itself', async () => {
    fail(1);
    expect(await saveScore('ev1', 'tm1', SCORE)).toBe(true);
    expect(await loadPendingScores('ev1', 'tm1')).toHaveLength(1);
  });

  it('reports the failure, and Hole Complete saves and queues the hole', async () => {
    fail(2);
    expect(await saveScore('ev1', 'tm1', SCORE)).toBe(false);
    expect(await completeStoredHole('ev1', 'tm1', 1, SCORE)).toBe(true);
    expect(await queued()).toEqual([4]);
  });

  it('sends the score on screen, not the older one still in the row', async () => {
    await saveScore('ev1', 'tm1', SCORE);
    const edited = { ...SCORE, grossScore: 6 };
    fail(2);
    expect(await saveScore('ev1', 'tm1', edited)).toBe(false);
    expect(await completeStoredHole('ev1', 'tm1', 1, edited)).toBe(true);
    expect(await queued()).toEqual([6]);
  });

  it('does not report a hole complete when nothing was stored', async () => {
    expect(await completeStoredHole('ev1', 'tm1', 1, undefined)).toBe(false);
    fail(2);
    await saveScore('ev1', 'tm1', SCORE);
    fail(1);
    expect(await completeStoredHole('ev1', 'tm1', 1, SCORE)).toBe(false);
    expect(await queued()).toEqual([]);
    await completeStoredHole('ev1', 'tm1', 1, SCORE); // leave no unsaved hole for the next test
  });

  it('keeps the newest of two quick taps when the first has to retry', async () => {
    fail(1);
    await Promise.all([
      saveScore('ev1', 'tm1', SCORE),
      saveScore('ev1', 'tm1', { ...SCORE, grossScore: 5 }),
    ]);
    expect((await loadPendingScores('ev1', 'tm1'))[0].grossScore).toBe(5);
  });
});

// ── saveSession / loadSession / clearSession ──────────────────────────────────

describe('saveSession', () => {
  it('persists the session as JSON', async () => {
    await saveSession(SESSION);
    const raw = mockDb._kv.get('gfp:session');
    expect(raw).toBeTruthy();
    expect(JSON.parse(raw!)).toMatchObject({ event: { id: 'ev1' } });
  });
});

describe('loadSession', () => {
  it('returns null when no session is stored', async () => {
    expect(await loadSession()).toBeNull();
  });

  it('returns the session that was saved', async () => {
    await saveSession(SESSION);
    const result = await loadSession();
    expect(result?.event.id).toBe('ev1');
    expect(result?.team!.name).toBe('Eagles');
  });
});

describe('clearSession', () => {
  it('removes the session so loadSession returns null', async () => {
    await saveSession(SESSION);
    await clearSession();
    expect(await loadSession()).toBeNull();
  });
});

// ── upsertPendingScore ────────────────────────────────────────────────────────

describe('upsertPendingScore', () => {
  it('stores a score that can be retrieved', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    const rows = await loadPendingScores('ev1', 'tm1');
    expect(rows).toHaveLength(1);
    expect(rows[0].holeNumber).toBe(1);
    expect(rows[0].grossScore).toBe(4);
    expect(rows[0].putts).toBe(2);
  });

  it('replaces an existing score for the same team/hole (upsert semantics)', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    await upsertPendingScore('ev1', 'tm1', { ...SCORE, grossScore: 5 });
    const rows = await loadPendingScores('ev1', 'tm1');
    expect(rows).toHaveLength(1);
    expect(rows[0].grossScore).toBe(5);
  });

  it('stores scores for different holes independently', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    await upsertPendingScore('ev1', 'tm1', { ...SCORE, holeNumber: 2, grossScore: 3 });
    const rows = await loadPendingScores('ev1', 'tm1');
    expect(rows).toHaveLength(2);
  });

  it('isolates scores by team', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    await upsertPendingScore('ev1', 'tm2', { ...SCORE, grossScore: 6 });
    const tm1 = await loadPendingScores('ev1', 'tm1');
    const tm2 = await loadPendingScores('ev1', 'tm2');
    expect(tm1[0].grossScore).toBe(4);
    expect(tm2[0].grossScore).toBe(6);
  });
});

// ── markHoleComplete / loadCompletedHoleNumbers ───────────────────────────────

describe('markHoleComplete', () => {
  it('makes a hole appear in loadUnsyncedScores', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    expect(await loadUnsyncedScores('ev1', 'tm1')).toHaveLength(0); // not complete yet
    await markHoleComplete('ev1', 'tm1', 1);
    expect(await loadUnsyncedScores('ev1', 'tm1')).toHaveLength(1);
  });

  it('sets completed_at on the correct row', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    await markHoleComplete('ev1', 'tm1', 1);
    const row = mockDb._scores.get('tm1:1');
    expect(row?.completed_at).toBeTruthy();
  });
});

describe('reopenHole', () => {
  it('takes a completed hole off the sync queue until it is completed again', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    await markHoleComplete('ev1', 'tm1', 1);
    await reopenHole('ev1', 'tm1', 1);
    expect(mockDb._scores.get('tm1:1')?.completed_at).toBeNull();
    expect(await loadCompletedHoleNumbers('ev1', 'tm1')).toEqual([]);
    expect(await loadUnsyncedScores('ev1', 'tm1')).toHaveLength(0);
    await markHoleComplete('ev1', 'tm1', 1);
    expect(await loadUnsyncedScores('ev1', 'tm1')).toHaveLength(1);
  });

  it('only reopens the named hole', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    await upsertPendingScore('ev1', 'tm1', { ...SCORE, holeNumber: 2 });
    await markHoleComplete('ev1', 'tm1', 1);
    await markHoleComplete('ev1', 'tm1', 2);
    await reopenHole('ev1', 'tm1', 1);
    expect(await loadCompletedHoleNumbers('ev1', 'tm1')).toEqual([2]);
  });
});

describe('loadCompletedHoleNumbers', () => {
  it('returns empty when no holes are complete', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    expect(await loadCompletedHoleNumbers('ev1', 'tm1')).toEqual([]);
  });

  it('returns completed hole numbers in order', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    await upsertPendingScore('ev1', 'tm1', { ...SCORE, holeNumber: 3 });
    await markHoleComplete('ev1', 'tm1', 3);
    await markHoleComplete('ev1', 'tm1', 1);
    expect(await loadCompletedHoleNumbers('ev1', 'tm1')).toEqual([1, 3]);
  });
});

// ── loadUnsyncedScores ────────────────────────────────────────────────────────

describe('loadUnsyncedScores', () => {
  it('returns only completed unsynced rows', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    await upsertPendingScore('ev1', 'tm1', { ...SCORE, holeNumber: 2 });
    await markHoleComplete('ev1', 'tm1', 1);
    await markHoleComplete('ev1', 'tm1', 2);
    await markScoresSynced('ev1', 'tm1', await loadUnsyncedScores('ev1', 'tm1'));
    // re-add hole 3 and complete it (unsynced)
    await upsertPendingScore('ev1', 'tm1', { ...SCORE, holeNumber: 3 });
    await markHoleComplete('ev1', 'tm1', 3);
    const unsynced = await loadUnsyncedScores('ev1', 'tm1');
    expect(unsynced.every(s => s.holeNumber === 3)).toBe(true);
  });

  it('does not return incomplete holes (not yet complete)', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    expect(await loadUnsyncedScores('ev1', 'tm1')).toHaveLength(0);
  });
});

// ── markScoresSynced ──────────────────────────────────────────────────────────

describe('markScoresSynced', () => {
  it('makes all completed scores disappear from loadUnsyncedScores', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    await upsertPendingScore('ev1', 'tm1', { ...SCORE, holeNumber: 2 });
    await markHoleComplete('ev1', 'tm1', 1);
    await markHoleComplete('ev1', 'tm1', 2);
    expect(await loadUnsyncedScores('ev1', 'tm1')).toHaveLength(2);
    await markScoresSynced('ev1', 'tm1', await loadUnsyncedScores('ev1', 'tm1'));
    expect(await loadUnsyncedScores('ev1', 'tm1')).toHaveLength(0);
  });

  // Regression: marking every row for the team flagged an in-progress hole as
  // synced, so completing it later never queued it for upload.
  it('leaves a hole that was not in the sent batch unsynced', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    await markHoleComplete('ev1', 'tm1', 1);
    const sent = await loadUnsyncedScores('ev1', 'tm1');
    await upsertPendingScore('ev1', 'tm1', { ...SCORE, holeNumber: 2 }); // in progress
    await markScoresSynced('ev1', 'tm1', sent);
    await markHoleComplete('ev1', 'tm1', 2);
    expect((await loadUnsyncedScores('ev1', 'tm1')).map(s => s.holeNumber)).toEqual([2]);
  });

  it('leaves a hole edited while the sync was in flight unsynced', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    await markHoleComplete('ev1', 'tm1', 1);
    const sent = await loadUnsyncedScores('ev1', 'tm1');
    // Golfer re-enters hole 1 before the server responds.
    await upsertPendingScore('ev1', 'tm1', { ...SCORE, grossScore: 6, clientTimestampMs: SCORE.clientTimestampMs + 1000 });
    await markHoleComplete('ev1', 'tm1', 1);
    await markScoresSynced('ev1', 'tm1', sent);
    const unsynced = await loadUnsyncedScores('ev1', 'tm1');
    expect(unsynced).toHaveLength(1);
    expect(unsynced[0].grossScore).toBe(6);
  });

  it('does not affect a different team', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    await upsertPendingScore('ev1', 'tm2', SCORE);
    await markHoleComplete('ev1', 'tm1', 1);
    await markHoleComplete('ev1', 'tm2', 1);
    await markScoresSynced('ev1', 'tm1', await loadUnsyncedScores('ev1', 'tm1'));
    expect(await loadUnsyncedScores('ev1', 'tm2')).toHaveLength(1);
  });
});

// ── incrementSyncAttempts ─────────────────────────────────────────────────────

describe('incrementSyncAttempts', () => {
  it('increments the attempt counter on completed unsynced rows', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    await markHoleComplete('ev1', 'tm1', 1);
    await incrementSyncAttempts('ev1', 'tm1');
    const row = mockDb._scores.get('tm1:1');
    expect(row?.sync_attempts).toBe(1);
  });

  it('does not increment incomplete (not-yet-complete) rows', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    await incrementSyncAttempts('ev1', 'tm1');
    const row = mockDb._scores.get('tm1:1');
    expect(row?.sync_attempts).toBe(0); // not complete — excluded
  });

  it('does not increment already-synced rows', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    await markHoleComplete('ev1', 'tm1', 1);
    await markScoresSynced('ev1', 'tm1', await loadUnsyncedScores('ev1', 'tm1'));
    await incrementSyncAttempts('ev1', 'tm1');
    const row = mockDb._scores.get('tm1:1');
    expect(row?.sync_attempts).toBe(0); // stays 0 — synced row excluded
  });
});

// ── clearPendingScores ────────────────────────────────────────────────────────

describe('clearPendingScores', () => {
  it('removes all scores for the team', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    await upsertPendingScore('ev1', 'tm1', { ...SCORE, holeNumber: 2 });
    await clearPendingScores('ev1', 'tm1');
    expect(await loadPendingScores('ev1', 'tm1')).toHaveLength(0);
  });

  it('does not affect a different team', async () => {
    await upsertPendingScore('ev1', 'tm1', SCORE);
    await upsertPendingScore('ev1', 'tm2', SCORE);
    await clearPendingScores('ev1', 'tm1');
    expect(await loadPendingScores('ev1', 'tm2')).toHaveLength(1);
  });
});
