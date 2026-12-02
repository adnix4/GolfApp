#!/usr/bin/env node
/**
 * NuGet update report for the ASP.NET Core API — the C# twin of
 * scripts/check-updates.js, built for the weekly dependency routine.
 *
 * WHY: until 2026-11-11 the weekly routine was npm-only (its prompt said
 * "apps/api [.NET — ignore for deps]"), so the API's packages sat at their
 * project-creation versions with high advisories. This script tells the
 * routine exactly which NuGet moves it may make, so it never has to reason
 * about versions or hand-edit XML.
 *
 * POLICY (encoded here, not left to the routine):
 *   • Patch updates only (same major.minor) are applied. Minor and major
 *     updates are reported, never applied: ImageSharp 3.1 → 3.2 was a MINOR
 *     and it broke the build by demanding a license key.
 *   • 72h cooldown, same as check-updates.js (UPDATE_COOLDOWN_HOURS overrides):
 *     the target is the NEWEST patch that has been published for at least the
 *     cooldown, so a fresh patch never blocks an older mature one
 *     (scripts/lib/cooldown.js). Unknown or unlisted publish dates fail closed.
 *   • Families move together. Microsoft.AspNetCore.* / EntityFrameworkCore.* /
 *     Extensions.* share one servicing train, and the Npgsql EF provider and
 *     its NetTopologySuite plugin ship as a pair. The family moves to the
 *     highest version past the cooldown for EVERY member; if there is none, the
 *     whole family waits — a half-moved train is how you get NU1605 downgrade
 *     errors. A patch update only ever moves a version up.
 *   • Only exact versions are touched. A floating or ranged PackageReference
 *     is reported and left alone.
 *   • A CRITICAL advisory on the version in use is the only cooldown waiver,
 *     and only with --critical-only (the approval-gated security PR built by
 *     scripts/update-plan.js). Without it, a fix still inside the cooldown is
 *     never applied: the unattended weekly routine runs plain --apply.
 *
 * USAGE
 *   npm run check-updates:nuget                 # human-readable report
 *   npm run check-updates:nuget -- --json       # for the weekly routine
 *   npm run check-updates:nuget -- --apply      # rewrite csproj Version attrs
 *   npm run check-updates:nuget -- --level=minor --critical-only --apply
 *                                               # security PR: CRITICAL fixes only,
 *                                               # cooldown waived when needed
 *
 * --apply edits only the Version="…" attribute of each PackageReference in
 * `applyPatch`, string-exact, leaving line endings and comments untouched.
 *
 * Exit codes:
 *   0  report produced (or dotnet is not installed — dotnetAvailable:false,
 *      so the routine can skip NuGet without failing the npm half)
 *   2  dotnet ran but its output was unusable, or --apply could not edit a file
 */
'use strict';

const { execSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { candidatesBetween, newestMature, familyTarget, stableParts, compareStable } = require('./lib/cooldown');
const { criticalFixWith } = require('./lib/security');

const repoRoot = path.resolve(__dirname, '..');
const PROJECTS = ['apps/api/WebAPI.csproj', 'apps/api-tests/WebAPI.Tests.csproj'];
const COOLDOWN_HOURS = Number(process.env.UPDATE_COOLDOWN_HOURS) || 72;
const NETWORK_TIMEOUT_MS = Number(process.env.GFP_NET_TIMEOUT_MS) || 10000;

const args = new Set(process.argv.slice(2));
const JSON_OUT = args.has('--json');
const APPLY = args.has('--apply');
// --level=minor also moves minors (newest mature version in the same major),
// through the same family / Skia rules. Default stays patch-only for the
// unattended weekly routine; minors are applied by a person who reads the
// release notes (ImageSharp 3.1 -> 3.2 started demanding a license key).
const LEVEL = args.has('--level=minor') ? 'minor' : 'patch';
// --critical-only: applyPatch holds only moves that fix a CRITICAL advisory
// (and the family members that must move with them), cooldown waived when the
// fix is younger. Used for the security PR, which the user approves.
const CRITICAL_ONLY = args.has('--critical-only');

const FAMILIES = [
  { name: 'Microsoft servicing (AspNetCore / EntityFrameworkCore / Extensions)',
    test: (id) => /^Microsoft\.(AspNetCore|EntityFrameworkCore|Extensions)\./i.test(id) },
  { name: 'Npgsql EF provider',
    test: (id) => /^Npgsql\.EntityFrameworkCore\.PostgreSQL(\.|$)/i.test(id) },
];
const familyOf = (id) => FAMILIES.find((f) => f.test(id)) || null;

function sh(cmd) {
  return execSync(cmd, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
  });
}

function dotnetVersion() {
  try {
    return { ok: true, version: sh('dotnet --version').trim() };
  } catch (err) {
    const all = String(err.stderr || err.message || 'dotnet not found');
    // dotnet exists but global.json asks for an SDK this machine lacks: that is
    // a setup error to fix, not "dotnet unavailable", so it fails loudly.
    if (/global\.json|Requested SDK version|compatible \.NET SDK was not found/i.test(all)) {
      let want = '?';
      try { want = JSON.parse(fs.readFileSync(path.join(repoRoot, 'global.json'), 'utf8')).sdk.version; } catch { /* keep ? */ }
      return { ok: false, sdkMismatch: true,
        error: `the .NET SDK global.json requires (${want}) is not installed — install it with dotnet-install --jsonfile global.json` };
    }
    return { ok: false, error: all.split(/\r?\n/)[0].trim() };
  }
}

/** `dotnet list package --outdated` for one project and one mode → Map(id → row). */
function listOutdated(project, mode) {
  const flag = mode === 'patch' ? ' --highest-patch' : mode === 'minor' ? ' --highest-minor' : '';
  let raw;
  try {
    raw = sh(`dotnet list ${project} package --outdated${flag} --format json`);
  } catch (err) {
    throw new Error(`dotnet list package --outdated failed for ${project}:\n${(err.stdout || '') + (err.stderr || '')}`, { cause: err });
  }
  const start = raw.indexOf('{');
  if (start < 0) throw new Error(`dotnet list package produced no JSON for ${project}.`);
  let report;
  try {
    report = JSON.parse(raw.slice(start));
  } catch (err) {
    throw new Error(`dotnet list package output was not valid JSON for ${project}.`, { cause: err });
  }
  if (Array.isArray(report.problems) && report.problems.length > 0) {
    const msgs = report.problems.map((p) => `  • ${p.text || JSON.stringify(p)}`).join('\n');
    throw new Error(`dotnet list package reported problems for ${project}:\n${msgs}`);
  }
  const rows = new Map();
  for (const proj of report.projects || []) {
    for (const fw of proj.frameworks || []) {
      for (const pkg of fw.topLevelPackages || []) rows.set(pkg.id, pkg);
    }
  }
  return rows;
}

function parseVer(v) {
  const m = /^(\d+)\.(\d+)/.exec(v || '');
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

const isExact = (v) => /^\d+(\.\d+){1,3}(-[0-9A-Za-z.-]+)?$/.test(v || '');

const publishCache = new Map();
/** Hours since `id@version` was published on nuget.org; null = unknown (fail closed). */
async function publishedHoursAgo(id, version) {
  const key = `${id.toLowerCase()}@${version.toLowerCase()}`;
  if (publishCache.has(key)) return publishCache.get(key);
  let hours = null;
  try {
    const url = `https://api.nuget.org/v3/registration5-gz-semver2/${id.toLowerCase()}/${version.toLowerCase()}.json`;
    const res = await fetch(url, { signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) });
    if (res.ok) {
      const body = await res.json();
      const t = Date.parse(body.published);
      // nuget.org stamps UNLISTED packages with 1900-01-01: treat as unknown.
      if (body.listed !== false && !Number.isNaN(t) && new Date(t).getUTCFullYear() > 1900) {
        hours = (Date.now() - t) / 3_600_000;
      }
    }
  } catch {
    hours = null;
  }
  publishCache.set(key, hours);
  return hours;
}

/** Every version of `id` on nuget.org (unlisted ones too; publishedHoursAgo
 *  treats those as unknown, so they never qualify). null if unreachable. */
async function listedVersions(id) {
  try {
    const res = await fetch(`https://api.nuget.org/v3-flatcontainer/${id.toLowerCase()}/index.json`,
      { signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) });
    if (!res.ok) return null;
    const body = await res.json();
    return Array.isArray(body.versions) ? body.versions : null;
  } catch {
    return null;
  }
}

const vulnCache = new Map();
// Every advisory lookup that failed. A failed lookup must not read as "no
// CRITICAL advisories" (fail closed): the report says the check is incomplete.
const vulnErrors = [];
/**
 * Map<version, highest advisory severity> for one package from nuget.org's
 * registration index (0 low, 1 moderate, 2 high, 3 critical); versions with no
 * advisory are absent. null when the index cannot be read.
 */
async function versionVulns(id) {
  const key = id.toLowerCase();
  if (vulnCache.has(key)) return vulnCache.get(key);
  let out = null;
  try {
    const get = async (url) => {
      const res = await fetch(url, { signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    };
    const index = await get(`https://api.nuget.org/v3/registration5-gz-semver2/${key}/index.json`);
    out = new Map();
    for (const page of index.items || []) {
      const leaves = page.items || (await get(page['@id'])).items || [];
      for (const leaf of leaves) {
        const entry = leaf.catalogEntry || {};
        const sev = Math.max(-1, ...(entry.vulnerabilities || []).map((v) => Number(v.severity)));
        if (sev >= 0 && entry.version) out.set(entry.version.toLowerCase(), sev);
      }
    }
  } catch (err) {
    out = null;
    vulnErrors.push(`${id}: advisory data unreadable (${String(err.message || err).split('\n')[0]})`);
  }
  vulnCache.set(key, out);
  return out;
}

/** Every package (top-level and transitive) dotnet flags as CRITICAL. */
function criticalPackages(project) {
  try {
    const raw = sh(`dotnet list ${project} package --vulnerable --include-transitive --format json`);
    const report = JSON.parse(raw.slice(raw.indexOf('{')));
    const out = [];
    for (const proj of report.projects || []) {
      for (const fw of proj.frameworks || []) {
        for (const [list, transitive] of [[fw.topLevelPackages, false], [fw.transitivePackages, true]]) {
          for (const p of list || []) {
            const crit = (p.vulnerabilities || []).filter((v) => /critical/i.test(v.severity));
            if (crit.length) out.push({ id: p.id, version: p.resolvedVersion, transitive, advisories: crit.map((v) => v.advisoryurl) });
          }
        }
      }
    }
    return out;
  } catch (err) {
    vulnErrors.push(`${project}: dotnet list --vulnerable failed (${String(err.stderr || err.message || err).split('\n')[0].trim()})`);
    return null;
  }
}

/**
 * Newest version past the cooldown among `versions` that satisfy `keep`,
 * above `current`. { version, age } or { version:null, newest, eligibleIn }.
 */
async function newestMatureWhere(id, current, versions, keep) {
  const list = candidatesBetween(versions ?? [], current, null, keep);
  const pick = await newestMature(list, (v) => publishedHoursAgo(id, v), COOLDOWN_HOURS);
  if (pick.version) return { version: pick.version, age: fmtAge(pick.hours) };
  if (pick.newest) return { version: null, newest: pick.newest, eligibleIn: pick.newestHours == null ? null : Math.max(0, Math.ceil(COOLDOWN_HOURS - pick.newestHours)) };
  return null;
}

function fmtAge(hours) {
  if (hours == null) return 'publish date unknown';
  return hours < 48 ? `${Math.floor(hours)}h old` : `${Math.floor(hours / 24)}d old`;
}

async function buildReport() {
  const restore = [];
  for (const p of PROJECTS) {
    try {
      sh(`dotnet restore ${p} --verbosity quiet`);
    } catch (err) {
      restore.push(`${p}: ${((err.stdout || '') + (err.stderr || '')).trim().split('\n')[0]}`);
    }
  }
  if (restore.length) throw new Error(`dotnet restore failed:\n  ${restore.join('\n  ')}`);

  // id → { id, current, projects:Set, patch, minor, latest }
  const pkgs = new Map();
  for (const project of PROJECTS) {
    const modes = { patch: listOutdated(project, 'patch'), minor: listOutdated(project, 'minor'), latest: listOutdated(project, 'latest') };
    for (const [mode, rows] of Object.entries(modes)) {
      for (const [id, row] of rows) {
        const key = id.toLowerCase();
        if (!pkgs.has(key)) {
          pkgs.set(key, { id, current: row.resolvedVersion, requested: row.requestedVersion, projects: new Set() });
        }
        const entry = pkgs.get(key);
        entry.projects.add(project);
        if (row.latestVersion && row.latestVersion !== row.resolvedVersion) entry[mode] = row.latestVersion;
      }
    }
  }

  const candidates = [];
  const minorAvailable = [];
  const majorAvailable = [];
  const notExact = [];

  const securityCritical = [];
  for (const p of pkgs.values()) {
    const cur = parseVer(p.current);
    const versions = await listedVersions(p.id);
    // Minor and major moves are reported with the newest version that has
    // cleared the cooldown, not npm-style "latest": a fresh release is never
    // presented as the thing to move to.
    if (p.minor) {
      const m = parseVer(p.minor);
      if (m && cur && (m.major !== cur.major || m.minor !== cur.minor)) {
        const mature = await newestMatureWhere(p.id, p.current, versions, (v) => {
          const x = parseVer(v); return !!x && x.major === cur.major && x.minor > cur.minor;
        });
        minorAvailable.push({ id: p.id, current: p.current, version: p.minor, mature });
      }
    }
    if (p.latest) {
      const l = parseVer(p.latest);
      if (l && cur && l.major > cur.major) {
        const mature = await newestMatureWhere(p.id, p.current, versions, (v) => { const x = parseVer(v); return !!x && x.major > cur.major; });
        majorAvailable.push({ id: p.id, current: p.current, version: p.latest, mature });
      }
    }
    // The one cooldown exception: a CRITICAL advisory on the version in use.
    const vulns = await versionVulns(p.id);
    const isCritical = (v) => (vulns?.get(String(v).toLowerCase()) ?? -1) >= 3;
    let critFix = null;
    if (vulns && isCritical(p.current)) {
      const above = (versions ?? []).filter((v) => stableParts(v) && stableParts(p.current) && compareStable(v, p.current) > 0);
      const dated = [];
      for (const v of above) dated.push({ version: v, hours: await publishedHoursAgo(p.id, v) });
      critFix = criticalFixWith(p.current, isCritical, dated, COOLDOWN_HOURS);
      securityCritical.push({ id: p.id, installed: p.current, transitive: false, fix: critFix?.version ? { version: critFix.version, age: fmtAge(critFix.hours), cooldownWaived: critFix.waived } : null });
    }
    // A fix still inside the cooldown is only used with --critical-only.
    const useFix = !!critFix?.version && (!critFix.waived || CRITICAL_ONLY);

    const ceiling = LEVEL === 'minor' ? (p.minor || p.patch) : p.patch;
    if (!ceiling) continue;
    if (!isExact(p.requested)) { notExact.push({ id: p.id, requested: p.requested, version: ceiling }); continue; }
    // The newest version on this line that has cleared the cooldown — not just
    // the highest, which held everything back whenever it was fresh. The line
    // is major.minor for patch level, the major for --level=minor.
    const line = parseVer(p.current);
    const sameLine = (v) => {
      const x = parseVer(v);
      return !!x && !!line && x.major === line.major && (LEVEL === 'minor' || x.minor === line.minor);
    };
    const between = candidatesBetween(versions ?? [ceiling], p.current, ceiling, sameLine);
    const hoursOf = (v) => publishedHoursAgo(p.id, v);
    const pick = await newestMature(between, hoursOf, COOLDOWN_HOURS);
    // A normal pick that is still critically vulnerable yields to the fix.
    if (useFix && (!pick.version || isCritical(pick.version)) && between.includes(critFix.version)) {
      pick.version = critFix.version;
      pick.hours = critFix.hours; // always dated: criticalFixWith skips undated versions
    }
    candidates.push({
      id: p.id,
      from: p.current,
      to: pick.version ?? ceiling,
      latestPatch: ceiling,
      latestPatchHours: pick.newestHours,
      projects: [...p.projects].sort(),
      hours: pick.version ? pick.hours : pick.newestHours,
      mature: !!pick.version,
      candidates: between,
      hoursOf,
      family: familyOf(p.id)?.name || null,
      critical: useFix && pick.version === critFix.version,
    });
  }

  // Transitive packages with a CRITICAL advisory: no PackageReference to edit,
  // so they are reported (fix = pin the patched version directly).
  for (const project of PROJECTS) {
    for (const t of criticalPackages(project) || []) {
      if (!t.transitive || securityCritical.some((s) => s.id.toLowerCase() === t.id.toLowerCase() && s.installed === t.version)) continue;
      const versions = await listedVersions(t.id);
      const vulns = await versionVulns(t.id);
      const isCritical = (v) => (vulns?.get(String(v).toLowerCase()) ?? -1) >= 3;
      const dated = [];
      for (const v of (versions ?? []).filter((x) => stableParts(x) && stableParts(t.version) && compareStable(x, t.version) > 0)) {
        dated.push({ version: v, hours: await publishedHoursAgo(t.id, v) });
      }
      const fix = vulns ? criticalFixWith(t.version, isCritical, dated, COOLDOWN_HOURS) : null;
      securityCritical.push({ id: t.id, installed: t.version, transitive: true, project, advisories: t.advisories,
        fix: fix?.version ? { version: fix.version, age: fmtAge(fix.hours), cooldownWaived: fix.waived } : null });
    }
  }

  // Family rule: the train moves to ONE version every member can take, the
  // highest that has cleared the cooldown for all of them (familyTarget). If
  // there is none, the whole family waits — a split train is NU1605.
  const families = new Map();
  for (const c of candidates) if (c.family) families.set(c.family, [...(families.get(c.family) ?? []), c]);
  for (const [name, members] of families) {
    // A critical fix in one member moves the whole train to that fix (the
    // highest one, if several) — but only if every member can take it. The
    // siblings' copies of that version must be past the cooldown too, unless
    // this is the --critical-only security run; otherwise the family falls
    // back to its normal target (or, with --critical-only, is held).
    const critTargets = members.filter((c) => c.critical).map((c) => c.to).sort(compareStable);
    let target = null;
    let forCritical = false;
    if (critTargets.length) {
      const want = critTargets[critTargets.length - 1];
      if (members.every((c) => c.from === want || c.candidates.includes(want))) {
        const hours = [];
        for (const c of members) hours.push(c.from === want ? Infinity : await c.hoursOf(want));
        if (CRITICAL_ONLY || hours.every((h) => h != null && h >= COOLDOWN_HOURS)) { target = want; forCritical = true; }
      }
    }
    if (!forCritical && !(CRITICAL_ONLY && critTargets.length)) {
      target = await familyTarget(members.map((c) => ({
        id: c.id, current: c.from, candidates: c.candidates, matureVersion: c.mature ? c.to : null, hoursOf: c.hoursOf,
      })), COOLDOWN_HOURS);
    }
    for (const c of members) {
      if (!target) {
        if (c.mature) c.blocked = `family "${name}" has no version past the cooldown for every member`;
        continue;
      }
      if (c.to !== target) { c.to = target; c.hours = await c.hoursOf(target); }
      if (forCritical) { c.mature = true; c.forCritical = true; } // the fix decides, not the cooldown
      if (c.from === target) c.noop = true;
    }
  }
  await pairSkia(candidates);

  const applyPatch = [];
  const heldBack = [];
  const eta = (hours) => (hours == null ? null : Math.max(0, Math.ceil(COOLDOWN_HOURS - hours)));
  for (const c of candidates.sort((a, b) => a.id.localeCompare(b.id))) {
    if (c.noop) continue;
    // The security run applies only critical fixes; everything else is the
    // weekly / plan PRs' business, so it is neither applied nor "held" here.
    if (CRITICAL_ONLY && !(c.critical || c.forCritical)) continue;
    if (c.mature && !c.blocked) {
      // Moving to an older patch while a newer one cools down: say so.
      const newerHeldBack = c.to !== c.latestPatch
        ? { version: c.latestPatch, age: fmtAge(c.latestPatchHours), eligibleIn: eta(c.latestPatchHours) }
        : null;
      const critical = !!(c.critical || c.forCritical);
      applyPatch.push({ id: c.id, from: c.from, to: c.to, projects: c.projects, age: fmtAge(c.hours), newerHeldBack,
        critical, cooldownWaived: critical && (c.hours == null || c.hours < COOLDOWN_HOURS) });
    } else {
      const hours = c.blocked ? c.hours : c.latestPatchHours;
      heldBack.push({
        id: c.id,
        version: c.blocked ? c.to : c.latestPatch,
        age: fmtAge(hours),
        reason: c.blocked || (hours == null ? 'publish date unknown (fail closed)' : 'no patch past the cooldown yet'),
        eligibleIn: eta(hours),
      });
    }
  }
  // A family member that is mature but waiting inherits the slowest member's ETA.
  for (const h of heldBack) {
    if (h.reason.startsWith('family')) {
      const fam = candidates.find((c) => c.id === h.id).family;
      const etas = heldBack.filter((x) => candidates.find((c) => c.id === x.id).family === fam && x.eligibleIn != null);
      h.eligibleIn = etas.length ? Math.max(...etas.map((x) => x.eligibleIn)) : null;
    }
  }

  const byId = (a, b) => a.id.localeCompare(b.id);
  return {
    level: LEVEL, criticalOnly: CRITICAL_ONLY, applyPatch, heldBack,
    // false when an advisory lookup failed: an empty securityCritical then
    // means "not known", never "none".
    vulnCheckAvailable: vulnErrors.length === 0, vulnErrors: [...vulnErrors], minorAvailable: minorAvailable.sort(byId), majorAvailable: majorAvailable.sort(byId), notExact,
    securityCritical: securityCritical.sort(byId),
  };
}

/** SkiaSharp version a given Svg.Skia release depends on, from its nuspec; null if unknown. */
async function svgSkiaSkiaSharpDep(version) {
  try {
    const url = `https://api.nuget.org/v3-flatcontainer/svg.skia/${version.toLowerCase()}/svg.skia.nuspec`;
    const res = await fetch(url, { signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) });
    if (!res.ok) return null;
    const m = /<dependency\s+id="SkiaSharp"\s+version="\[?\s*([0-9.]+)/i.exec(await res.text());
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * The managed SkiaSharp comes in transitively through Svg.Skia; the Linux native
 * assets are pinned directly (apps/api/Dockerfile relies on them). The two must
 * stay on the same SkiaSharp version, so they move together or not at all, and
 * the native assets only ever move to exactly what Svg.Skia's target asks for.
 */
async function pairSkia(candidates) {
  const svg = candidates.find((c) => c.id.toLowerCase() === 'svg.skia');
  const natives = candidates.filter((c) => /^SkiaSharp\.NativeAssets\./i.test(c.id));
  if (!svg && natives.length === 0) return;

  const svgMoves = svg && svg.mature && !svg.blocked;
  if (!svgMoves) {
    for (const n of natives) n.blocked ||= 'would split from the managed SkiaSharp that Svg.Skia pins; moves only with Svg.Skia';
    return;
  }
  const want = await svgSkiaSkiaSharpDep(svg.to);
  // Svg.Skia may be moving to an older mature patch than its newest; the native
  // assets follow it to exactly the SkiaSharp that release asks for.
  for (const n of natives) {
    if (want && n.to !== want && n.candidates.includes(want)) {
      n.to = want;
      n.hours = await n.hoursOf(want);
      n.mature = n.hours != null && n.hours >= COOLDOWN_HOURS;
    }
  }
  const mismatched = natives.filter((n) => n.to !== want);
  if (!want || mismatched.length > 0) {
    const why = want
      ? `Svg.Skia ${svg.to} needs SkiaSharp ${want}; native assets target ${mismatched.map((n) => n.to).join(', ')}`
      : `could not read Svg.Skia ${svg.to}'s SkiaSharp dependency`;
    svg.blocked ||= why;
    for (const n of natives) n.blocked ||= why;
    return;
  }
  for (const n of natives) if (!n.mature) svg.blocked ||= `${n.id} ${n.to} is still in cooldown`;
}

const escapeRe =(s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Rewrites Version attributes in place. Throws if a reference is not found exactly once. */
function applyEdits(applyPatch) {
  const changed = [];
  for (const project of PROJECTS) {
    const file = path.join(repoRoot, project);
    let text = fs.readFileSync(file, 'utf8');
    const before = text;
    for (const u of applyPatch.filter((x) => x.projects.includes(project))) {
      const re = new RegExp(`(<PackageReference\\s+Include="${escapeRe(u.id)}"\\s+Version=")${escapeRe(u.from)}(")`, 'gi');
      const hits = text.match(re) || [];
      if (hits.length !== 1) {
        throw new Error(`${project}: expected exactly one PackageReference ${u.id} Version="${u.from}", found ${hits.length}.`);
      }
      text = text.replace(re, `$1${u.to}$2`);
    }
    if (text !== before) {
      fs.writeFileSync(file, text, 'utf8');
      changed.push(project);
    }
  }
  return changed;
}

async function main() {
  const dn = dotnetVersion();
  if (!dn.ok) {
    const out = { dotnetAvailable: false, dotnetError: dn.error, sdkMismatch: !!dn.sdkMismatch, cooldownHours: COOLDOWN_HOURS,
      vulnCheckAvailable: false, vulnErrors: [dn.error],
      level: LEVEL, criticalOnly: CRITICAL_ONLY, applyPatch: [], heldBack: [], minorAvailable: [], majorAvailable: [], notExact: [], securityCritical: [], applied: [] };
    if (JSON_OUT) console.log(JSON.stringify(out, null, 2));
    else console.log(`\nNuGet not checked: ${dn.sdkMismatch ? '' : 'dotnet is unavailable — '}${dn.error}.\n`);
    if (dn.sdkMismatch) process.exitCode = 2;
    return;
  }

  const report = await buildReport();
  const applied = APPLY && report.applyPatch.length ? applyEdits(report.applyPatch) : [];

  if (JSON_OUT) {
    console.log(JSON.stringify({ dotnetAvailable: true, dotnetError: null, dotnetSdk: dn.version,
      cooldownHours: COOLDOWN_HOURS, ...report, applied }, null, 2));
    return;
  }

  console.log(`\n=== NuGet update check (dotnet ${dn.version}, ${COOLDOWN_HOURS}h cooldown) ===\n`);
  const what = LEVEL === 'minor' ? 'Patch/minor' : 'Patch';
  if (report.applyPatch.length) {
    console.log(`${what} updates ready${APPLY ? ' — APPLIED' : ''}:`);
    for (const u of report.applyPatch) {
      const newer = u.newerHeldBack ? `; ${u.newerHeldBack.version} is newer but still cooling down` : '';
      console.log(`  • ${u.id} ${u.from} → ${u.to} (${u.age}${newer})`);
    }
  } else {
    console.log(`✓ No ${what.toLowerCase()} updates ready to apply.`);
  }
  if (report.securityCritical.length) {
    console.log('\n✗ CRITICAL advisories — the one case where the cooldown is waived:');
    for (const s of report.securityCritical) {
      const fix = s.fix ? `fix ${s.fix.version} (${s.fix.age}${s.fix.cooldownWaived ? (CRITICAL_ONLY ? ', cooldown WAIVED' : ', inside the cooldown: security PR (--critical-only), needs approval') : ''})` : 'no fixed release yet';
      console.log(`  • ${s.id} ${s.installed}${s.transitive ? ` (transitive, ${s.project}: pin the fix as a direct PackageReference)` : ''} — ${fix}`);
    }
  } else if (!report.vulnCheckAvailable) {
    console.log('\n⚠ Critical-advisory check INCOMPLETE, so no cooldown exception was considered:');
    for (const e of report.vulnErrors) console.log(`  • ${e}`);
  } else {
    console.log('✓ No CRITICAL advisories against the packages in use.');
  }
  if (report.heldBack.length) {
    console.log('\n⏳ Held back:');
    for (const h of report.heldBack) {
      console.log(`  • ${h.id} → ${h.version} (${h.age}; ${h.reason}${h.eligibleIn != null ? `; eligible in ~${h.eligibleIn}h` : ''})`);
    }
  }
  const matureNote = (m) => (!m ? '' : m.version ? ` — newest past the cooldown: ${m.version} (${m.age})`
    : ` — nothing past the cooldown yet (${m.newest} eligible in ~${m.eligibleIn ?? '?'}h)`);
  if (report.minorAvailable.length && LEVEL !== 'minor') {
    console.log('\nMinor updates (reported; apply with --level=minor --apply after reading the release notes):');
    for (const u of report.minorAvailable) console.log(`  • ${u.id} ${u.current} → ${u.version}${matureNote(u.mature)}`);
  }
  if (report.majorAvailable.length) {
    console.log('\nMajor updates (reported, never applied):');
    for (const u of report.majorAvailable) console.log(`  • ${u.id} ${u.current} → ${u.version}${matureNote(u.mature)}`);
  }
  if (report.notExact.length) {
    console.log('\nNot an exact version, left alone:');
    for (const u of report.notExact) console.log(`  • ${u.id} ${u.requested} (patch ${u.version} exists)`);
  }
  if (applied.length) console.log(`\nEdited: ${applied.join(', ')}`);
  else if (!APPLY && report.applyPatch.length) console.log('\nRe-run with --apply to write these into the csproj files.');
  console.log('');
}

main().catch((err) => {
  console.error('check-nuget-updates failed:', err.message);
  process.exitCode = 2;
});
