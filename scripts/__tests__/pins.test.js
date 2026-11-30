'use strict';
// Run: npm run test:scripts  (node --test, no extra dependencies)
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  satisfiesSimple, declaredConflicts, parseDeclared, auditPins, isBehind,
  cooldownGrace, inheritedFrom,
} = require('../lib/pins');

const COOL = 72;
const NOW = Date.parse('2026-11-27T14:00:00Z');
const hoursAgo = (h) => new Date(NOW - h * 36e5);
/** Map<version, Date> from { version: hoursOld }. */
const timesOf = (ages) => new Map(Object.entries(ages).map(([v, h]) => [v, hoursAgo(h)]));

/** One audited row for `name` against `range`, from manifest + lock fixtures. */
function rowFor(name, range, { decls, installs }) {
  const manifests = Object.entries(decls).map(([where, r]) => ({
    where, pkg: { dependencies: { [name]: r } },
  }));
  const lockPkgs = {};
  for (const [key, version] of Object.entries(installs)) lockPkgs[key] = { version };
  const pins = new Map([[name, { range, source: 'SDK 58 native-modules' }]]);
  return auditPins(pins, parseDeclared(manifests), lockPkgs)[0];
}

// The 2026-11-26 shape: Expo moved expo-observe's target across a minor.
const observe = (installed = '58.0.19', declared = '~58.0.19') => rowFor('expo-observe', '~58.1.0', {
  decls: { 'apps/mobile/package.json': declared },
  installs: { 'node_modules/expo-observe': installed },
});

test('satisfiesSimple / declaredConflicts keep their contract', () => {
  assert.equal(satisfiesSimple('58.1.0', '~58.1.0'), true);
  assert.equal(satisfiesSimple('58.0.19', '~58.1.0'), false);
  assert.equal(satisfiesSimple('1.0.0', 'workspace:*'), null);
  assert.equal(declaredConflicts('~57.0.10', '~57.0.19'), false);
  assert.equal(declaredConflicts('~58.0.19', '~58.1.0'), true);
  assert.equal(declaredConflicts('19.3.0', '19.2.3'), true);
});

test('isBehind: lower minor or patch in the same major only', () => {
  assert.equal(isBehind('58.0.19', '~58.1.0'), true);
  assert.equal(isBehind('58.0.32', '~58.0.33'), true);
  assert.equal(isBehind('19.2.3', '19.3.0'), true);
  assert.equal(isBehind('58.1.0', '~58.1.0'), false);
  assert.equal(isBehind('0.87.1', '0.86.3'), false); // ahead — the PR #40 shape
  assert.equal(isBehind('57.0.24', '~58.0.1'), false); // other major
  assert.equal(isBehind('nonsense', '~58.0.1'), false);
});

test('grace covers a target that crossed a minor, and asks for the pin edit', () => {
  const row = observe();
  assert.equal(row.diverged, true);
  assert.equal(row.badDecls.length, 1);
  const g = cooldownGrace(row, timesOf({ '58.0.19': 400, '58.1.0': 46 }), COOL, NOW);
  assert.deepEqual(g, { target: '58.1.0', hours: 46, eligibleIn: 26, needsPinEdit: true });
});

test('grace ends once any release in the target is mature', () => {
  assert.equal(cooldownGrace(observe(), timesOf({ '58.1.0': 84 }), COOL, NOW), null);
  assert.equal(cooldownGrace(observe(), timesOf({ '58.1.0': 80, '58.1.1': 3 }), COOL, NOW), null);
});

test('an in-family patch drift still gets grace without a pin edit', () => {
  const row = rowFor('expo-router', '~58.0.33', {
    decls: { 'apps/mobile/package.json': '~58.0.32' },
    installs: { 'node_modules/expo-router': '58.0.32' },
  });
  assert.equal(row.badDecls.length, 0);
  const g = cooldownGrace(row, timesOf({ '58.0.33': 21 }), COOL, NOW);
  assert.equal(g.needsPinEdit, false);
  assert.equal(g.eligibleIn, 51);
});

test('no grace for ahead-of-target, other-major, manifest-only or undated drift', () => {
  const young = timesOf({ '0.86.3': 5, '19.2.3': 5, '58.0.1': 5, '58.1.0': 5 });
  // PR #40: react-native installed ahead of the SDK target.
  const ahead = rowFor('react-native', '0.86.3', {
    decls: { 'package.json': '0.87.1' }, installs: { 'node_modules/react-native': '0.87.1' },
  });
  assert.equal(cooldownGrace(ahead, young, COOL, NOW), null);
  // PR #64: manifests declared react ahead while the install was behind it.
  const aheadDecl = rowFor('react', '19.2.3', {
    decls: { 'apps/mobile/package.json': '19.3.0' }, installs: { 'node_modules/react': '19.2.2' },
  });
  assert.equal(aheadDecl.badDecls.length, 1);
  assert.equal(cooldownGrace(aheadDecl, young, COOL, NOW), null);
  // Out of major (an SDK upgrade left this behind).
  const otherMajor = rowFor('expo-router', '~58.0.1', {
    decls: { 'apps/mobile/package.json': '~57.0.24' }, installs: { 'node_modules/expo-router': '57.0.24' },
  });
  assert.equal(cooldownGrace(otherMajor, young, COOL, NOW), null);
  // Manifest-only: install already on target, nothing to wait for.
  assert.equal(cooldownGrace(observe('58.1.0'), young, COOL, NOW), null);
  // No publish times -> no evidence the release is new.
  assert.equal(cooldownGrace(observe(), null, COOL, NOW), null);
});

test('inheritedFrom: identical drift on base is inherited', () => {
  assert.equal(inheritedFrom(observe(), observe(), '~58.1.0'), true);
});

test('inheritedFrom: a branch that touches the drifted pin owns it', () => {
  // Moved the install, still off target.
  assert.equal(inheritedFrom(observe('58.0.20'), observe(), '~58.1.0'), false);
  // Edited the manifest range, still off target.
  assert.equal(inheritedFrom(observe('58.0.19', '~58.0.20'), observe(), '~58.1.0'), false);
  // Base was clean: this branch introduced it.
  const clean = rowFor('expo-observe', '~58.1.0', {
    decls: { 'apps/mobile/package.json': '~58.1.0' }, installs: { 'node_modules/expo-observe': '58.1.0' },
  });
  assert.equal(clean.diverged, false);
  assert.equal(inheritedFrom(observe(), clean, '~58.1.0'), false);
  // A second workspace declaring it is new drift too.
  const twoSites = rowFor('expo-observe', '~58.1.0', {
    decls: { 'apps/mobile/package.json': '~58.0.19', 'apps/admin/package.json': '~58.0.19' },
    installs: { 'node_modules/expo-observe': '58.0.19' },
  });
  assert.equal(inheritedFrom(twoSites, observe(), '~58.1.0'), false);
});

test('inheritedFrom: a re-targeted pin (SDK / Node upgrade) is never inherited', () => {
  // Base judged against a different target, or none (other SDK major).
  assert.equal(inheritedFrom(observe(), observe(), '~58.0.19'), false);
  assert.equal(inheritedFrom(observe(), observe(), null), false);
  assert.equal(inheritedFrom(observe(), null, '~58.1.0'), false);
});

test('inheritedFrom: a branch that fixes part of the drift passes', () => {
  // Base had two drifted sites; the branch fixed one and left one alone.
  const base = rowFor('expo-observe', '~58.1.0', {
    decls: { 'apps/mobile/package.json': '~58.0.19', 'apps/admin/package.json': '~58.0.19' },
    installs: { 'node_modules/expo-observe': '58.0.19' },
  });
  const head = observe();
  assert.equal(inheritedFrom(head, base, '~58.1.0'), true);
});
