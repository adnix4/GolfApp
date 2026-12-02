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
 *       -> installs each npm CRITICAL fix (--before just after the fix was
 *          published, so nothing newer comes with it) and, given --nuget, runs
 *          check-updates:nuget --level=minor --critical-only --apply;
 *          prints { applied: [{ ecosystem, name, result }] }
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
  const changed = writeEdits(list, edits);
  if (changed.length) run(['install', '--legacy-peer-deps', `--before=${npm.cooldownCutoff}`]);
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
  const seen = new Set();
  for (const row of s.security.filter((x) => x.ecosystem === 'npm')) {
    if (seen.has(row.name)) continue; // one install covers every copy
    seen.add(row.name);
    // Resolve as the registry stood one minute after the fix was published:
    // the fix itself is reachable, nothing published later comes along.
    const before = new Date(Date.parse(row.publishedAt) + 60_000).toISOString();
    try {
      const { list, overrides } = manifests();
      const p = row.direct ? planRangeEdit(row.name, row.fix, list, overrides) : { edits: [], manual: [] };
      if (p.manual.length && !p.edits.length) {
        applied.push({ ecosystem: 'npm', name: row.name, result: 'not applied: ' + p.manual.map((m) => m.why).join('; ') });
        continue;
      }
      if (p.edits.length) {
        writeEdits(list, p.edits);
        run(['install', '--legacy-peer-deps', `--before=${before}`]);
      } else {
        run(['update', row.name, '--workspaces', '--include-workspace-root', '--legacy-peer-deps', `--before=${before}`]);
      }
      const ranges = s.security.filter((x) => x.ecosystem === 'npm' && x.name === row.name).flatMap((x) => x.ranges || []);
      const now = installed(row.name);
      const bad = now.filter((v) => vulnerable(v, ranges));
      applied.push({ ecosystem: 'npm', name: row.name,
        result: bad.length ? `still vulnerable at ${[...new Set(bad)].join(', ')} — a parent's range blocks the fix; needs a person`
          : `fixed: now ${[...new Set(now)].join(', ')} (--before=${before})` });
    } catch (err) {
      applied.push({ ecosystem: 'npm', name: row.name, result: 'command failed: ' + String(err.message || err).split('\n')[0] });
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
  return { applied };
}

function body() {
  const summary = summarize({ npm: readJson(opt.npm), nuget: readJson(opt.nuget), platform: readJson(opt.platform) });
  const validation = opt.validation ? fs.readFileSync(path.resolve(opt.validation), 'utf8') : '';
  const date = typeof opt.date === 'string' ? opt.date : new Date().toISOString().slice(0, 10);
  const stackedOn = typeof opt['stacked-on'] === 'string' ? opt['stacked-on'] : null;
  const npm = readJson(opt.npm);
  const hours = Math.min(...[npm, readJson(opt.nuget), readJson(opt.platform)].map((j) => j && j.cooldownHours).filter(Boolean), 72);
  if (opt.kind === 'security') {
    const applied = opt.applied ? readJson(opt.applied).applied : [];
    return securityBody(summary, { date, stackedOn, validation, applied });
  }
  if (opt.kind === 'plan') return planBody(summary, { date, stackedOn, validation, cutoff: npm && npm.cooldownCutoff, hours });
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
