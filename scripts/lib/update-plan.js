'use strict';
/**
 * Pure helpers for scripts/update-plan.js: turn the three checkers' JSON into
 * the approval-gated PRs the weekly routine opens beside its own PR.
 *
 *   plan PR      deps/plan-YYYY-MM-DD      draft, "needs approval"
 *     • platform pins on their current line (check-updates:platform --apply)
 *     • NuGet minor moves (check-updates:nuget --level=minor --apply)
 *     • npm same-major range edits (check-updates `rangeEdit`)
 *   security PR  deps/security-YYYY-MM-DD  draft, "needs approval"
 *     • CRITICAL advisories, the one case where the 72h cooldown may be waived
 *
 * Majors are listed in the plan, never applied. No network, no file system.
 */

const { stableParts, compareStable } = require('./cooldown');

/** JSON from an `npm run` capture: npm prints banner lines before the first `{`. */
function parseJsonOutput(text) {
  const at = String(text).indexOf('{');
  if (at < 0) throw new Error('no JSON object in the output');
  return JSON.parse(String(text).slice(at));
}

const RANGE = /^([\^~]|=)?(\d+\.\d+\.\d+)$/;

/** Does `version` satisfy a simple npm range (exact, =x, ^x, ~x)? null = cannot tell. */
function satisfies(version, range) {
  const m = RANGE.exec(String(range).trim());
  const v = stableParts(version);
  if (!m || !v) return null;
  const base = stableParts(m[2]);
  if (compareStable(version, m[2]) < 0) return false;
  if (!m[1] || m[1] === '=') return compareStable(version, m[2]) === 0;
  if (m[1] === '~') return v[0] === base[0] && v[1] === base[1];
  // ^: left-most non-zero part is fixed.
  if (base[0] > 0) return v[0] === base[0];
  if (base[1] > 0) return v[0] === 0 && v[1] === base[1];
  return compareStable(version, m[2]) === 0;
}

/** The same range style moved to `version`: ^8.70.0 -> ^8.74.0, 8.70.0 -> 8.74.0. null = unsupported form. */
function rangeFor(oldRange, version) {
  const m = RANGE.exec(String(oldRange).trim());
  return m && stableParts(version) ? (m[1] || '') + version : null;
}

const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

/**
 * Range edits that let `name` reach `version`: every declaration whose range
 * does not already allow it moves, in its own style. A root `overrides` entry
 * decides the version on its own, so that package is left for a person.
 * manifests: [{ file, json }]. Returns { edits: [{file, section, name, from, to}], manual: [{name, version, why}] }.
 */
function planRangeEdit(name, version, manifests, overrides = {}) {
  if (Object.prototype.hasOwnProperty.call(overrides, name)) {
    return { edits: [], manual: [{ name, version, why: 'pinned by the root package.json overrides' }] };
  }
  const edits = [];
  const manual = [];
  let satisfied = 0;
  for (const { file, json } of manifests) {
    for (const section of SECTIONS) {
      const from = json[section] && json[section][name];
      if (from == null) continue;
      const ok = satisfies(version, from);
      if (ok === true) { satisfied += 1; continue; }
      // Never LOWER a declaration: a range whose floor is above the target is
      // already past it (a newer copy, or another workspace ahead).
      const floor = RANGE.exec(String(from).trim());
      if (floor && compareStable(version, floor[2]) < 0) {
        manual.push({ name, version, why: `${file} ${section} declares "${from}", above ${version}; not lowered` });
        continue;
      }
      const to = ok === false ? rangeFor(from, version) : null;
      if (!to) { manual.push({ name, version, why: `${file} ${section} declares "${from}", which this tool does not rewrite` }); continue; }
      edits.push({ file, section, name, from, to });
    }
  }
  if (edits.length === 0 && manual.length === 0 && satisfied === 0) manual.push({ name, version, why: 'no declaration found to edit' });
  return { edits, manual, satisfied };
}

/** Applies edits to one manifest's text: `"name": "from"` -> `"name": "to"`, formatting untouched. */
function applyEditsToText(text, edits) {
  let out = text;
  const done = new Set();
  for (const e of edits) {
    const key = e.name + '\0' + e.from;
    if (done.has(key)) continue;
    done.add(key);
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`("${esc(e.name)}"\\s*:\\s*")${esc(e.from)}(")`, 'g');
    if (!re.test(out)) throw new Error(`"${e.name}": "${e.from}" not found`);
    out = out.replace(re, `$1${e.to}$2`);
  }
  return out;
}

function releaseNotesUrl(kind, name, version) {
  const v = String(version || '');
  switch (kind) {
    case 'action': return `https://github.com/${name.split('/').slice(0, 2).join('/')}/releases/tag/${v}`;
    case 'node': return `https://github.com/nodejs/node/releases/tag/v${v.replace(/^v/, '')}`;
    case 'dotnet': { const ch = v.split('.').slice(0, 2).join('.'); return `https://github.com/dotnet/core/blob/main/release-notes/${ch}/${v}/${v}.md`; }
    case 'image': {
      const repo = name.replace(/^docker\.io\//, '');
      if (/^mcr\.microsoft\.com\//.test(repo)) return `https://mcr.microsoft.com/en-us/artifact/mar/${repo.replace(/^mcr\.microsoft\.com\//, '')}/tags`;
      return repo.includes('/') ? `https://hub.docker.com/r/${repo}/tags` : `https://hub.docker.com/_/${repo}/tags`;
    }
    case 'cli': case 'npm-pkg': return `https://www.npmjs.com/package/${name}/v/${v}`;
    case 'npm': return `https://github.com/npm/cli/releases/tag/v${v.replace(/^npm@/, '')}`;
    case 'nuget': return `https://www.nuget.org/packages/${name}/${v}#releasenotes-body-tab`;
    default: return null;
  }
}

/** Steps the user must take after merging, by what moved. */
function followUpsFor(row) {
  const out = [];
  if (row.kind === 'image' && /postgis/i.test(row.name)) {
    out.push('Local DB: after `docker compose pull` + `up -d`, follow the upgrade note in infra/docker-compose.yml (REINDEX + REFRESH COLLATION VERSION if the log reports a collation mismatch, then `SELECT postgis_extensions_upgrade();`).');
  } else if (row.kind === 'image' && (row.where || []).some((w) => /docker-compose/.test(w))) {
    out.push(`Local infra: \`docker compose pull\` then \`docker compose up -d\` to run ${row.name} ${row.to}.`);
  } else if (row.kind === 'image' || row.kind === 'dotnet') {
    out.push('API image: deploy-api.yml builds it on the next main push; watch that run.');
  }
  if (row.kind === 'dotnet') out.push(`Local: install .NET SDK ${row.sdk || row.to} (global.json rolls forward only within the feature band).`);
  if (row.kind === 'node') out.push(`Local: install Node ${row.to} (nvm/fnm read .node-version).`);
  if (row.kind === 'action' || row.kind === 'cli') out.push('Deploy workflows only run on main push / tag: watch their first run after merge.');
  if (row.kind === 'npm-pkg' && (row.where || []).some((w) => /apps\/mobile/.test(w))) {
    out.push(`If ${row.name} has native code, rebuild the dev client / EAS build before testing on a device.`);
  }
  return out;
}

/** Everything the two approval PRs would contain, from the checkers' JSON (any may be null). */
function summarize({ npm, nuget, platform } = {}) {
  const plan = [];
  const security = [];
  const manual = [];
  const majors = [];
  const held = [];

  for (const i of (platform && platform.items) || []) {
    if (i.status === 'update' && i.target) {
      plan.push({ kind: i.kind, name: i.name, where: i.where, from: i.current, to: i.target.version, age: i.target.age,
        sdk: i.target.extra && i.target.extra.sdk, securityRelease: !!i.target.security, note: i.note || null,
        url: releaseNotesUrl(i.kind, i.name, i.target.version) });
    }
    if (i.heldBack) held.push({ what: `${i.name} ${i.heldBack.version}`, eligibleIn: i.heldBack.eligibleIn, security: !!i.heldBack.security });
    if (i.newerLine) majors.push({ ecosystem: i.kind, name: i.name, from: i.current, to: i.newerLine.version, age: i.newerLine.age, note: i.note || i.lineNote || null });
  }

  if (nuget && nuget.dotnetAvailable !== false && !nuget.criticalOnly) {
    for (const u of nuget.applyPatch || []) {
      plan.push({ kind: 'nuget', name: u.id, where: u.projects, from: u.from, to: u.to, age: u.age, note: null,
        url: releaseNotesUrl('nuget', u.id, u.to) });
    }
  }
  for (const u of (nuget && nuget.majorAvailable) || []) {
    majors.push({ ecosystem: 'nuget', name: u.id, from: u.current, to: (u.mature && u.mature.version) || u.version,
      age: u.mature && u.mature.version ? u.mature.age : 'still cooling down', note: null });
  }

  for (const a of (npm && npm.actionable) || []) {
    if (a.rangeEdit && a.rangeEdit.version) {
      plan.push({ kind: 'npm-pkg', name: a.name, where: a.dependent ? [a.dependent] : [], from: a.current, to: a.rangeEdit.version,
        age: a.rangeEdit.age, note: 'range edit (same major)', url: releaseNotesUrl('npm-pkg', a.name, a.rangeEdit.version) });
    }
    if (a.major && a.major.version) majors.push({ ecosystem: 'npm', name: a.name, from: a.current, to: a.major.version, age: a.major.age, note: null });
  }

  for (const s of (npm && npm.securityCritical) || []) {
    const adv = (s.advisories || []).map((x) => ({ title: x.title, url: x.url }));
    if (s.fix && s.fix.version && s.fix.sameMajor === false) {
      // The only fix is in a newer major: a breaking upgrade is a person's
      // call, never something a security PR bundles in.
      manual.push({ ecosystem: 'npm', name: s.name, installed: s.installed, advisories: adv,
        why: `fixed only in a newer major (${s.fix.version}): upgrade by hand` });
    } else if (s.fix && s.fix.publishedAt) {
      security.push({ ecosystem: 'npm', name: s.name, path: s.path, installed: s.installed, fix: s.fix.version, age: s.fix.age,
        cooldownWaived: !!s.fix.cooldownWaived, direct: !!s.direct, advisories: adv,
        publishedAt: s.fix.publishedAt, ranges: (s.advisories || []).map((x) => x.range) });
    } else {
      manual.push({ ecosystem: 'npm', name: s.name, installed: s.installed, advisories: adv,
        why: s.fix ? 'fix publish date unknown' : 'no dated fixed release yet (undated or unlisted fixes are never used)' });
    }
  }
  for (const s of (nuget && nuget.securityCritical) || []) {
    if (s.fix && !s.transitive) {
      security.push({ ecosystem: 'nuget', name: s.id, installed: s.installed, fix: s.fix.version, age: s.fix.age,
        cooldownWaived: !!s.fix.cooldownWaived, direct: true, advisories: [] });
    } else {
      manual.push({ ecosystem: 'nuget', name: s.id, installed: s.installed, advisories: [],
        why: !s.fix ? 'no dated fixed release yet (undated or unlisted fixes are never used)' : `transitive in ${s.project}: needs a direct PackageReference to ${s.fix.version}` });
    }
  }

  // A check that did not run must never read as "no CRITICAL advisories".
  const notChecked = [];
  if (npm && npm.auditAvailable === false) notChecked.push('npm: `npm audit` could not run, so npm CRITICAL advisories were not checked');
  if (nuget && nuget.dotnetAvailable === false) notChecked.push(`NuGet: not checked (${nuget.dotnetError || 'dotnet unavailable'})`);
  else if (nuget && nuget.vulnCheckAvailable === false) for (const e of nuget.vulnErrors || []) notChecked.push(`NuGet: ${e}`);

  return { plan, security, manual, majors, held, notChecked, planNeeded: plan.length > 0, securityNeeded: security.length > 0 };
}

const cell = (s) => String(s == null ? '' : s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

function validationSection(validation) {
  return ['## Validation', '', validation && validation.trim() ? validation.trim() : '_The routine did not record validation results._', ''];
}

function stackSection(stackedOn) {
  if (!stackedOn) return [];
  return ['> **Built on top of ' + stackedOn + '.** Until that merges, its changes show in this diff too. Merge it first; the routine rebuilds this branch from scratch every week.', ''];
}

/** Markdown body of the plan PR. */
function planBody(summary, { date, stackedOn, validation, cutoff, hours = 72, swiftpm = null } = {}) {
  const L = [];
  L.push(`# Update plan ${date || ''} — needs your approval`.trim(), '');
  L.push('The weekly routine found updates it may not merge on its own: platform pins (Actions, Node, .NET, images, workflow CLIs), NuGet minor versions and npm same-major range edits. Every version below has been public for at least ' + hours + ' hours' + (cutoff ? ` (cutoff ${cutoff})` : '') + '. They are applied on this branch and validated, but this PR is a **draft**.', '');
  L.push('- **Approve:** read the table and the release notes, mark the PR *Ready for review*, then merge once CI and Vercel pass.');
  L.push('- **Reject:** close it. Next week\'s run rebuilds the plan from scratch (possibly with newer versions).');
  L.push('- **Partly:** tell Claude which rows to drop; they are reverted on this branch.', '');
  L.push(...stackSection(stackedOn));
  L.push('## Planned updates', '', '| Kind | What | Where | From | To | Age | Release notes |', '|---|---|---|---|---|---|---|');
  for (const r of summary.plan) {
    L.push(`| ${cell(r.kind)} | ${cell(r.name)}${r.securityRelease ? ' (security release)' : ''}${r.note ? ` — ${cell(r.note)}` : ''} | ${cell((r.where || []).join(', '))} | ${cell(r.from)} | ${cell(r.to)} | ${cell(r.age)} | ${r.url ? `[notes](${r.url})` : ''} |`);
  }
  L.push('');
  const follow = [...new Set(summary.plan.flatMap(followUpsFor))];
  L.push('## After merging', '');
  if (follow.length) for (const f of follow) L.push(`- ${f}`);
  else L.push('- Nothing beyond the usual: pull main and `npm ci --legacy-peer-deps`.');
  L.push('');
  L.push('## Rolling back', '', '- `git revert -m 1 <merge commit>` restores every pin and range in one commit; then `npm ci --legacy-peer-deps`.');
  if (summary.plan.some((r) => r.kind === 'image' && /postgis/i.test(r.name))) {
    L.push('- PostGIS: the extension upgrade inside an existing database cannot be undone. Take a `pg_dump` before running `postgis_extensions_upgrade()` if the data matters.');
  }
  L.push('');
  L.push(...validationSection(validation));
  L.push(...notCheckedSection(summary));
  if (summary.held.length) {
    L.push('## Still cooling down (not in this plan)', '');
    for (const h of summary.held) L.push(`- ${cell(h.what)}${h.security ? ' [security release]' : ''} — eligible in ~${h.eligibleIn ?? '?'}h`);
    L.push('');
  }
  L.push(...swiftpmSection(swiftpm));
  if (summary.majors.length) {
    L.push('## Major updates available (NOT applied — each is its own project)', '', '| Ecosystem | Package | From | Newest past the cooldown | Age |', '|---|---|---|---|---|');
    for (const m of summary.majors) L.push(`| ${cell(m.ecosystem)} | ${cell(m.name)} | ${cell(m.from)} | ${cell(m.to)} | ${cell(m.age)} |`);
    L.push('');
  }
  L.push('🤖 Generated with [Claude Code](https://claude.com/claude-code)');
  return L.join('\n');
}

/**
 * The weekly SwiftPM readiness line (scripts/check-swiftpm-readiness.js), so
 * the move off CocoaPods is tracked instead of discovered during an SDK upgrade.
 * Informational; omitted when the report could not run.
 */
function swiftpmSection(swiftpm) {
  if (!swiftpm || !swiftpm.line) return [];
  const L = ['## iOS SwiftPM readiness (informational)', '', swiftpm.line, ''];
  if (swiftpm.trunk && swiftpm.trunk.length) {
    L.push(`Still fetched from CocoaPods trunk (read-only since 2026-12-02): ${swiftpm.trunk.join(', ')}.`, '');
  }
  L.push('Details: `npm run check-swiftpm`.', '');
  return L;
}

function notCheckedSection(summary) {
  if (!summary.notChecked || !summary.notChecked.length) return [];
  return ['## ⚠ Not checked this week', '', ...summary.notChecked.map((n) => `- ${cell(n)}`), '',
    'A CRITICAL advisory in these could be open without this PR knowing.', ''];
}

/** Markdown body of the security PR. */
function securityBody(summary, { date, stackedOn, validation, applied, lockfileOnly } = {}) {
  const L = [];
  L.push(`# Security fixes ${date || ''} — needs your approval`.trim(), '');
  L.push('Installed packages have a **CRITICAL** advisory. This is the one case where the 72-hour cooldown may be waived: each row takes the smallest release that fixes the advisory (same major when possible), and a fix that is already past the cooldown is preferred. A waived fix is younger than 72 hours, so read its release notes before approving.', '');
  L.push('- **Approve:** mark the PR *Ready for review*, then push an empty commit with `[vercel-build]` in its message (`git commit --allow-empty -m "Approve security fixes [vercel-build]"`, or ask Claude): Vercel skips this branch until it sees that marker. Merge once CI and Vercel pass on that commit. Before it, a green Vercel check means nothing: a skipped build also reports success ("Canceled by Ignored Build Step").');
  L.push('- **Reject:** close it; the advisory stays open and next week\'s run proposes the fix again.', '');
  if (lockfileOnly && lockfileOnly.length) {
    L.push(`> **Nothing has run the waived release yet** (${lockfileOnly.map(cell).join(', ')}): it was written to the lockfile with \`--package-lock-only --ignore-scripts\`, never installed, and CI holds this draft (Approval gate) until you mark it ready. Marking it ready is what lets CI install and run it.`, '');
  }
  L.push(...notCheckedSection(summary));
  L.push(...stackSection(stackedOn));
  L.push('## Fixes', '', '| Ecosystem | Package | Installed | Fix | Fix age | Cooldown | Advisory | Result |', '|---|---|---|---|---|---|---|---|');
  const res = new Map((applied || []).map((a) => [a.ecosystem + ':' + a.name, a]));
  for (const s of summary.security) {
    const r = res.get(s.ecosystem + ':' + s.name);
    const adv = s.advisories.length ? s.advisories.map((a) => `[${cell(a.title)}](${a.url})`).join('<br>') : (s.ecosystem === 'nuget' ? '[NuGet advisories](https://www.nuget.org/packages/' + s.name + '/' + s.installed + ')' : '');
    L.push(`| ${s.ecosystem} | ${cell(s.name)}${s.direct ? '' : ' (transitive)'} | ${cell(s.installed)} | ${cell(s.fix)} | ${cell(s.age)} | ${s.cooldownWaived ? '**WAIVED**' : 'past 72h'} | ${adv} | ${r ? cell(r.result) : ''} |`);
  }
  L.push('');
  if (summary.manual.length) {
    L.push('## Needs a person (not changed here)', '');
    for (const m of summary.manual) L.push(`- ${m.ecosystem} ${cell(m.name)} ${cell(m.installed)}: ${cell(m.why)}${m.advisories.length ? ' — ' + m.advisories.map((a) => a.url).join(', ') : ''}`);
    L.push('');
  }
  L.push('## Rolling back', '', '- `git revert -m 1 <merge commit>`; then `npm ci --legacy-peer-deps`. Reverting re-opens the advisory.', '');
  L.push(...validationSection(validation));
  L.push('🤖 Generated with [Claude Code](https://claude.com/claude-code)');
  return L.join('\n');
}

module.exports = {
  parseJsonOutput, satisfies, rangeFor, planRangeEdit, applyEditsToText,
  releaseNotesUrl, followUpsFor, summarize, planBody, securityBody,
};
