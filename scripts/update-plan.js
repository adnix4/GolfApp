#!/usr/bin/env node
/**
 * Builds the two approval-gated PRs the weekly dependency routine opens next to
 * its own PR (rules: scripts/lib/update-plan.js, CLAUDE.md "Commits").
 *
 * WHY: the routine may only commit lockfile moves, NuGet patches and SDK pin
 * fixes on its own. Everything else it finds (platform pins, NuGet minors,
 * npm same-major range edits, CRITICAL fixes younger than the 72h cooldown)
 * used to be reported and then left alone, so exact pins went stale. Now it is
 * applied on a separate branch and opened as a DRAFT the user approves.
 *
 * USAGE (inputs are the checkers' --json captures; npm banner lines are fine)
 *   npm run update-plan -- summary --npm=cu.json --nuget=nu.json --platform=pf.json
 *       -> JSON: { plan, security, manual, majors, held, planNeeded, securityNeeded }
 *   npm run update-plan -- apply-range-edits --npm=cu.json [--dry-run]
 *       -> edits package.json ranges for the plan's npm rows, then
 *          npm install --before=<cooldownCutoff>; prints { edits, manual }
 *   npm run update-plan -- apply-security --npm=cu.json [--nuget=nu.json]
 *       -> applies each npm CRITICAL fix (--before just after the fix was
 *          published, so nothing newer comes with it; a fix younger than the
 *          cooldown goes into the lockfile only, never installed or run) and,
 *          given --nuget, runs check-updates:nuget --level=minor --critical-only --apply;
 *          prints { applied: [{ ecosystem, name, result }], lockfileOnly, waivedApplied }
 *   npm run update-plan -- body --kind=plan|security --npm=… --nuget=… --platform=…
 *          [--validation=file] [--applied=file] [--stacked-on="#123 (weekly)"] [--date=YYYY-MM-DD]
 *       -> the PR description (markdown)
 *
 * Exit codes: 0 done; 2 bad input or a command failed.
 */
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const {
  parseJsonOutput, planRangeEdit, applyEditsToText, summarize, planBody, securityBody,
} = require('./lib/update-plan');
const { vulnerable } = require('./lib/security');
const { compareStable } = require('./lib/cooldown');

const repoRoot = path.resolve(__dirname, '..');
const [cmd, ...rest] = process.argv.slice(2);
const opt = {};
for (const a of rest) {
  const m = /^--([\w-]+)(?:=(.*))?$/.exec(a);
  if (m) opt[m[1]] = m[2] === undefined ? true : m[2];
}

const readJson = (file) => (file ? parseJsonOutput(fs.readFileSync(path.resolve(file), 'utf8')) : null);
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function run(args) {
  // npm's output goes to stderr so stdout stays one JSON document.
  execFileSync(npmCmd, args, { cwd: repoRoot, stdio: ['ignore', 2, 2], shell: process.platform === 'win32' });
}

/** Root + workspace manifests: [{ file, json, text }]. */
function manifests() {
  const root = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const files = ['package.json'];
  for (const pattern of root.workspaces || []) {
    const m = /^([\w.-]+)\/\*$/.exec(pattern);
    if (!m || !fs.existsSync(path.join(repoRoot, m[1]))) continue;
    for (const d of fs.readdirSync(path.join(repoRoot, m[1])).sort()) {
      const f = `${m[1]}/${d}/package.json`;
      if (fs.existsSync(path.join(repoRoot, f))) files.push(f);
    }
  }
  return {
    overrides: root.overrides || {},
    list: files.map((file) => {
      const text = fs.readFileSync(path.join(repoRoot, file), 'utf8');
      return { file, text, json: JSON.parse(text) };
    }),
  };
}

function writeEdits(list, edits) {
  const changed = [];
  for (const m of list) {
    const mine = edits.filter((e) => e.file === m.file);
    if (!mine.length) continue;
    const next = applyEditsToText(m.text, mine);
    if (next !== m.text) {
      fs.writeFileSync(path.join(repoRoot, m.file), next);
      m.text = next;
      m.json = JSON.parse(next);
      changed.push(m.file);
    }
  }
  return changed;
}

/** Text of every manifest + package-lock.json, to put back if a command fails. */
function snapshot(list) {
  const lock = path.join(repoRoot, 'package-lock.json');
  const files = new Map(list.map((m) => [path.join(repoRoot, m.file), m.text]));
  files.set(lock, fs.readFileSync(lock, 'utf8'));
  return () => { for (const [f, text] of files) fs.writeFileSync(f, text); };
}

function applyRangeEdits() {
  const npm = readJson(opt.npm);
  if (!npm) throw new Error('--npm=<check-updates --json capture> is required');
  const rows = summarize({ npm }).plan.filter((r) => r.kind === 'npm-pkg');
  const { list, overrides } = manifests();
  const edits = [];
  const manual = [];
  for (const r of rows) {
    const p = planRangeEdit(r.name, r.to, list, overrides);
    edits.push(...p.edits);
    manual.push(...p.manual);
  }
  if (opt['dry-run']) return { edits, manual, changed: [], dryRun: true };
  const restore = snapshot(list);
  const changed = writeEdits(list, edits);
  try {
    if (changed.length) run(['install', '--legacy-peer-deps', `--before=${npm.cooldownCutoff}`]);
  } catch (err) {
    restore(); // never leave package.json and the lockfile out of sync
    throw new Error('npm install failed, manifests restored: ' + String(err.message || err).split('\n')[0], { cause: err });
  }
  return { edits, manual, changed };
}

/** Installed copies of `name` in package-lock.json. */
function installed(name) {
  const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
  return Object.entries(lock.packages || {})
    .filter(([k, v]) => v && v.version && (k === 'node_modules/' + name || k.endsWith('/node_modules/' + name)))
    .map(([, v]) => v.version);
}

function applySecurity() {
  const npm = readJson(opt.npm);
  const nuget = readJson(opt.nuget);
  const s = summarize({ npm, nuget });
  const applied = [];
  const lockfileOnly = [];
  // One pass per package name, covering all its vulnerable copies. Names with
  // a fix past the cooldown go first: they install normally. A cooldown-WAIVED
  // fix is written to the lockfile only (--package-lock-only --ignore-scripts):
  // nothing on this machine installs or runs it, and CI holds the draft until
  // the user approves. So no later command on this branch may install either.
  const byName = new Map();
  for (const row of s.security.filter((x) => x.ecosystem === 'npm')) byName.set(row.name, [...(byName.get(row.name) || []), row]);
  const groups = [...byName.values()].sort((a, b) => Number(a.some((r) => r.cooldownWaived)) - Number(b.some((r) => r.cooldownWaived)));
  for (const rows of groups) {
    const name = rows[0].name;
    const waived = rows.some((r) => r.cooldownWaived);
    // Resolve as the registry stood one minute after the newest of these fixes
    // was published: every fix is reachable, nothing published later comes along.
    const before = new Date(Math.max(...rows.map((r) => Date.parse(r.publishedAt))) + 60_000).toISOString();
    const flags = ['--legacy-peer-deps', `--before=${before}`, ...(waived ? ['--package-lock-only', '--ignore-scripts'] : [])];
    const { list, overrides } = manifests();
    const restore = snapshot(list);
    try {
      const direct = rows.filter((r) => r.direct);
      const nested = rows.filter((r) => !r.direct);
      const notes = [];
      let edited = false;
      if (direct.length) {
        // The highest fix any declared copy needs; planRangeEdit never lowers a range.
        const target = direct.map((r) => r.fix).sort(compareStable).pop();
        const p = planRangeEdit(name, target, list, overrides);
        notes.push(...p.manual.map((m) => m.why));
        if (p.edits.length) { writeEdits(list, p.edits); edited = true; }
      }
      if (edited) run(['install', ...flags]);
      if (nested.length || (direct.length && !edited)) run(['update', name, '--workspaces', '--include-workspace-root', ...flags]);
      if (waived) lockfileOnly.push(name);
      const ranges = rows.flatMap((x) => x.ranges || []);
      const now = installed(name);
      const bad = now.filter((v) => vulnerable(v, ranges));
      applied.push({ ecosystem: 'npm', name,
        result: (bad.length ? `still vulnerable at ${[...new Set(bad)].join(', ')} — a range blocks the fix; needs a person`
          : `fixed: now ${[...new Set(now)].join(', ')} (--before=${before}${waived ? ', lockfile only, not installed' : ''})`)
          + (notes.length ? ' — ' + notes.join('; ') : '') });
    } catch (err) {
      restore(); // never leave package.json and the lockfile out of sync
      applied.push({ ecosystem: 'npm', name, result: 'command failed, files restored: ' + String(err.message || err).split('\n')[0] });
    }
  }
  if (nuget && s.security.some((x) => x.ecosystem === 'nuget')) {
    try {
      const out = execFileSync(process.execPath, [path.join(__dirname, 'check-nuget-updates.js'), '--level=minor', '--critical-only', '--apply', '--json'],
        { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      const r = parseJsonOutput(out);
      for (const row of s.security.filter((x) => x.ecosystem === 'nuget')) {
        const u = (r.applyPatch || []).find((x) => x.id.toLowerCase() === row.name.toLowerCase());
        applied.push({ ecosystem: 'nuget', name: row.name, result: u ? `fixed: ${u.from} → ${u.to}${u.cooldownWaived ? ' (cooldown waived)' : ''}` : 'not applied: see the NuGet report (family or Skia rule held it)' });
        if (u && u.cooldownWaived) lockfileOnly.push(row.name);
      }
      for (const u of (r.applyPatch || []).filter((x) => !s.security.some((y) => y.name.toLowerCase() === x.id.toLowerCase()))) {
        applied.push({ ecosystem: 'nuget', name: u.id, result: `moved with its family: ${u.from} → ${u.to}` });
      }
    } catch (err) {
      for (const row of s.security.filter((x) => x.ecosystem === 'nuget')) {
        applied.push({ ecosystem: 'nuget', name: row.name, result: 'command failed: ' + String(err.message || err).split('\n')[0] });
      }
    }
  }
  // waivedApplied: the branch now holds a release younger than the cooldown.
  // The routine must not build, test or install on it, nor stack the plan
  // branch on it; CI holds the draft until the user approves.
  return { applied, lockfileOnly, waivedApplied: lockfileOnly.length > 0 };
}

/** The SwiftPM readiness line for the plan PR, or null when the report can't run. */
function swiftpmSummary() {
  try {
    const report = require('./check-swiftpm-readiness').collect();
    return { line: report.summary.line, trunk: report.trunk.filter((t) => !t.conditional).map((t) => t.name) };
  } catch (err) {
    console.error('update-plan: SwiftPM readiness skipped: ' + (err.message || err));
    return null;
  }
}

function body() {
  const summary = summarize({ npm: readJson(opt.npm), nuget: readJson(opt.nuget), platform: readJson(opt.platform) });
  const validation = opt.validation ? fs.readFileSync(path.resolve(opt.validation), 'utf8') : '';
  const date = typeof opt.date === 'string' ? opt.date : new Date().toISOString().slice(0, 10);
  const stackedOn = typeof opt['stacked-on'] === 'string' ? opt['stacked-on'] : null;
  const npm = readJson(opt.npm);
  const hours = Math.min(...[npm, readJson(opt.nuget), readJson(opt.platform)].map((j) => j && j.cooldownHours).filter(Boolean), 72);
  if (opt.kind === 'security') {
    const a = opt.applied ? readJson(opt.applied) : {};
    return securityBody(summary, { date, stackedOn, validation, applied: a.applied || [], lockfileOnly: a.lockfileOnly || [] });
  }
  if (opt.kind === 'plan') {
    return planBody(summary, { date, stackedOn, validation, cutoff: npm && npm.cooldownCutoff, hours, swiftpm: swiftpmSummary() });
  }
  throw new Error('--kind=plan or --kind=security is required');
}

try {
  let out;
  if (cmd === 'summary') out = JSON.stringify(summarize({ npm: readJson(opt.npm), nuget: readJson(opt.nuget), platform: readJson(opt.platform) }), null, 2);
  else if (cmd === 'apply-range-edits') out = JSON.stringify(applyRangeEdits(), null, 2);
  else if (cmd === 'apply-security') out = JSON.stringify(applySecurity(), null, 2);
  else if (cmd === 'body') out = body();
  else throw new Error('usage: update-plan summary|apply-range-edits|apply-security|body (see the header of scripts/update-plan.js)');
  console.log(out);
} catch (err) {
  console.error('update-plan: ' + (err.message || err));
  process.exitCode = 2;
}
