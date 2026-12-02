#!/usr/bin/env node
/**
 * Version check for everything npm and NuGet do NOT track — the third leg next
 * to scripts/check-updates.js (npm) and scripts/check-nuget-updates.js (NuGet).
 *
 * WHY: until 2026-12-01 nothing compared these against their newest release,
 * so they only moved when someone happened to notice. That audit found GitHub
 * Actions three majors behind (Node 20 deprecation warnings on every run), a
 * PostGIS image whose tag had not been rebuilt since 2024, an untagged pgAdmin
 * image, and `npm install -g eas-cli@latest` in two workflows that hold
 * EXPO_TOKEN: a release published a minute earlier would run with that secret.
 *
 * WHAT IT CHECKS
 *   • GitHub Actions   `uses: owner/repo@ref` in .github/workflows/*.yml
 *                      (dated by GitHub releases)
 *   • Node             .node-version (CI reads it via node-version-file) and
 *                      package.json packageManager = the npm that Node bundles
 *                      (dated by nodejs.org/dist/index.json; newer lines are
 *                      offered only once they are LTS)
 *   • .NET             global.json SDK, apps/api/Dockerfile sdk/aspnet tags,
 *                      csproj TargetFramework (dated by Microsoft's release
 *                      metadata; one release = one SDK + one runtime)
 *   • Container images Dockerfile FROM and infra/docker-compose.yml image:
 *                      (Docker Hub, dated by tag_last_pushed: the artifact
 *                      behind the tag has not changed for the cooldown)
 *   • Workflow CLIs    `npm install --global <pkg>@<ver>` (npm publish times)
 *
 * POLICY (same as the other two checkers)
 *   • 72h cooldown (UPDATE_COOLDOWN_HOURS overrides): the target is the newest
 *     release at least that old, never just "the newest". Unknown age = not mature.
 *   • Same-line moves (same major; for PostGIS images the same PostgreSQL
 *     major, which owns the data directory format) are applied by --apply.
 *     A newer line is reported, and applied only with --include-major.
 *   • A floating reference (`@latest`, an untagged image, `node-version: '24'`,
 *     `dotnet-version: '10.0.x'`) gets no cooldown at all, because it resolves
 *     at run time. --assert-pinned fails on those, offline, in CI.
 *   • Critical security fixes may skip the cooldown. These sources publish a
 *     `security` flag but no severity, so a fresh security release is reported
 *     as "security release" and a human decides whether it is critical.
 *
 * USAGE
 *   npm run check-updates:platform                      # report
 *   npm run check-updates:platform -- --json            # for the weekly routine
 *   npm run check-updates:platform -- --apply           # same-line moves
 *   npm run check-updates:platform -- --apply --include-major --only=action
 *   npm run check-updates:platform -- --assert-pinned   # CI gate, no network
 *
 * Exit codes: 0 report produced; 1 --assert-pinned found a floating reference;
 * 2 the check itself failed.
 */
'use strict';

const { execFileSync, execSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const {
  numsOf, cmpNums, parseActionRefs, parseImageRefs, tagShape, pickTargets,
  releaseEntry, hoursFrom, replaceToken,
} = require('./lib/platform');

const repoRoot = path.resolve(__dirname, '..');
const COOLDOWN_HOURS = Number(process.env.UPDATE_COOLDOWN_HOURS) || 72;
const NETWORK_TIMEOUT_MS = Number(process.env.GFP_NET_TIMEOUT_MS) || 15000;

const args = new Set(process.argv.slice(2));
const JSON_OUT = args.has('--json');
const APPLY = args.has('--apply');
const INCLUDE_MAJOR = args.has('--include-major');
const ASSERT_PINNED = args.has('--assert-pinned');
// --only=action,image limits --apply to those kinds (node, npm, dotnet, image, action, cli).
const ONLY = ((process.argv.find((a) => a.startsWith('--only=')) || '').slice('--only='.length) || '').split(',').filter(Boolean);

const WORKFLOW_DIR = '.github/workflows';
const DOCKERFILES = ['apps/api/Dockerfile'];
const COMPOSE_FILES = ['infra/docker-compose.yml'];
const CSPROJS = ['apps/api/WebAPI.csproj', 'apps/api-tests/WebAPI.Tests.csproj'];

const rel = (p) => path.join(repoRoot, p);
const read = (p) => fs.readFileSync(rel(p), 'utf8');
const exists = (p) => fs.existsSync(rel(p));
const workflows = () => fs.readdirSync(rel(WORKFLOW_DIR)).filter((f) => /\.ya?ml$/.test(f)).map((f) => `${WORKFLOW_DIR}/${f}`).sort();

// ── network ──────────────────────────────────────────────────────────────────

const cache = new Map();
function getJson(url, headers = {}) {
  if (!cache.has(url)) {
    cache.set(url, (async () => {
      const res = await fetch(url, { headers: { 'User-Agent': 'gfp-version-check', ...headers }, signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
      return res.json();
    })());
  }
  return cache.get(url);
}

let ghToken;
function githubToken() {
  if (ghToken !== undefined) return ghToken;
  ghToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || null;
  if (!ghToken) {
    try { ghToken = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { ghToken = null; }
  }
  return ghToken;
}

/** Dated release entries for a GitHub repo (non-draft, non-prerelease). */
async function githubReleases(owner, repo) {
  const token = githubToken();
  const headers = { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  const out = [];
  for (let page = 1; page <= 3; page++) {
    const rows = await getJson(`https://api.github.com/repos/${owner}/${repo}/releases?per_page=100&page=${page}`, headers);
    for (const r of rows) {
      if (r.draft || r.prerelease) continue;
      const e = releaseEntry(r.tag_name, r.published_at);
      if (e) out.push(e);
    }
    if (rows.length < 100) break;
  }
  return out;
}

/** Docker Hub tags of one shape, dated by tag_last_pushed. */
async function dockerHubTags(repo, shape) {
  const out = [];
  let url = `https://hub.docker.com/v2/repositories/${repo}/tags?page_size=100&ordering=last_updated`
    + (shape.literal.length >= 2 ? `&name=${encodeURIComponent(shape.literal)}` : '');
  for (let page = 0; url && page < 10; page++) {
    const body = await getJson(url);
    for (const t of body.results || []) {
      if (!shape.re.test(t.name)) continue;
      out.push({ label: t.name, nums: numsOf(t.name), hours: hoursFrom(t.tag_last_pushed || t.last_updated) });
    }
    url = body.next;
  }
  return out;
}

function npmTimes(name) {
  if (!/^@?[a-z0-9._/-]+$/i.test(name)) return null;
  try {
    const raw = execSync(`npm view ${name} time --json`, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return Object.entries(JSON.parse(raw))
      .filter(([v]) => /^\d+\.\d+\.\d+$/.test(v))
      .map(([v, d]) => ({ label: v, nums: numsOf(v), hours: hoursFrom(d) }));
  } catch {
    return null;
  }
}

// ── report model ─────────────────────────────────────────────────────────────

const items = [];
const floating = [];
const errors = [];

const fmtAge = (h) => (h == null ? 'age unknown' : h < 48 ? `${Math.floor(h)}h old` : `${Math.floor(h / 24)}d old`);
const eta = (h) => (h == null ? null : Math.max(0, Math.ceil(COOLDOWN_HOURS - h)));
const view = (e) => (e ? { version: e.label, age: fmtAge(e.hours), hours: e.hours == null ? null : Math.floor(e.hours), security: !!e.security, extra: e.extra } : null);

/**
 * One pinned thing. `apply(toLabel, entry)` performs the edit for a chosen
 * entry and returns the files it changed.
 */
function addItem({ kind, name, where, current, picks, note, apply, lineNote }) {
  const it = {
    kind, name, where, current,
    target: view(picks.inLine),
    newestInLine: view(picks.inLineNewest),
    newerLine: view(picks.beyond),
    newerLineNewest: view(picks.beyondNewest),
    note: note || null,
    lineNote: lineNote || null,
  };
  // A newer release on the line that is still cooling down.
  if (picks.inLineNewest && picks.inLineNewest !== picks.inLine) {
    it.heldBack = { version: picks.inLineNewest.label, eligibleIn: eta(picks.inLineNewest.hours), security: !!picks.inLineNewest.security };
  }
  it.status = picks.inLine ? 'update' : it.heldBack ? 'held' : 'current';
  Object.defineProperty(it, 'apply', { value: apply, enumerable: false });
  Object.defineProperty(it, 'picks', { value: picks, enumerable: false });
  items.push(it);
}

async function guarded(label, fn) {
  try { await fn(); } catch (err) { errors.push(`${label}: ${err.message}`); }
}

// ── GitHub Actions ───────────────────────────────────────────────────────────

async function checkActions() {
  const byAction = new Map();
  for (const file of workflows()) {
    for (const r of parseActionRefs(read(file))) {
      const key = `${r.action}@${r.ref}`;
      if (!byAction.has(key)) byAction.set(key, { ...r, files: new Set() });
      byAction.get(key).files.add(file);
    }
  }
  for (const r of [...byAction.values()].sort((a, b) => (a.action + a.ref).localeCompare(b.action + b.ref))) {
    if (/^[0-9a-f]{40}$/.test(r.ref)) continue; // SHA-pinned: immutable, nothing to compare
    if (!/^v?\d+\.\d+\.\d+$/.test(r.ref)) {
      floating.push({ kind: 'action', name: r.action, ref: r.ref, where: [...r.files], why: `@${r.ref} is a moving tag: it changes with each release, so no cooldown applies` });
    }
    await guarded(`action ${r.action}`, async () => {
      const entries = await githubReleases(r.owner, r.repo);
      const picks = pickTargets(numsOf(r.ref), entries, COOLDOWN_HOURS, 1);
      addItem({
        kind: 'action', name: r.action, where: [...r.files].sort(), current: r.ref, picks,
        apply: (to) => editAll([...r.files], `${r.action}@${r.ref}`, `${r.action}@${to}`),
      });
    });
  }
}

// ── Node + npm ───────────────────────────────────────────────────────────────

async function checkNode() {
  const nodeFile = '.node-version';
  for (const file of workflows()) {
    const text = read(file);
    for (const m of text.matchAll(/node-version:\s*['"]?([^'"\s#]+)/g)) {
      if (!/^\d+\.\d+\.\d+$/.test(m[1])) {
        floating.push({ kind: 'node', name: 'node', ref: m[1], where: [file], why: `node-version '${m[1]}' resolves to whatever Node patch is newest at run time; use node-version-file: ${nodeFile}` });
      }
    }
  }
  if (!exists(nodeFile)) {
    errors.push(`node: ${nodeFile} not found — the Node version is not pinned anywhere`);
    return;
  }
  const current = read(nodeFile).trim().replace(/^v/, '');
  const index = await getJson('https://nodejs.org/dist/index.json');
  // Only LTS releases are offered: a newer odd/"Current" line is not stable.
  const byVersion = new Map(index.map((r) => [r.version.replace(/^v/, ''), r]));
  const entries = index
    .filter((r) => r.lts)
    .map((r) => ({ label: r.version.replace(/^v/, ''), nums: numsOf(r.version), hours: hoursFrom(r.date), security: !!r.security, extra: { npm: r.npm } }));
  const picks = pickTargets(numsOf(current), entries, COOLDOWN_HOURS, 1);
  let lineNote = null;
  try {
    const schedule = await getJson('https://raw.githubusercontent.com/nodejs/Release/main/schedule.json');
    const s = schedule[`v${numsOf(current)[0]}`];
    if (s) {
      const now = Date.now();
      const phase = now >= Date.parse(s.end) ? 'END-OF-LIFE' : now >= Date.parse(s.maintenance) ? 'maintenance LTS' : now >= Date.parse(s.lts) ? 'active LTS' : 'current (not LTS)';
      lineNote = `Node ${numsOf(current)[0]} is ${phase} (end of life ${s.end})`;
    }
  } catch (err) {
    errors.push(`node schedule: ${err.message}`);
  }
  addItem({
    kind: 'node', name: 'node', where: [nodeFile], current, picks, lineNote,
    apply: (to) => {
      fs.writeFileSync(rel(nodeFile), `${to}\n`);
      return [nodeFile, ...syncPackageManager(byVersion.get(to)?.npm)];
    },
  });

  // packageManager should name the npm this Node bundles (what CI actually runs).
  const pkg = JSON.parse(read('package.json'));
  const wantNpm = byVersion.get(current)?.npm;
  const pm = /^npm@(.+)$/.exec(pkg.packageManager || '');
  if (wantNpm && (!pm || pm[1] !== wantNpm)) {
    items.push({
      kind: 'npm', name: 'packageManager', where: ['package.json'], current: pkg.packageManager || null,
      target: { version: `npm@${wantNpm}`, age: 'bundled with Node ' + current },
      status: 'update', note: `Node ${current} ships npm ${wantNpm}`,
    });
    Object.defineProperty(items[items.length - 1], 'apply', { value: () => syncPackageManager(wantNpm), enumerable: false });
  }
}

function syncPackageManager(npmVersion) {
  if (!npmVersion) return [];
  const text = read('package.json');
  const next = text.replace(/("packageManager":\s*")npm@[^"]+(")/, `$1npm@${npmVersion}$2`);
  if (next === text) return [];
  fs.writeFileSync(rel('package.json'), next);
  return ['package.json'];
}

// ── .NET ─────────────────────────────────────────────────────────────────────

async function checkDotnet() {
  for (const file of workflows()) {
    for (const m of read(file).matchAll(/dotnet-version:\s*['"]?([^'"\s#]+)/g)) {
      if (/x|\*/i.test(m[1])) {
        floating.push({ kind: 'dotnet', name: 'dotnet-sdk', ref: m[1], where: [file], why: `dotnet-version '${m[1]}' takes whatever SDK is newest at run time; use global-json-file: global.json` });
      }
    }
  }
  // Every Microsoft .NET image in the Dockerfiles, by tag.
  const images = [];
  for (const f of DOCKERFILES.filter(exists)) {
    for (const img of parseImageRefs(read(f), 'dockerfile')) {
      if (img.registry === 'mcr.microsoft.com' && /^dotnet\//.test(img.repo)) images.push({ ...img, file: f });
    }
  }
  for (const img of images) {
    if (!/^\d+\.\d+\.\d+$/.test(img.tag || '')) {
      floating.push({ kind: 'image', name: img.name, ref: img.tag, where: [img.file], why: `${img.name}:${img.tag} is rebuilt for every .NET patch, so a new runtime ships with no cooldown; pin the exact version` });
    }
  }
  const globalJson = exists('global.json') ? JSON.parse(read('global.json')) : null;
  const sdk = globalJson?.sdk?.version || null;
  const runtimeImg = images.find((i) => /aspnet|runtime/.test(i.repo));
  // Which release are we on? The runtime image tag, else the SDK's release.
  const channelOf = (v) => (numsOf(v) || []).slice(0, 2).join('.');
  const channel = channelOf(runtimeImg?.tag || sdk || '');
  if (!channel) { errors.push('dotnet: no global.json SDK or Dockerfile runtime tag found'); return; }

  const index = await getJson('https://dotnetcli.blob.core.windows.net/dotnet/release-metadata/releases-index.json');
  const channels = index['releases-index'].filter((c) => c['support-phase'] !== 'eol' && c['support-phase'] !== 'preview');
  const entries = [];
  for (const c of channels) {
    if (cmpNums(numsOf(c['channel-version']), numsOf(channel)) < 0) continue;
    const meta = await getJson(c['releases.json']);
    for (const r of meta.releases) {
      if (!/^\d+\.\d+\.\d+$/.test(r['release-version'])) continue;
      entries.push({
        label: r['release-version'], nums: numsOf(r['release-version']), hours: hoursFrom(r['release-date']),
        security: !!r.security,
        extra: { sdk: r.sdk?.version, runtime: r.runtime?.version, aspnetcore: r['aspnetcore-runtime']?.version, releaseType: c['release-type'], eol: c['eol-date'] },
      });
    }
  }
  const currentRelease = runtimeImg && /^\d+\.\d+\.\d+$/.test(runtimeImg.tag) ? runtimeImg.tag
    : entries.find((e) => e.extra.sdk === sdk)?.label || `${channel}.0`;
  const picks = pickTargets(numsOf(currentRelease), entries, COOLDOWN_HOURS, 2);
  const cur = entries.find((e) => e.label === currentRelease);
  const tfms = CSPROJS.filter(exists).map((p) => /<TargetFramework>([^<]+)</.exec(read(p))?.[1]).filter(Boolean);
  addItem({
    kind: 'dotnet', name: '.NET', current: `${currentRelease} (SDK ${sdk || '?'})`,
    where: ['global.json', ...new Set(images.map((i) => i.file))],
    picks,
    lineNote: `${channel} is ${cur?.extra.releaseType?.toUpperCase() || '?'}; projects target ${[...new Set(tfms)].join(', ')}`,
    note: picks.beyond ? `a newer channel means a TargetFramework change and the matching Microsoft.* NuGet major — a project, not a bump` : null,
    apply: (to, entry) => {
      const changed = new Set();
      if (globalJson && entry.extra.sdk) {
        const text = read('global.json');
        const next = text.replace(/("version":\s*")[^"]+(")/, `$1${entry.extra.sdk}$2`);
        if (next !== text) { fs.writeFileSync(rel('global.json'), next); changed.add('global.json'); }
      }
      for (const img of images) {
        const want = /sdk/.test(img.repo) ? entry.extra.sdk : /aspnet/.test(img.repo) ? entry.extra.aspnetcore : entry.extra.runtime;
        if (!want || want === img.tag) continue;
        for (const f of editAll([img.file], `${img.name}:${img.tag}`, `${img.name}:${want}`)) changed.add(f);
      }
      return [...changed];
    },
  });
}

// ── container images (Docker Hub) ────────────────────────────────────────────

/**
 * Compose images whose publisher has no patch-level tags, so the most exact
 * tag there is still moves (it is re-pushed on each patch). --assert-pinned
 * accepts these by name; the report warns when the tag was re-pushed within
 * the cooldown. Everything else in compose needs a full x.y.z tag or a digest.
 */
const NO_PATCH_TAGS = {
  'postgis/postgis': 'publishes <postgres major>-<postgis major.minor> tags only',
};

/** Leading numbers that define a "line". PostGIS tags start with the PostgreSQL major. */
const lineDepthFor = () => 1;

async function checkImages() {
  const refs = [];
  for (const f of DOCKERFILES.filter(exists)) for (const i of parseImageRefs(read(f), 'dockerfile')) refs.push({ ...i, file: f });
  for (const f of COMPOSE_FILES.filter(exists)) for (const i of parseImageRefs(read(f), 'compose')) refs.push({ ...i, file: f });
  for (const img of refs) {
    if (img.registry === 'mcr.microsoft.com') continue; // .NET images: checkDotnet
    if (!img.tag || img.tag === 'latest') {
      floating.push({ kind: 'image', name: img.name, ref: img.tag || '(untagged)', where: [img.file], why: `${img.name} with no version tag pulls whatever was pushed last` });
      continue;
    }
    if (img.registry !== 'docker.io') { errors.push(`image ${img.ref}: registry ${img.registry} is not checked`); continue; }
    const shape = tagShape(img.tag);
    if (!shape) continue;
    await guarded(`image ${img.ref}`, async () => {
      const entries = await dockerHubTags(img.repo, shape);
      const picks = pickTargets(numsOf(img.tag), entries, COOLDOWN_HOURS, lineDepthFor(img));
      const pg = /postgis|postgres/.test(img.repo);
      // The tag in use was re-pushed recently: a pull now gets an image younger than the cooldown.
      const self = entries.find((e) => e.label === img.tag);
      const repushed = self && self.hours != null && self.hours < COOLDOWN_HOURS
        ? `${img.tag} was re-pushed ${Math.floor(self.hours)}h ago: wait ~${Math.ceil(COOLDOWN_HOURS - self.hours)}h before docker compose pull` : null;
      addItem({
        kind: 'image', name: img.name, where: [img.file], current: img.tag, picks,
        note: [pg && picks.beyond ? 'a newer PostgreSQL major cannot open the existing data volume: dump and restore, and move the production database with it' : null, repushed].filter(Boolean).join('; ') || null,
        apply: (to) => editAll([img.file], `${img.name}:${img.tag}`, `${img.name}:${to}`),
      });
    });
  }
}

// ── CLIs installed by workflows ──────────────────────────────────────────────

async function checkWorkflowClis() {
  const found = new Map();
  for (const file of workflows()) {
    for (const m of read(file).matchAll(/npm\s+(?:install|i)\s+(?:--global|-g)\s+((?:@[\w.-]+\/)?[\w.-]+)(?:@([^\s]+))?/g)) {
      const key = `${m[1]}@${m[2] || ''}`;
      if (!found.has(key)) found.set(key, { name: m[1], ref: m[2] || null, files: new Set() });
      found.get(key).files.add(file);
    }
  }
  for (const c of found.values()) {
    if (!c.ref || !/^\d+\.\d+\.\d+$/.test(c.ref)) {
      floating.push({ kind: 'cli', name: c.name, ref: c.ref || '(none)', where: [...c.files], why: `${c.name}@${c.ref || ''} installs whatever was published last, inside a job that holds secrets` });
    }
    const entries = npmTimes(c.name);
    if (!entries) { errors.push(`cli ${c.name}: npm view failed`); continue; }
    const current = c.ref && /^\d+\.\d+\.\d+$/.test(c.ref) ? numsOf(c.ref) : [0];
    const picks = pickTargets(current, entries, COOLDOWN_HOURS, 1);
    // A floating ref has no line: offer the newest mature release outright.
    if (current[0] === 0) { picks.inLine = picks.beyond; picks.inLineNewest = picks.beyondNewest; picks.beyond = null; picks.beyondNewest = null; }
    addItem({
      kind: 'cli', name: c.name, where: [...c.files].sort(), current: c.ref || '(unversioned)', picks,
      apply: (to) => editAll([...c.files], c.ref ? `${c.name}@${c.ref}` : c.name, `${c.name}@${to}`),
    });
  }
}

// ── edits ────────────────────────────────────────────────────────────────────

function editAll(files, from, to) {
  const changed = [];
  for (const f of files) {
    const { text, count } = replaceToken(read(f), from, to);
    if (count === 0) throw new Error(`${f}: "${from}" not found`);
    fs.writeFileSync(rel(f), text);
    changed.push(f);
  }
  return changed;
}

// ── main ─────────────────────────────────────────────────────────────────────

function printText(applied) {
  console.log(`\n=== Platform version check (${COOLDOWN_HOURS}h cooldown) ===\n`);
  const groups = [['action', 'GitHub Actions'], ['node', 'Node'], ['npm', 'npm'], ['dotnet', '.NET'], ['image', 'Container images'], ['cli', 'CLIs installed by workflows']];
  for (const [kind, title] of groups) {
    const rows = items.filter((i) => i.kind === kind);
    if (!rows.length) continue;
    console.log(`• ${title}`);
    for (const i of rows) {
      const mark = i.status === 'update' ? '↑' : i.status === 'held' ? '⏳' : '✓';
      let line = `    ${mark} ${i.name} ${i.current}`;
      if (i.target) line += ` → ${i.target.version} (${i.target.age}${i.target.extra?.sdk ? `; SDK ${i.target.extra.sdk}` : ''})`;
      if (i.heldBack) line += `; ${i.heldBack.version}${i.heldBack.security ? ' [security release]' : ''} still cooling down (eligible in ${i.heldBack.eligibleIn ?? '?'}h)`;
      if (i.newerLine) line += `\n        newer line: ${i.newerLine.version} (${i.newerLine.age}${i.newerLine.extra?.releaseType ? `, ${i.newerLine.extra.releaseType.toUpperCase()}` : ''}) — not applied without --include-major`;
      else if (i.newerLineNewest) line += `\n        newer line: ${i.newerLineNewest.version} (${i.newerLineNewest.age}) — still cooling down`;
      if (i.lineNote) line += `\n        ${i.lineNote}`;
      if (i.note) line += `\n        note: ${i.note}`;
      console.log(line + `   [${i.where.join(', ')}]`);
    }
    console.log('');
  }
  if (floating.length) {
    console.log('✗ Floating references (no cooldown possible):');
    for (const f of floating) console.log(`    ${f.name}@${f.ref} — ${f.why} [${f.where.join(', ')}]`);
    console.log('');
  }
  if (errors.length) {
    console.log('⚠ Not checked:');
    for (const e of errors) console.log(`    ${e}`);
    console.log('');
  }
  if (applied) console.log(applied.length ? `Edited: ${applied.join(', ')}\n` : 'Nothing to apply.\n');
}

async function main() {
  if (ASSERT_PINNED) {
    // Offline: only parse. Collect floating refs without any network calls.
    for (const file of workflows()) {
      for (const r of parseActionRefs(read(file))) {
        if (!/^[0-9a-f]{40}$/.test(r.ref) && !/^v?\d+\.\d+\.\d+$/.test(r.ref)) floating.push({ name: r.action, ref: r.ref, where: [file], why: 'moving tag' });
      }
      for (const m of read(file).matchAll(/node-version:\s*['"]?([^'"\s#]+)/g)) if (!/^\d+\.\d+\.\d+$/.test(m[1])) floating.push({ name: 'node-version', ref: m[1], where: [file], why: 'not an exact version' });
      for (const m of read(file).matchAll(/dotnet-version:\s*['"]?([^'"\s#]+)/g)) if (/x|\*/i.test(m[1])) floating.push({ name: 'dotnet-version', ref: m[1], where: [file], why: 'wildcard' });
      for (const m of read(file).matchAll(/npm\s+(?:install|i)\s+(?:--global|-g)\s+((?:@[\w.-]+\/)?[\w.-]+)(?:@([^\s]+))?/g)) if (!/^\d+\.\d+\.\d+$/.test(m[2] || '')) floating.push({ name: m[1], ref: m[2] || '(none)', where: [file], why: 'not an exact version' });
    }
    for (const f of DOCKERFILES.filter(exists)) for (const i of parseImageRefs(read(f), 'dockerfile')) if (!i.digest && !/^\d+\.\d+\.\d+$/.test(i.tag || '')) floating.push({ name: i.name, ref: i.tag || '(untagged)', where: [f], why: 'production image tag is not an exact version' });
    for (const f of COMPOSE_FILES.filter(exists)) {
      for (const i of parseImageRefs(read(f), 'compose')) {
        if (i.digest) continue;
        if (!i.tag || i.tag === 'latest') floating.push({ name: i.name, ref: i.tag || '(untagged)', where: [f], why: 'untagged / latest' });
        else if (!/\d+\.\d+\.\d+/.test(i.tag) && !NO_PATCH_TAGS[i.repo]) {
          floating.push({ name: i.name, ref: i.tag, where: [f], why: 'not a full x.y.z tag: the publisher moves partial tags (add the repo to NO_PATCH_TAGS only if it has no patch tags)' });
        }
      }
    }
    // rollForward latestFeature/Minor/Major makes setup-dotnet (global-json-file)
    // install the newest SDK of the channel at run time, with no cooldown.
    if (exists('global.json')) {
      let rf = null;
      try { rf = JSON.parse(read('global.json')).sdk?.rollForward ?? null; } catch { rf = 'unreadable'; }
      if (rf && !['disable', 'patch', 'latestPatch'].includes(rf)) {
        floating.push({ name: 'global.json rollForward', ref: rf, where: ['global.json'], why: 'lets setup-dotnet install the newest SDK of the channel at run time; use latestPatch' });
      }
    }
    if (JSON_OUT) console.log(JSON.stringify({ ok: floating.length === 0, floating }, null, 2));
    else if (floating.length === 0) console.log('✓ Platform pins: every action, runtime, image and workflow CLI is pinned to an exact version.');
    else {
      console.log('✗ Platform pins: these resolve at run time, so the 72h cooldown cannot apply:');
      for (const f of floating) console.log(`    ${f.name}@${f.ref} (${f.why}) [${f.where.join(', ')}]`);
      console.log('  Pin each to an exact version (npm run check-updates:platform suggests one).');
    }
    process.exitCode = floating.length ? 1 : 0;
    return;
  }

  await checkActions();
  await guarded('node', checkNode);
  await guarded('dotnet', checkDotnet);
  await checkImages();
  await checkWorkflowClis();

  let applied = null;
  if (APPLY) {
    applied = new Set();
    for (const i of items) {
      if (!i.apply) continue;
      if (ONLY.length && !ONLY.includes(i.kind)) continue;
      const pick = i.picks?.inLine || (INCLUDE_MAJOR ? i.picks?.beyond : null);
      // packageManager follows Node: when Node moved, its apply already synced it.
      if (i.kind === 'npm') {
        if (!items.some((x) => x.kind === 'node' && x.applied)) for (const f of i.apply()) applied.add(f);
        continue;
      }
      if (!pick) continue;
      for (const f of i.apply(pick.label, pick)) applied.add(f);
      i.applied = pick.label;
    }
    applied = [...applied].sort();
  }

  if (JSON_OUT) {
    console.log(JSON.stringify({ cooldownHours: COOLDOWN_HOURS, items, floating, errors, applied }, null, 2));
  } else {
    printText(applied);
  }
}

main().catch((err) => {
  console.error('check-platform-versions failed:', err.stack || err.message);
  process.exitCode = 2;
});
