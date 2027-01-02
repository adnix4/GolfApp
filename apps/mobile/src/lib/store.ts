import { Platform } from 'react-native';
import { uuid } from 'expo';
import { getDb } from './db';
import { clearSessionToken, readSessionToken, writeSessionToken } from './sessionToken';
import type { JoinEventResponse, PendingScore, PlayerShotEntry, TeamHoleScore } from './api';

const DEVICE_KEY  = 'gfp:deviceId';
const CARD_KEY    = 'gfp:cardId';
const SESSION_KEY = 'gfp:session';

// ── Device ID ──────────────────────────────────────────────────────────────

// The device ID lets a verified phone rejoin without a new email code, so it has
// to be unguessable (EA9; it used Math.random). Phones that already have an ID
// keep it, or every golfer would have to verify again.
function newId(prefix: string): string {
  if (Platform.OS !== 'web') return `${prefix}-${uuid.v4()}`;
  // Not crypto.randomUUID: browsers hide it on plain-http pages (a LAN address).
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return `${prefix}-${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}`;
}

async function getOrCreateId(key: string, prefix: string): Promise<string> {
  const db  = await getDb();
  const row = await db.getFirstAsync<{ value: string }>(
    'SELECT value FROM event_cache WHERE key = ?', [key],
  );
  if (row) return row.value;
  const id = newId(prefix);
  await db.runAsync(
    'INSERT INTO event_cache (key, value) VALUES (?, ?)', [key, id],
  );
  return id;
}

export function getDeviceId(): Promise<string> {
  return getOrCreateId(DEVICE_KEY, 'mob');
}

let cardId: Promise<string> | null = null;

/**
 * Names this phone on its scorecard QR, where anyone nearby can read it. It is
 * separate from the device ID, which lets a phone rejoin without an email code.
 * Syncs send it too, so the server knows a card the desk imported came from this
 * phone. Shared promise: the QR and a sync asking at once must get the same ID.
 * Undefined if storage fails; the card and the sync both work without it.
 */
export async function getCardId(): Promise<string | undefined> {
  try {
    return await (cardId ??= getOrCreateId(CARD_KEY, 'card'));
  } catch {
    cardId = null;
    return undefined;
  }
}

// ── Session ────────────────────────────────────────────────────────────────

// The token goes to the secure store and the rest to SQLite (EA10). If the secure
// store refuses it (or on web), it stays in the row: losing it would sign the
// golfer out mid-round.
export async function saveSession(data: JoinEventResponse): Promise<void> {
  const secured = !!data.sessionToken && await writeSessionToken(data.sessionToken);
  const db = await getDb();
  await db.runAsync(
    'INSERT OR REPLACE INTO event_cache (key, value) VALUES (?, ?)',
    [SESSION_KEY, JSON.stringify(secured ? { ...data, sessionToken: '' } : data)],
  );
}

export async function loadSession(): Promise<JoinEventResponse | null> {
  const db  = await getDb();
  const row = await db.getFirstAsync<{ value: string }>(
    'SELECT value FROM event_cache WHERE key = ?', [SESSION_KEY],
  );
  if (!row) return null;
  const saved = JSON.parse(row.value) as JoinEventResponse;
  if (!saved.sessionToken) {
    return { ...saved, sessionToken: await readSessionToken() ?? '' };
  }
  // Saved by a build that kept the token in the row: move it, keep the session.
  if (Platform.OS !== 'web') {
    try { await saveSession(saved); } catch { /* still in the row; next load tries again */ }
  }
  return saved;
}

export async function clearSession(): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM event_cache WHERE key = ?', [SESSION_KEY]);
  await clearSessionToken();
}

// ── Pending Scores ─────────────────────────────────────────────────────────

// One row per hole per team — id is deterministic so INSERT OR REPLACE is
// always a clean upsert without manual delete logic.
export async function upsertPendingScore(
  eventId: string,
  teamId:  string,
  score:   PendingScore,
): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT OR REPLACE INTO pending_scores
       (id, event_id, team_id, hole_number, gross_score, putts,
        player_shots, created_at, synced_at, sync_attempts, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL)`,
    [
      `${teamId}:${score.holeNumber}`,
      eventId,
      teamId,
      score.holeNumber,
      score.grossScore,
      score.putts ?? null,
      score.playerShots && Object.keys(score.playerShots).length > 0
        ? JSON.stringify(score.playerShots)
        : null,
      new Date(score.clientTimestampMs).toISOString(),
    ],
  );
}

// Score writes run one at a time: a retry of an older tap must not land on top of
// a newer one, Hole Complete must see every tap before it, and a tap must not
// land between a merge's read and its writes. Never nest two of these.
let scoreWrites: Promise<unknown> = Promise.resolve();
function inOrder<T>(write: () => Promise<T>): Promise<T> {
  const run = scoreWrites.then(write);
  scoreWrites = run.catch(() => {});
  return run;
}

// Holes whose latest score never reached SQLite. The row, if there is one, holds
// an OLDER score, so completing it as it stands would send the wrong number.
const unsavedHoles = new Set<string>();
const SAVE_RETRY_MS = 150;

/** Saves a score, retrying once. False: it is only on screen — tell the golfer (EA6). */
export function saveScore(eventId: string, teamId: string, score: PendingScore): Promise<boolean> {
  const id = `${teamId}:${score.holeNumber}`;
  return inOrder(async () => {
    try {
      try {
        await upsertPendingScore(eventId, teamId, score);
      } catch {
        await new Promise(r => setTimeout(r, SAVE_RETRY_MS));
        await upsertPendingScore(eventId, teamId, score);
      }
      unsavedHoles.delete(id);
      return true;
    } catch {
      unsavedHoles.add(id);
      return false;
    }
  });
}

/**
 * Hole Complete: marks the hole ready to send. `shown` is the score on screen; it
 * is saved first when the stored row is missing or behind it. False means nothing
 * will be sent, so the hole must not look done.
 */
export function completeStoredHole(
  eventId: string, teamId: string, holeNumber: number, shown: PendingScore | undefined,
): Promise<boolean> {
  const id = `${teamId}:${holeNumber}`;
  return inOrder(async () => {
    try {
      if (!unsavedHoles.has(id) && await markHoleComplete(eventId, teamId, holeNumber)) return true;
      if (!shown) return false;
      await upsertPendingScore(eventId, teamId, shown);
      unsavedHoles.delete(id);
      return await markHoleComplete(eventId, teamId, holeNumber);
    } catch {
      return false;
    }
  });
}

export async function loadPendingScores(
  eventId: string,
  teamId:  string,
): Promise<PendingScore[]> {
  const db   = await getDb();
  const rows = await db.getAllAsync<{
    hole_number:  number;
    gross_score:  number;
    putts:        number | null;
    player_shots: string | null;
    created_at:   string;
    conflict:     number | null;
  }>(
    `SELECT hole_number, gross_score, putts, player_shots, created_at, conflict
       FROM pending_scores
      WHERE event_id = ? AND team_id = ?
      ORDER BY hole_number`,
    [eventId, teamId],
  );
  return rows.map(r => ({
    holeNumber:        r.hole_number,
    grossScore:        r.gross_score,
    putts:             r.putts,
    playerShots:       r.player_shots ? JSON.parse(r.player_shots) : undefined,
    clientTimestampMs: new Date(r.created_at).getTime(),
    conflict:          r.conflict === 1,
  }));
}

export interface StoredCard {
  scores:    PendingScore[];
  completed: number[];
  synced:    number[];
  /** Holes whose latest score couldn't be written here, so the rest may be behind. */
  unsaved:   Set<number>;
}

/** The whole card at one moment: after every tap before it, and no half-done merge. */
export function loadCard(eventId: string, teamId: string): Promise<StoredCard> {
  return inOrder(async () => {
    const [scores, completed, synced] = await Promise.all([
      loadPendingScores(eventId, teamId),
      loadCompletedHoleNumbers(eventId, teamId),
      loadSyncedHoleNumbers(eventId, teamId),
    ]);
    const mine = [...unsavedHoles].filter(id => id.startsWith(`${teamId}:`));
    return { scores, completed, synced, unsaved: new Set(mine.map(id => Number(id.slice(teamId.length + 1)))) };
  });
}

// Returns only scores not yet confirmed by the server (synced_at IS NULL).
// Used by the background sync task to avoid re-sending already-accepted holes.
//
// Ordered by COMPLETION, not hole number: on a shotgun start the round wraps
// (12, 13, ... 18, 1, 2 ...), so hole order is not the order the golfer played
// them. Completion order also puts the hole just completed last, which is what
// makes "Hole Complete" flush the backlog with the current hole at the end.
// completed_at is an ISO-8601 string (see markHoleComplete), so a string sort
// is chronological.
export async function loadUnsyncedScores(
  eventId: string,
  teamId:  string,
): Promise<PendingScore[]> {
  const db   = await getDb();
  const rows = await db.getAllAsync<{
    hole_number:  number;
    gross_score:  number;
    putts:        number | null;
    player_shots: string | null;
    created_at:   string;
  }>(
    `SELECT hole_number, gross_score, putts, player_shots, created_at
       FROM pending_scores
      WHERE event_id = ? AND team_id = ? AND completed_at IS NOT NULL AND synced_at IS NULL
      ORDER BY completed_at, hole_number`,
    [eventId, teamId],
  );
  return rows.map(r => ({
    holeNumber:        r.hole_number,
    grossScore:        r.gross_score,
    putts:             r.putts,
    playerShots:       r.player_shots ? JSON.parse(r.player_shots) : undefined,
    clientTimestampMs: new Date(r.created_at).getTime(),
  }));
}

// Increments sync_attempts on all unsynced rows — used by background task
// to track total retry count per hole (visible in debug/support queries).
export async function incrementSyncAttempts(
  eventId: string,
  teamId:  string,
): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `UPDATE pending_scores
        SET sync_attempts = sync_attempts + 1
      WHERE event_id = ? AND team_id = ? AND completed_at IS NOT NULL AND synced_at IS NULL`,
    [eventId, teamId],
  );
}

// Marks a single hole as complete, making it eligible for sync and leaderboard release.
// False when the hole has no row to mark.
export async function markHoleComplete(
  eventId:    string,
  teamId:     string,
  holeNumber: number,
): Promise<boolean> {
  const db = await getDb();
  const { changes } = await db.runAsync(
    `UPDATE pending_scores SET completed_at = ?
      WHERE event_id = ? AND team_id = ? AND hole_number = ?`,
    [new Date().toISOString(), eventId, teamId, holeNumber],
  );
  return changes > 0;
}

// Reopens a completed hole for editing. synced_at is left as is: the server
// keeps its value until the golfer changes a shot (upsertPendingScore's INSERT
// OR REPLACE then clears synced_at) and taps Hole Complete again, which is the
// only thing that queues a hole for sync.
export function reopenHole(
  eventId:    string,
  teamId:     string,
  holeNumber: number,
): Promise<void> {
  return inOrder(async () => {
    const db = await getDb();
    await db.runAsync(
      `UPDATE pending_scores SET completed_at = ?
        WHERE event_id = ? AND team_id = ? AND hole_number = ?`,
      [null, eventId, teamId, holeNumber],
    );
  });
}

// Returns hole numbers that have been marked complete (regardless of sync state).
export async function loadCompletedHoleNumbers(
  eventId: string,
  teamId:  string,
): Promise<number[]> {
  const db   = await getDb();
  const rows = await db.getAllAsync<{ hole_number: number }>(
    `SELECT hole_number FROM pending_scores
      WHERE event_id = ? AND team_id = ? AND completed_at IS NOT NULL
      ORDER BY hole_number`,
    [eventId, teamId],
  );
  return rows.map(r => r.hole_number);
}

// Returns hole numbers the server has confirmed. Drives the scorecard's
// pending-vs-synced badge; the complement of these against
// loadCompletedHoleNumbers is what is still owed.
export async function loadSyncedHoleNumbers(
  eventId: string,
  teamId:  string,
): Promise<number[]> {
  const db   = await getDb();
  const rows = await db.getAllAsync<{ hole_number: number }>(
    `SELECT hole_number FROM pending_scores
      WHERE event_id = ? AND team_id = ? AND completed_at IS NOT NULL AND synced_at IS NOT NULL
      ORDER BY hole_number`,
    [eventId, teamId],
  );
  return rows.map(r => r.hole_number);
}

// Called after a successful batch sync with exactly the rows that were sent.
// Only those rows are marked, and only if unchanged since they were read:
// created_at is the client timestamp of the last edit, so a hole re-entered
// while the request was in flight keeps synced_at NULL and goes up next tick.
// (Marking every row for the team used to flag in-progress holes as synced,
// so completing them later never queued them.)
export function markScoresSynced(
  eventId: string,
  teamId:  string,
  sent:    PendingScore[],
): Promise<void> {
  return inOrder(async () => {
    const db  = await getDb();
    const now = new Date().toISOString();
    for (const s of sent) {
      await db.runAsync(
        `UPDATE pending_scores SET synced_at = ?
          WHERE id = ? AND event_id = ? AND created_at = ? AND synced_at IS NULL`,
        [now, `${teamId}:${s.holeNumber}`, eventId, new Date(s.clientTimestampMs).toISOString()],
      );
    }
  });
}

// Merges authoritative server scores (admin corrections / resolved conflicts)
// into the local pending_scores table.
//
// Reconciliation rule: a hole with an unsynced local edit (synced_at IS NULL)
// is left untouched so the golfer never loses a score they just entered — the
// push sync sends it up and the server's conflict detection takes over. Every
// other hole adopts the server's value, marked synced + completed, with the
// conflict flag tracking whether the golfer's proposed value awaits approval.
// The server's per-golfer shots come with it (a split, or an organizer's
// total), so the card shows how the hole was actually played. A server that
// predates playerShots on the pull omits the field: then a breakdown is kept
// only while the gross still matches it.
// Returns true when at least one local row changed (so callers can refresh UI).
export function mergeServerScores(eventId: string, teamId: string, holes: ServerHole[]): Promise<boolean> {
  return inOrder(() => mergeHoles(eventId, teamId, holes));
}

type ServerHole = Pick<TeamHoleScore, 'holeNumber' | 'grossScore' | 'putts' | 'isConflicted' | 'playerShots'>;

async function mergeHoles(eventId: string, teamId: string, holes: ServerHole[]): Promise<boolean> {
  const db = await getDb();
  let changed = false;

  // One read for the whole team instead of a lookup per hole (this runs on
  // every foreground poll).
  const existingRows = await db.getAllAsync<{
    hole_number:  number;
    gross_score:  number;
    player_shots: string | null;
    conflict:     number | null;
    synced_at:    string | null;
  }>(
    `SELECT hole_number, gross_score, player_shots, conflict, synced_at
       FROM pending_scores
      WHERE event_id = ? AND team_id = ?`,
    [eventId, teamId],
  );
  const byHole = new Map(existingRows.map(r => [r.hole_number, r]));

  for (const h of holes) {
    const id = `${teamId}:${h.holeNumber}`;
    const existing = byHole.get(h.holeNumber);

    // Protect an unpushed local edit — keep the golfer's value.
    if (existing && existing.synced_at === null) continue;

    const newConflict = h.isConflicted ? 1 : 0;
    const serverSentShots = h.playerShots !== undefined;
    const serverShots = h.playerShots && Object.keys(h.playerShots).length > 0
      ? JSON.stringify(h.playerShots)
      : null;
    // Already in sync — nothing to write.
    if (existing
        && existing.gross_score === h.grossScore
        && (existing.conflict ?? 0) === newConflict
        && (!serverSentShots || shotsKey(existing.player_shots) === shotsKey(serverShots))) {
      continue;
    }

    // The server's breakdown is authoritative when it sends one. From an older
    // server: only the conflict flag moved → the local breakdown still adds up
    // to this gross, so keep it; an admin-changed gross invalidates it.
    const playerShots = serverSentShots
      ? serverShots
      : existing && existing.gross_score === h.grossScore
        ? existing.player_shots
        : null;

    const now = new Date().toISOString();
    await db.runAsync(
      `INSERT OR REPLACE INTO pending_scores
         (id, event_id, team_id, hole_number, gross_score, putts,
          drive_shots, approach_shots, player_shots,
          created_at, synced_at, sync_attempts, completed_at, conflict)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, 0, ?, ?)`,
      [id, eventId, teamId, h.holeNumber, h.grossScore, h.putts ?? null, playerShots, now, now, now, newConflict],
    );
    changed = true;
  }

  return changed;
}

/** Order-independent identity of a stored player_shots blob, for change detection. */
function shotsKey(raw: string | null): string {
  if (!raw) return '';
  try {
    const shots = JSON.parse(raw) as Record<string, PlayerShotEntry>;
    return Object.keys(shots).sort().map(id => {
      const e = shots[id];
      return typeof e === 'number' ? `${id}=${e}` : `${id}=${e.drive}/${e.approach}/${e.putt}`;
    }).join(',');
  } catch {
    return raw;
  }
}

export function clearPendingScores(
  eventId: string,
  teamId:  string,
): Promise<void> {
  return inOrder(async () => {
    const db = await getDb();
    await db.runAsync(
      'DELETE FROM pending_scores WHERE event_id = ? AND team_id = ?',
      [eventId, teamId],
    );
    for (const id of [...unsavedHoles]) if (id.startsWith(`${teamId}:`)) unsavedHoles.delete(id);
  });
}

// ── Flags (popup "don't show again") ─────────────────────────────────────────
// Stored in event_cache like the session; keys come from dismissKey() in
// @gfp/shared-types, so they are already scoped to one tournament.

export async function getFlag(key: string): Promise<boolean> {
  const db  = await getDb();
  const row = await db.getFirstAsync<{ value: string }>(
    'SELECT value FROM event_cache WHERE key = ?', [key],
  );
  return row?.value === '1';
}

export async function setFlag(key: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('INSERT OR REPLACE INTO event_cache (key, value) VALUES (?, ?)', [key, '1']);
}
