import { Platform } from 'react-native';
import * as SQLite from 'expo-sqlite';
import { runMigrations } from './dbMigrations';

// ── Web shim ──────────────────────────────────────────────────────────────────
// expo-sqlite is native-only. On web we back both tables with localStorage:
// event_cache as one key per row (session + deviceId), pending_scores as a
// JSON row array driven by a tiny interpreter for the exact SQL shapes
// store.ts issues (problemList A5 — the old no-op stub silently dropped all
// score entry/sync on web). Anything the interpreter doesn't recognize THROWS,
// so a future store.ts query change fails loudly on web instead of silently
// no-oping. (leaderboard_cache has no queries anywhere — nothing to shim.)

const SCORES_KEY = 'gfp:pending_scores';

type WebScoreRow = Record<string, string | number | null>;

function readScoreRows(): WebScoreRow[] {
  try { return JSON.parse(localStorage.getItem(SCORES_KEY) ?? '[]'); }
  catch { return []; }
}

function writeScoreRows(rows: WebScoreRow[]): void {
  localStorage.setItem(SCORES_KEY, JSON.stringify(rows));
}

// WHERE parser: AND-joined `col = ?` / `col IS NULL` / `col IS NOT NULL`.
// Returns a row predicate; consumes its `?` params from the tail of `params`.
function parseWhere(sql: string, params: unknown[], paramOffset: number) {
  const m = sql.match(/WHERE\s+(.+?)\s*(ORDER BY|$)/is);
  if (!m) return { test: (_r: WebScoreRow) => true };
  let i = paramOffset;
  const tests = m[1].split(/\s+AND\s+/i).map(cond => {
    const c = cond.trim();
    let cm: RegExpMatchArray | null;
    if ((cm = c.match(/^(\w+)\s*=\s*\?$/))) {
      const col = cm[1]; const val = params[i++];
      return (r: WebScoreRow) => r[col] === val;
    }
    if ((cm = c.match(/^(\w+)\s+IS\s+NOT\s+NULL$/i))) {
      const col = cm[1];
      return (r: WebScoreRow) => r[col] !== null && r[col] !== undefined;
    }
    if ((cm = c.match(/^(\w+)\s+IS\s+NULL$/i))) {
      const col = cm[1];
      return (r: WebScoreRow) => r[col] === null || r[col] === undefined;
    }
    throw new Error(`webDb: unsupported WHERE condition on web: ${c}`);
  });
  return { test: (r: WebScoreRow) => tests.every(t => t(r)) };
}

/** Returns how many rows changed, as expo-sqlite's runAsync does. */
function runScoresSql(sql: string, params: unknown[]): number {
  const s = sql.trim();

  if (/^INSERT(\s+OR\s+REPLACE)?\s+INTO\s+pending_scores/i.test(s)) {
    const m = s.match(/pending_scores\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)/is);
    if (!m) throw new Error(`webDb: unparsable INSERT on web: ${s}`);
    const cols = m[1].split(',').map(c => c.trim());
    const vals = m[2].split(',').map(v => v.trim());
    if (cols.length !== vals.length) throw new Error('webDb: INSERT column/value count mismatch');
    let i = 0;
    const row: WebScoreRow = {};
    for (let c = 0; c < cols.length; c++) {
      const v = vals[c];
      if (v === '?') row[cols[c]] = params[i++] as string | number | null;
      else if (/^NULL$/i.test(v)) row[cols[c]] = null;
      else if (/^-?\d+$/.test(v)) row[cols[c]] = Number(v);
      else throw new Error(`webDb: unsupported INSERT value on web: ${v}`);
    }
    const rows = readScoreRows().filter(r => r.id !== row.id); // OR REPLACE
    rows.push(row);
    writeScoreRows(rows);
    return 1;
  }

  if (/^UPDATE\s+pending_scores\s+SET\s+/i.test(s)) {
    const m = s.match(/SET\s+(.+?)\s+WHERE\s/is);
    if (!m) throw new Error(`webDb: unparsable UPDATE on web: ${s}`);
    let i = 0;
    const sets = m[1].split(',').map(a => {
      const at = a.trim();
      let am: RegExpMatchArray | null;
      if ((am = at.match(/^(\w+)\s*=\s*\?$/))) {
        const col = am[1]; const val = params[i++];
        return (r: WebScoreRow) => { r[col] = val as string | number | null; };
      }
      if ((am = at.match(/^(\w+)\s*=\s*\1\s*\+\s*1$/))) {
        const col = am[1];
        return (r: WebScoreRow) => { r[col] = (Number(r[col]) || 0) + 1; };
      }
      throw new Error(`webDb: unsupported UPDATE assignment on web: ${at}`);
    });
    const where = parseWhere(s, params, i);
    const rows = readScoreRows();
    const hits = rows.filter(r => where.test(r));
    for (const r of hits) sets.forEach(set => set(r));
    writeScoreRows(rows);
    return hits.length;
  }

  if (/^DELETE\s+FROM\s+pending_scores/i.test(s)) {
    const where = parseWhere(s, params, 0);
    const rows = readScoreRows();
    const kept = rows.filter(r => !where.test(r));
    writeScoreRows(kept);
    return rows.length - kept.length;
  }

  throw new Error(`webDb: unsupported pending_scores statement on web: ${s}`);
}

function selectScoreRows(sql: string, params: unknown[]): WebScoreRow[] {
  // Rows carry every column, so SELECT projection is just property access by
  // the caller — only WHERE + ORDER BY need interpreting.
  const where = parseWhere(sql, params, 0);
  const rows = readScoreRows().filter(r => where.test(r));
  const byHole = (a: WebScoreRow, b: WebScoreRow) =>
    Number(a.hole_number) - Number(b.hole_number);

  // completed_at is checked first: "ORDER BY completed_at, hole_number" must not
  // fall through to the hole_number branch. Values are ISO-8601 strings, so a
  // lexical compare is chronological; hole_number breaks ties between holes
  // completed in the same millisecond.
  if (/ORDER BY\s+completed_at/i.test(sql)) {
    rows.sort((a, b) => {
      const ac = String(a.completed_at ?? '');
      const bc = String(b.completed_at ?? '');
      return ac === bc ? byHole(a, b) : ac < bc ? -1 : 1;
    });
  } else if (/ORDER BY\s+hole_number/i.test(sql)) {
    rows.sort(byHole);
  } else if (/ORDER BY/i.test(sql)) {
    throw new Error(`webDb: unsupported ORDER BY on web: ${sql}`);
  }
  return rows;
}

const webDb = {
  async execAsync(_sql: string) {},

  async getFirstAsync<T>(sql: string, params: unknown[]): Promise<T | null> {
    if (sql.includes('event_cache')) {
      const raw = localStorage.getItem(`gfp:${params[0]}`);
      return raw !== null ? ({ value: raw } as T) : null;
    }
    if (sql.includes('pending_scores')) {
      return (selectScoreRows(sql, params)[0] as T) ?? null;
    }
    throw new Error(`webDb: unsupported query on web: ${sql}`);
  },

  async runAsync(sql: string, params: unknown[]): Promise<{ changes: number }> {
    if (sql.includes('event_cache')) {
      if (sql.trimStart().toUpperCase().startsWith('DELETE')) {
        localStorage.removeItem(`gfp:${params[0]}`);
      } else {
        // INSERT / INSERT OR REPLACE — key is params[0], value is params[1]
        localStorage.setItem(`gfp:${params[0]}`, params[1] as string);
      }
      return { changes: 1 };
    }
    if (sql.includes('pending_scores')) {
      return { changes: runScoresSql(sql, params) };
    }
    throw new Error(`webDb: unsupported statement on web: ${sql}`);
  },

  async getAllAsync<T>(sql: string, params: unknown[]): Promise<T[]> {
    if (sql.includes('pending_scores')) {
      return selectScoreRows(sql, params) as T[];
    }
    throw new Error(`webDb: unsupported query on web: ${sql}`);
  },
};

type Db = typeof webDb | SQLite.SQLiteDatabase;

let _dbPromise: Promise<Db> | null = null;

export function getDb(): Promise<Db> {
  if (!_dbPromise) {
    if (Platform.OS === 'web') {
      _dbPromise = Promise.resolve(webDb);
    } else {
      _dbPromise = (async () => {
        const db = await SQLite.openDatabaseAsync('gfp.db');
        // WAL can't be switched inside a transaction, so it stays out of the migrations.
        await db.execAsync('PRAGMA journal_mode = WAL;');
        await runMigrations(db);
        return db;
      })();
      // A failed open or migration must not stick for the rest of the session:
      // the next getDb() call tries again instead of replaying the rejection.
      _dbPromise.catch(() => { _dbPromise = null; });
    }
  }
  return _dbPromise;
}
