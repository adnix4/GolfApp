/**
 * Small English helpers for names and counts the apps put into sentences and
 * screen-reader labels. Strings built inline got these wrong: "1 strokes",
 * "Birdie Hunters's Scorecard".
 */

/**
 * "Ashley's", "Birdie Hunters'". A name ending in s takes a bare apostrophe —
 * team names are usually plurals ("Putt Pirates"), where "Pirates's" reads as
 * a typo.
 */
export function possessive(name: string): string {
  const trimmed = name.trimEnd();
  return /s$/i.test(trimmed) ? `${trimmed}'` : `${trimmed}'s`;
}

/** "1 stroke", "3 strokes", "0 strokes". `many` defaults to `one` + "s". */
export function countLabel(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
