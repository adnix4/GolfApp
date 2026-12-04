'use strict';
// Run: npm run test:scripts  (node --test, no extra dependencies)
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { decide } = require('../vercel-ignore');

test('only deps/security-* branches are held, until a [vercel-build] commit', () => {
  assert.equal(decide('main', 'anything').skip, false);
  assert.equal(decide('deps/weekly-2026-12-04', 'chore(deps): weekly').skip, false);
  assert.equal(decide('deps/plan-2026-12-04', 'chore(deps): update plan').skip, false);
  assert.equal(decide('', '').skip, false);
  assert.equal(decide('deps/security-2026-12-04', 'chore(deps): CRITICAL security fixes — needs approval').skip, true);
  assert.equal(decide('deps/security-2026-12-04', 'Approve security fixes [vercel-build]').skip, false);
});

test('exit codes: 0 skips, 1 builds (Vercel ignoreCommand contract)', () => {
  const script = path.join(__dirname, '..', 'vercel-ignore.js');
  const run = (env) => {
    try { execFileSync(process.execPath, [script], { env: { ...process.env, ...env }, stdio: 'ignore' }); return 0; } catch (e) { return e.status; }
  };
  assert.equal(run({ VERCEL_GIT_COMMIT_REF: 'deps/security-x', VERCEL_GIT_COMMIT_MESSAGE: 'chore(deps): fixes' }), 0);
  assert.equal(run({ VERCEL_GIT_COMMIT_REF: 'deps/security-x', VERCEL_GIT_COMMIT_MESSAGE: 'ok [vercel-build]' }), 1);
  assert.equal(run({ VERCEL_GIT_COMMIT_REF: 'feat/x', VERCEL_GIT_COMMIT_MESSAGE: 'x' }), 1);
});

// The Vercel project's Root Directory is apps/web: run vercel.json's ignoreCommand from
// there, through sh, exactly as Vercel does (the first version crashed with MODULE_NOT_FOUND).
test('vercel.json ignoreCommand works from the apps/web Root Directory', (t) => {
  const repo = path.join(__dirname, '..', '..');
  const { ignoreCommand } = require(path.join(repo, 'vercel.json'));
  try { execFileSync('sh', ['-c', 'exit 0'], { stdio: 'ignore' }); } catch { t.skip('no sh on this machine'); return; }
  const run = (cwd, env) => {
    try { execFileSync('sh', ['-c', ignoreCommand], { cwd, env: { ...process.env, ...env }, stdio: 'ignore' }); return 0; } catch (e) { return e.status; }
  };
  for (const cwd of [path.join(repo, 'apps', 'web'), repo]) {
    assert.equal(run(cwd, { VERCEL_GIT_COMMIT_REF: 'deps/security-x', VERCEL_GIT_COMMIT_MESSAGE: 'chore(deps): fixes' }), 0, cwd);
    assert.equal(run(cwd, { VERCEL_GIT_COMMIT_REF: 'deps/security-x', VERCEL_GIT_COMMIT_MESSAGE: 'ok [vercel-build]' }), 1, cwd);
    assert.equal(run(cwd, { VERCEL_GIT_COMMIT_REF: 'main', VERCEL_GIT_COMMIT_MESSAGE: 'x' }), 1, cwd);
  }
});
