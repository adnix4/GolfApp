'use strict';
// Run: npm run test:scripts  (node --test, no extra dependencies)
const test = require('node:test');
const assert = require('node:assert/strict');
const { inRange, vulnerable, criticalFix, criticalFixWith } = require('../lib/security');

const COOL = 72;
const v = (version, hours) => ({ version, hours });

test('inRange understands npm advisory ranges', () => {
  assert.equal(inRange('7.0.6', '<7.1.0'), true);
  assert.equal(inRange('7.1.0', '<7.1.0'), false);
  assert.equal(inRange('2.0.5', '>=2.0.0 <2.1.4'), true);
  assert.equal(inRange('1.9.0', '>=2.0.0 <2.1.4'), false);
  assert.equal(inRange('0.5.0', '<=0.5.0 || >=1.0.0 <1.0.2'), true);
  assert.equal(inRange('1.0.1', '<=0.5.0 || >=1.0.0 <1.0.2'), true);
  assert.equal(inRange('1.0.2', '<=0.5.0 || >=1.0.0 <1.0.2'), false);
  assert.equal(inRange('3.0.0', '*'), true);
  assert.equal(inRange('1.0.0', '^1.0.0'), null); // not advisory syntax: cannot judge
  assert.equal(vulnerable('1.0.0', ['^1.0.0']), true); // ...which fails closed
});

test('no advisory against the installed version -> no exception', () => {
  assert.equal(criticalFix('7.1.0', ['<7.1.0'], [v('7.1.1', 500)], COOL), null);
  assert.equal(criticalFix('7.0.6', [], [v('7.1.0', 1)], COOL), null);
});

test('a fresh fix is taken with the cooldown WAIVED, and it is the smallest fix', () => {
  const f = criticalFix('7.0.6', ['<7.0.7'], [v('7.0.7', 5), v('7.1.0', 2), v('8.0.0', 900)], COOL);
  assert.deepEqual(f, { version: '7.0.7', hours: 5, waived: true, sameMajor: true });
});

test('a mature fix wins over a fresh one: no exception needed', () => {
  const f = criticalFix('7.0.6', ['<7.0.7'], [v('7.0.7', 400), v('7.0.8', 100), v('7.0.9', 3)], COOL);
  assert.deepEqual(f, { version: '7.0.8', hours: 100, waived: false, sameMajor: true });
});

test('same major preferred; another major only when the line has no fix', () => {
  const f = criticalFix('1.4.0', ['<2.0.1'], [v('1.5.0', 900), v('2.0.0', 900), v('2.0.1', 10)], COOL);
  assert.deepEqual(f, { version: '2.0.1', hours: 10, waived: true, sameMajor: false });
});

test('no fixed release yet', () => {
  assert.deepEqual(criticalFix('1.0.0', ['*'], [v('1.0.1', 900)], COOL),
    { version: null, hours: null, waived: false, sameMajor: false });
});

test('criticalFixWith: per-version flags (NuGet) and ceiling', () => {
  const bad = new Set(['10.0.14', '10.0.15']);
  const f = criticalFixWith('10.0.14', (x) => bad.has(x), [v('10.0.15', 900), v('10.0.16', 4), v('11.0.0', 900)], COOL);
  assert.deepEqual(f, { version: '10.0.16', hours: 4, waived: true, sameMajor: true });
  assert.deepEqual(criticalFixWith('10.0.14', (x) => bad.has(x), [v('10.0.16', 4)], COOL, '10.0.15'),
    { version: null, hours: null, waived: false, sameMajor: false });
});

test('an undated version (unlisted / unreadable) is never a fix, even under the waiver', () => {
  const f = criticalFix('4.2.0', ['<4.2.1'], [v('4.2.1', null), v('4.2.2', 20)], COOL);
  assert.deepEqual(f, { version: '4.2.2', hours: 20, waived: true, sameMajor: true });
  assert.deepEqual(criticalFix('4.2.0', ['<4.2.1'], [v('4.2.1', null)], COOL),
    { version: null, hours: null, waived: false, sameMajor: false });
});

test('0.x: the minor is the major line', () => {
  const f = criticalFix('0.35.0', ['<0.36.0'], [v('0.36.0', 900)], COOL);
  assert.equal(f.sameMajor, false);
  const { majorLine } = require('../lib/cooldown');
  assert.equal(majorLine('0.35.6'), '0.35');
  assert.equal(majorLine('8.74.0'), '8');
  assert.equal(majorLine('0.0.3'), '0.0.3');
});
