/**
 * How a hole is scored under each event format (U8).
 *
 * TypeScript twin of apps/api/Features/Scores/FormatScoring.cs. Change the two
 * in lockstep: the admin desk and the phone use this for the number they show
 * while strokes are being entered, and the server recomputes the stored team
 * score with the C# copy. The server copy is the one that counts, so a mismatch
 * shows up as a hole total that changes on save.
 *
 *   Scramble   — one team ball. The per-golfer counts are "shots of yours the
 *                team used", so they SUM to the team score.
 *   BestBall   — Rules of Golf 23 (four-ball): everyone plays their own ball,
 *                the LOWEST golfer score is the team's score on the hole.
 *   Stroke     — Rule 3.3: individual. The team row holds the aggregate; the
 *                standings are per golfer.
 *   Stableford — Rule 21.1: points per GOLFER against par, summed for the team.
 *                The team row holds the aggregate strokes.
 *
 * The organizer's options (ScoringRules, U8) adjust two of these: a per-hole
 * cap on any one ball, and how many balls a Best Ball hole counts (2 best balls
 * of 4, or 1-2-3 by hole). Every function that takes a format also takes the
 * rules; a bare format string means the options at their defaults. The cases
 * both copies must agree on are in scoringRulesCases.json.
 *
 * Gross only — events carry no handicaps.
 */

/** Per-golfer strokes on a hole, keyed by player id. */
export type HoleShots = Record<string, number>;

/**
 * Most strokes one golfer can have on a hole (the single-ball limit). The
 * server drops a golfer above it (FormatScoring.MaxGolferHoleStrokes), so the
 * steppers stop here rather than let a save lose the golfer.
 */
export const MAX_GOLFER_HOLE_STROKES = 20;

// ── Scoring options (U8) ─────────────────────────────────────────────────────

/** Most strokes one ball counts on a hole. Mirrors ScoringRules.cs MaxHoleScore. */
export const MAX_HOLE_SCORE_OPTIONS = ['None', 'DoubleBogey', 'TripleBogey', 'DoublePar'] as const;
export type MaxHoleScore = typeof MAX_HOLE_SCORE_OPTIONS[number];

/** Balls a Best Ball hole counts. Mirrors ScoringRules.cs BestBallRule. */
export const BEST_BALL_RULE_OPTIONS = ['One', 'Two', 'Three', 'OneTwoThree'] as const;
export type BestBallRule = typeof BEST_BALL_RULE_OPTIONS[number];

export const MAX_HOLE_SCORE_LABELS: Record<MaxHoleScore, string> = {
  None:        'No limit',
  DoubleBogey: 'Double bogey (par + 2)',
  TripleBogey: 'Triple bogey (par + 3)',
  DoublePar:   'Double par',
};

export const BEST_BALL_RULE_LABELS: Record<BestBallRule, string> = {
  One:         'Best ball',
  Two:         '2 best balls',
  Three:       '3 best balls',
  OneTwoThree: '1-2-3 (1, 2, 3 balls in turn)',
};

/** An event's format plus the organizer's options for it. */
export interface ScoringRules {
  format:       string;
  maxHoleScore: MaxHoleScore;
  bestBallRule: BestBallRule;
}

/**
 * The rules for an event. Unknown or missing options are the defaults (no cap,
 * one ball), as on the server: an app build older than an option reads as the
 * default, and the server, which stores the score, still applies it.
 */
export function scoringRules(
  format: string, maxHoleScore?: string | null, bestBallRule?: string | null,
): ScoringRules {
  return {
    format,
    maxHoleScore: (MAX_HOLE_SCORE_OPTIONS as readonly string[]).includes(maxHoleScore ?? '')
      ? maxHoleScore as MaxHoleScore : 'None',
    bestBallRule: (BEST_BALL_RULE_OPTIONS as readonly string[]).includes(bestBallRule ?? '')
      ? bestBallRule as BestBallRule : 'One',
  };
}

function asRules(formatOrRules: string | ScoringRules): ScoringRules {
  return typeof formatOrRules === 'string' ? scoringRules(formatOrRules) : formatOrRules;
}

/**
 * The most one ball counts on a hole of this par, or null for no cap. Never
 * above the single-ball limit. Mirrors ScoringRules.HoleCap.
 */
export function holeCap(rules: ScoringRules, par: number): number | null {
  const cap = rules.maxHoleScore === 'DoubleBogey' ? par + 2
    : rules.maxHoleScore === 'TripleBogey' ? par + 3
    : rules.maxHoleScore === 'DoublePar' ? par * 2
    : null;
  return cap === null ? null : Math.min(Math.max(cap, 1), MAX_GOLFER_HOLE_STROKES);
}

/**
 * How many balls make the team's score on this hole: 1-3 under Best Ball's
 * rule (1-2-3 goes by hole number), 1 for every other format.
 * Mirrors ScoringRules.BallsCounted.
 */
export function ballsCounted(formatOrRules: string | ScoringRules, holeNumber: number): number {
  const rules = asRules(formatOrRules);
  if (rules.format !== 'BestBall') return 1;
  switch (rules.bestBallRule) {
    case 'Two':         return 2;
    case 'Three':       return 3;
    case 'OneTwoThree': return (Math.max(holeNumber, 1) - 1) % 3 + 1;
    default:            return 1;
  }
}

/**
 * Most strokes the steppers let one golfer record on a hole: the event's cap
 * on an own ball ("pick up at double par"), else the single-ball limit. A
 * scramble's per-golfer counts are shots of the team ball, so its cap is on
 * the team score (teamHoleGross), not here.
 */
export function maxGolferStrokes(formatOrRules: string | ScoringRules, par: number): number {
  const rules = asRules(formatOrRules);
  if (rules.format === 'Scramble') return MAX_GOLFER_HOLE_STROKES;
  return holeCap(rules, par) ?? MAX_GOLFER_HOLE_STROKES;
}

/**
 * Each golfer's strokes held to the cap, as the server stores them
 * (FormatScoring.CapShots). Unchanged for a scramble or with no cap.
 */
export function capShots(rules: ScoringRules, par: number, shots: HoleShots | null | undefined): HoleShots {
  const out: HoleShots = { ...(shots ?? {}) };
  const cap = rules.format === 'Scramble' ? null : holeCap(rules, par);
  if (cap === null) return out;
  for (const [id, n] of Object.entries(out)) if (n > cap) out[id] = cap;
  return out;
}

/** Golfers who actually have a score on the hole (a 0 is "not entered", not a score). */
function scoredStrokes(shots: HoleShots | null | undefined): number[] {
  if (!shots) return [];
  return Object.values(shots).filter(n => Number.isFinite(n) && n > 0);
}

/**
 * The team row's gross for a hole under `format`. Null when no golfer has a
 * stroke recorded — the caller decides what an empty hole shows.
 */
export function teamHoleGross(
  formatOrRules: string | ScoringRules, shots: HoleShots | null | undefined,
  holeNumber = 1, par = 4,
): number | null {
  const rules   = asRules(formatOrRules);
  const strokes = scoredStrokes(shots);
  if (strokes.length === 0) return null;
  const cap = holeCap(rules, par);
  if (rules.format === 'Scramble') {
    const used = strokes.reduce((total, n) => total + n, 0);
    return cap === null ? used : Math.min(used, cap);
  }
  const balls = strokes.map(n => (cap === null ? n : Math.min(n, cap)));
  if (rules.format === 'BestBall') {
    return [...balls].sort((x, y) => x - y)
      .slice(0, ballsCounted(rules, holeNumber))
      .reduce((total, n) => total + n, 0);
  }
  return balls.reduce((total, n) => total + n, 0);
}

/**
 * Stableford points for one score against par (Rule 21.1):
 * double bogey or worse 0 · bogey 1 · par 2 · birdie 3 · eagle 4 · albatross 5.
 */
export function stablefordPoints(par: number, strokes: number): number {
  return Math.max(0, par - strokes + 2);
}

/** A team's Stableford points on a hole: each golfer's points, summed. */
export function teamStablefordPoints(shots: HoleShots | null | undefined, par: number): number {
  return scoredStrokes(shots).reduce((total, n) => total + stablefordPoints(par, n), 0);
}

/**
 * Par the team row is measured against: one par per ball it holds. A Stroke /
 * Stableford row aggregates every golfer's strokes, so a foursome of pars on a
 * par 4 is 16 against 16, not 16 against 4. Mirrors FormatScoring.TeamHolePar.
 */
export function teamHolePar(
  formatOrRules: string | ScoringRules, shots: HoleShots | null | undefined, par: number, holeNumber = 1,
): number {
  const rules = asRules(formatOrRules);
  const balls = scoredStrokes(shots).length;
  if (rules.format === 'Stroke' || rules.format === 'Stableford') return balls > 0 ? par * balls : par;
  if (rules.format !== 'BestBall') return par;
  const counted = ballsCounted(rules, holeNumber);
  return par * (balls > 0 ? Math.min(counted, balls) : counted);
}

/**
 * Golfers who holed out in one on their own ball. Always empty in a scramble —
 * there a golfer's "1" is one used shot, and the ace is the team row at 1.
 * Mirrors FormatScoring.FindHoleInOne.
 */
export function aceGolferIds(format: string, shots: HoleShots | null | undefined): string[] {
  if (format === 'Scramble' || !shots) return [];
  return Object.entries(shots).filter(([, n]) => n === 1).map(([id]) => id);
}

/**
 * The golfers whose balls a Best Ball hole counts: the lowest
 * ballsCounted(rules, hole), plus anyone tied with the last of them. Empty for
 * every other format (all balls count, or there's only one) and for an empty
 * hole. Mirrors FormatScoring.CountingPlayers.
 */
export function countingPlayerIds(
  formatOrRules: string | ScoringRules, shots: HoleShots | null | undefined, holeNumber = 1,
): string[] {
  const rules = asRules(formatOrRules);
  if (rules.format !== 'BestBall' || !shots) return [];
  const scored = Object.entries(shots).filter(([, n]) => Number.isFinite(n) && n > 0);
  if (scored.length === 0) return [];
  const sorted = scored.map(([, n]) => n).sort((x, y) => x - y);
  const cutoff = sorted[Math.min(ballsCounted(rules, holeNumber), sorted.length) - 1];
  return scored.filter(([, n]) => n <= cutoff).map(([id]) => id);
}

/**
 * Whether each golfer plays their own ball (everything but Scramble). The
 * scoring screens use it to word the per-golfer counter: "shots used" in a
 * scramble, "strokes" otherwise.
 */
export function isOwnBallFormat(format: string): boolean {
  return format !== 'Scramble';
}

/**
 * The organizer's options in a few words, for the screens that name the
 * format: "2 best balls count · pick up at double par". Empty at the defaults.
 */
export function scoringRulesSummary(rules: ScoringRules): string {
  const parts: string[] = [];
  if (rules.format === 'BestBall') {
    if (rules.bestBallRule === 'Two')         parts.push('2 best balls count');
    if (rules.bestBallRule === 'Three')       parts.push('3 best balls count');
    if (rules.bestBallRule === 'OneTwoThree') parts.push('1, 2, then 3 best balls count');
  }
  if (rules.maxHoleScore === 'DoubleBogey') parts.push('pick up at double bogey');
  if (rules.maxHoleScore === 'TripleBogey') parts.push('pick up at triple bogey');
  if (rules.maxHoleScore === 'DoublePar')   parts.push('pick up at double par');
  return parts.join(' · ');
}
