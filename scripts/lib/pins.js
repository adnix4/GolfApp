'use strict';
/**
 * Pure pin-audit logic for scripts/check-updates.js: range matching, the
 * manifest/lockfile audit, the cooldown grace rule, and the inherited-drift
 * rule. No I/O here — callers pass in lockfiles, manifests and publish times —
 * so every rule is covered by scripts/__tests__/pins.test.js.
 */

/** "1.2.3" / "1.2.3-rc.0" -> [1,2,3]; anything else -> null. */
function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(String(v).trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/**
 * Minimal semver range test, deliberately dependency-free.
 *
 * `semver` is only present in this tree as a transitively hoisted copy, so
 * requiring it would make the script break whenever the hoist moves. Expo
 * only ever publishes exact ("0.86.3"), tilde ("~5.7.0") and caret ("^1.2.3")
 * pins, plus the occasional "*", so that is all we need to understand.
 * Anything unrecognised returns null = "cannot judge", never a false failure.
 */
function satisfiesSimple(version, range) {
  if (!version || !range) return null;
  const r = String(range).trim();
  if (r === '*' || r === 'latest' || r === '') return true;

  const got = parseVersion(version);
  if (!got) return null;

  const op = (r[0] === '~' || r[0] === '^') ? r[0] : '=';
  const want = parseVersion(op === '=' ? r : r.slice(1));
  if (!want) return null;

  if (op === '=') return got[0] === want[0] && got[1] === want[1] && got[2] === want[2];
  // Both ~ and ^ require the same major here; ~ additionally pins the minor.
  if (got[0] !== want[0]) return false;
  if (op === '~' && got[1] !== want[1]) return false;
  // Must not be older than the floor the range names.
  if (got[1] < want[1]) return false;
  if (got[1] === want[1] && got[2] < want[2]) return false;
  return true;
}

/**
 * Does a DECLARED manifest range conflict with the SDK's target?
 *
 * A manifest floor at or below the SDK target in the same tilde family is
 * normal and fine: apps/mobile pinning "~57.0.10" while the SDK now targets
 * "~57.0.19" still resolves to 57.0.19. What matters is a manifest demanding
 * a version the SDK does NOT target — a different major/minor, or a floor
 * ABOVE the SDK target. That last case is exactly the PR #64 bug, where the
 * manifests declared react 19.3.0 while SDK 57 targets 19.2.3.
 */
function declaredConflicts(declRange, sdkRange) {
  const decl = parseVersion(String(declRange).replace(/^[~^]/, ''));
  const sdk = parseVersion(String(sdkRange).replace(/^[~^]/, ''));
  if (!decl || !sdk) return false; // cannot judge -> never a false failure

  // Expo names a single exact version (react 19.2.3, react-native 0.86.3).
  // The manifest conflicts only if its range cannot resolve to that version.
  if (!/^[~^]/.test(String(sdkRange))) {
    return satisfiesSimple(String(sdkRange), declRange) === false;
  }

  // Expo names a family (~4.26.0, ~57.0.19). Any member of that family is
  // fine, so compare families and ignore the patch: a manifest pinning
  // "~57.0.10" still resolves to 57.0.19, and "4.26.2" is inside "~4.26.0".
  if (decl[0] !== sdk[0]) return true;
  if (String(sdkRange)[0] === '~' && decl[1] !== sdk[1]) return true;
  return false;
}

/**
 * Declared dependency pins, as name -> [{ where, range }].
 * `manifests` is [{ where: 'apps/mobile/package.json', pkg: <parsed json> }].
 */
function parseDeclared(manifests) {
  const declared = new Map();
  for (const { where, pkg } of manifests) {
    if (!pkg) continue;
    for (const bucket of [pkg.dependencies, pkg.devDependencies, pkg.overrides]) {
      if (!bucket) continue;
      for (const [name, range] of Object.entries(bucket)) {
        if (typeof range !== 'string') continue;
        if (!declared.has(name)) declared.set(name, []);
        declared.get(name).push({ where, range });
      }
    }
  }
  return declared;
}

/**
 * Compare what this repo DECLARES against the pin map, resolving each
 * declaration the way npm does: a workspace's own nested copy first, then the
 * hoisted root copy.
 *
 * Only declared packages are judged. A transitively installed copy is not a
 * pin this repo owns — the root has a hoisted @types/react 19.3.0 pulled in by
 * tooling while every workspace resolves its own 19.2.18, and failing CI over
 * that would be noise. This mirrors `expo install --check`, which also only
 * looks at declared dependencies.
 */
function auditPins(pinMap, declared, lockPkgs) {
  const rows = [];
  const sorted = [...pinMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [name, pin] of sorted) {
    const decls = declared.get(name) || [];
    if (decls.length === 0) continue; // transitive only — not ours to pin

    const sites = [];
    for (const d of decls) {
      const prefix = d.where === 'package.json'
        ? ''
        : d.where.replace(/\/package\.json$/, '') + '/';
      const meta = lockPkgs[prefix + 'node_modules/' + name] || lockPkgs['node_modules/' + name];
      sites.push({ where: d.where, range: d.range, version: meta && meta.version });
    }

    const badInstalls = sites.filter(
      (site) => site.version && satisfiesSimple(site.version, pin.range) === false,
    );
    const badDecls = decls.filter(
      (d) => /^[~^]?\d+\.\d+\.\d+/.test(d.range) && declaredConflicts(d.range, pin.range),
    );
    const resolved = [...new Set(sites.map((site) => site.version).filter(Boolean))];

    rows.push({
      name,
      installed: resolved.join(', ') || '(not installed)',
      range: pin.range,
      source: pin.source,
      okInstalled: badInstalls.length > 0 ? false : (resolved.length > 0 ? true : null),
      badInstalls,
      badDecls,
      diverged: badInstalls.length > 0 || badDecls.length > 0,
    });
  }
  return rows;
}

/**
 * Is `version` BEHIND the target `range`, in the same major? Any lower
 * minor/patch counts, so a target that moves across a minor (expo-observe
 * ~58.0.19 -> ~58.1.0) is still "behind", not "out of family". Ahead of the
 * target, or a different major, is never behind.
 */
function isBehind(version, range) {
  const r = String(range).trim();
  const floor = parseVersion(/^[~^]/.test(r) ? r.slice(1) : r);
  const got = parseVersion(version);
  if (!floor || !got || got[0] !== floor[0]) return false;
  return got[1] < floor[1] || (got[1] === floor[1] && got[2] < floor[2]);
}

/**
 * Is this drift only waiting out the cooldown? (Pin gate vs. cooldown policy.)
 *
 * When Expo moves an SDK target (say expo-router ~57.0.24 -> ~57.0.25), the
 * live pin gate fails every PR at once, yet this repo's own rule forbids
 * installing the new release until it is `cooldownHours` old. Without this, CI
 * is red for ~3 days after every Expo patch with no allowed fix.
 *
 * Grace applies ONLY when all of these hold, so real drift still fails:
 *   - at least one installed copy is off target (manifest-only drift needs no
 *     install, so there is nothing to wait for);
 *   - every installed copy AND every conflicting manifest floor is BEHIND the
 *     target in the same major (isBehind). A target that crossed a minor
 *     (expo-observe ~58.0.19 -> ~58.1.0, 2026-11-26) qualifies: the manifest
 *     must be edited, but not until the release matures, so `needsPinEdit`
 *     tells the weekly routine to make that edit. Ahead-of-target or
 *     out-of-family drift (the PR #40 / PR #64 shapes) never qualifies;
 *   - EVERY published, non-prerelease version that satisfies the target is
 *     younger than `cooldownHours`. If any one is mature, the fix is allowed
 *     now, so the drift is real.
 * `times` is Map<version, Date> from the registry. If it is missing there is
 * no evidence the release is new, so no grace (the gate fails as before).
 *
 * Returns { target, hours, eligibleIn, needsPinEdit } or null.
 */
function cooldownGrace(row, times, cooldownHours, now = Date.now()) {
  // Manifest-only drift (installs already on target) needs no new install, so
  // the cooldown is no reason to wait: it fails.
  if (!row.diverged || row.badInstalls.length === 0) return null;
  const range = String(row.range).trim();
  if (!row.badInstalls.every((b) => isBehind(b.version, range))) return null;
  const declFloor = (d) => String(d.range).trim().replace(/^[~^]/, '');
  if (!row.badDecls.every((d) => isBehind(declFloor(d), range))) return null;

  if (!times) return null;
  const candidates = [...times.entries()]
    .filter(([v]) => !v.includes('-') && satisfiesSimple(v, range) === true);
  if (candidates.length === 0) return null;
  const ages = candidates.map(([v, d]) => ({ v, hours: (now - d.getTime()) / 36e5 }));
  if (ages.some((a) => a.hours >= cooldownHours)) return null;

  const oldest = ages.reduce((a, b) => (a.hours >= b.hours ? a : b));
  return {
    target: oldest.v,
    hours: Math.floor(oldest.hours),
    eligibleIn: Math.ceil(cooldownHours - oldest.hours),
    needsPinEdit: row.badDecls.length > 0,
  };
}

/**
 * Was this drift already on the base branch, unchanged? (Inherited vs. introduced.)
 *
 * Expo publishes on its own schedule, so behind-target drift appears on main
 * with no commit at all, and once its cooldown ends nothing installs it until
 * the next weekly run. Failing every unrelated PR in that window blocks work
 * the PR did not cause (2026-11-29: #198 and everything after it). So
 * --assert-pins --base=<ref> fails only on drift the PR INTRODUCES and warns
 * on drift it merely INHERITS. Push-to-main and the scheduled pin check run
 * without --base and stay strict, so the drift is still loud on main.
 *
 * Inherited ONLY when all of these hold:
 *   - the base judged this package against the SAME target (`baseRange`):
 *     an SDK or Node upgrade PR re-targets everything, and the stale pins it
 *     leaves behind are drift it introduced, even though base "had" them;
 *   - the base already diverged, and every bad install (where + version) and
 *     every bad declaration (where + range) on HEAD was also bad, identically,
 *     on base. A PR that changes a drifted pin in any way owns the result.
 */
function inheritedFrom(row, baseRow, baseRange) {
  if (!row.diverged || !baseRow || !baseRow.diverged) return false;
  if (baseRange == null || String(baseRange) !== String(row.range)) return false;
  const installKey = (s) => s.where + '@' + s.version;
  const declKey = (d) => d.where + '@' + d.range;
  const baseInstalls = new Set(baseRow.badInstalls.map(installKey));
  const baseDecls = new Set(baseRow.badDecls.map(declKey));
  return row.badInstalls.every((s) => baseInstalls.has(installKey(s)))
    && row.badDecls.every((d) => baseDecls.has(declKey(d)));
}

module.exports = {
  parseVersion,
  satisfiesSimple,
  declaredConflicts,
  parseDeclared,
  auditPins,
  isBehind,
  cooldownGrace,
  inheritedFrom,
};
