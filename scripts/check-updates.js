#!/usr/bin/env node
/**
 * Dependency health check for the Golf Fundraiser Pro monorepo.
 *
 * Reports four things and exits non-zero if anything needs attention (plus an
 * advisory when a newer Expo SDK exists — see getSdkUpgrade; never an error):
 *   1. Version mismatches  — a "watchlist" framework package (react,
 *      react-native, etc.) resolving to more than one version across the
 *      workspace. This is the class of bug that broke the web bundle
 *      (react 19.2.0 vs react-dom 19.0.0) and the mobile native tree
 *      (react-native 0.79.2 vs 0.83.6).
 *   2. SDK-managed pins    — packages whose version is chosen by the installed
 *      Expo SDK, NOT by npm. Fetched live from api.expo.dev, so the list can
 *      never go stale the way a hand-maintained table does. For these, npm's
 *      `latest` is noise: it is routinely ahead of what the SDK targets
 *      (npm said react-native 0.87.1 while SDK 57 targets 0.86.3, and
 *      react 19.3.0 while SDK 57 targets 19.2.3). Bumping one desyncs the
 *      native tree from the SDK. Reporting them as ordinary "outdated"
 *      packages is what produced the bad bumps in PR #40 and PR #64.
 *   3. Runtime-tracked pins — packages whose major must track something other
 *      than npm's newest: @types/node follows the Node major this repo runs
 *      (engines.node / CI), @types/react* follow the pinned React minor.
 *   4. Outdated packages   — genuinely actionable updates. Each one's install
 *      `target` is the NEWEST version within its range that has been published
 *      for at least COOLDOWN_HOURS (default 72h), a supply-chain safety
 *      cooldown, so a freshly published (and possibly compromised) version is
 *      never pulled in. A newer, still-fresh release does not block an older
 *      mature one; a package is "held back" only when nothing newer than the
 *      installed version has cleared the cooldown (scripts/lib/cooldown.js).
 *      The JSON's `cooldownCutoff` is the `npm update --before=` value that
 *      makes npm resolve exactly these targets, transitive dependencies too.
 *
 * Report-only: it never touches git or node_modules. Run via:
 *     npm run check-updates                    # full report
 *     npm run check-updates -- --assert-pins   # CI gate, see below
 *     npm run check-updates -- --assert-pins --base=origin/main   # PR gate
 *     npm run check-updates -- --json          # machine-readable
 *
 * --assert-pins is the guard the weekly update routine needs: it fails when a
 * manifest pin or an installed version has drifted away from the SDK target.
 * That turns "a PR quietly bumped react past the SDK" from something a human
 * has to notice into a failing check. It also catches the reverse case, where
 * Expo moves a target within the same SDK (57 moved react-native 0.86.2 ->
 * 0.86.3 with no SDK bump) and our pin silently goes stale.
 *
 * Cooldown grace: when that stale pin's only fix is a release younger than
 * COOLDOWN_HOURS, the repo's own rule forbids installing it yet, so the gate
 * WARNS (⏳, and `coolingDown` in --json) instead of failing. That includes a
 * target that crossed a minor the manifest's ~range cannot reach (`needsPinEdit`).
 * Ahead-of-target or out-of-major drift, and drift with a mature fix available,
 * still fail. See cooldownGrace() in lib/pins.js. The lookup uses `npm view`;
 * if it fails, no grace is given.
 *
 * Inherited drift: `--assert-pins --base=<ref>` (what CI passes on a pull
 * request, and on a push to main with the commit it replaced) fails only on
 * drift the change INTRODUCES. Drift already on <ref>,
 * unchanged, is a warning, so Expo publishing a release does not block every
 * unrelated PR until the weekly routine installs it. Without --base (the
 * daily pin check, local runs) every divergence fails. See inheritedFrom().
 * If <ref> cannot be read, every divergence counts as introduced.
 *
 * Network: SDK data comes from api.expo.dev. If it is unreachable the SDK and
 * runtime sections degrade to a warning and --assert-pins passes rather than
 * failing CI on a network blip; everything else still runs offline.
 *
 * Exit codes:
 *   0  clean (outdated packages are informational)
 *   1  watchlist version mismatch, or (with --assert-pins) a pin divergence
 *   2  the check itself failed to run
 */
'use strict';

const { execSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const {
  candidatesBetween, newestMature, hoursSince, cooldownCutoff, stableParts, compareStable, majorLine,
} = require('./lib/cooldown');
const { criticalFix, vulnerable } = require('./lib/security');
const {
  parseVersion, parseDeclared, auditPins, cooldownGrace, inheritedFrom,
} = require('./lib/pins');

const repoRoot = path.resolve(__dirname, '..');

const argv = process.argv.slice(2);
const args = new Set(argv);
const ASSERT_PINS = args.has('--assert-pins');
const JSON_OUT = args.has('--json');
const BASE_REF = ((argv.find((a) => a.startsWith('--base=')) || '').slice('--base='.length)) || null;

// Packages that MUST resolve to a single version across the monorepo.
// Multiple copies of these cause runtime crashes, not just bloat.
const WATCHLIST = [
  'react',
  'react-dom',
  // Two copies of @types/react make tsc reject every react-native component
  // with TS2786 ("cannot be used as a JSX component"), because react-native's
  // bundled types and a workspace's own types end up on different copies.
  '@types/react',
  '@types/react-dom',
  'react-native',
  'react-native-web',
  'react-native-safe-area-context',
  'react-native-screens',
  'expo',
];

// Supply-chain cooldown: an available update must have been on the registry
// for at least this long before it's treated as installable. Guards against
// pulling in a version published only minutes/hours ago (the window in which a
// compromised release is most likely to still be live). Override with
// UPDATE_COOLDOWN_HOURS for a one-off looser/tighter window.
const COOLDOWN_HOURS = Number(process.env.UPDATE_COOLDOWN_HOURS) || 72;

// The families an Expo SDK pins: expo, expo-*, @expo/*, *-expo (babel-preset-expo,
// jest-expo), react/react-dom, and anything React Native (react-native-*,
// @react-native*/…, @stripe/stripe-react-native). Used only when api.expo.dev
// is unreachable, to withhold these rather than guess.
const SDK_FAMILY = /^(react|react-dom)$|(^|[-/])expo(-|$)|^@expo\/|react-native/;

// Expo's own view of what an SDK targets. These two endpoints are the
// authoritative source — npm's dist-tags are not. GFP_SDK_MAJOR overrides the
// detected SDK, which is how the drift path gets exercised in testing.
const EXPO_VERSIONS_URL = 'https://api.expo.dev/v2/versions/latest';
const expoNativeModulesUrl = (major) => 'https://api.expo.dev/v2/sdks/' + major + '.0.0/native-modules';
const NETWORK_TIMEOUT_MS = Number(process.env.GFP_NET_TIMEOUT_MS) || 10000;

function readLockfile() {
  const lockPath = path.join(repoRoot, 'package-lock.json');
  if (!fs.existsSync(lockPath)) {
    throw new Error('package-lock.json not found — run from the repo root.');
  }
  return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
}

/** Map every installed package name -> Set of versions present in the tree. */
function collectVersions(lock) {
  const versions = new Map();
  for (const [key, meta] of Object.entries(lock.packages || {})) {
    if (!key.includes('node_modules') || !meta.version) continue;
    const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
    if (!versions.has(name)) versions.set(name, new Set());
    versions.get(name).add(meta.version);
  }
  return versions;
}

function checkMismatches(versions) {
  const problems = [];
  for (const name of WATCHLIST) {
    const found = versions.get(name);
    if (found && found.size > 1) {
      problems.push({ name, versions: [...found].sort() });
    }
  }
  return problems;
}

// Why each failed fetchJson call failed, so "could not reach api.expo.dev" can
// say whether it was DNS, a refused connection, a proxy 403 or a timeout. The
// weekly routine's sandbox hit this three weeks running with no clue why.
const fetchErrors = [];

// One request per URL per run: the SDK-upgrade advisory re-reads versions/latest
// after getSdkPins already fetched it, and a failure should be reported once.
const jsonCache = new Map();
function fetchJson(url) {
  if (!jsonCache.has(url)) jsonCache.set(url, fetchJsonUncached(url));
  return jsonCache.get(url);
}

/** GET + parse JSON, returning null on any failure (timeout, non-200, bad body). */
async function fetchJsonUncached(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), NETWORK_TIMEOUT_MS);
  const fail = (reason) => { fetchErrors.push(url + ': ' + reason); return null; };
  try {
    // 'connection: close' matters on Windows: a lingering keep-alive socket is
    // still closing when we exit, which trips a libuv assertion inside npm's
    // wrapper (npm then reports 127 even though this script exited 0).
    const res = await fetch(url, {
      signal: ctl.signal,
      headers: { accept: 'application/json', connection: 'close' },
    });
    if (!res.ok) return fail('HTTP ' + res.status + (res.statusText ? ' ' + res.statusText : ''));
    try {
      return await res.json();
    } catch {
      return fail('response was not JSON');
    }
  } catch (err) {
    if (err && err.name === 'AbortError') return fail('timed out after ' + NETWORK_TIMEOUT_MS + 'ms');
    // undici wraps the socket error: the useful part (ENOTFOUND, ECONNREFUSED,
    // a TLS failure) is on err.cause, while err.message is just "fetch failed".
    const cause = err && err.cause;
    return fail((cause && (cause.code || cause.message)) || (err && err.message) || String(err));
  } finally {
    clearTimeout(timer);
  }
}

/** Expo SDK major actually installed (e.g. 57), from the lockfile. */
function detectExpoSdkMajor(lock) {
  if (process.env.GFP_SDK_MAJOR) return process.env.GFP_SDK_MAJOR;
  const meta = (lock.packages || {})['node_modules/expo'];
  if (!meta || !meta.version) return null;
  return meta.version.split('.')[0];
}

/**
 * Every package whose version the installed Expo SDK dictates, as
 * name -> { range, source }. Combines the native-modules list (RN libraries,
 * expo-* packages) with the react / react-native targets from versions/latest.
 */
async function getSdkPins(sdkMajor) {
  if (!sdkMajor) return null;
  const [nativeModules, versions] = await Promise.all([
    fetchJson(expoNativeModulesUrl(sdkMajor)),
    fetchJson(EXPO_VERSIONS_URL),
  ]);
  if (!nativeModules && !versions) return null;

  const pins = new Map();
  const list = (nativeModules && (nativeModules.data || nativeModules)) || [];
  if (Array.isArray(list)) {
    for (const mod of list) {
      if (mod && mod.npmPackage && mod.versionRange) {
        pins.set(mod.npmPackage, { range: mod.versionRange, source: 'SDK ' + sdkMajor + ' native-modules' });
      }
    }
  }
  const sdk = versions && versions.data && versions.data.sdkVersions
    && versions.data.sdkVersions[sdkMajor + '.0.0'];
  if (sdk && sdk.facebookReactVersion) {
    for (const n of ['react', 'react-dom']) {
      pins.set(n, { range: sdk.facebookReactVersion, source: 'SDK ' + sdkMajor + ' facebookReactVersion' });
    }
  }
  if (sdk && sdk.facebookReactNativeVersion) {
    pins.set('react-native', {
      range: sdk.facebookReactNativeVersion,
      source: 'SDK ' + sdkMajor + ' facebookReactNativeVersion',
    });
  }
  // The `expo` package itself. Expo moves it within an SDK (58.0.x -> ~58.1.0
  // on 2026-11-26, with expo-modules-core 58.2), and until 2026-12-01 nothing
  // here checked it: the apps' "~58.0.25" could never reach 58.1.0 and the
  // report filed it under "major only".
  if (sdk && sdk.expoVersion) {
    pins.set('expo', { range: sdk.expoVersion, source: 'SDK ' + sdkMajor + ' expoVersion' });
  }
  return pins.size > 0 ? pins : null;
}

/**
 * Packages whose major tracks something in THIS repo rather than npm's newest:
 *   @types/node        -> the Node major we declare and run in CI
 *   @types/react(-dom) -> the React minor pinned in the tree
 * Bumping either to npm `latest` types the code against a runtime/library that
 * is not the one actually in use.
 */
/**
 * Advice only: is there an Expo SDK newer than the installed one, and what would
 * moving to it take? React Native and React majors are reported through the SDK
 * on purpose — npm's `latest` for react-native runs ahead of every SDK, so it is
 * not an upgrade anyone can actually take. Returns null when the repo is on the
 * newest SDK or the SDK list could not be read. Never installs anything.
 */
async function getSdkUpgrade(sdkMajor, declared, lock) {
  if (!sdkMajor) return null;
  const versions = await fetchJson(EXPO_VERSIONS_URL);
  const all = versions && versions.data && versions.data.sdkVersions;
  if (!all) return null;

  const current = Number(sdkMajor);
  let next = null;
  let entry = null;
  for (const [key, v] of Object.entries(all)) {
    const major = Number(key.split('.')[0]);
    if (!Number.isInteger(major) || major <= current || (v && v.beta)) continue;
    if (next === null || major > next) { next = major; entry = v || {}; }
  }
  if (next === null) return null;

  const lockPkgs = lock.packages || {};
  const pins = await getSdkPins(String(next));
  const moves = pins
    ? auditPins(pins, declared, lockPkgs).filter((r) => r.diverged)
      .map((r) => ({ name: r.name, installed: r.installed, target: r.range }))
    : [];

  const times = getPublishTimes('expo');
  const released = times && times.get(next + '.0.0');
  const patches = times
    ? [...times.keys()].filter((v) => v.startsWith(next + '.') && !v.includes('-'))
    : [];
  const byVersion = (a, b) => {
    const pa = parseVersion(a);
    const pb = parseVersion(b);
    return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2];
  };
  const installedVersion = (name) => {
    const meta = lockPkgs['node_modules/' + name];
    return (meta && meta.version) || null;
  };

  return {
    from: String(sdkMajor),
    to: String(next),
    releasedAt: released ? released.toISOString() : null,
    ageDays: released ? Math.floor((Date.now() - released.getTime()) / 864e5) : null,
    latestPatch: patches.sort(byVersion).pop() || null,
    reactNative: { from: installedVersion('react-native'), to: entry.facebookReactNativeVersion || null },
    react: { from: installedVersion('react'), to: entry.facebookReactVersion || null },
    releaseNotes: entry.releaseNoteUrl || null,
    moves,
  };
}

function getRuntimePins(lock, rootPkg) {
  const pins = new Map();

  const enginesNode = (rootPkg.engines && rootPkg.engines.node) || '';
  const nodeMajor = (/(\d+)/.exec(enginesNode) || [])[1];
  if (nodeMajor) {
    pins.set('@types/node', {
      range: '^' + nodeMajor + '.0.0',
      source: 'Node ' + nodeMajor + ' (engines.node "' + enginesNode + '")',
    });
  }

  const reactVersion = ((lock.packages || {})['node_modules/react'] || {}).version;
  if (reactVersion) {
    const parts = reactVersion.split('.');
    for (const n of ['@types/react', '@types/react-dom']) {
      pins.set(n, { range: '~' + parts[0] + '.' + parts[1] + '.0', source: 'react ' + reactVersion + ' in tree' });
    }
  }
  return pins;
}

/** Declared dependency pins across the root manifest and every workspace. */
function readDeclaredPins() {
  const manifests = [path.join(repoRoot, 'package.json')];
  for (const group of ['apps', 'packages']) {
    const dir = path.join(repoRoot, group);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir)) {
      const p = path.join(dir, entry, 'package.json');
      if (fs.existsSync(p)) manifests.push(p);
    }
  }
  return parseDeclared(manifests.map((file) => {
    let pkg = null;
    try { pkg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* skip unreadable */ }
    return { where: path.relative(repoRoot, file).split(path.sep).join('/'), pkg };
  }));
}

/**
 * The lockfile and manifests at a git ref (--base), read with `git show` so
 * nothing in the working tree changes. CI checks out the PR head; the base
 * ref must be fetched first (see the SDK Pin Integrity job in ci.yml).
 * Throws when the ref cannot be read — the caller then judges strictly.
 */
function readBaseState(ref) {
  if (!/^[\w./~^-]+$/.test(ref)) throw new Error('unexpected --base value: ' + ref);
  const git = (args) => execFileSync('git', args, {
    cwd: repoRoot, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const show = (p) => JSON.parse(git(['show', ref + ':' + p]));
  const lock = show('package-lock.json');
  const rootPkg = show('package.json');
  const files = git(['ls-tree', '-r', '--name-only', ref, '--', 'apps', 'packages'])
    .split('\n')
    .filter((p) => /^(apps|packages)\/[^/]+\/package\.json$/.test(p));
  const manifests = [{ where: 'package.json', pkg: rootPkg }];
  for (const p of files) {
    let pkg = null;
    try { pkg = show(p); } catch { /* skip unreadable */ }
    manifests.push({ where: p, pkg });
  }
  return { lock, rootPkg, declared: parseDeclared(manifests) };
}


function getOutdated() {
  // Run through a shell so Windows resolves the `npm` wrapper (.cmd) safely.
  // npm outdated exits 1 when anything is outdated, so capture rather than throw.
  // Run from root without workspace flags — that already traverses every workspace.
  let raw = '';
  try {
    raw = execSync('npm outdated --json', {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (err) {
    raw = err.stdout ? err.stdout.toString() : '';
  }
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/**
 * Registry publish timestamps for every version of a package.
 * Returns a Map<version, Date>, or null if the lookup failed. The `time`
 * object also carries `created`/`modified` keys, which we drop.
 */
function getPublishTimes(name) {
  // Defense-in-depth: `name` comes from `npm outdated` (registry data), not user
  // input, but it is interpolated into a shell command below. Validate it against
  // the npm package-name grammar so nothing with shell metacharacters can ever
  // reach the shell; anything unexpected is treated as "no data" (held back).
  if (!/^@?[a-z0-9._/-]+$/i.test(name)) return null;
  let raw = '';
  try {
    // Same shell-through pattern as getOutdated() so Windows resolves npm.cmd.
    raw = execSync('npm view ' + name + ' time --json', {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (err) {
    raw = err.stdout ? err.stdout.toString() : '';
  }
  if (!raw.trim()) return null;
  let obj;
  try { obj = JSON.parse(raw); } catch { return null; }
  if (!obj || typeof obj !== 'object') return null;
  const map = new Map();
  for (const [ver, iso] of Object.entries(obj)) {
    if (ver === 'created' || ver === 'modified') continue;
    const d = new Date(iso);
    if (!Number.isNaN(d.getTime())) map.set(ver, d);
  }
  return map;
}

/**
 * CRITICAL advisories from `npm audit`, as Map<package, [{ title, url, range }]>.
 * Only root advisories (the objects in `via`) whose own package is the one
 * named, so a critical in a dependency is reported against that dependency.
 * Returns null when audit could not run (offline, registry error).
 */
function getCriticalAdvisories() {
  let raw = '';
  try {
    raw = execSync('npm audit --json', { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    raw = err.stdout ? err.stdout.toString() : '';
  }
  let report;
  try { report = JSON.parse(raw); } catch { return null; }
  if (!report || !report.vulnerabilities) return null;
  const out = new Map();
  for (const v of Object.values(report.vulnerabilities)) {
    for (const via of v.via || []) {
      if (typeof via !== 'object' || via.severity !== 'critical' || !via.name || !via.range) continue;
      if (!out.has(via.name)) out.set(via.name, []);
      const list = out.get(via.name);
      if (!list.some((a) => a.url === via.url)) list.push({ title: via.title, url: via.url, range: via.range });
    }
  }
  return out;
}

/** True for node_modules/<name> and apps|packages/<ws>/node_modules/<name>. */
function isDeclaredCopy(lockPath, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('^(?:(?:apps|packages)/[^/]+/)?node_modules/' + esc + '$').test(lockPath);
}

/** Every installed copy of `name` in the lockfile: [{ path, version }]. */
function installedCopies(lock, name) {
  const out = [];
  for (const [key, meta] of Object.entries(lock.packages || {})) {
    if (key === 'node_modules/' + name || key.endsWith('/node_modules/' + name)) {
      if (meta && meta.version) out.push({ path: key, version: meta.version });
    }
  }
  return out;
}

/**
 * Beyond what the declared range allows: the newest mature version in the
 * SAME major (a range edit, e.g. an exact or ~pin left behind) and the newest
 * mature NEWER major, both capped at npm's `latest` so prereleases and
 * experimental tags never count. Before 2026-12-01 both were reported as
 * "major only", which hid same-major pins (@typescript-eslint/* stuck at
 * 8.70.0 next to typescript-eslint 8.74.0) from the weekly routine.
 */
async function beyondRange(info, times) {
  const cur = stableParts(info.current);
  if (!cur || !times || !stableParts(info.latest)) return { rangeEdit: null, major: null };
  const all = [...times.keys()].filter((v) => stableParts(v) && compareStable(v, info.latest) <= 0);
  const floor = stableParts(info.wanted) ? info.wanted : info.current;
  const hoursOf = (v) => hoursSince(times.get(v));
  // "Major" is the caret line: for 0.x the minor is the major (0.35 -> 0.36
  // breaks), so a 0.x minor is reported as a major, never as a range edit.
  const line = majorLine(info.current);
  const sameMajor = candidatesBetween(all, floor, info.latest, (v) => majorLine(v) === line);
  const newerMajor = candidatesBetween(all, floor, info.latest, (v) => majorLine(v) !== line);
  const a = await newestMature(sameMajor, hoursOf, COOLDOWN_HOURS);
  const b = await newestMature(newerMajor, hoursOf, COOLDOWN_HOURS);
  const view = (p) => (p.version ? { version: p.version, age: fmtAge(p.hours) }
    : p.newest ? { version: null, newest: p.newest, eligibleIn: eligibleIn(p.newest, times) } : null);
  return { rangeEdit: view(a), major: view(b) };
}

/** Human age: "9h", "3d". */
function fmtAge(hours) {
  return hours < 48 ? Math.floor(hours) + 'h' : Math.floor(hours / 24) + 'd';
}

/**
 * Cooldown grace for one diverged row (rules in scripts/lib/pins.js). Publish
 * times come from `npm view`; if that fails there is no grace.
 */
function graceFor(row) {
  if (!row.diverged || row.badInstalls.length === 0) return null; // skip the lookup
  return cooldownGrace(row, getPublishTimes(row.name), COOLDOWN_HOURS);
}

/** Hours until `ver` clears the cooldown; null when its publish date is unknown. */
function eligibleIn(ver, times) {
  const hours = hoursSince(times && times.get(ver));
  return hours == null ? null : Math.max(0, Math.ceil(COOLDOWN_HOURS - hours));
}

/**
 * Classify one install-target version against the cooldown.
 *   mature  — true if it's been published for at least COOLDOWN_HOURS
 *   label   — display string with age / "held back" / "unknown" annotation
 * An unknown publish date is treated as NOT mature (fail closed): a version we
 * can't date doesn't get to skip the cooldown.
 */
function describeTarget(ver, times) {
  const when = times && times.get(ver);
  if (!when) return { mature: false, label: ver + ' (publish date unknown — held back)' };
  const hours = (Date.now() - when.getTime()) / 36e5;
  if (hours >= COOLDOWN_HOURS) return { mature: true, label: ver + ' (' + fmtAge(hours) + ' old)' };
  const eta = Math.ceil(COOLDOWN_HOURS - hours);
  return { mature: false, label: ver + ' (' + fmtAge(hours) + ' old — held back, eligible in ' + eta + 'h)' };
}

async function main() {
  const lock = readLockfile();
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const versions = collectVersions(lock);
  const declared = readDeclaredPins();
  const mismatches = checkMismatches(versions);

  const sdkMajor = detectExpoSdkMajor(lock);
  const sdkPins = await getSdkPins(sdkMajor);
  const sdkRows = sdkPins ? auditPins(sdkPins, declared, lock.packages || {}) : [];
  // Both requests can succeed and still yield no pins (an API shape change).
  const sdkError = sdkMajor && !sdkPins
    ? (fetchErrors.length ? fetchErrors.join('; ') : 'api.expo.dev answered but listed no SDK ' + sdkMajor + ' pins')
    : null;
  const runtimeRows = auditPins(getRuntimePins(lock, rootPkg), declared, lock.packages || {});

  // Anything the SDK or the runtime dictates is NOT an ordinary update.
  const managed = new Set([].concat(sdkRows, runtimeRows).map((r) => r.name));
  // Without api.expo.dev we don't know which packages the SDK pins, so withhold
  // every package from the families it normally pins rather than let npm
  // "latest" move them (the 2026-10-09 weekly run treated them as ordinary).
  const sdkUnverifiable = (name) => !!sdkMajor && !sdkPins && SDK_FAMILY.test(name);
  // Drift whose only fix is still inside the cooldown warns instead of failing
  // (see cooldownGrace in lib/pins.js). Everything else that diverged is real drift.
  const allDiverged = [].concat(sdkRows, runtimeRows).filter((r) => r.diverged);
  for (const r of allDiverged) r.cooldown = graceFor(r);
  const coolingDown = allDiverged.filter((r) => r.cooldown);
  const divergences = allDiverged.filter((r) => !r.cooldown);

  // With --base, drift that was already on the base branch, unchanged, warns
  // instead of failing (see inheritedFrom in lib/pins.js): a PR should not be
  // blocked by what Expo published since main last moved. Without --base
  // (the scheduled pin check, local runs) every divergence counts.
  let baseError = null;
  if (BASE_REF && divergences.length > 0) {
    let base = null;
    try {
      base = readBaseState(BASE_REF);
    } catch (err) {
      baseError = 'could not read ' + BASE_REF + ': '
        + String((err.stderr || err.message || err)).trim().split('\n')[0];
    }
    if (base) {
      const baseLockPkgs = base.lock.packages || {};
      // Same SDK major -> the same live pin map. An SDK upgrade PR gets none,
      // so every pin it leaves stale counts as introduced.
      const baseSdkPins = sdkPins && detectExpoSdkMajor(base.lock) === sdkMajor ? sdkPins : null;
      const baseRuntimePins = getRuntimePins(base.lock, base.rootPkg);
      const sdkNames = new Set(sdkRows.map((r) => r.name));
      for (const r of divergences) {
        const pins = sdkNames.has(r.name) ? baseSdkPins : baseRuntimePins;
        const basePin = pins && pins.get(r.name);
        const baseRow = basePin
          ? auditPins(new Map([[r.name, basePin]]), base.declared, baseLockPkgs)[0]
          : null;
        r.inherited = inheritedFrom(r, baseRow, basePin && basePin.range);
      }
    }
  }
  const inherited = divergences.filter((r) => r.inherited);
  const introduced = divergences.filter((r) => !r.inherited);

  // --assert-pins is a pure lockfile+manifest audit, so skip the registry scan:
  // it makes the CI gate fast and independent of npm being reachable. The full
  // report (and --json, which the weekly routine consumes) still scans.
  const scanRegistry = !ASSERT_PINS || JSON_OUT;
  const outdated = scanRegistry ? getOutdated() : {};
  const actionable = [];
  const suppressed = [];
  const heldBack = [];
  // The one cooldown exception: a CRITICAL advisory against an installed copy
  // (lib/security.js). Covers transitive packages too, which npm outdated never lists.
  const critical = scanRegistry ? getCriticalAdvisories() : null;
  const securityCritical = [];
  for (const [name, advisories] of critical || []) {
    const times = getPublishTimes(name);
    const versions = times ? [...times.entries()].map(([version, d]) => ({ version, hours: hoursSince(d) })) : [];
    const ranges = advisories.map((a) => a.range);
    for (const copy of installedCopies(lock, name)) {
      if (!vulnerable(copy.version, ranges)) continue;
      const fix = criticalFix(copy.version, ranges, versions, COOLDOWN_HOURS);
      securityCritical.push({
        name, path: copy.path, installed: copy.version, advisories,
        fix: fix && fix.version ? {
          version: fix.version, age: fmtAge(fix.hours ?? 0), cooldownWaived: fix.waived, sameMajor: fix.sameMajor,
          // update-plan installs a waived fix with --before just past this.
          publishedAt: times && times.get(fix.version) ? times.get(fix.version).toISOString() : null,
        } : null,
        // Direct only for the copy a manifest declaration resolves: the root
        // copy or a workspace-local one. A nested copy under another package
        // is transitive even when the same name is also declared somewhere.
        direct: declared.has(name) && isDeclaredCopy(copy.path, name),
      });
    }
  }
  const criticalFor = (name) => securityCritical.find((s) => s.name === name && s.path === 'node_modules/' + name) || null;

  for (const name of Object.keys(outdated).sort()) {
    const info = Array.isArray(outdated[name]) ? outdated[name][0] : outdated[name];
    if (managed.has(name) || sdkUnverifiable(name)) { suppressed.push(name); continue; }
    const times = getPublishTimes(name);
    // Install target: the newest version in (installed, wanted] that has cleared
    // the cooldown. `latest` is outside the declared range (a major), so it is
    // reported but never decides what gets installed. Before 2026-11-20 the
    // gate timed `latest`: a fresh in-range patch slipped through whenever an
    // old major existed, and a fresh major blocked a mature in-range patch.
    const pick = await newestMature(
      candidatesBetween(times ? [...times.keys()] : [], info.current, info.wanted),
      (v) => hoursSince(times && times.get(v)),
      COOLDOWN_HOURS,
    );
    let target = pick.version;
    // Critical advisory on the installed copy: the fix replaces the normal pick
    // when the normal pick would leave it vulnerable. Only a fix PAST the
    // cooldown becomes `target` (the weekly routine installs targets
    // unattended); a cooldown-waived fix stays in securityCritical and goes to
    // the security PR, which needs the user's approval (scripts/update-plan.js).
    const crit = criticalFor(name);
    let securityFix = null;
    if (crit && crit.fix && (!target || vulnerable(target, crit.advisories.map((a) => a.range)))) {
      securityFix = crit.fix;
      const inRangeFix = stableParts(info.wanted) && compareStable(crit.fix.version, info.wanted) <= 0;
      if (inRangeFix && !crit.fix.cooldownWaived) target = crit.fix.version;
    }
    const beyond = await beyondRange(info, times);
    const isHeld = !!info.wanted && info.wanted !== info.current && !target;
    if (isHeld) heldBack.push(name);
    const wantedT = info.wanted ? describeTarget(info.wanted, times) : null;
    const latestT = (info.latest && info.latest !== info.wanted)
      ? describeTarget(info.latest, times) : null;
    // A newer in-range release still cooling down while the older `target` goes in.
    const newerHeldBack = target && info.wanted && target !== info.wanted
      ? { version: info.wanted, eligibleIn: eligibleIn(info.wanted, times) }
      : null;
    actionable.push({
      name,
      current: info.current || null,
      wanted: info.wanted || null,
      latest: info.latest || null,
      target: target || null,
      newerHeldBack,
      dependent: info.dependent || null,
      heldBack: isHeld,
      // Same-major version the declared range cannot reach: a manifest range edit.
      rangeEdit: beyond.rangeEdit,
      // Newest mature newer major (reported, never applied automatically).
      major: beyond.major,
      // Set when a CRITICAL advisory forces this move; cooldownWaived says
      // whether the fix is younger than the cooldown.
      securityFix,
      label: [
        securityFix ? '⚠ CRITICAL advisory — fix ' + securityFix.version + ' (' + securityFix.age
          + (securityFix.cooldownWaived ? ', cooldown WAIVED — security PR, needs approval' : '') + ')' : null,
        target ? 'install ' + target + (target === info.wanted ? '' : ' (newest past the cooldown)')
          : isHeld ? 'nothing past the cooldown yet' : 'no in-range update',
        beyond.rangeEdit && beyond.rangeEdit.version ? 'same-major ' + beyond.rangeEdit.version + ' needs a range edit (' + beyond.rangeEdit.age + ')'
          : beyond.rangeEdit ? 'same-major ' + beyond.rangeEdit.newest + ' cooling down' : null,
        beyond.major && beyond.major.version ? 'major ' + beyond.major.version + ' (' + beyond.major.age + ')' : null,
        wantedT ? 'wanted ' + wantedT.label : null,
        latestT ? 'latest ' + latestT.label : null,
      ].filter(Boolean).join(', '),
    });
  }

  // Advisory only, so it rides with the registry scan and stays out of the
  // fast --assert-pins gate. It never affects the exit code.
  const sdkUpgrade = scanRegistry && sdkPins ? await getSdkUpgrade(sdkMajor, declared, lock) : null;

  const failed = mismatches.length > 0 || (ASSERT_PINS && introduced.length > 0);
  // A drifted SDK pin whose manifest range cannot reach the target: fixing it
  // takes an apps/*/package.json edit, not just an in-range install.
  const needsPinEdit = (r) => r.badDecls.length > 0;

  if (JSON_OUT) {
    console.log(JSON.stringify({
      sdkMajor,
      sdkDataAvailable: !!sdkPins,
      // Why sdkDataAvailable is false; null when it is true.
      sdkError,
      // A newer Expo SDK and what moving to it would change; null when none.
      sdkUpgrade,
      mismatches,
      sdkManaged: sdkRows,
      runtimeTracked: runtimeRows,
      // Every drift that is fixable now (past the cooldown), each with
      // needsPinEdit and inherited. The weekly routine fixes ALL of these,
      // inherited or not; only `introduced` ones fail --assert-pins --base.
      divergences: divergences.map((r) => ({
        ...r, needsPinEdit: needsPinEdit(r), inherited: !!r.inherited,
      })),
      base: BASE_REF,
      // Why --base could not be used (everything was then judged strictly).
      baseError,
      introduced: introduced.map((r) => r.name),
      inherited: inherited.map((r) => r.name),
      coolingDown: coolingDown.map((r) => ({
        name: r.name, installed: r.installed, range: r.range,
        target: r.cooldown.target, hours: r.cooldown.hours, eligibleIn: r.cooldown.eligibleIn,
        needsPinEdit: r.cooldown.needsPinEdit,
      })),
      actionable,
      heldBack,
      // Installed copies (direct or transitive) hit by a CRITICAL advisory, each
      // with the fix. A cooldownWaived fix is never a `target`: it goes to the
      // security PR (npm run update-plan -- apply-security), which the user
      // approves; nothing else skips the cooldown.
      securityCritical,
      auditAvailable: critical !== null,
      // Only filled when sdkDataAvailable is false: updates withheld because
      // the SDK's targets for them could not be checked.
      sdkUnverified: suppressed.filter(sdkUnverifiable),
      cooldownHours: COOLDOWN_HOURS,
      // Pass to `npm update --before=` so npm resolves each `target` above, and
      // every transitive dependency, as the registry stood COOLDOWN_HOURS ago.
      cooldownCutoff: cooldownCutoff(COOLDOWN_HOURS),
      ok: !failed,
    }, null, 2));
    process.exitCode = failed ? 1 : 0;
    return;
  }

  console.log('\n=== Dependency health check ===\n');

  // 1. Version mismatches (critical)
  if (mismatches.length === 0) {
    console.log('✓ Version consistency: all watchlist packages resolve to a single version.');
  } else {
    console.log('✗ Version MISMATCH — these must be a single version across the monorepo:');
    for (const m of mismatches) {
      console.log('    ' + m.name + ': ' + m.versions.join('  vs  '));
    }
    console.log('  Fix: align the pins and add a root "overrides" entry, then regenerate package-lock.json.');
  }

  // 2. SDK-managed pins.
  console.log('');
  if (!sdkMajor) {
    console.log('• SDK-managed pins: expo not found in the lockfile — skipped.');
  } else if (!sdkPins) {
    console.log('⚠ SDK-managed pins: could not reach api.expo.dev — cannot verify Expo SDK ' + sdkMajor + ' targets.');
    console.log('  Reason: ' + sdkError);
    console.log('  Expo, React and React Native updates are withheld from the list below until this succeeds.');
  } else {
    console.log('• SDK-managed by Expo SDK ' + sdkMajor + ' — npm "latest" does NOT apply to these:');
    for (const r of sdkRows) {
      const mark = r.cooldown ? '⏳' : (r.okInstalled === false ? '✗' : (r.okInstalled === null ? '?' : '✓'));
      let note;
      if (r.cooldown) note = '  SDK ' + sdkMajor + ' wants ' + r.range + '; ' + r.cooldown.target
        + ' is ' + r.cooldown.hours + 'h old — held back by the ' + COOLDOWN_HOURS + 'h cooldown';
      else if (r.okInstalled === false) note = '  ← DRIFTED, SDK ' + sdkMajor + ' wants ' + r.range;
      else if (r.okInstalled === null) note = '  (cannot compare against "' + r.range + '")';
      else note = ' (SDK target ' + r.range + ')';
      console.log('    ' + mark + ' ' + r.name + ' ' + r.installed + note);
      for (const d of r.badDecls) {
        console.log('        ✗ ' + d.where + ' declares "' + d.range + '" — outside the SDK target');
      }
    }
  }

  // 2b. A newer SDK, as advice. Upgrading is a manual project, never automatic.
  if (sdkUpgrade) {
    const u = sdkUpgrade;
    const age = u.ageDays === null ? 'release date unknown' : 'released ' + u.ageDays + 'd ago';
    const jump = (label, j) => (j.to && j.from !== j.to ? label + ' ' + j.from + ' → ' + j.to : null);
    console.log('');
    console.log('• Expo SDK ' + u.to + ' is available (' + age
      + (u.latestPatch ? ', latest ' + u.latestPatch : '') + ') — NOT applied:');
    const jumps = [jump('React Native', u.reactNative), jump('React', u.react)].filter(Boolean);
    console.log('    ' + jumps.concat(u.moves.length + ' SDK-managed package(s) would move').join(', ') + '.');
    for (const m of u.moves) {
      console.log('      ' + m.name + ' ' + m.installed + ' → ' + m.target);
    }
    if (u.releaseNotes) console.log('    Release notes: ' + u.releaseNotes);
    console.log('    Preview: GFP_SDK_MAJOR=' + u.to + ' npm run check-updates');
  }

  // 3. Runtime-tracked pins.
  console.log('');
  if (runtimeRows.length === 0) {
    console.log('• Runtime-tracked pins: none resolved.');
  } else {
    console.log('• Runtime-tracked — these follow this repo, not npm latest:');
    for (const r of runtimeRows) {
      const mark = r.okInstalled === false ? '✗' : (r.okInstalled === null ? '?' : '✓');
      const note = r.okInstalled === false
        ? '  ← DRIFTED, should match ' + r.range
        : ' (tracks ' + r.source + ')';
      console.log('    ' + mark + ' ' + r.name + ' ' + r.installed + note);
      for (const d of r.badDecls) {
        console.log('        ✗ ' + d.where + ' declares "' + d.range + '" — outside ' + r.range);
      }
    }
  }

  // 4. Genuinely actionable updates.
  console.log('');
  if (!scanRegistry) {
    console.log('• Update scan skipped (--assert-pins audits pins only).');
  } else if (actionable.length === 0) {
    console.log('✓ Outdated packages: none actionable.');
  } else {
    console.log('• ' + actionable.length + ' actionable update(s) (each installs the newest version at least '
      + COOLDOWN_HOURS + 'h old):');
    for (const a of actionable) {
      const loc = a.dependent ? ' (' + a.dependent + ')' : '';
      console.log('    ' + a.name + ': ' + (a.current || '—') + ' → ' + a.label + loc);
    }
    const partial = actionable.filter((a) => a.newerHeldBack);
    if (heldBack.length > 0) {
      console.log('\n  ⏳ ' + heldBack.length + ' package(s) with nothing past the ' + COOLDOWN_HOURS
        + 'h cooldown yet — do NOT install: ' + heldBack.join(', ') + '.');
    }
    if (partial.length > 0) {
      console.log('  ⏳ Newer releases still cooling down (the newest mature version goes in instead): '
        + partial.map((a) => a.name + ' ' + a.newerHeldBack.version).join(', ') + '.');
    }
    if (heldBack.length === 0 && partial.length === 0) {
      console.log('\n  ✓ Every actionable update is past the ' + COOLDOWN_HOURS + 'h cooldown.');
    }
    console.log('  Install with: npm update <names> --workspaces --include-workspace-root --legacy-peer-deps --before='
      + cooldownCutoff(COOLDOWN_HOURS));
    const edits = actionable.filter((a) => a.rangeEdit && a.rangeEdit.version);
    if (edits.length > 0) {
      console.log('  ↑ Same-major releases the declared range cannot reach (edit the range, then install with --before): '
        + edits.map((a) => a.name + ' ' + a.rangeEdit.version).join(', ') + '.');
    }
  }
  if (scanRegistry) {
    console.log('');
    if (critical === null) {
      console.log('⚠ Critical-advisory check: npm audit could not run, so no cooldown exception was considered.');
    } else if (securityCritical.length === 0) {
      console.log('✓ No CRITICAL advisories against installed packages (the only reason to skip the cooldown).');
    } else {
      console.log('✗ CRITICAL advisories — the one case where the ' + COOLDOWN_HOURS + 'h cooldown is waived:');
      for (const s of securityCritical) {
        console.log('    ' + s.name + ' ' + s.installed + ' (' + s.path + ') — ' + s.advisories.map((a) => a.title + ' ' + a.url).join('; '));
        console.log('      ' + (s.fix ? 'fix: ' + s.fix.version + ' (' + s.fix.age + (s.fix.cooldownWaived ? ', cooldown WAIVED — security PR: npm run update-plan -- apply-security' : '') + ')'
          : 'no fixed release yet'));
      }
    }
  }
  if (suppressed.length > 0) {
    console.log('\n  ℹ ' + suppressed.length + ' package(s) hidden from the list above because their '
      + 'version is dictated by the SDK or this repo runtime, not by npm'
      + (sdkPins || !sdkMajor ? '' : ' (or the SDK could not be checked)') + ':');
    console.log('      ' + suppressed.join(', '));
    console.log('    npm reports newer versions for these. Installing one desyncs the app. Do not.');
  }

  // 5. Pin gate.
  console.log('');
  if (coolingDown.length > 0) {
    console.log('⏳ Pin drift held back by the ' + COOLDOWN_HOURS + 'h cooldown (warning, not a failure):');
    for (const r of coolingDown) {
      console.log('    ' + r.name + ' — wants ' + r.range + ', installed ' + r.installed + '; '
        + r.cooldown.target + ' is ' + r.cooldown.hours + 'h old, installable in ' + r.cooldown.eligibleIn + 'h'
        + (r.cooldown.needsPinEdit
          ? ' — then edit ' + r.badDecls.map((d) => d.where + ' ("' + d.range + '")').join(', ')
            + ' to ' + r.range + '; an in-range update cannot reach it.'
          : '.'));
    }
    console.log('  Install these once they clear the cooldown (the weekly routine does). Until then CI passes.');
    console.log('');
  }
  // Say which of the two things actually drifted: the installed copy, or a
  // manifest declaring something the SDK does not target (the PR #64 shape).
  const printDrift = (list) => {
    for (const d of list) {
      const why = [];
      if (d.badInstalls.length > 0) {
        why.push('installed ' + [...new Set(d.badInstalls.map((b) => b.version))].join(', '));
      }
      for (const b of d.badDecls) why.push(b.where + ' declares "' + b.range + '"');
      console.log('    ' + d.name + ' — ' + d.source + ' wants ' + d.range + '; ' + why.join('; ')
        + (needsPinEdit(d) ? ' (needs a manifest pin edit)' : ''));
    }
  };
  if (baseError) {
    console.log('⚠ --base: ' + baseError + ' — judging every divergence as introduced.');
    console.log('');
  }
  if (inherited.length > 0) {
    console.log('⚠ Pin drift inherited from ' + BASE_REF + ' (warning, not a failure — this branch did not cause it):');
    printDrift(inherited);
    console.log('  ' + BASE_REF + ' itself fails this check until it is fixed; the weekly routine fixes it.');
    console.log('');
  }
  if (divergences.length === 0) {
    if (sdkPins && coolingDown.length === 0) {
      console.log('✓ Pin integrity: every SDK-managed and runtime-tracked package matches its target.');
    } else if (sdkPins) {
      console.log('✓ Pin integrity: no drift beyond the cooldown hold above.');
    }
  } else if (introduced.length === 0) {
    console.log('✓ Pin integrity: this branch introduces no drift beyond what ' + BASE_REF + ' already has.');
  } else {
    console.log('✗ Pin integrity: ' + introduced.length + ' package(s) have drifted from their target'
      + (BASE_REF && !baseError ? ' (new or changed against ' + BASE_REF + ')' : '') + ':');
    printDrift(introduced);
    console.log(ASSERT_PINS
      ? '  Failing because --assert-pins was passed.'
      : '  Re-run with --assert-pins to make this a hard failure.');
  }

  console.log('');
  process.exitCode = failed ? 1 : 0;
}

main().catch((err) => {
  console.error('check-updates failed:', err.message);
  process.exitCode = 2;
});
