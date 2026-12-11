'use strict';
// Run: npm run test:scripts  (node --test, no extra dependencies)
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseJsonOutput, satisfies, rangeFor, planRangeEdit, applyEditsToText, summarize, planBody, securityBody, releaseNotesUrl,
} = require('../lib/update-plan');

test('parseJsonOutput skips npm banner lines', () => {
  assert.deepEqual(parseJsonOutput('\n> gfp@1 check\n> node x\n\n{"a":1}\n'), { a: 1 });
});

test('satisfies / rangeFor: exact, ^ and ~ keep their style', () => {
  assert.equal(satisfies('8.74.0', '8.70.0'), false);
  assert.equal(satisfies('8.74.0', '^8.70.0'), true);
  assert.equal(satisfies('5.108.4', '~5.104.5'), false);
  assert.equal(satisfies('0.3.9', '^0.3.1'), true);
  assert.equal(satisfies('0.4.0', '^0.3.1'), false);
  assert.equal(satisfies('1.0.0', '>=1 <2'), null);
  assert.equal(rangeFor('~5.104.5', '5.108.4'), '~5.108.4');
  assert.equal(rangeFor('8.70.0', '8.74.0'), '8.74.0');
  assert.equal(rangeFor('>=1', '2.0.0'), null);
});

test('planRangeEdit: edits only declarations that block the version; overrides are left to a person', () => {
  const manifests = [
    { file: 'package.json', json: { devDependencies: { '@typescript-eslint/parser': '8.70.0' } } },
    { file: 'packages/x/package.json', json: { peerDependencies: { '@typescript-eslint/parser': '^8.0.0' }, devDependencies: { '@typescript-eslint/parser': '~8.70.0' } } },
  ];
  const p = planRangeEdit('@typescript-eslint/parser', '8.74.0', manifests, {});
  assert.deepEqual(p.edits.map((e) => [e.file, e.section, e.from, e.to]), [
    ['package.json', 'devDependencies', '8.70.0', '8.74.0'],
    ['packages/x/package.json', 'devDependencies', '~8.70.0', '~8.74.0'],
  ]);
  assert.equal(p.satisfied, 1); // the ^8.0.0 peer already allows it
  assert.equal(planRangeEdit('sharp', '0.35.6', manifests, { sharp: '0.35.6' }).manual[0].why, 'pinned by the root package.json overrides');
});

test('applyEditsToText rewrites just the value and keeps formatting', () => {
  const text = '{\r\n  "devDependencies": {\r\n    "a": "8.70.0",\r\n    "ab": "8.70.0"\r\n  }\r\n}\r\n';
  const out = applyEditsToText(text, [{ name: 'a', from: '8.70.0', to: '8.74.0' }]);
  assert.equal(out, '{\r\n  "devDependencies": {\r\n    "a": "8.74.0",\r\n    "ab": "8.70.0"\r\n  }\r\n}\r\n');
  assert.throws(() => applyEditsToText(text, [{ name: 'zz', from: '1.0.0', to: '1.0.1' }]));
});

const NPM = {
  cooldownCutoff: '2026-11-28T00:00:00.000Z',
  actionable: [
    { name: 'tight', current: '1.2.0', dependent: 'admin', rangeEdit: { version: '1.4.0', age: '9d' }, major: { version: '2.1.0', age: '20d' } },
    { name: 'fresh', current: '3.0.0', rangeEdit: { version: null, newest: '3.1.0', eligibleIn: 10 }, major: null },
  ],
  securityCritical: [
    { name: 'cross-spawn', path: 'node_modules/cross-spawn', installed: '7.0.6', direct: false,
      advisories: [{ title: 'Command injection', url: 'https://github.com/advisories/GHSA-x', range: '<7.1.0' }],
      fix: { version: '7.1.0', age: '20h', cooldownWaived: true, sameMajor: true, publishedAt: '2026-11-30T16:00:00.000Z' } },
    { name: 'nofix', path: 'node_modules/nofix', installed: '1.0.0', direct: true, advisories: [], fix: null },
  ],
};
const NUGET = {
  dotnetAvailable: true, criticalOnly: false,
  applyPatch: [{ id: 'QRCoder', from: '1.6.0', to: '1.9.0', projects: ['apps/api/WebAPI.csproj'], age: '30d' }],
  majorAvailable: [{ id: 'Stripe.net', current: '45.14.0', version: '53.0.0', mature: { version: '53.0.0', age: '12d' } }],
  securityCritical: [
    { id: 'Some.Lib', installed: '2.0.0', transitive: false, fix: { version: '2.0.1', age: '5h', cooldownWaived: true } },
    { id: 'Deep.Lib', installed: '1.0.0', transitive: true, project: 'apps/api/WebAPI.csproj', fix: { version: '1.0.2', age: '9d', cooldownWaived: false } },
  ],
};
const PLATFORM = {
  items: [
    { kind: 'image', name: 'postgis/postgis', where: ['infra/docker-compose.yml'], current: '16-3.6', status: 'update',
      target: { version: '16-3.7', age: '5d old', security: false }, newerLine: { version: '18-3.7', age: '5d old' } },
    { kind: 'node', name: 'node', where: ['.node-version'], current: '24.22.3', status: 'held', target: null,
      heldBack: { version: '24.23.0', eligibleIn: 30, security: true } },
    { kind: 'action', name: 'actions/checkout', where: ['.github/workflows/ci.yml'], current: 'v7.0.1', status: 'current', target: null },
  ],
};

test('summarize splits plan, security, manual, majors and held items', () => {
  const s = summarize({ npm: NPM, nuget: NUGET, platform: PLATFORM });
  assert.deepEqual(s.plan.map((r) => `${r.kind}:${r.name}:${r.to}`), ['image:postgis/postgis:16-3.7', 'nuget:QRCoder:1.9.0', 'npm-pkg:tight:1.4.0']);
  assert.deepEqual(s.security.map((r) => `${r.ecosystem}:${r.name}:${r.fix}:${r.cooldownWaived}`), ['npm:cross-spawn:7.1.0:true', 'nuget:Some.Lib:2.0.1:true']);
  assert.deepEqual(s.manual.map((m) => m.name), ['nofix', 'Deep.Lib']);
  assert.deepEqual(s.majors.map((m) => `${m.name}:${m.to}`), ['postgis/postgis:18-3.7', 'Stripe.net:53.0.0', 'tight:2.1.0']);
  assert.equal(s.held[0].security, true);
  assert.equal(s.planNeeded, true);
  assert.equal(s.securityNeeded, true);
  // A --critical-only NuGet capture never feeds the plan.
  assert.equal(summarize({ nuget: { ...NUGET, criticalOnly: true } }).plan.length, 0);
  // Nothing found -> nothing to open.
  const empty = summarize({ npm: { actionable: [], securityCritical: [] }, platform: { items: [] } });
  assert.equal(empty.planNeeded || empty.securityNeeded, false);
});

test('bodies: draft instructions, follow-ups, waived marker, stacking note', () => {
  const s = summarize({ npm: NPM, nuget: NUGET, platform: PLATFORM });
  const plan = planBody(s, { date: '2026-12-04', stackedOn: '#210 (weekly)', validation: '- type-check: pass', cutoff: NPM.cooldownCutoff });
  assert.match(plan, /needs your approval/);
  assert.match(plan, /Ready for review/);
  assert.match(plan, /postgis_extensions_upgrade/);
  assert.match(plan, /Built on top of #210 \(weekly\)/);
  assert.match(plan, /\| nuget \| QRCoder/);
  assert.match(plan, /Stripe\.net \| 45\.14\.0 \| 53\.0\.0/);
  assert.match(plan, /type-check: pass/);
  assert.doesNotMatch(plan, /SwiftPM readiness/, 'no section when the report did not run');
  const withSpm = planBody(s, { swiftpm: { line: 'iOS SwiftPM readiness: 27/43 native modules ready.', trunk: ['ReachabilitySwift'] } });
  assert.match(withSpm, /## iOS SwiftPM readiness \(informational\)\n\niOS SwiftPM readiness: 27\/43/);
  assert.match(withSpm, /CocoaPods trunk \(read-only since 2026-12-02\): ReachabilitySwift\./);
  const sec = securityBody(s, { date: '2026-12-04', applied: [{ ecosystem: 'npm', name: 'cross-spawn', result: 'fixed: now 7.1.0' }] });
  assert.match(sec, /\*\*WAIVED\*\*/);
  assert.match(sec, /fixed: now 7\.1\.0/);
  assert.match(sec, /Deep\.Lib 1\.0\.0: transitive/);
});

test('releaseNotesUrl per kind', () => {
  assert.equal(releaseNotesUrl('action', 'github/codeql-action/init', 'v3.28.0'), 'https://github.com/github/codeql-action/releases/tag/v3.28.0');
  assert.equal(releaseNotesUrl('image', 'redis', '8.12.1-alpine'), 'https://hub.docker.com/_/redis/tags');
  assert.equal(releaseNotesUrl('dotnet', '.NET', '10.0.16'), 'https://github.com/dotnet/core/blob/main/release-notes/10.0/10.0.16/10.0.16.md');
});

test('planRangeEdit never lowers a declaration whose floor is above the target', () => {
  const manifests = [
    { file: 'package.json', json: { dependencies: { x: '^7.1.0' } } },
    { file: 'apps/a/package.json', json: { dependencies: { x: '~1.7.0' } } },
    { file: 'apps/b/package.json', json: { dependencies: { x: '~1.2.0' } } },
  ];
  const p = planRangeEdit('x', '1.6.3', manifests, {});
  assert.deepEqual(p.edits.map((e) => [e.file, e.to]), [['apps/b/package.json', '~1.6.3']]);
  assert.equal(p.manual.length, 2);
  assert.match(p.manual[0].why, /not lowered/);
});

test('security: a fix only in a newer major goes to a person; checks that did not run are surfaced', () => {
  const npm = {
    auditAvailable: false, actionable: [],
    securityCritical: [{ name: 'lib', path: 'node_modules/lib', installed: '1.4.0', direct: true, advisories: [{ title: 't', url: 'u', range: '<2.0.1' }],
      fix: { version: '2.0.1', age: '10h', cooldownWaived: true, sameMajor: false, publishedAt: '2026-12-01T00:00:00.000Z' } }],
  };
  const nuget = { dotnetAvailable: true, vulnCheckAvailable: false, vulnErrors: ['AWSSDK.S3: advisory data unreadable (HTTP 503)'], applyPatch: [], securityCritical: [] };
  const s = summarize({ npm, nuget });
  assert.equal(s.securityNeeded, false);
  assert.match(s.manual[0].why, /newer major \(2\.0\.1\)/);
  assert.equal(s.notChecked.length, 2);
  const body = securityBody(s, { lockfileOnly: ['cross-spawn'] });
  assert.match(body, /Not checked this week/);
  assert.match(body, /AWSSDK\.S3/);
  assert.match(body, /Nothing has run the waived release yet/);
});
