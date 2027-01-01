'use strict';
// Run: npm run test:scripts  (node --test, no extra dependencies)
const test = require('node:test');
const assert = require('node:assert/strict');
const { prodVersions, isInherited } = require('../lib/audit-base');

const lock = (packages) => ({ packages });
const WS = { source: 101, name: 'ws', severity: 'high', range: '>=7.0.0 <7.5.16' };
const main = lock({
  '': { name: 'root', version: '0.0.1' },
  'node_modules/ws': { version: '7.5.14' },
  'node_modules/@expo/cli/node_modules/ws': { version: '8.23.4' },
});
const judge = (advisory, over = {}) => isInherited(advisory, {
  baseAdvisories: [WS], acceptedOnBase: () => false, headLock: main, baseLock: main, ...over,
});

test('a high advisory main already has, on the same versions, is inherited', () => {
  assert.equal(judge(WS), true);
});

test('a critical always blocks, inherited or not', () => {
  const critical = { ...WS, severity: 'critical' };
  assert.equal(judge(critical, { baseAdvisories: [critical] }), false);
});

test('an advisory the base does not have is introduced', () => {
  assert.equal(judge(WS, { baseAdvisories: [] }), false);
  assert.equal(judge({ ...WS, source: 102 }), false);
});

test('adding another vulnerable version is introduced, even for a known advisory', () => {
  const headLock = lock({ ...main.packages, 'node_modules/x/node_modules/ws': { version: '7.4.0' } });
  assert.equal(judge(WS, { headLock }), false);
});

test('adding a version the advisory does not cover changes nothing', () => {
  const headLock = lock({ ...main.packages, 'node_modules/x/node_modules/ws': { version: '8.24.0' } });
  assert.equal(judge(WS, { headLock }), true);
});

test('moving a vulnerable package from dev to production is introduced', () => {
  const baseLock = lock({ 'node_modules/ws': { version: '7.5.14', dev: true } });
  assert.equal(judge(WS, { baseLock }), false);
});

test('deleting the allowlist entry that covered it is introduced', () => {
  assert.equal(judge(WS, { acceptedOnBase: () => true }), false);
});

test('fails closed: package missing from the lockfile, or a range nobody can read', () => {
  assert.equal(judge(WS, { headLock: lock({}) }), false);
  const headLock = lock({ ...main.packages, 'node_modules/x/node_modules/ws': { version: '9.0.0' } });
  assert.equal(judge({ ...WS, range: '^7.0.0' }, { headLock }), false);
});

test('prodVersions matches whole names, scopes and aliases', () => {
  const l = lock({
    'node_modules/ws': { version: '1.0.0' },
    'node_modules/@expo/ws': { version: '2.0.0' },
    'node_modules/my-ws': { version: '3.0.0' },
    'node_modules/alias': { name: 'ws', version: '4.0.0' },
    'node_modules/a/node_modules/ws': { version: '5.0.0', dev: true },
  });
  assert.deepEqual([...prodVersions(l, 'ws')], ['1.0.0', '4.0.0']);
  assert.deepEqual([...prodVersions(l, '@expo/ws')], ['2.0.0']);
});
