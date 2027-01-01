'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { inlineScriptHashes, contentSecurityPolicy, adminHeaders, headersFile } = require('../../apps/admin/scripts/write-headers');

const sha = s => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;

test('hashes inline scripts and skips the ones loaded from a file', () => {
  const html = '<script id="_R_">go=true;</script><script src="/a.js" defer></script>';
  assert.deepEqual(inlineScriptHashes(html), [sha('go=true;')]);
});

test('scripts are allowed by hash, never unsafe-inline or eval', () => {
  const scripts = contentSecurityPolicy('https://api.example.com', [sha('x')])
    .split('; ').find(d => d.startsWith('script-src'));
  assert.ok(scripts.includes(sha('x')));
  assert.ok(!scripts.includes('unsafe'));
});

test('allows the API, its live hub and Stripe', () => {
  const connect = contentSecurityPolicy('https://api.example.com/', [])
    .split('; ').find(d => d.startsWith('connect-src')).split(' ');
  for (const origin of ['https://api.example.com', 'wss://api.example.com', 'https://api.stripe.com'])
    assert.ok(connect.includes(origin), origin);
});

test('blocks framing now, only reports the full policy, and keeps the camera', () => {
  const headers = Object.fromEntries(adminHeaders('https://api.example.com', []));
  assert.match(headers['Content-Security-Policy'], /frame-ancestors 'none'/);
  assert.doesNotMatch(headers['Content-Security-Policy'], /script-src/);
  assert.match(headers['Content-Security-Policy-Report-Only'], /script-src/);
  assert.match(headers['Permissions-Policy'], /camera=\(self\)/);
});

test('writes one rule for every path', () => {
  assert.equal(headersFile([['A', '1'], ['B', '2']]), '/*\n  A: 1\n  B: 2\n');
});
