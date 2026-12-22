/**
 * Scoring helpers for the admin scoring screen.
 *
 * Kept out of the screen so the arithmetic is testable — same reasoning as
 * checkIn.ts and eventStatus.ts.
 */
import { teamHoleGross, aceGolferIds, MAX_GOLFER_HOLE_STROKES, type HoleShots, type ScoringRules } from '@gfp/shared-types';

// Aces are golfers at 1 on their own ball; in a scramble, the team row at 1.
export { aceGolferIds };
export type { HoleShots };

/**
 * Per-golfer counts on a hole, keyed by player id. What a count MEANS depends
 * on the event's format (U8 — packages/shared-types/src/formatScoring.ts):
 *
 * In a scramble everyone hits from the same spot but only the shot the team
 * plays gets recorded, credited to that golfer. So the count is "shots of
 * yours the team used", which is why the counts sum to the team score. A team
 * scoring 4 might read { ann: 2, bo: 1, cal: 1 }.
 *
 * In every other format each golfer plays their own ball and the count is
 * their own strokes. Best Ball takes the lowest; Stroke and Stableford keep
 * each golfer's number (the team row holds the aggregate).
 */
/**
 * One golfer's entry in scores.player_shots: a total typed on this desk, or
 * the { drive, approach, putt } split a golfer's phone recorded.
 */
export type StoredShotEntry = number | { drive?: number; approach?: number; putt?: number };

/** A stored entry's stroke count, whichever shape it is in (0 if unreadable). */
export function storedShotTotal(entry: unknown): number {
  if (typeof entry === 'number') return Number.isInteger(entry) && entry > 0 ? entry : 0;
  if (entry && typeof entry === 'object') {
    const e = entry as Record<string, unknown>;
    const part = (k: string) => (typeof e[k] === 'number' ? (e[k] as number) : 0);
    const total = part('drive') + part('approach') + part('putt');
    return total > 0 ? total : 0;
  }
  return 0;
}

/**
 * Reads a hole's playerShotsJson into per-golfer totals (what this screen's
 * steppers show) plus the raw entries, so a save can keep the splits golfers'
 * phones recorded. Unreadable JSON reads as no breakdown.
 */
export function parseStoredShots(json: string | null | undefined): {
  totals:  HoleShots;
  entries: Record<string, StoredShotEntry>;
} {
  const totals: HoleShots = {};
  const entries: Record<string, StoredShotEntry> = {};
  if (!json) return { totals, entries };
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return { totals, entries }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { totals, entries };
  for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
    const total = storedShotTotal(entry);
    if (total === 0) continue;
    totals[id]  = total;
    entries[id] = entry as StoredShotEntry;
  }
  return { totals, entries };
}

/**
 * The playerShotsJson to save after the desk changed one golfer's total. That
 * golfer (`editedId`) becomes the plain total typed here (the phone shows it
 * as an "Admin" total). Every other golfer keeps the entry already stored, so
 * a phone's split survives an edit to a teammate. Pass null after a split edit
 * (applySplitTap), where the entries already hold the new split. Undefined
 * when no golfer has strokes left.
 */
export function buildShotsJson(
  totals:   HoleShots,
  entries:  Record<string, StoredShotEntry>,
  editedId: string | null,
): string | undefined {
  const out: Record<string, StoredShotEntry> = {};
  for (const [id, total] of Object.entries(totals)) {
    if (total <= 0) continue;
    const stored = entries[id];
    out[id] = id !== editedId && stored !== undefined && storedShotTotal(stored) === total
      ? stored
      : total;
  }
  return Object.keys(out).length > 0 ? JSON.stringify(out) : undefined;
}

// ── Drive / approach / putt split (AW2) ──────────────────────────────────────

export type ShotPart = 'drive' | 'approach' | 'putt';
export const SHOT_PARTS: readonly ShotPart[] = ['drive', 'approach', 'putt'];
export interface ShotSplit { drive: number; approach: number; putt: number }

/** A stored entry's split with missing parts as 0; null for a plain total. */
export function storedSplit(entry: StoredShotEntry | undefined): ShotSplit | null {
  if (!entry || typeof entry !== 'object') return null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 0);
  return { drive: n(entry.drive), approach: n(entry.approach), putt: n(entry.putt) };
}

/**
 * One tap on a golfer's Drive / Approach / Putt stepper. The split awards
 * (Big Hitter, Cup Whisperer, …) only count a golfer's shots that have a
 * split, which a desk total never had, so the desk can now enter it from a
 * paper card the way a phone records it.
 *
 * The golfer's entry becomes a split and their total follows it. A golfer who
 * had only a typed total starts from an empty split: the split replaces that
 * total rather than adding to it. Teammates are untouched. Null when the tap
 * changes nothing (a part already at 0, or the golfer at the stroke cap:
 * `maxStrokes`, the event's per-hole limit where it has one, U8).
 */
export function applySplitTap(
  totals:   HoleShots,
  entries:  Record<string, StoredShotEntry>,
  playerId: string,
  part:     ShotPart,
  delta:    1 | -1,
  maxStrokes = MAX_GOLFER_HOLE_STROKES,
): { totals: HoleShots; entries: Record<string, StoredShotEntry> } | null {
  const current = storedSplit(entries[playerId]) ?? { drive: 0, approach: 0, putt: 0 };
  const next    = { ...current, [part]: current[part] + delta };
  if (next[part] < 0) return null;
  const total = next.drive + next.approach + next.putt;
  if (total > maxStrokes) return null;

  const newTotals  = { ...totals };
  const newEntries = { ...entries };
  if (total === 0) {
    delete newTotals[playerId];
    delete newEntries[playerId];
  } else {
    newTotals[playerId]  = total;
    newEntries[playerId] = next;
  }
  return { totals: newTotals, entries: newEntries };
}

/**
 * Whether every golfer with strokes on the hole has a split. The split awards
 * count each golfer's own split regardless, but Ice Veins (one-putt holes)
 * needs the whole team's putts, and the Awards page counts a hole as missing
 * its split until then (AwardCalculator). False with no strokes at all.
 */
export function holeFullySplit(
  totals:  HoleShots | undefined,
  entries: Record<string, StoredShotEntry> | undefined,
): boolean {
  const ids = Object.keys(totals ?? {}).filter(id => (totals?.[id] ?? 0) > 0);
  return ids.length > 0 && ids.every(id => storedSplit(entries?.[id]) !== null);
}

export function sumPlayerShots(shots: HoleShots | undefined): number {
  if (!shots) return 0;
  return Object.values(shots).reduce((total, n) => total + n, 0);
}

/**
 * The team's gross score for a hole under the event's format.
 *
 * U1: the recorded strokes drive the team score, so entering them has to move
 * the total. This previously read `existingGross ?? playerTotal`, so the first
 * saved score won permanently: every later +/- updated the golfer's own row
 * and left the team total stale, which is what "the strokes don't add in"
 * meant. U8: *how* they drive it is the format's call — a Best Ball hole is
 * the lowest golfer, not the sum. The API recomputes the same way on save, so
 * this is the preview the desk sees while typing.
 *
 * Falling back to the existing gross when no strokes are recorded keeps a
 * score entered directly on the card (or synced from a phone) from being wiped
 * the moment someone clears a golfer's row back to zero.
 *
 * The event's options (U8) count too: Best Ball's balls counted on this hole,
 * and the per-hole cap (`par` is the hole's). A bare format is the defaults.
 *
 * Returns null when there is nothing to save at all.
 */
export function resolveGrossScore(
  format: string | ScoringRules,
  shots: HoleShots | undefined,
  existingGross: number | null | undefined,
  holeNumber = 1,
  par = 4,
): number | null {
  return teamHoleGross(format, shots, holeNumber, par) ?? existingGross ?? null;
}

/**
 * Whether marking this hole complete needs the hole-in-one confirmation.
 *
 * Completing a hole is what publishes it, and on an ace that announces it on
 * every live scoreboard and sends a push notification — neither of which can
 * be recalled. An ace is a once-a-tournament event while a half-entered hole
 * sitting at 1 stroke is routine (it's the state after the first golfer's
 * first tap), so the rare case is the one that gets a confirmation.
 *
 * Only gates completion: reopening a hole publishes nothing and never alerts.
 */
export function needsAceConfirmation(
  complete: boolean,
  format: string,
  grossScore: number | null | undefined,
  shots?: HoleShots,
): boolean {
  if (!complete) return false;
  if (format !== 'Scramble' && shots && Object.keys(shots).length > 0)
    return aceGolferIds(format, shots).length > 0;
  return grossScore === 1;
}
