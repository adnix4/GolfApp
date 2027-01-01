'use strict';
/**
 * Did this pull request bring in a high advisory, or was it already on the base
 * branch? Advisories are published against versions main has shipped for months,
 * so without this one new advisory blocks every open PR, related or not, until
 * the weekly routine installs the fix (2026-12-31: node-forge and ws).
 *
 * An inherited advisory only warns on the PR. It is still loud: pushes to main
 * and the daily pin-drift.yml audit run without --base and fail on it.
 *
 * Pure: scripts/audit-prod.js supplies the lockfiles and audit results.
 * Covered by scripts/__tests__/audit-base.test.js.
 */
const { vulnerable } = require('./security');

/** Every version of `name` a lockfile installs outside devDependencies. */
function prodVersions(lock, name) {
  const versions = new Set();
  for (const [where, entry] of Object.entries((lock && lock.packages) || {})) {
    if (entry.dev || !entry.version) continue;
    // An aliased install lives under the alias but carries its real name.
    if ((entry.name || where.split('node_modules/').pop()) === name) versions.add(entry.version);
  }
  return versions;
}

/**
 * `advisory` ({ source, name, severity, range }) blocks the head. Inherited
 * only when ALL hold; anything unclear counts as introduced:
 *   - it is high. A critical always blocks.
 *   - the base has the same advisory, and had not accepted it. If it had, the
 *     PR deleted the allowlist entry.
 *   - every vulnerable version the head installs is one the base installs too.
 */
function isInherited(advisory, { baseAdvisories, acceptedOnBase, headLock, baseLock }) {
  if (advisory.severity !== 'high') return false;
  const same = baseAdvisories.find((b) => b.source === advisory.source && b.name === advisory.name);
  if (!same || acceptedOnBase(same)) return false;
  const hit = [...prodVersions(headLock, advisory.name)].filter((v) => vulnerable(v, [advisory.range]));
  const onBase = prodVersions(baseLock, advisory.name);
  return hit.length > 0 && hit.every((v) => onBase.has(v));
}

module.exports = { prodVersions, isInherited };
