/**
 * Event-form option constants.
 *
 * These are the human-facing PascalCase tokens used in API requests/responses
 * and in admin/mobile form UI. They are intentionally separate from the
 * lowercase `EventFormat` discriminated union in index.ts, which represents
 * the underlying DB enum.
 *
 * If you add a new format/start type, update both the DB enum and these
 * constants — the labels/hints feed the radio cards and confirmation copy.
 */

/** Format options shown in the admin "Create Event" radio grid. */
export const FORMAT_OPTIONS = ['Scramble', 'Stroke', 'Stableford', 'BestBall'] as const;
export type FormatOption = (typeof FORMAT_OPTIONS)[number];

/**
 * Display labels for every format the API may return.
 * Includes 'Match' for league play even though the event admin form doesn't
 * offer it, so screens that render arbitrary API data still get a clean label.
 */
export const FORMAT_LABELS: Record<string, string> = {
  Scramble:   'Scramble',
  Stroke:     'Stroke Play',
  Stableford: 'Stableford',
  BestBall:   'Best Ball',
  Match:      'Match Play',
};

/** One-line description shown under each radio card in the event form. */
export const FORMAT_HINTS: Record<string, string> = {
  Scramble:   'Team plays the best shot each stroke',
  Stroke:     'Total strokes counted per player',
  Stableford: 'Each golfer earns points vs par; the team adds them up',
  BestBall:   'Best individual score counts per hole',
};

/** Start-type options shown in the admin "Create Event" radio grid. */
export const START_OPTIONS = ['Shotgun', 'TeeTimes'] as const;
export type StartOption = (typeof START_OPTIONS)[number];

export const START_LABELS: Record<string, string> = {
  Shotgun:  'Shotgun Start',
  TeeTimes: 'Tee Times',
};

export const START_HINTS: Record<string, string> = {
  Shotgun:  'All teams begin simultaneously from different holes',
  TeeTimes: 'Teams are assigned scheduled tee times',
};

/** Allowed hole counts for tournament play. */
export const HOLES_OPTIONS = [9, 18] as const;
export type HolesOption = (typeof HOLES_OPTIONS)[number];

/**
 * Display label for the AgeGroup enum used by free-agent registration.
 *
 * Returns null for null/empty input so callers can use `&&` rendering.
 * Falls back to the raw value when the input isn't a known age bucket,
 * which keeps the UI resilient to API additions before the client updates.
 */
export function fmtAgeGroup(v: string | null | undefined): string | null {
  if (!v) return null;
  if (v === 'Under30')    return 'Under 30';
  if (v === 'From30To50') return '30–50';
  if (v === 'Over50')     return 'Over 50';
  return v;
}

/**
 * Hole-challenge types, spelled as the API's ChallengeType enum (keep the two
 * in step). The admin challenge form offers these; screens label them with
 * challengeTypeLabel.
 */
export const CHALLENGE_TYPE_OPTIONS = [
  'ClosestToPin', 'LongestDrive', 'Putting', 'BeatThePro', 'HoleInOne', 'StraightestDrive',
] as const;
export type ChallengeTypeOption = (typeof CHALLENGE_TYPE_OPTIONS)[number];

export const CHALLENGE_TYPE_LABELS: Record<ChallengeTypeOption, string> = {
  ClosestToPin:     'Closest to the Pin',
  LongestDrive:     'Longest Drive',
  Putting:          'Putting',
  BeatThePro:       'Beat the Pro',
  HoleInOne:        'Hole in One',
  StraightestDrive: 'Straightest Drive',
};

/**
 * Display label for a challenge type from the API. Null for null/empty input;
 * an unknown value comes back as-is, so a type added to the API before the
 * client updates still shows something.
 */
export function challengeTypeLabel(v: string | null | undefined): string | null {
  if (!v) return null;
  return (CHALLENGE_TYPE_LABELS as Record<string, string>)[v] ?? v;
}

/**
 * What a challenge's winning measurement is counted in. The admin form takes a
 * bare number, so this is the one place the unit is decided — the form labels
 * its field with it and every winner display appends it. Null where a number
 * means nothing (Beat the Pro, Hole in One) and for a type this build does not
 * know, so an unknown type shows the number as entered rather than a wrong unit.
 */
export const CHALLENGE_UNITS: Record<ChallengeTypeOption, 'ft' | 'yd' | 'putts' | null> = {
  ClosestToPin:     'ft',     // landing spot to the pin
  LongestDrive:     'yd',     // tee to where the drive stopped
  Putting:          'putts',
  BeatThePro:       null,
  HoleInOne:        null,
  StraightestDrive: 'ft',     // distance off the centre line
};

export function challengeUnit(type: string | null | undefined): 'ft' | 'yd' | 'putts' | null {
  if (!type) return null;
  return (CHALLENGE_UNITS as Record<string, 'ft' | 'yd' | 'putts' | null>)[type] ?? null;
}

/** "4.5 ft", "312 yd", "1 putt" / "2 putts", or the bare number when the type has no unit. */
export function formatChallengeMeasurement(value: number, type: string | null | undefined): string {
  const unit = challengeUnit(type);
  if (!unit) return String(value);
  if (unit === 'putts') return `${value} ${value === 1 ? 'putt' : 'putts'}`;
  return `${value} ${unit}`;
}
