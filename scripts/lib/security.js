'use strict';
/**
 * The ONE exception to the 72h cooldown: a CRITICAL security advisory against
 * the version that is installed now. Waiting three days with a known critical
 * hole open is worse than the risk the cooldown guards against, so for that
 * package — and only that package — the fix may be installed as soon as it
 * exists. Every other update, high-severity fixes included, keeps the cooldown.
 *
 * Even then the move is the SMALLEST one that clears the advisory (the oldest
 * non-vulnerable release, same major when possible), not the newest: a release
 * that is both fresh and further ahead brings in more unvetted change than the
 * fix needs. If a version past the cooldown also clears it, that one wins.
 *
 * Pure: callers pass advisory ranges and dated versions.
 * Covered by scripts/__tests__/security.test.js.
 */
const { stableParts, majorLine, compareStable } = require('./cooldown');

/**
 * Does `version` fall inside an npm advisory range such as "<1.2.3",
 * ">=2.0.0 <2.1.4", "<=0.5.0 || >=1.0.0 <1.0.2", or "*"? null when the
 * range uses syntax this does not understand (callers treat that as
 * "cannot clear the advisory", i.e. fail closed).
 */
function inRange(version, range) {
  if (!stableParts(version)) return null;
  const r = String(range ?? '').trim();
  if (r === '*' || r === '') return true;
  let understood = true;
  const hit = r.split('||').some((set) => {
    const comps = set.trim().split(/\s+/).filter(Boolean);
    return comps.every((c) => {
      const m = /^(<=|>=|<|>|=)?v?(\d+(?:\.\d+){0,2})$/.exec(c);
      if (!m) { understood = false; return false; }
      const want = m[2].split('.').concat(['0', '0']).slice(0, 3).join('.');
      const cmp = compareStable(version, want);
      switch (m[1] || '=') {
        case '<': return cmp < 0;
        case '<=': return cmp <= 0;
        case '>': return cmp > 0;
        case '>=': return cmp >= 0;
        default: return cmp === 0;
      }
    });
  });
  if (hit) return true;
  return understood ? false : null;
}

/** Is `version` vulnerable to any of `ranges`? Unknown syntax counts as vulnerable. */
function vulnerable(version, ranges) {
  return ranges.some((r) => inRange(version, r) !== false);
}

/**
 * Pick the version that fixes a critical advisory.
 *   current        installed version
 *   ranges         vulnerable ranges of the CRITICAL advisories hitting it
 *   versions       [{ version, hours }] published versions (hours null = unknown)
 *   cooldownHours  normal cooldown
 *   ceiling        optional highest version allowed (npm's `latest`)
 * Returns null when `current` is not vulnerable, else
 *   { version, hours, waived, sameMajor } — waived=true when the fix is younger
 *   than the cooldown — or { version: null } when no release fixes it yet.
 */
function criticalFix(current, ranges, versions, cooldownHours, ceiling = null) {
  if (!ranges.length) return null;
  return criticalFixWith(current, (v) => vulnerable(v, ranges), versions, cooldownHours, ceiling);
}

/**
 * Same rule with a predicate instead of ranges — NuGet flags each published
 * version as vulnerable or not rather than publishing a range.
 */
function criticalFixWith(current, isVulnerable, versions, cooldownHours, ceiling = null) {
  if (!stableParts(current) || !isVulnerable(current)) return null;
  const line = majorLine(current);
  const fixes = versions
    .filter((v) => stableParts(v.version)
      // An undated version (unlisted on NuGet, or its date could not be read)
      // is never a fix: the waiver skips the cooldown, not the dating, and an
      // unlisted release is one its maintainer withdrew.
      && v.hours != null
      && compareStable(v.version, current) > 0
      && (!ceiling || !stableParts(ceiling) || compareStable(v.version, ceiling) <= 0)
      && !isVulnerable(v.version))
    .sort((a, b) => compareStable(a.version, b.version));
  if (!fixes.length) return { version: null, hours: null, waived: false, sameMajor: false };
  const mature = (v) => v.hours != null && v.hours >= cooldownHours;
  // Same line = same major, or same 0.minor for 0.x (lib/cooldown majorLine).
  const inMajor = fixes.filter((v) => majorLine(v.version) === line);
  const pool = inMajor.length ? inMajor : fixes;
  // A mature fix needs no exception: take the newest mature one in the pool.
  const matureFixes = pool.filter(mature);
  const pick = matureFixes.length ? matureFixes[matureFixes.length - 1] : pool[0];
  return { version: pick.version, hours: pick.hours, waived: !mature(pick), sameMajor: inMajor.length > 0 };
}

module.exports = { inRange, vulnerable, criticalFix, criticalFixWith };
