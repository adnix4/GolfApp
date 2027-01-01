#!/usr/bin/env node
/**
 * Writes dist/_headers, the security headers for the exported admin (EA8).
 * Runs at the end of `npm run build`.
 *
 * The admin is plain files, so its headers can only come from whatever serves
 * them. Netlify and Cloudflare Pages read `_headers` directly. Any other host
 * needs the same lines copied into its own config (docs/DEPLOYMENT.md, Admin).
 *
 * Like the public site, it sends two policies: an enforced one that blocks
 * framing, and the full one as REPORT-ONLY until a real event has run without
 * reports. Here inline scripts are allowed by hash, not 'unsafe-inline': the
 * admin keeps its login in localStorage, which an injected script could read.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const LOCKED = ["object-src 'none'", "base-uri 'self'", "frame-ancestors 'none'"];

/** CSP hashes of every inline script in one page. */
function inlineScriptHashes(html) {
  return [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(([, attrs, body]) => !/\ssrc=/i.test(attrs) && body !== '')
    .map(([, , body]) => `'sha256-${createHash('sha256').update(body).digest('base64')}'`);
}

function contentSecurityPolicy(apiUrl, scriptHashes) {
  const api = new URL(apiUrl).origin;
  const hub = api.replace(/^http/, 'ws'); // SignalR: http → ws, https → wss
  return [
    "default-src 'self'",
    ['script-src', "'self'", ...scriptHashes, 'https://js.stripe.com', 'https://*.js.stripe.com'].join(' '),
    "style-src 'self' 'unsafe-inline'", // react-native-web writes its styles inline
    `img-src 'self' data: blob: https: ${api}`, // logos can live on any https host
    "font-src 'self' data:",
    `connect-src 'self' ${api} ${hub} https://api.stripe.com`,
    'frame-src https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com',
    "form-action 'self'",
    ...LOCKED,
  ].join('; ');
}

/** [name, value] pairs. The camera stays allowed for the Scan page. */
function adminHeaders(apiUrl, scriptHashes) {
  return [
    ['Content-Security-Policy', LOCKED.join('; ')],
    ['Content-Security-Policy-Report-Only', contentSecurityPolicy(apiUrl, scriptHashes)],
    ['X-Frame-Options', 'DENY'],
    ['X-Content-Type-Options', 'nosniff'],
    ['Referrer-Policy', 'strict-origin-when-cross-origin'],
    ['Permissions-Policy', 'camera=(self), microphone=(), geolocation=()'],
    ['Strict-Transport-Security', 'max-age=31536000'], // browsers ignore it over plain http
  ];
}

function headersFile(headers) {
  return ['/*', ...headers.map(([name, value]) => `  ${name}: ${value}`), ''].join('\n');
}

function main() {
  const dist = path.resolve(__dirname, '../dist');
  const pages = fs.readdirSync(dist, { recursive: true }).filter(f => f.endsWith('.html'));
  if (pages.length === 0) throw new Error(`No exported pages in ${dist}. Run "expo export --platform web" first.`);

  const hashes = new Set(pages.flatMap(f => inlineScriptHashes(fs.readFileSync(path.join(dist, f), 'utf8'))));
  const apiUrl = process.env.EXPO_PUBLIC_API_URL || 'http://localhost:5000'; // same default as src/lib/api.ts
  fs.writeFileSync(path.join(dist, '_headers'), headersFile(adminHeaders(apiUrl, [...hashes].sort())));
  console.log(`Wrote dist/_headers (API ${new URL(apiUrl).origin}, ${hashes.size} inline script(s) allowed)`);
}

if (require.main === module) main();

module.exports = { inlineScriptHashes, contentSecurityPolicy, adminHeaders, headersFile };
