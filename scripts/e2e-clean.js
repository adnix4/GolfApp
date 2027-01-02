#!/usr/bin/env node
/**
 * End-to-end test against a CLEAN build.
 *
 * WHY THIS EXISTS
 * Every bug this session escaped the unit tests and CI, and was only visible by
 * driving the real thing:
 *   • a hook below an early return crashed the scorer (#56) — green in 551 tests
 *   • an SVG sponsor logo drew an empty frame on Android (#63) — fine on web
 *   • re-hosting those logos made every RELATIVE url 404 across admin and web,
 *     because almost nothing called resolveMediaUrl
 *   • the backfill never bumped SponsorsVersion, so devices kept the dead url
 * A clean build matters too: two of those only appeared after `rm -rf
 * node_modules`, and the MSB3021 build lock only appears when a stale API is
 * still running. This script starts from nothing and cleans up after itself.
 *
 * USAGE
 *   node scripts/e2e-clean.js              # full: clean, build, gates, drive
 *   node scripts/e2e-clean.js --fast       # skip the clean+reinstall
 *   node scripts/e2e-clean.js --keep       # leave services running at the end
 *   node scripts/e2e-clean.js --fast --skip-gates   # no lint, type-check or unit tests
 *   node scripts/e2e-clean.js --ci         # a CI runner's fresh checkout: --fast
 *                                          # --skip-gates, plus install, containers and
 *                                          # API build side by side
 *   node scripts/e2e-clean.js --only=api       # everything except the browser UI
 *   node scripts/e2e-clean.js --only=browser   # just the browser UI and its setup
 *
 * CI runs the two --only halves as separate jobs so they overlap. Together they
 * cover every check a run without --only does.
 *
 * The browser UI smoke drives an installed Chromium-family browser (Edge or
 * Chrome are found automatically); point GFP_E2E_BROWSER at the executable to
 * override. Ports owned during a run: 5000 API, 3000 web, 8081 admin UI,
 * 8200 mobile UI — the harness refuses to start if any is taken.
 *
 * Exits non-zero on the first failed phase, with the failing output.
 */

const { execSync, spawn } = require('node:child_process');
const fs   = require('node:fs');
const net  = require('node:net');
const path = require('node:path');
const os   = require('node:os');

const ROOT = path.resolve(__dirname, '..');
const API  = 'http://localhost:5000/api/v1';
const WEB  = 'http://localhost:3000';

// The harness runs against its OWN database and its own Redis db index, so a
// run can never destroy local dev data. Changing these names is a decision, not
// a tidy-up: golf_fundraiser (db 0) is the developer's.
const PG      = 'gfp-postgres';
const REDIS   = 'gfp-redis';
const E2E_DB  = 'golf_fundraiser_e2e';
const E2E_PG_URL    = `postgres://gfp:gfp_local@localhost:5432/${E2E_DB}`;
const E2E_REDIS_URL = 'localhost:6379,defaultDatabase=1';  // SE.Redis syntax, not a redis:// path
// The harness's own Stripe webhook secret: the API it starts verifies with it,
// and phaseWebhooks signs with it, exactly as Stripe would. Never a real secret.
const E2E_WHSEC = 'whsec_e2e_harness_only_not_a_real_secret';
const LOG_DIR = path.join(os.tmpdir(), 'gfp-e2e');

const ARGS = process.argv.slice(2);
const CI   = ARGS.includes('--ci');
const FAST = CI || ARGS.includes('--fast');
const KEEP = ARGS.includes('--keep');
// CI already runs lint/type-check/vitest/dotnet test as separate jobs, so the
// e2e job skips them. The API build stays: boot runs `dotnet run --no-build`.
const SKIP_GATES = CI || ARGS.includes('--skip-gates');
const ONLY = (ARGS.find(a => a.startsWith('--only')) ?? '').split('=')[1] ?? null;
if (ARGS.some(a => a.startsWith('--only')) && !['api', 'browser'].includes(ONLY)) {
  console.error('--only takes "api" or "browser"');   // a typo must not run (and pass) nothing
  process.exit(2);
}

const started = [];           // child processes we own and must stop
const results = [];
let phaseStart = Date.now();

// ── output ────────────────────────────────────────────────────────────────────
const c = { dim: s => `\x1b[2m${s}\x1b[0m`, ok: s => `\x1b[32m${s}\x1b[0m`,
            bad: s => `\x1b[31m${s}\x1b[0m`, hd: s => `\x1b[1m${s}\x1b[0m` };

function phase(name) {
  phaseStart = Date.now();
  process.stdout.write(`\n${c.hd('▶ ' + name)}\n`);
}
// Each step's time is a LAP: from the previous result (or the phase start) to
// this one. It used to run from the phase start, so later steps carried the
// earlier ones ("dotnet clean 150.8s" was mostly npm ci) and the "durations
// must look like real work" check could not be read off the log (T11).
// Work that overlapped something else passes its own `ms`; a lap would be wrong.
function pass(name, detail = '', ms = Date.now() - phaseStart) {
  results.push({ name, ok: true, ms });
  console.log(`  ${c.ok('✓')} ${name} ${c.dim(`${(ms / 1000).toFixed(1)}s`)} ${detail}`);
  phaseStart = Date.now();
}
function fail(name, err) {
  results.push({ name, ok: false, ms: Date.now() - phaseStart, err: String(err) });
  console.log(`  ${c.bad('✗')} ${name}\n${String(err).split('\n').slice(0, 40).map(l => '    ' + l).join('\n')}`);
  throw new Error(name);
}

// An exception that never went through fail() must still sink the run: api()
// and fetch() throw raw Errors, and a bare catch turned that into a green exit.
function record(name, err) {
  results.push({ name, ok: false, ms: Date.now() - phaseStart, err: String(err) });
  const detail = String(err).split('\n').slice(0, 40).map(l => '    ' + l).join('\n');
  console.log(`  ${c.bad('✗')} ${name}\n${detail}`);
}

function run(cmd, opts = {}) {
  return execSync(cmd, { cwd: ROOT, stdio: 'pipe', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitFor(label, check, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await check()) return; } catch { /* not up yet */ }
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${label} after ${timeoutMs / 1000}s`);
}

async function http(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}

// `golfer: true` sends from an address of its own, as a golfer registering at
// home would; otherwise the whole run shares one address and its limits.
let golfers = 0;
async function api(method, p, { body, token, golfer, expect = [200, 201, 204] } = {}) {
  const r = await http(API + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(golfer ? { 'X-Forwarded-For': `10.40.${Math.floor(++golfers / 250)}.${(golfers % 250) + 1}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!expect.includes(r.status)) {
    throw new Error(`${method} ${p} -> ${r.status}\n${r.text.slice(0, 400)}`);
  }
  return r.json;
}

// ── service lifecycle ─────────────────────────────────────────────────────────
function startService(name, cmd, args, cwd, env = {}) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const logPath = path.join(LOG_DIR, `${name}.log`);
  const out = fs.openSync(logPath, 'w');
  // One command string, not (cmd, args): Node 24 flags args + shell:true as
  // DEP0190. The args here are fixed literals, so nothing needs escaping.
  // On POSIX, detached makes the shell a process-group leader so stopAll can
  // kill the whole tree (sh → npm → next, sh → dotnet → WebAPI) by group id;
  // without it kill(-pid) hits no group and the servers outlive the run. On
  // Windows detached would open a console window, and taskkill /T walks the
  // tree anyway.
  const child = spawn([cmd, ...args].join(' '), {
    cwd, env: { ...process.env, ...env }, stdio: ['ignore', out, out], shell: true,
    detached: process.platform !== 'win32',
  });
  started.push({ name, child, logPath });
  return logPath;
}

// Runs a command to its end in the background. Never rejects: the caller decides
// when to report a failure. Teardown stops it if the run ends first.
async function runTask(name, cmd, args, env) {
  const t0 = Date.now();
  const logPath = startService(name, cmd, args, ROOT, env);
  const svc = started.find(s => s.name === name);
  const code = await new Promise(resolve => {
    svc.child.once('exit', c => resolve(c ?? 1));
    svc.child.once('error', () => resolve(1));
  });
  const i = started.indexOf(svc);
  if (i !== -1) started.splice(i, 1);   // gone: teardown must not kill a reused pid
  return { ok: code === 0, ms: Date.now() - t0, logPath };
}

const logTail = logPath => fs.readFileSync(logPath, 'utf8').trim().split('\n').slice(-40).join('\n');

function stopAll() {
  for (const { name, child } of started) {
    try {
      // Windows needs the tree killed; a bare kill leaves the real server
      // running and holding both its port and the .NET build lock, which is
      // exactly the MSB3021 failure this script exists to avoid.
      if (process.platform === 'win32') run(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore' });
      else process.kill(-child.pid, 'SIGKILL');
      console.log(`  ${c.dim('stopped ' + name)}`);
    } catch (e) {
      // Already gone is fine (ESRCH; taskkill exits 128). Anything else means
      // a server may still hold its port — say so, don't swallow it.
      if (e.code !== 'ESRCH' && e.status !== 128) {
        console.log(`  ${c.dim(`could not stop ${name}: ${e.message.split('\n')[0]}`)}`);
      }
    }
  }
  started.length = 0;
}

// Detached services sit outside the terminal's process group, so Ctrl+C no
// longer reaches them; stop them here or an interrupted run orphans them.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { if (!KEEP) stopAll(); process.exit(130); });
}
// An exception thrown inside an event callback (a puppeteer page listener, a
// stream) never reaches main's try/finally, so teardown would be skipped and
// the API/web/browser left holding their ports for the next run.
process.on('uncaughtException', e => {
  console.log(`\n  ${c.bad('✗')} uncaught exception\n${String(e.stack || e).split('\n').slice(0, 15).map(l => '    ' + l).join('\n')}`);
  if (!KEEP) stopAll();
  process.exit(1);
});

// ── port guard ────────────────────────────────────────────────────────────────
// Boot only waits for SOMETHING to answer on :5000 / :3000. If a dev API or web
// server is already there, ours fails to bind and the wait succeeds against the
// dev one, so every phase runs against golf_fundraiser and still prints "all
// passed" (T6). Refuse to start instead, before the clean phase spends minutes
// and before dotnet clean trips the running API's MSB3021 build lock.
const OWNED_PORTS = [[5000, 'API'], [3000, 'web'], [8081, 'admin UI'], [8200, 'mobile UI']];

function portAnswers(port, host) {
  return new Promise(resolve => {
    const sock = net.connect({ port, host });
    const done = up => { sock.destroy(); resolve(up); };
    sock.setTimeout(1000, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function portOwner(port) {
  try {
    if (process.platform === 'win32') {
      const line = run('netstat -ano -p tcp').split('\n')
        .find(l => /LISTENING/.test(l) && new RegExp(`:${port}\\s`).test(l));
      return line ? `PID ${line.trim().split(/\s+/).pop()}` : '';
    }
    const pid = run(`lsof -t -iTCP:${port} -sTCP:LISTEN`).trim().split('\n')[0];
    return pid ? `PID ${pid}` : '';
  } catch { return ''; }
}

async function phasePorts() {
  phase('Port guard');
  const busy = [];
  for (const [port, name] of OWNED_PORTS) {
    // The dev API binds 127.0.0.1 and ::1 separately; check both families.
    if (await portAnswers(port, '127.0.0.1') || await portAnswers(port, '::1')) {
      const owner = portOwner(port);
      busy.push(`:${port} (${name}) is already in use${owner ? ` by ${owner}` : ''}`);
    }
  }
  if (busy.length) {
    fail('ports free', busy.join('\n') +
      '\nStop your dev servers (or a previous --keep run) and re-run. The harness' +
      '\nwould otherwise test THEM, against the dev database, and report a pass.');
  }
  pass('ports free', c.dim(OWNED_PORTS.map(([p]) => ':' + p).join(' ')));
}

// Ready means OUR process logged that it is serving the expected port, and is
// still alive. An HTTP answer alone could come from someone else's server.
function ownServiceReady(name, logLine) {
  const svc = started.find(s => s.name === name);
  if (svc.child.exitCode !== null) {
    throw new Error(`${name} exited (code ${svc.child.exitCode}) — see ${svc.logPath}`);
  }
  return logLine.test(fs.readFileSync(svc.logPath, 'utf8'));
}

async function waitForOwn(name, logLine, httpCheck, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // An exited service fails immediately; the bare waitFor would keep polling.
    if (ownServiceReady(name, logLine)) {
      try { if (await httpCheck()) return; } catch { /* not answering yet */ }
    }
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${name} after ${timeoutMs / 1000}s`);
}

// ── phases ────────────────────────────────────────────────────────────────────

// --ci only. The three are independent, and the web exports need nothing but
// node_modules, so the browser half starts them the moment npm ci is done rather
// than after the API build: they are the longest thing in that job.
async function phaseSetup() {
  phase('Set up (side by side)');
  let uiPrep = null;
  const report = async (name, task) => {
    const { ok, ms, logPath } = await task;
    if (!ok) fail(name, logTail(logPath));
    pass(name, '', ms);
  };
  await Promise.all([
    report('npm ci', runTask('npm-ci', 'npm', ['ci', '--legacy-peer-deps']).then(r => {
      if (r.ok && ONLY === 'browser') uiPrep = startUiPrep();
      return r;
    })),
    report('containers started', runTask('docker-up', 'docker',
      ['compose', '-f', 'infra/docker-compose.yml', 'up', '-d', 'postgres', 'redis'])),
    report('dotnet build', runTask('dotnet-build', 'dotnet', ['build', 'apps/api/WebAPI.csproj'])),
  ]);
  return uiPrep;
}

async function phaseClean() {
  phase('Clean slate');
  try {
    // The harness owns golf_fundraiser_e2e and nothing else. Dropping and
    // recreating THAT gives the same guarantee `down -v` used to — migrations
    // run from zero, so no leftover test event can make a broken query look
    // like it works — without touching the developer's own database. It used
    // to drop the whole volume, which on 2026-09-23 deleted a real account.
    // Only the two services the harness uses; pgadmin is a dev convenience and
    // just another image to pull on a fresh CI runner.
    run('docker compose -f infra/docker-compose.yml up -d postgres redis');
    // -h 127.0.0.1, not the socket: on a FRESH volume the image runs init
    // scripts on a temporary socket-only server, then restarts. A socket check
    // passes during init and the DROP/CREATE below races the restart.
    await waitFor('postgres', () => { run(`docker exec ${PG} pg_isready -h 127.0.0.1 -U gfp`, { stdio: 'ignore' }); return true; }, 120_000);
    await waitFor('redis', () => run(`docker exec ${REDIS} redis-cli ping`).trim() === 'PONG', 60_000);
    run(`docker exec ${PG} psql -U gfp -d postgres -v ON_ERROR_STOP=1 ` +
        `-c "DROP DATABASE IF EXISTS ${E2E_DB} WITH (FORCE)" ` +
        `-c "CREATE DATABASE ${E2E_DB} OWNER gfp"`, { stdio: 'ignore' });
    // Redis db 1 is the harness's; FLUSHDB there never touches dev's db 0.
    run(`docker exec ${REDIS} redis-cli -n 1 FLUSHDB`, { stdio: 'ignore' });
    pass('docker infra up, e2e database recreated');
  } catch (e) { fail('docker infra', e.stdout || e.message); }

  if (FAST) { console.log(`  ${c.dim('skipping reinstall (--fast)')}`); return; }

  try {
    fs.rmSync(path.join(ROOT, 'node_modules'), { recursive: true, force: true });
    run('npm ci --legacy-peer-deps');
    pass('npm ci from a removed node_modules');
  } catch (e) { fail('npm ci', e.stdout || e.message); }

  try {
    run('dotnet clean apps/api/WebAPI.csproj', { stdio: 'ignore' });
    pass('dotnet clean');
  } catch (e) { fail('dotnet clean', e.stdout || e.message); }
}

async function phaseGates() {
  if (CI) return;   // phaseSetup built the API; other jobs run the rest
  phase('Static gates');
  if (SKIP_GATES) console.log(`  ${c.dim('--skip-gates: only the API build runs (CI runs the rest as separate jobs)')}`);
  // --force defeats the turbo cache: on a clean run these must actually
  // execute, or a 0.6s "pass" is just a replayed log from an earlier build.
  const f = FAST ? '' : ' -- --force';
  const gates = [
    ['lint',        'npm run lint' + f],
    ['type-check',  'npm run type-check' + f],
    ['js tests',    'npm test' + f],
    ['audit:prod',  'npm run audit:prod'],
    ['dotnet build','dotnet build apps/api/WebAPI.csproj'],
    ['api tests',   'dotnet test apps/api-tests/WebAPI.Tests.csproj'],
  ];
  for (const [name, cmd] of gates) {
    if (SKIP_GATES && name !== 'dotnet build') continue;
    phaseStart = Date.now();
    try { const out = run(cmd); pass(name, summarise(name, out)); }
    catch (e) { fail(name, (e.stdout || '') + (e.stderr || '')); }
  }
}

function summarise(name, out) {
  // turbo and vitest colour their output, and the escapes sit between the label
  // and the number ("Tests \x1b[32m139 passed"), so strip them before matching.
  out = out.replace(/\x1b\[[0-9;]*m/g, '');
  if (/tests?/i.test(name)) {
    const dotnet = out.match(/Passed!\s+-\s+Failed:\s+\d+,\s+Passed:\s+(\d+)/);
    if (dotnet) return c.dim(`${dotnet[1]} passing`);
    const vitest = [...out.matchAll(/Tests\s+(\d+) passed/g)].reduce((a, m) => a + Number(m[1]), 0);
    if (vitest) return c.dim(`${vitest} passing`);
  }
  if (name === 'lint') {
    const warn = [...out.matchAll(/(\d+) problems? \((\d+) errors?, (\d+) warnings?\)/g)];
    const errs = warn.reduce((a, m) => a + Number(m[2]), 0);
    const wrns = warn.reduce((a, m) => a + Number(m[3]), 0);
    return c.dim(`${errs} errors, ${wrns} warnings`);
  }
  return '';
}

async function phaseBoot() {
  phase('Boot services');
  // Development logs SQL at Warning, which hides the "Executed DbCommand" lines
  // phaseJoinCost counts. An argument, not an env var: the key has dots in it,
  // and a POSIX sh may drop env names like that.
  startService('api', 'dotnet', ['run', '--no-build', '--project', 'apps/api/WebAPI.csproj',
    '--', '--Logging:LogLevel:Microsoft.EntityFrameworkCore.Database.Command=Information'], ROOT, {
    DATABASE_URL: E2E_PG_URL,
    REDIS_URL:    E2E_REDIS_URL,
    STRIPE_WEBHOOK_SECRET: E2E_WHSEC,
    // Never the developer's email key: a run registers dozens of golfers and
    // would email each one. A space counts as set, so .env.local can't fill it
    // in, and the API reads it as "email is not set up" (as on a CI runner).
    SENDGRID_API_KEY: ' ',
    SUPER_ADMIN_EMAIL: SUPER_ADMIN.email,
    SUPER_ADMIN_PASSWORD: SUPER_ADMIN.password,
    // Lets a phase act as many callers (X-Forwarded-For). Requests without the
    // header still all come from one address, which phaseVenueNat relies on.
    TRUST_FORWARDED_HEADERS: 'true',
    ASPNETCORE_ENVIRONMENT: 'Development',
  });
  startService('web', 'npm', ['run', 'dev'], path.join(ROOT, 'apps/web'));

  // Neither needs the other to start, so wait for both at once. Each promise
  // settles to a result: a rejection while the other is awaited would be
  // unhandled and kill the run without a summary.
  const timed = async (ready) => {
    const t0 = Date.now();
    try { await ready; return { ms: Date.now() - t0 }; } catch (e) { return { err: e.message }; }
  };
  const boots = [
    ['API on :5000', timed(waitForOwn('api', /Now listening on: http:\/\/localhost:5000\b/,
      async () => (await http(`${API}/pub/events/ZZZZZZZZ`)).status === 404, 240_000))],
    // Next silently moves to :3001 when :3000 is taken, so require the exact port.
    ['web on :3000', timed(waitForOwn('web', /Local:\s+http:\/\/localhost:3000\b/,
      async () => (await http(WEB)).status === 200, 180_000))],
  ];
  for (const [name, boot] of boots) {
    const { ms, err } = await boot;
    if (err) fail(name, err);
    pass(name, '', ms);
  }
}

async function phaseTournament() {
  phase('Drive a tournament end to end');
  const stamp = Date.now();
  const ctx = {};

  const auth = await api('POST', '/auth/register', { body: {
    email: `e2e.${stamp}@example.com`, password: 'E2eVerify!2026#pw',
    displayName: 'E2E', orgName: `E2E Org ${stamp}`, orgSlug: `e2e-org-${stamp}`, is501c3: true,
  }});
  ctx.token = auth.accessToken;
  ctx.orgEmail = `e2e.${stamp}@example.com`; ctx.orgPassword = 'E2eVerify!2026#pw';
  ctx.orgSlug = `e2e-org-${stamp}`;
  pass('organizer registered');

  const ev = await api('POST', '/events', { token: ctx.token, body: {
    name: `E2E ${stamp}`, format: 'Scramble', startType: 'Shotgun', holes: 18,
    startAt: new Date(Date.now() + 864e5).toISOString(), config: { maxTeams: 10 },
  }});
  ctx.eventId = ev.id; ctx.code = ev.eventCode;
  pass('event created', c.dim(ctx.code));

  await api('PATCH', `/events/${ctx.eventId}`, { token: ctx.token, body: { status: 'Registration' } });

  const PARS = [4,5,3,4,4,3,5,4,4, 4,3,5,4,4,3,4,5,4];
  await api('POST', `/events/${ctx.eventId}/course`, { token: ctx.token, body: {
    name: 'E2E National', address: '1 Fairway', city: 'Austin', state: 'TX', zip: '78701',
    holes: PARS.map((par, i) => ({ holeNumber: i + 1, par, handicapIndex: i + 1,
      yardageWhite: 300 + par * 40, yardageBlue: 330 + par * 40, yardageRed: 260 + par * 40 })),
  }});
  pass('course attached');

  const team = await api('POST', `/events/${ctx.eventId}/register/team`, { body: {
    teamName: 'E2E Team', maxPlayers: 4,
    players: ['Ava Stone', 'Ben Ortiz', 'Cleo Nakano', 'Dev Kaur'].map((n, i) => {
      const [firstName, lastName] = n.split(' ');
      return { firstName, lastName, email: `e2e.${i}.${stamp}@example.com`, handicapIndex: 8 + i };
    }),
  }});
  ctx.teamId = team.id ?? team.teamId ?? team.team?.id;
  pass('team registered');

  for (const status of ['Active', 'Scoring']) {
    await api('PATCH', `/events/${ctx.eventId}`, { token: ctx.token, body: { status } });
  }
  pass('status machine walked to Scoring');

  let join = await api('POST', `/events/${ctx.code}/join`, {
    body: { email: `e2e.0.${stamp}@example.com`, deviceId: `e2e-${stamp}` } });
  if (join.verificationRequired) {
    join = await api('POST', `/events/${ctx.code}/join`, {
      body: { email: `e2e.0.${stamp}@example.com`, deviceId: `e2e-${stamp}`, verificationCode: '999999' } });
  }
  if (!join.sessionToken) fail('join', 'no sessionToken returned');
  ctx.join = join; ctx.deviceId = `e2e-${stamp}`; ctx.eventName = `E2E ${stamp}`;
  ctx.sessionToken = join.sessionToken; ctx.joinTeamId = join.team?.id;
  ctx.joinPlayerId = join.player?.id; ctx.stamp = stamp;
  pass('golfer joined', c.dim(`${join.team?.players?.length} players`));

  // The outbid-alert token is the golfer's own (D5): player ids are public, so
  // registering without the /join session must be refused, with a 404 that is
  // indistinguishable from an unknown player.
  const pushUrl = `/players/${ctx.joinPlayerId}/push-token`;
  const stolen = await http(`${API}${pushUrl}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'ExponentPushToken[attacker]' }) });
  if (stolen.status !== 404) fail('push token needs the session', `no session → ${stolen.status}, expected 404`);
  const own = await api('POST', pushUrl, { body: { token: 'ExponentPushToken[e2e]', sessionToken: ctx.sessionToken } });
  if (own?.registered !== true) fail('push token registers', JSON.stringify(own));
  pass('push token: own session registers, none is refused', c.dim('200 · 404'));

  const gross = [3, 5, 3, 4, 3, 2, 5, 4, 4];   // -3 through 9
  const sync = await api('POST', '/sync/scores', { body: {
    eventId: ctx.eventId, teamId: ctx.joinTeamId ?? ctx.teamId,
    sessionToken: ctx.sessionToken, deviceId: `e2e-${stamp}`,
    scores: gross.map((g, i) => ({ holeNumber: i + 1, grossScore: g, putts: 2, clientTimestampMs: Date.now() + i })),
  }});
  if (sync.accepted !== 9 || sync.conflicts !== 0) fail('score sync', JSON.stringify(sync));
  pass('9 holes synced', c.dim('0 conflicts'));

  const lb = await api('GET', `/pub/events/${ctx.code}/leaderboard`);
  const row = (lb.standings ?? [])[0];
  if (!row || row.toPar !== -3 || row.grossTotal !== 33 || row.holesComplete !== 9) {
    fail('leaderboard', `expected -3/33/thru 9, got ${JSON.stringify(row)}`);
  }
  pass('public leaderboard agrees', c.dim('-3 · 33 · thru 9'));

  return ctx;
}

// ── scoring formats and conflicts (T9) ────────────────────────────────────────
// The tournament phase plays one Scramble, happy path only. Each check below
// runs on its OWN event so it cannot disturb what later phases assert about
// the main one (the scores page expects -3).

const E2E_PARS = [4,5,3,4,4,3,5,4,4, 4,3,5,4,4,3,4,5,4];

// Register → course → team → Scoring → join the first golfer. Returns ids and
// the golfer's session so the caller can sync as that device.
async function setupScoringEvent(ctx, format, players) {
  const tag = `${format}-${Date.now()}`;
  const ev = await api('POST', '/events', { token: ctx.token, body: {
    name: `E2E ${tag}`, format, startType: 'Shotgun', holes: 18,
    startAt: new Date(Date.now() + 864e5).toISOString(), config: { maxTeams: 10 },
  }});
  await api('PATCH', `/events/${ev.id}`, { token: ctx.token, body: { status: 'Registration' } });
  await api('POST', `/events/${ev.id}/course`, { token: ctx.token, body: {
    name: 'E2E National', address: '1 Fairway', city: 'Austin', state: 'TX', zip: '78701',
    holes: E2E_PARS.map((par, i) => ({ holeNumber: i + 1, par, handicapIndex: i + 1,
      yardageWhite: 300 + par * 40, yardageBlue: 330 + par * 40, yardageRed: 260 + par * 40 })),
  }});
  const team = await api('POST', `/events/${ev.id}/register/team`, { body: {
    teamName: `Team ${format}`, maxPlayers: 4,
    players: players.map((n, i) => {
      const [firstName, lastName] = n.split(' ');
      return { firstName, lastName, email: `e2e.${tag}.${i}@example.com`, handicapIndex: 10 };
    }),
  }});
  for (const status of ['Active', 'Scoring']) {
    await api('PATCH', `/events/${ev.id}`, { token: ctx.token, body: { status } });
  }
  const deviceId = `e2e-${tag}`;
  const body = { email: `e2e.${tag}.0@example.com`, deviceId };
  let join = await api('POST', `/events/${ev.eventCode}/join`, { body });
  if (join.verificationRequired) {
    join = await api('POST', `/events/${ev.eventCode}/join`, { body: { ...body, verificationCode: '999999' } });
  }
  if (!join.sessionToken) fail(`${format} join`, 'no sessionToken returned');
  const byName = Object.fromEntries((join.team?.players ?? []).map(p => [`${p.firstName} ${p.lastName}`, p.id]));
  return { eventId: ev.id, code: ev.eventCode, teamId: join.team?.id ?? team.id ?? team.teamId,
           deviceId, sessionToken: join.sessionToken, playerIds: players.map(n => byName[n]), join,
           emails: players.map((_, i) => `e2e.${tag}.${i}@example.com`) };
}

function syncAs(e, scores, extra = {}) {
  return api('POST', '/sync/scores', { body: {
    eventId: e.eventId, teamId: e.teamId, sessionToken: e.sessionToken, deviceId: e.deviceId, ...extra,
    scores: scores.map((s, i) => ({ putts: 2, clientTimestampMs: Date.now() + i, ...s })),
  }});
}

async function phaseFormats(ctx) {
  phase('Scoring formats (U8)');
  // Two golfers, three holes (pars 4, 5, 3). Ava: 4,5,3 = E (12). Ben: 5,6,4 = +3 (15).
  const shots = [[4, 5], [5, 6], [3, 4]];

  // Stroke Play scores each golfer on their own ball: an individual board.
  phaseStart = Date.now();
  {
    const e = await setupScoringEvent(ctx, 'Stroke', ['Ava Stroke', 'Ben Stroke']);
    const [ava, ben] = e.playerIds;
    if (!ava || !ben) fail('stroke setup', `player ids missing: ${JSON.stringify(e.playerIds)}`);
    const sync = await syncAs(e, shots.map(([a, b], i) => ({
      holeNumber: i + 1, grossScore: a + b, playerShots: { [ava]: a, [ben]: b } })));
    if (sync.accepted !== 3 || sync.conflicts !== 0) fail('stroke sync', JSON.stringify(sync));
    const lb = await api('GET', `/pub/events/${e.code}/leaderboard`);
    const ind = lb.individuals ?? [];
    const row = id => ind.find(r => r.playerId === id);
    const A = row(ava), B = row(ben);
    if (!A || !B || A.rank !== 1 || A.toPar !== 0 || A.grossTotal !== 12 || A.holesComplete !== 3 ||
        B.rank !== 2 || B.toPar !== 3 || B.grossTotal !== 15 || B.strokesBack !== 3) {
      fail('stroke individual board', `expected Ava E/12 1st, Ben +3/15 2nd (3 back), got ${JSON.stringify(ind)}`);
    }
    pass('Stroke Play ranks golfers individually', c.dim('Ava E · Ben +3'));
  }

  // Stableford: per golfer max(0, par − strokes + 2), summed per team.
  // Ava 2+2+2, Ben 1+1+1 → 9 points.
  phaseStart = Date.now();
  {
    const e = await setupScoringEvent(ctx, 'Stableford', ['Ava Stable', 'Ben Stable']);
    const [ava, ben] = e.playerIds;
    const sync = await syncAs(e, shots.map(([a, b], i) => ({
      holeNumber: i + 1, grossScore: a + b, playerShots: { [ava]: a, [ben]: b } })));
    if (sync.accepted !== 3 || sync.conflicts !== 0) fail('stableford sync', JSON.stringify(sync));
    const lb = await api('GET', `/pub/events/${e.code}/leaderboard`);
    const row = (lb.standings ?? [])[0];
    if (!row || row.stablefordPoints !== 9 || row.holesComplete !== 3) {
      fail('stableford points', `expected 9 points thru 3, got ${JSON.stringify(row)}`);
    }
    pass('Stableford sums per-golfer points', c.dim('9 pts thru 3'));
  }

  // Best Ball: the team takes the lowest golfer on each hole (Rule 23).
  // min(4,5) + min(5,6) + min(3,4) = 12 on par 12 → E. A Scramble-style sum
  // would give 27.
  phaseStart = Date.now();
  {
    const e = await setupScoringEvent(ctx, 'BestBall', ['Ava Best', 'Ben Best']);
    const [ava, ben] = e.playerIds;
    const sync = await syncAs(e, shots.map(([a, b], i) => ({
      holeNumber: i + 1, grossScore: a + b, playerShots: { [ava]: a, [ben]: b } })));
    if (sync.accepted !== 3 || sync.conflicts !== 0) fail('best ball sync', JSON.stringify(sync));
    const lb = await api('GET', `/pub/events/${e.code}/leaderboard`);
    const row = (lb.standings ?? [])[0];
    if (!row || row.grossTotal !== 12 || row.toPar !== 0 || row.holesComplete !== 3) {
      fail('best ball low ball', `expected 12 / E thru 3 (not the 27 sum), got ${JSON.stringify(row)}`);
    }
    pass('Best Ball takes the low ball per hole', c.dim('12 · E thru 3'));
  }
}

// The public leaderboard is a 2s-TTL Redis read-through cache that nothing
// invalidates (spec §3: the TTL absorbs spectator bursts). A read within 2s of
// a change can be stale BY DESIGN, so poll until the expected row appears.
async function boardRowUntil(code, ok, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  let row;
  do {
    row = (await api('GET', `/pub/events/${code}/leaderboard`)).standings?.[0];
    if (row && ok(row)) return row;
    await sleep(500);
  } while (Date.now() < deadline);
  return row;
}

// The runbook's no-signal fallback (problemList D22): the phone's QR scorecard,
// scanned at the desk. Uses the contract fixture the phone's own builder
// produces (apps/api-tests/Fixtures/qr-payload-v1.txt), re-targeted at this
// run's event and team, so the server reads the phone's exact format against
// real Postgres. Both parts of the two-part card, then the leaderboard.
async function phaseQrTransfer(ctx) {
  phase('QR scorecard transfer');
  const e = await setupScoringEvent(ctx, 'Scramble', ['Qr Golfer', 'Qr Partner']);
  const fixture = fs.readFileSync(path.join(ROOT, 'apps/api-tests/Fixtures/qr-payload-v1.txt'), 'utf8')
    .split(/\r?\n/).filter(Boolean);
  let imported = 0;
  for (const part of fixture) {
    const card = JSON.parse(Buffer.from(part, 'base64').toString('utf8'));
    card.ec = e.code; card.tid = e.teamId;
    const r = await api('POST', `/events/${e.eventId}/scores/qr-collect`, { token: ctx.token,
      body: { payload: Buffer.from(JSON.stringify(card), 'utf8').toString('base64') } });
    imported += r.scoresImported;
  }
  if (imported !== 6) fail('QR import', `expected 6 holes from the two-part card, got ${imported}`);
  // 4+5+3+4+6+4 = 26 on pars 4,5,3,4,4,3 = 23 → +3 thru 6.
  const row = await boardRowUntil(e.code, r => r.holesComplete === 6 && r.grossTotal === 26);
  if (!row || row.holesComplete !== 6 || row.grossTotal !== 26 || row.toPar !== 3) {
    fail('QR import on the board', `expected +3 · 26 · thru 6, got ${JSON.stringify(row)}`);
  }
  // The phone that showed the card can still correct a hole after the import.
  const cardId = JSON.parse(Buffer.from(fixture[0], 'base64').toString('utf8')).did;
  const fix = await syncAs(e, [{ holeNumber: 1, grossScore: 5 }], { cardId });
  if (fix.accepted !== 1 || fix.conflicts !== 0) fail('QR card corrected by its phone', JSON.stringify(fix));
  pass("phone's two-part QR card imports, scores and can be corrected", c.dim('6 holes · +3 · 26'));
}

// D23: the 142-char check-in token 500'd on Postgres's varchar(128) while EF
// InMemory (unit tests) ignored the limit. This runs it on the real column.
// QR1: only signed-in staff act on the code; the public link must not.
async function phaseCheckinQr(ctx) {
  phase('Player check-in QR');
  const e = await setupScoringEvent(ctx, 'Scramble', ['Chk Golfer', 'Chk Partner']);
  for (let i = 0; i < 2; i++) {   // the second run replaces, never duplicates
    const gen = await api('POST', `/events/${e.eventId}/qr/generate`, { token: ctx.token,
      body: { types: ['PlayerCheckin'] } });
    if (gen.count !== 2) fail('check-in QR generate', JSON.stringify(gen));
  }
  const all = (await api('GET', `/events/${e.eventId}/qr`, { token: ctx.token }))
    .filter(q => q.qrType === 'PlayerCheckin');
  if (all.length !== 2 || all.some(q => !q.playerId || q.token.length > 128)) {
    fail('check-in QRs stored', JSON.stringify(all.map(q => [q.playerName, q.token.length])));
  }
  const mine = all.find(q => q.playerId === e.playerIds[0]).token;
  if (e.join.player.checkInCode !== mine || e.join.team.players.some(p => p.checkInCode)) {
    fail('check-in code on the phone', 'the golfer should get their own code and nobody else\'s');
  }
  await api('GET', `/pub/qr/scan?token=${encodeURIComponent(mine)}`, { expect: [400] });
  const lookup = (token, opts) => api('POST', `/events/${e.eventId}/qr/check-in-lookup`, { token: ctx.token, body: { token }, ...opts });
  const before = await lookup(mine);
  await api('POST', `/events/${e.eventId}/players/${before.player.id}/check-in`, { token: ctx.token, body: {} });
  const after = await lookup(mine);
  if (before.player.firstName !== 'Chk' || before.player.checkInStatus !== 'Pending' || after.player.checkInStatus !== 'CheckedIn') {
    fail('staff check-in scan', JSON.stringify({ before, after }));
  }
  await lookup(mine, { token: undefined, expect: [401] });
  // Flip the signature's FIRST char: its last char carries unused padding bits.
  const [pay, sig] = mine.split('.');
  const forged = `${pay}.${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`;
  await lookup(forged, { expect: [400] });
  const png = await fetch(`${API}/pub/qr/check-in/${mine}.png`);
  const bad = await fetch(`${API}/pub/qr/check-in/${forged}.png`);
  if (png.status !== 200 || png.headers.get('content-type') !== 'image/png' || bad.status !== 400) {
    fail('check-in QR image for emails', `${png.status} ${png.headers.get('content-type')} · forged ${bad.status}`);
  }
  pass('only staff can check a golfer in by QR',
    c.dim(`${mine.length} chars · public link 400 · signed out 401 · forged 400 · email image`));
}

async function phaseConflict(ctx) {
  phase('Score conflict round-trip');
  phaseStart = Date.now();
  const e = await setupScoringEvent(ctx, 'Scramble', ['Cleo Conflict', 'Dev Conflict']);
  // Holes 1-2 from the golfer: 4 + 5 on pars 4, 5 → E (9).
  let sync = await syncAs(e, [{ holeNumber: 1, grossScore: 4 }, { holeNumber: 2, grossScore: 5 }]);
  if (sync.accepted !== 2) fail('conflict setup sync', JSON.stringify(sync));

  // The admin transcribes hole 3 from the paper card first: 3 (par 3), then
  // marks it complete. Entry and completion are separate steps (U1): only a
  // completed hole counts on the leaderboard.
  const admin = await api('POST', `/events/${e.eventId}/scores`, { token: ctx.token,
    body: { teamId: e.teamId, holeNumber: 3, grossScore: 3 } });
  await api('POST', `/events/${e.eventId}/teams/${e.teamId}/holes/3/complete`, { token: ctx.token,
    body: { complete: true } });
  let row = await boardRowUntil(e.code, r => r.holesComplete === 3 && r.grossTotal === 12);
  if (!row || row.holesComplete !== 3 || row.grossTotal !== 12) {
    fail('admin hole on the board', `expected thru 3 / 12 after the admin's hole 3, got ${JSON.stringify(row)}`);
  }
  pass('admin enters and completes hole 3 first', c.dim('E · 12 · thru 3'));

  // The phone then syncs a different hole 3. The admin's value must stay, the
  // phone's becomes a proposal, and the hole drops off the leaderboard.
  phaseStart = Date.now();
  sync = await syncAs(e, [{ holeNumber: 3, grossScore: 4 }]);
  const cd = sync.conflictDetails?.[0];
  if (sync.conflicts !== 1 || cd?.existingScore !== 3 || cd?.submittedScore !== 4) {
    fail('conflict detected', `expected 1 conflict 3 vs 4, got ${JSON.stringify(sync)}`);
  }
  const card = await api('GET', `/pub/events/${e.code}/teams/${e.teamId}/scorecard`);
  const h3 = card.holes?.find(h => h.holeNumber === 3);
  if (!h3 || h3.grossScore !== 3 || !h3.isConflicted || h3.proposedScore !== 4) {
    fail('conflict on scorecard', `expected hole 3 = 3, conflicted, proposed 4; got ${JSON.stringify(h3)}`);
  }
  row = await boardRowUntil(e.code, r => r.holesComplete === 2 && r.grossTotal === 9);
  if (!row || row.holesComplete !== 2 || row.grossTotal !== 9) {
    fail('conflict off the board', `expected thru 2 / 9 while conflicted, got ${JSON.stringify(row)}`);
  }
  pass('phone conflict kept as a proposal, hole off the board', c.dim('admin 3 · proposed 4 · thru 2'));

  // The admin approves the golfer's value: hole 3 becomes 4, back on the board.
  phaseStart = Date.now();
  const resolved = await api('POST', `/events/${e.eventId}/scores/${admin.id}/resolve`, { token: ctx.token,
    body: { acceptedScore: 4, resolutionNote: 'e2e: golfer was right' } });
  if (resolved.isConflicted || resolved.grossScore !== 4 || resolved.proposedScore != null) {
    fail('conflict resolved', JSON.stringify(resolved));
  }
  row = await boardRowUntil(e.code, r => r.holesComplete === 3 && r.grossTotal === 13 && r.toPar === 1);
  if (!row || row.holesComplete !== 3 || row.grossTotal !== 13 || row.toPar !== 1) {
    fail('resolved score on the board', `expected thru 3 / 13 / +1, got ${JSON.stringify(row)}`);
  }
  pass('admin approval puts the hole back on the board', c.dim('+1 · 13 · thru 3'));
}

// ── live leaderboard push (T9) ────────────────────────────────────────────────
// Spectator boards, the TV scoreboard and the admin leaderboard all repaint
// from SignalR, not from polling. Every check above reads the REST board, so
// nothing caught the push itself breaking. This connects a real SignalR client
// to /hubs/tournament (through the Redis backplane, on Postgres) and asserts:
//   - a phone sync → LeaderboardRefreshed carrying the new standings;
//   - an admin hole completion → ScoreUpdated (team, hole, gross, rank) and a
//     refreshed board;
//   - a scramble ace → HoleInOneAlert;
//   - a burst of syncs is coalesced (≤ 2 broadcasts inside the 1.5 s window)
//     and the last one carries the final state;
//   - a branding change, a check-in and a status change push EventStatusChanged
//     / CheckInUpdated to the phones (PF1: they used to poll /status);
//   - a client in ANOTHER event's group hears none of it.
// The client is resolved from apps/web, which declares it, so this does not
// lean on npm hoisting it to the root.
function signalR() {
  return require(require.resolve('@microsoft/signalr', { paths: [path.join(ROOT, 'apps', 'web')] }));
}

async function hubClient(code) {
  const sr = signalR();
  const conn = new sr.HubConnectionBuilder()
    .withUrl(`${API.replace(/\/api\/v1$/, '')}/hubs/tournament`)
    .configureLogging(sr.LogLevel.Error)
    .build();
  const got = [];                                 // { name, payload, at }
  for (const name of ['LeaderboardRefreshed', 'ScoreUpdated', 'HoleInOneAlert', 'EventStatusChanged', 'CheckInUpdated']) {
    // Block body: a handler that returns a value is taken as a reply to the
    // server, which logs "Result given … server is not expecting a result".
    conn.on(name, payload => { got.push({ name, payload, at: Date.now() }); });
  }
  await conn.start();
  await conn.invoke('JoinEvent', code);
  // Resolves with the first message (after index `from`) that satisfies ok,
  // or null at the deadline, so the caller can fail with what DID arrive.
  const until = async (name, ok = () => true, { from = 0, timeoutMs = 8000 } = {}) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = got.slice(from).find(m => m.name === name && ok(m.payload));
      if (hit) return hit;
      if (Date.now() > deadline) return null;
      await sleep(100);
    }
  };
  return { conn, got, until };
}

async function phaseSignalR(ctx) {
  phase('Live leaderboard push (T9)');
  phaseStart = Date.now();
  const e     = await setupScoringEvent(ctx, 'Scramble', ['Lena Live', 'Max Live']);
  const other = await setupScoringEvent(ctx, 'Scramble', ['Olga Other', 'Pat Other']);
  const watch = await hubClient(e.code);
  const stray = await hubClient(other.code);
  const team  = p => (p.standings ?? []).find(r => r.teamId === e.teamId);
  try {
    pass('hub connected and joined the event group', c.dim(e.code));

    // Phone sync, holes 1-2: 4 + 5 on pars 4, 5 → E (9), thru 2.
    phaseStart = Date.now();
    const sync = await syncAs(e, [{ holeNumber: 1, grossScore: 4 }, { holeNumber: 2, grossScore: 5 }]);
    if (sync.accepted !== 2) fail('push setup sync', JSON.stringify(sync));
    const first = await watch.until('LeaderboardRefreshed',
      p => team(p)?.holesComplete === 2 && team(p)?.grossTotal === 9);
    if (!first) {
      fail('phone sync pushes the board', `no LeaderboardRefreshed thru 2 / 9; got ${JSON.stringify(watch.got)}`);
    }
    pass('phone sync pushes LeaderboardRefreshed', c.dim(`E · 9 · thru 2 in ${first.at - phaseStart} ms`));

    // Admin enters and completes hole 3 (par 3) at 3: ScoreUpdated is
    // immediate and carries the team's new totals; the board follows.
    phaseStart = Date.now();
    let mark = watch.got.length;
    await api('POST', `/events/${e.eventId}/scores`, { token: ctx.token,
      body: { teamId: e.teamId, holeNumber: 3, grossScore: 3 } });
    await api('POST', `/events/${e.eventId}/teams/${e.teamId}/holes/3/complete`, { token: ctx.token,
      body: { complete: true } });
    const upd = await watch.until('ScoreUpdated', p => p.holeNumber === 3, { from: mark });
    const u = upd?.payload;
    if (!u || u.teamId !== e.teamId || u.grossScore !== 3 || u.toParTotal !== 0 || u.rank !== 1) {
      fail('admin completion pushes ScoreUpdated',
        `expected team ${e.teamId} hole 3 gross 3, E, rank 1; got ${JSON.stringify(u ?? watch.got.slice(mark))}`);
    }
    const second = await watch.until('LeaderboardRefreshed',
      p => team(p)?.holesComplete === 3 && team(p)?.grossTotal === 12, { from: mark });
    if (!second) {
      fail('admin completion pushes the board', `no LeaderboardRefreshed thru 3 / 12; got ${JSON.stringify(watch.got.slice(mark))}`);
    }
    pass('admin completion pushes ScoreUpdated + the board', c.dim('hole 3 · E · rank 1 · thru 3'));

    // A scramble ace: the team row at 1 on hole 6 (par 3).
    phaseStart = Date.now();
    mark = watch.got.length;
    await syncAs(e, [{ holeNumber: 6, grossScore: 1 }]);
    const ace = await watch.until('HoleInOneAlert', p => p.holeNumber === 6, { from: mark });
    if (!ace) fail('ace pushes HoleInOneAlert', `none for hole 6; got ${JSON.stringify(watch.got.slice(mark))}`);
    pass('scramble ace pushes HoleInOneAlert', c.dim('hole 6'));

    // Coalescing: a concurrent burst of syncs inside one window. The board is
    // recomputed per broadcast, so an uncoalesced storm is the load spike the
    // broadcaster exists to absorb. Wait out the current window first so the
    // count starts clean.
    phaseStart = Date.now();
    await sleep(1800);
    mark = watch.got.length;
    const t0 = Date.now();
    await Promise.all([4, 5, 7, 8, 9].map(h =>
      syncAs(e, [{ holeNumber: h, grossScore: E2E_PARS[h - 1] }])));
    const burstMs = Date.now() - t0;
    // Holes 1-9 now: 4 5 3 | 4 4 1 | 5 4 4 = 34 on par 36 → -2.
    const last = await watch.until('LeaderboardRefreshed',
      p => team(p)?.holesComplete === 9 && team(p)?.grossTotal === 34 && team(p)?.toPar === -2, { from: mark });
    if (!last) {
      fail('burst ends on the final board', `no LeaderboardRefreshed thru 9 / 34 / -2; got ${JSON.stringify(watch.got.slice(mark))}`);
    }
    await sleep(1800);                            // let any trailing flush land
    const burst = watch.got.slice(mark).filter(m => m.name === 'LeaderboardRefreshed');
    if (burstMs < 1200 && burst.length > 2) {
      fail('burst is coalesced', `${burst.length} broadcasts for a ${burstMs} ms burst of 5 syncs (expected ≤ 2)`);
    }
    pass('burst of 5 syncs coalesced', c.dim(burstMs < 1200
      ? `${burst.length} broadcast(s) · final -2 · thru 9`
      : `burst took ${burstMs} ms, so the count was not asserted · final -2 · thru 9`));

    // PF1: what the phones' waiting screen and session used to poll /status for.
    // A branding change pushes the event's status with the new resolved theme.
    phaseStart = Date.now();
    mark = watch.got.length;
    const theme = JSON.stringify({ primary: '#31572c', action: '#409151', accent: '#8ba955', highlight: '#ecf39e', surface: '#f4f7de' });
    await api('PATCH', `/events/${e.eventId}/branding`, { token: ctx.token, body: { themeJson: theme } });
    // Compared parsed: the column is jsonb, so Postgres reorders the keys.
    const sameTheme = t => !!t && JSON.stringify(Object.entries(JSON.parse(t)).sort()) === JSON.stringify(Object.entries(JSON.parse(theme)).sort());
    const themed = await watch.until('EventStatusChanged', p => sameTheme(p.themeJson), { from: mark });
    if (!themed || themed.payload.status !== 'Scoring') {
      fail('branding pushes EventStatusChanged', `expected Scoring + the new theme; got ${JSON.stringify(themed?.payload ?? watch.got.slice(mark))}`);
    }
    pass('branding change pushes EventStatusChanged with the theme', c.dim('Scoring'));

    // A check-in names the golfer, so only that phone refetches its status.
    phaseStart = Date.now();
    mark = watch.got.length;
    const lena = e.playerIds[0];
    await api('POST', `/events/${e.eventId}/players/${lena}/check-in`, { token: ctx.token, body: {} });
    const checkIn = await watch.until('CheckInUpdated', p => (p.playerIds ?? []).includes(lena), { from: mark });
    if (!checkIn) fail('check-in names the golfer', `no CheckInUpdated naming ${lena}; got ${JSON.stringify(watch.got.slice(mark))}`);
    pass('check-in pushes CheckInUpdated naming the golfer', c.dim(`${checkIn.payload.checkedIn}/${checkIn.payload.total} in`));

    // A status change pushes the new status (the waiting screen opens or closes on it).
    phaseStart = Date.now();
    mark = watch.got.length;
    await api('PATCH', `/events/${e.eventId}`, { token: ctx.token, body: { status: 'Completed' } });
    const done = await watch.until('EventStatusChanged', p => p.status === 'Completed', { from: mark });
    if (!done || !sameTheme(done.payload.themeJson)) {
      fail('status change pushes EventStatusChanged', `expected Completed + the event theme; got ${JSON.stringify(done?.payload ?? watch.got.slice(mark))}`);
    }
    pass('status change pushes EventStatusChanged', c.dim('Scoring → Completed'));

    // Group isolation: the other event's client heard nothing at all.
    if (stray.got.length) {
      fail('pushes stay in their event group', `idle event got ${stray.got.length} message(s): ${JSON.stringify(stray.got[0])}`);
    }
    pass('another event\'s client hears nothing', c.dim(`${watch.got.length} messages here · 0 there`));
  } finally {
    await Promise.allSettled([watch.conn.stop(), stray.conn.stop()]);
  }
}

// ── league round (T9) ─────────────────────────────────────────────────────────
// Closing a round runs HandicapEngine → StandingsCalculator → SkinsCalculator in
// one call, and the handicap query was only ever unit-tested on EF InMemory.
// This plays one round on real Postgres with hand-picked scores, so every number
// below is worked out in advance. No course: every hole is par 4 with stroke
// index = hole number, and a member with course handicap N gets a stroke on
// holes 1..N. Club handicap, default BestNofM(5,10): after one round the new
// index is that round's gross − 72.
//
//   member  idx  gross  net  stableford  new idx   holes off 4 (gross)
//   Ava      0    72    72     36        0 (same)  1: 3, 10: 5
//   Ben      4    75    71     37        3.0       1-4: 5, 6: 3
//   Cleo    10    90    80     28        18.0      all 5
//   Dev     18    88    70     38        16.0      all 5 except 2, 3: 4
//
// Skins at 100¢/hole/player × 4 = 400 a hole, lowest net wins, ties carry:
// Ava 1, Dev 2 and 3, Ben 6 for 1200 (carried from 4-5), 7-18 all tie, so
// hole 18 shows 4800 carried from 17 and no winner.
const LEAGUE_CARD = {
  Ava:  { hcp: 0,  gross: h => (h === 1 ? 3 : h === 10 ? 5 : 4) },
  Ben:  { hcp: 4,  gross: h => (h <= 4 ? 5 : h === 6 ? 3 : 4) },
  Cleo: { hcp: 10, gross: () => 5 },
  Dev:  { hcp: 18, gross: h => (h === 2 || h === 3 ? 4 : 5) },
};

async function phaseLeague(ctx) {
  phase('League round (T9)');
  // Access tokens last 15 minutes; the one from the tournament phase may be stale.
  const token = (await api('POST', '/auth/login',
    { body: { email: ctx.orgEmail, password: ctx.orgPassword } })).accessToken;

  const league = await api('POST', '/leagues', { token, body: {
    name: `E2E League ${ctx.stamp}`, format: 'Stableford', handicapSystem: 'Club', handicapCap: 36 } });
  const day = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const season = await api('POST', `/leagues/${league.id}/seasons`, { token, body: {
    name: 'E2E Season', totalRounds: 4, startDate: day(0), endDate: day(35) } });
  const S = `/leagues/${league.id}/seasons/${season.id}`;
  const ids = {};
  for (const [name, m] of Object.entries(LEAGUE_CARD)) {
    const created = await api('POST', `${S}/members`, { token, body: {
      firstName: name, lastName: 'League', email: `e2e.league.${name.toLowerCase()}.${ctx.stamp}@example.com`,
      handicapIndex: m.hcp } });
    ids[name] = created.id;
  }
  const nameOf = Object.fromEntries(Object.entries(ids).map(([n, id]) => [id, n]));
  const round = await api('POST', `${S}/rounds`, { token, body: { roundDate: day(0), notes: 'E2E round' } });
  const R = `${S}/rounds/${round.id}`;
  const status = async () => (await api('GET', `${S}/rounds`, { token })).find(r => r.id === round.id);
  pass('league, season, 4 members, round created', c.dim(round.status));

  // Pairings: every member exactly once; locking them opens the round.
  const groups = await api('POST', `${R}/generate-pairings?maxPerGroup=4`, { token });
  const paired = groups.flatMap(g => g.memberIds).sort();
  if (paired.join() !== Object.values(ids).sort().join()) {
    fail('pairings cover the roster', `got ${JSON.stringify(groups.map(g => g.memberNames))}`);
  }
  await api('POST', `${R}/scores`, { token, expect: [400],
    body: { memberId: ids.Ava, holeNumber: 1, grossScore: 4 } });
  await api('PATCH', `${R}/pairings`, { token, body: { lock: true,
    groups: groups.map(g => ({ memberIds: g.memberIds, teeTime: '08:00:00', startingHole: 1 })) } });
  const opened = await status();
  if (opened.status !== 'Open' || opened.pairingCount !== groups.length) fail('pairings lock the round', JSON.stringify(opened));
  await api('POST', `${R}/open-scoring`, { token });
  if ((await status()).status !== 'Scoring') fail('open scoring', JSON.stringify(await status()));
  pass('pairings cover the roster; lock → Open → Scoring; no score before then',
    c.dim(`${groups.length} group${groups.length === 1 ? '' : 's'} · 400 before scoring`));

  // 4 × 18 hole scores, then the server's own per-member totals.
  for (const [name, m] of Object.entries(LEAGUE_CARD)) {
    for (let hole = 1; hole <= 18; hole++) {
      // Twice at once, as a double tap or a resend would: still one score (TG1).
      const body = { memberId: ids[name], holeNumber: hole, grossScore: m.gross(hole) };
      await Promise.all([api('POST', `${R}/scores`, { token, body }), api('POST', `${R}/scores`, { token, body })]);
    }
  }
  const cards = Object.fromEntries((await api('GET', `${R}/scorecards`, { token }))
    .map(sc => [nameOf[sc.memberId], `${sc.grossTotal}/${sc.netTotal}/${sc.stablefordTotal}`]));
  const wantCards = { Ava: '72/72/36', Ben: '75/71/37', Cleo: '90/80/28', Dev: '88/70/38' };
  if (JSON.stringify(cards, Object.keys(wantCards)) !== JSON.stringify(wantCards)) {
    fail('round scorecards (gross/net/stableford)', `expected ${JSON.stringify(wantCards)}, got ${JSON.stringify(cards)}`);
  }
  pass('72 hole scores; net + Stableford follow the stroke index', c.dim('Dev 38 · Ben 37 · Ava 36 · Cleo 28'));

  // Close: the three engines run on real Postgres.
  await api('POST', `${R}/close?skinsPotCentsPerHolePerPlayer=100`, { token });
  const closed = await status();
  if (closed.status !== 'Closed' || closed.scoredCount !== 4) fail('round closes', JSON.stringify(closed));
  await api('POST', `${R}/scores`, { token, expect: [400], body: { memberId: ids.Ava, holeNumber: 1, grossScore: 3 } });
  await api('POST', `${R}/close?skinsPotCentsPerHolePerPlayer=100`, { token, expect: [400] });
  pass('round closes; later scores and a second close are refused', c.dim('Closed · 400 · 400'));

  // Handicaps: gross − 72 after one round; Ava's 0 is unchanged so she gets no history row.
  const members = Object.fromEntries((await api('GET', `${S}/members`, { token }))
    .map(m => [nameOf[m.id], m]));
  const wantIdx = { Ava: 0, Ben: 3, Cleo: 18, Dev: 16 };
  for (const [name, idx] of Object.entries(wantIdx)) {
    const m = members[name];
    if (m?.handicapIndex !== idx || m?.roundsPlayed !== 1) {
      fail('handicaps recalculated', `${name}: expected index ${idx} after 1 round, got ${JSON.stringify(m)}`);
    }
  }
  const history = async name => api('GET', `${S}/members/${ids[name]}/handicap-history`, { token });
  const [avaHist, benHist] = [await history('Ava'), await history('Ben')];
  const bh = benHist[0];
  if (avaHist.length !== 0 || benHist.length !== 1 || bh.oldIndex !== 4 || bh.newIndex !== 3 ||
      bh.differential !== 3 || bh.roundId !== round.id) {
    fail('handicap history', JSON.stringify({ avaHist, benHist }));
  }
  pass('handicaps recalculate from the round', c.dim('Ava 0 · Ben 4→3 · Cleo 10→18 · Dev 18→16'));

  // Standings: Stableford points, ranked high to low (one flight: "General").
  const table = (await api('GET', `${S}/standings`, { token }))
    .map(r => `${r.rank} ${nameOf[r.memberId]} ${r.totalPoints} ${r.netStrokes} ${r.flightName}`);
  const wantTable = ['1 Dev 38 70 General', '2 Ben 37 71 General', '3 Ava 36 72 General', '4 Cleo 28 80 General'];
  if (table.join('|') !== wantTable.join('|')) {
    fail('standings', `expected ${JSON.stringify(wantTable)}, got ${JSON.stringify(table)}`);
  }
  pass('standings rank by Stableford points', c.dim('Dev · Ben · Ava · Cleo'));

  // Skins: one row per hole; ties carry the pot forward.
  const skins = await api('GET', `${R}/skins`, { token });
  const won = skins.filter(s => s.winnerMemberId).map(s => `${s.holeNumber}:${nameOf[s.winnerMemberId]}:${s.potCents}`);
  const h6 = skins.find(s => s.holeNumber === 6), h18 = skins.find(s => s.holeNumber === 18);
  if (skins.length !== 18 || won.join() !== '1:Ava:400,2:Dev:400,3:Dev:400,6:Ben:1200' ||
      h6?.carriedOverFromHole !== 5 || h18?.winnerMemberId != null || h18?.potCents !== 4800 ||
      h18?.carriedOverFromHole !== 17) {
    fail('skins', JSON.stringify(skins.map(s => [s.holeNumber, nameOf[s.winnerMemberId] ?? '-', s.potCents, s.carriedOverFromHole])));
  }
  pass('skins: low net wins, ties carry', c.dim('Ava 1 · Dev 2,3 · Ben 6 for $12 · 7-18 carried to $48'));
}

// ── staff invites and password reset (D20, D21) ──────────────────────────────
// Real Identity, real Postgres. The reset link only reaches people by email,
// and local SendGrid keys are placeholders, so in Development the API logs it;
// the harness reads it back from its own api.log.

async function phaseAccounts(ctx) {
  phase('Staff invites + password reset');
  const staffEmail = `e2e.staff.${ctx.stamp}@example.com`;
  const staffPw    = 'Staff1pass';

  const created = await api('POST', '/orgs/me/invites', { token: ctx.token,
    body: { email: staffEmail, role: 'EventStaff' } });
  const inviteToken = new URL(created.inviteUrl).searchParams.get('token');
  if (!inviteToken || created.invite?.role !== 'EventStaff') fail('invite', JSON.stringify(created));
  const preview = await api('GET', `/auth/invites/${encodeURIComponent(inviteToken)}`);
  if (preview.email !== staffEmail) fail('invite preview', JSON.stringify(preview));
  const staff = await api('POST', '/auth/invites/accept',
    { body: { token: inviteToken, displayName: 'Desk Volunteer', password: staffPw } });
  if (staff.user?.role !== 'EventStaff' || staff.org?.id == null) fail('invite accept', JSON.stringify(staff.user));
  pass('organizer invites, volunteer accepts as EventStaff');

  // What the volunteer can and can't do with their own login.
  const events = await api('GET', '/events', { token: staff.accessToken });
  if (!JSON.stringify(events).includes(ctx.eventId)) fail('staff sees events', 'event missing from list');
  await api('GET', '/orgs/me', { token: staff.accessToken });
  await api('PATCH', `/events/${ctx.eventId}`, { token: staff.accessToken, body: { status: 'Completed' }, expect: [403] });
  await api('GET', '/orgs/me/members', { token: staff.accessToken, expect: [403] });
  await api('POST', '/auth/invites/accept', { expect: [404],
    body: { token: inviteToken, displayName: 'Again', password: staffPw } });
  pass('staff: events + org yes; status change + members no; link single-use', c.dim('200 · 403 · 404'));

  // Password reset: same answer for a real and a made-up email.
  const real  = await http(`${API}/auth/forgot-password`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: staffEmail }) });
  const ghost = await http(`${API}/auth/forgot-password`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `nobody.${ctx.stamp}@example.com` }) });
  if (real.status !== 202 || ghost.status !== 202 || real.text !== ghost.text) {
    fail('forgot-password reveals nothing', `${real.status} ${real.text} vs ${ghost.status} ${ghost.text}`);
  }

  // Development-only log line: "DEV password reset link for <email>: <url>".
  let link;
  await waitFor('reset link in api.log', () => {
    const log = fs.readFileSync(path.join(LOG_DIR, 'api.log'), 'utf8');
    const m = [...log.matchAll(/DEV password reset link for (\S+): (\S+)/g)].filter(x => x[1] === staffEmail).pop();
    link = m && new URL(m[2]);
    return !!link;
  }, 15_000);
  const newPw = 'Changed2pass';
  await api('POST', '/auth/reset-password', { expect: [204], body: {
    email: link.searchParams.get('email'), token: link.searchParams.get('token'), newPassword: newPw } });
  await api('POST', '/auth/login', { body: { email: staffEmail, password: staffPw }, expect: [400] });
  const relog = await api('POST', '/auth/login', { body: { email: staffEmail, password: newPw } });
  if (relog.user?.role !== 'EventStaff') fail('login after reset', JSON.stringify(relog.user));
  await api('POST', '/auth/refresh', { body: { refreshToken: staff.refreshToken }, expect: [400, 401] });
  pass('reset: same reply for unknown email; old password + sessions dead, new works');
  ctx.staffEmail = staffEmail; ctx.staffPassword = newPw;
}

async function phaseLogos(ctx) {
  phase('Logo normalisation');

  // An SVG is the format React Native cannot decode; it must come back as PNG.
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 50">' +
    '<rect width="100" height="50" fill="#1c1d1d"/></svg>');

  const sponsor = await api('POST', `/events/${ctx.eventId}/sponsors`, {
    token: ctx.token, body: { name: 'E2E Sponsor', tier: 'gold', placements: {} } });

  const form = new FormData();
  form.append('file', new Blob([svg], { type: 'image/svg+xml' }), 'logo.svg');
  const up = await fetch(`${API}/events/${ctx.eventId}/sponsors/${sponsor.id}/logo`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + ctx.token }, body: form });
  if (!up.ok) fail('svg upload', `${up.status} ${(await up.text()).slice(0, 300)}`);
  const saved = await up.json();
  const url = saved.logoUrl ?? saved.url;

  if (!url || !url.endsWith('.png')) fail('svg → png', `stored url is ${url}`);
  pass('uploaded SVG stored as .png');

  const fetched = await http(`http://localhost:5000${url}`);
  if (fetched.status !== 200) fail('logo fetch', `${fetched.status} for ${url}`);
  if (fetched.headers.get('content-type') !== 'image/png') {
    fail('logo content-type', fetched.headers.get('content-type'));
  }
  pass('served as image/png');

  // Root-relative is the whole point: clients must resolve it against the API,
  // and a url that is already absolute would hide a resolveMediaUrl regression.
  if (!url.startsWith('/uploads/')) fail('logo url shape', `expected /uploads/…, got ${url}`);
  pass('stored root-relative for resolveMediaUrl');
}

async function phaseWeb(ctx) {
  phase('Public web surface');
  const page = await http(`${WEB}/e/${ctx.orgSlug}/${ctx.code}/scores`);
  if (page.status !== 200) fail('scores page', `status ${page.status}`);
  if (!/E2E Team/.test(page.text)) fail('scores page', 'team name missing from server-rendered html');
  if (!/-3/.test(page.text)) fail('scores page', 'score missing from server-rendered html');
  pass('scores page renders the standings');
}

// ── live scores page: push, and the poll when the socket is gone (T9) ────────
// phaseSignalR proves the hub pushes; this proves the browser page does
// something with it, and that a page whose socket never connects (a venue
// proxy that strips WebSockets) still gets the new score from its 15 s poll.
// Two tabs on one event: one live, one with every /hubs/ request aborted.
// While the second waits for its poll, the live tab loses its socket and gets it
// back: it must show a score posted meanwhile, and the next one as a push, which
// proves it rejoined the event's group and not only the server.
async function liveScoresFallback(ctx, browser) {
  phaseStart = Date.now();
  const e = await setupScoringEvent(ctx, 'Scramble', ['Una Socket', 'Vic Socket']);
  const first = await syncAs(e, [{ holeNumber: 1, grossScore: 4 }]);
  if (first.accepted !== 1) fail('live scores setup sync', JSON.stringify(first));
  const url = `${WEB}/e/${ctx.orgSlug}/${e.code}/scores`;

  // The team's row as its cell texts, or null while it isn't on the board.
  const rowOf = page => page.evaluate(name => {
    const tr = [...document.querySelectorAll('tr')].find(r => r.textContent.includes(name));
    return tr ? [...tr.querySelectorAll('td')].map(td => td.textContent.trim()) : null;
  }, 'Team Scramble');
  // The header badge reads "Live" on the hub and "Live ↻" while polling. Its own
  // text (textContent: the CSS upper-cases what innerText returns).
  const badge = page => page.evaluate(() =>
    [...document.querySelectorAll('span')].map(e => e.textContent.trim()).find(t => t === 'Live' || t === 'Live ↻') ?? '');

  const live    = await watchedPage(browser);
  const blocked = await watchedPage(browser);
  let hubTries = 0;
  // The live tab's hub can be cut: close its sockets, and refuse the reconnect.
  let cut = false;
  await live.page.evaluateOnNewDocument(() => {
    const Real = window.WebSocket;
    window.gfpHubSockets = [];
    window.WebSocket = class extends Real {
      constructor(...args) { super(...args); if (String(args[0]).includes('/hubs/')) window.gfpHubSockets.push(this); }
    };
  });
  await live.page.setRequestInterception(true);
  live.page.on('request', r => { void (cut && r.url().includes('/hubs/') ? r.abort() : r.continue()); });
  await blocked.page.setRequestInterception(true);
  blocked.page.on('request', r => {
    if (r.url().includes('/hubs/')) { hubTries++; void r.abort(); } else void r.continue();
  });
  try {
    // Each tab loads in front, the live one last. A page that starts hidden
    // under `next dev` can lose its HMR socket mid-handshake and then never
    // run its effects (no hub, no poll): the live tab, created first, loaded
    // behind the other and stuck on "Live ↻" about 1 run in 4.
    for (const [tab, name] of [[blocked, 'no-socket'], [live, 'live']]) {
      await tab.page.bringToFront();
      await tab.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120_000 });
      try {
        // Gross 4 after hole 1 (the row is there, scored).
        await tab.page.waitForFunction(n => [...document.querySelectorAll('tr')]
          .some(r => r.textContent.includes(n) && [...r.querySelectorAll('td')].some(td => td.textContent.trim() === '4')),
          { timeout: 90_000 }, 'Team Scramble');
      } catch {
        fail(`live scores (${name} tab) renders hole 1`, `${await rowOf(tab.page)}\n${tab.trace()}\n${tab.errors.join('\n')}`);
      }
      // The row is server-rendered, so it can show before the page's effects
      // run. A hidden page makes no hub attempt (keepHubStarted waits for the
      // screen to come back), so keep the no-socket tab in front until it has
      // tried the hub once; otherwise loading the live tab hides it first.
      if (tab === blocked) {
        const until = Date.now() + 30_000;
        while (!hubTries && Date.now() < until) await new Promise(r => setTimeout(r, 100));
      }
    }
    // The live tab says Live once the hub is up; the blocked one never gets there.
    await live.page.bringToFront();
    await live.page.waitForFunction(() => [...document.querySelectorAll('span')].some(e => e.textContent.trim() === 'Live'),
      { timeout: 30_000 })
      .catch(async () => fail('live tab connects', `badge "${await badge(live.page)}"\n${live.trace()}\n${live.errors.join('\n')}`));
    if (await badge(blocked.page) !== 'Live ↻') fail('no-socket tab shows it is polling', `badge "${await badge(blocked.page)}"`);
    if (!hubTries) fail('no-socket tab', 'the page never tried the hub, so nothing was blocked');
    pass('live scores: one tab on the hub, one with it blocked', c.dim(`${hubTries} hub request(s) aborted`));

    // Hole 2 at 5 (par 5): gross 9, E, thru 2 — only the gross cell can say 9.
    // Push lands in ~1 s; the poll within 15 s.
    phaseStart = Date.now();
    const t0 = Date.now();
    const sync = await syncAs(e, [{ holeNumber: 2, grossScore: 5 }]);
    if (sync.accepted !== 1) fail('live scores sync', JSON.stringify(sync));
    const showsGross = (page, totals) => page.waitForFunction((n, want) => {
      const tr = [...document.querySelectorAll('tr')].find(r => r.textContent.includes(n));
      return !!tr && [...tr.querySelectorAll('td')].some(td => want.includes(td.textContent.trim()));
    }, { timeout: 25_000, polling: 250 }, 'Team Scramble', totals);
    const timed = async (tab, name, totals = ['9'], from = t0) => {
      try { await showsGross(tab.page, totals); return Date.now() - from; }
      catch { fail(`live scores (${name} tab) shows gross ${totals.join(' or ')}`, `row ${JSON.stringify(await rowOf(tab.page))} after ${Date.now() - from} ms\n${tab.trace()}\n${tab.errors.join('\n')}`); }
    };
    // Gross 9, or one of the later totals the drop below adds before it polls.
    const polled = timed(blocked, 'no-socket', ['9', '12', '16']).then(ms => ({ ms }), err => ({ err }));
    const pushMs = await timed(live, 'live');
    if (pushMs > 8_000) fail('live tab updates from the push', `${pushMs} ms (the poll is 15 s, so this was not the push)`);
    pass('live tab updates from the push', c.dim(`${pushMs} ms`));

    // Hole 3 at 3 while the socket is down: gross 12. SignalR retries at 0 s
    // (refused) and 2 s (let through), so the poll has no time to help.
    const says = text => live.page.waitForFunction(
      t => [...document.querySelectorAll('span')].some(e => e.textContent.trim() === t), { timeout: 12_000, polling: 100 }, text)
      .catch(async () => fail(`dropped tab says "${text}"`, `badge "${await badge(live.page)}"\n${live.trace()}\n${live.errors.join('\n')}`));
    phaseStart = Date.now();
    cut = true;
    const closed = await live.page.evaluate(() => {
      const open = window.gfpHubSockets.filter(s => s.readyState === WebSocket.OPEN);
      for (const s of open) s.close();
      return open.length;
    });
    if (!closed) fail('live tab drops', 'no open hub WebSocket to close');
    await says('Live ↻');
    const dropped = Date.now();
    await syncAs(e, [{ holeNumber: 3, grossScore: 3 }]);
    cut = false;
    await says('Live');
    const backMs = await timed(live, 'reconnected', ['12'], dropped);
    if (backMs > 12_000) fail('reconnected tab catches up', `${backMs} ms (the poll is 15 s, so this may not be the catch-up)`);
    pass('dropped tab polls, reconnects and shows the score it missed', c.dim(`${backMs} ms after the drop`));

    // Hole 4 at 4: gross 16. Past the catch-up read (2.5 s after connecting), so
    // only a push can bring it in this quickly.
    await sleep(3_000);
    phaseStart = Date.now();
    await syncAs(e, [{ holeNumber: 4, grossScore: 4 }]);
    const again = await timed(live, 'reconnected', ['16'], phaseStart);
    if (again > 8_000) fail('reconnected tab gets pushes again', `${again} ms (the poll is 15 s, so this was not the push)`);
    pass('reconnected tab gets pushes again', c.dim(`${again} ms`));

    phaseStart = Date.now();
    const { ms: pollMs, err: pollErr } = await polled;
    if (pollErr) throw pollErr;
    pass('no-socket tab updates from the poll', c.dim(`${pollMs} ms (poll every 15 s)`), pollMs);
    // SignalR logs the blocked tab's failed start and the live tab's cut
    // connection; anything else is a bug.
    const expected = /hubs\/tournament|negotiat|Failed to start the connection|Failed to complete negotiation|ERR_FAILED|Failed to load resource/i;
    const surprise = live.errors.filter(m => !expected.test(m) && !/WebSocket closed|Connection disconnected/i.test(m));
    if (surprise.length) fail('live scores (live tab)', surprise.join('\n'));
    const stray = blocked.errors.filter(m => !expected.test(m));
    if (stray.length) fail('live scores (no-socket tab)', stray.join('\n'));
  } finally {
    await Promise.allSettled([live.page.close(), blocked.page.close()]);
  }
}

// ── team invite link ──────────────────────────────────────────────────────────
// A captain registers part of a team on mobile/web and sends teammates a link.
// That link was a relative path with the org GUID, and the web /join page threw
// its token away, so no teammate could ever use it. Here: the link is absolute
// and slugged, lasts until the event starts, previews by token alone, and a
// teammate joining through it lands on that team with their phone + handicap.
// The browser half (the link opening "Join <team>") is in the UI smoke.
async function phaseTeamInvite(ctx) {
  phase('Team invite link');
  const startAt = new Date(Date.now() + 3 * 864e5);
  const ev = await api('POST', '/events', { token: ctx.token, body: {
    name: `E2E Invite ${ctx.stamp}`, format: 'Scramble', startType: 'Shotgun', holes: 18,
    startAt: startAt.toISOString(), config: { maxTeams: 10 },
  }});
  await api('PATCH', `/events/${ev.id}`, { token: ctx.token, body: { status: 'Registration' } });

  const teamName = 'Invite Crew';
  const reg = await api('POST', `/events/${ev.id}/register/team`, { body: {
    teamName, maxPlayers: 4,
    players: [
      { firstName: 'Cap', lastName: 'Tain', email: `e2e.inv.0.${ctx.stamp}@example.com`, phone: '5552000001', handicapIndex: 9.5 },
      { firstName: 'Mate', lastName: 'One',  email: `e2e.inv.1.${ctx.stamp}@example.com` },
    ],
  }});
  let link;
  try { link = new URL(reg.inviteUrl); } catch { fail('invite link is absolute', `got ${JSON.stringify(reg.inviteUrl)}`); }
  const wantPath = `/e/${ctx.orgSlug}/${ev.eventCode}/join`;
  if (link.pathname !== wantPath) fail('invite link uses the org slug', `path ${link.pathname}, expected ${wantPath}`);
  const token = link.searchParams.get('token');
  if (!token) fail('invite link carries a token', reg.inviteUrl);
  pass('invite link is absolute and slugged', c.dim(link.origin + link.pathname));

  const lag = Math.abs(new Date(reg.inviteExpiresAt).getTime() - startAt.getTime());
  if (!(lag < 2000)) fail('invite lasts until the event starts', `expires ${reg.inviteExpiresAt}, event starts ${startAt.toISOString()}`);
  pass('invite lasts until the event starts', c.dim(reg.inviteExpiresAt));

  const preview = await api('GET', `/events/${ev.id}/invite?token=${encodeURIComponent(token)}`);
  if (preview.teamName !== teamName || preview.spotsRemaining !== 2) {
    fail('invite preview by token', JSON.stringify(preview));
  }
  pass('preview by token alone', c.dim(`${preview.teamName} · ${preview.spotsRemaining} spots`));

  await api('POST', `/events/${ev.id}/register/join`, { body: {
    inviteToken: token,
    player: { firstName: 'Late', lastName: 'Comer', email: `e2e.inv.2.${ctx.stamp}@example.com`, phone: '5552000002', handicapIndex: 17.3 },
  }});
  const team = await api('GET', `/events/${ev.id}/teams/${reg.team.id}`, { token: ctx.token });
  const late = (team.players ?? []).find(p => p.lastName === 'Comer');
  if ((team.players ?? []).length !== 3 || !late) fail('teammate joins through the link', JSON.stringify(team.players));
  if (late.handicapIndex !== 17.3 || late.phone !== '5552000002') {
    fail('joiner keeps phone + handicap', `handicapIndex ${late.handicapIndex}, phone ${late.phone}`);
  }
  const cap = team.players.find(p => p.lastName === 'Tain');
  if (cap?.handicapIndex !== 9.5) fail('captain handicap stored', `handicapIndex ${cap?.handicapIndex}`);
  const after = await api('GET', `/events/${ev.id}/invite?token=${encodeURIComponent(token)}`);
  if (after.spotsRemaining !== 1) fail('open spots drop', JSON.stringify(after));
  pass('teammate joins through the link with phone + handicap', c.dim('3 of 4 · 1 spot left'));

  ctx.invite = { eventId: ev.id, code: ev.eventCode, token, teamName };
}

// Every request in this run comes from one address, which is exactly the shape
// of a golf venue: one NAT, one public IP, the whole field behind it. That makes
// this the only place the rate limiter can be tested — the API test project is
// pure unit tests with no host, so nothing there exercises a policy.
//
// The regression being guarded: /join used to be capped at 60 requests/minute
// per IP with email verification costing two calls, so a shotgun start spent
// minutes being rejected at the first tee. And any client without an
// X-GFP-Device header shared a single 600/min bucket, which a few dozen
// spectator browsers could exhaust between them.
// ── browser UI smoke (T8) ─────────────────────────────────────────────────────
// Every phase above talks to the API directly; nothing loaded a real UI. #56 (a
// hook below an early return crashed the scorer) was green across 551 tests.
// Export both web apps, serve them on the ports the API's GfpDevelopment CORS
// policy already allows (8081 admin, 8200 mobile), and drive them headless.

function findBrowser() {
  if (process.env.GFP_E2E_BROWSER) return process.env.GFP_E2E_BROWSER;
  const candidates = {
    win32: ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
            'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
            'C:/Program Files/Google/Chrome/Application/chrome.exe'],
    darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
             '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
  }[process.platform] ?? ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
                          '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  return candidates.find(p => fs.existsSync(p));
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };

// Admin exports one .html per route (output: static); mobile is a single
// index.html. Resolve exact file → route.html → dir/index.html → index.html.
function serveStatic(dir, port) {
  const server = require('node:http').createServer((req, res) => {
    const rel = path.normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^[\\/]+/, '');
    const base = path.join(dir, rel);
    if (!base.startsWith(dir)) { res.statusCode = 403; return res.end(); }
    const file = [base, base + '.html', path.join(base, 'index.html'), path.join(dir, 'index.html')]
      .find(f => fs.existsSync(f) && fs.statSync(f).isFile());
    res.setHeader('Content-Type', MIME[path.extname(file)] ?? 'application/octet-stream');
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => resolve(server));
  });
}

// puppeteer.launch can refuse with "browser is already running for <dir>" on
// Edge even with a fresh profile; launching it ourselves and connecting over
// the DevTools port has never failed. Port 0 + DevToolsActivePort avoids
// claiming a fixed port. The child joins `started`, so teardown kills it.
async function launchBrowser(exe) {
  const profile = path.join(LOG_DIR, 'browser-profile');
  fs.rmSync(profile, { recursive: true, force: true });
  // The quieting flags are what puppeteer.launch would normally add. Without
  // them a FRESH Edge profile signs in, syncs, and installs/activates its
  // built-in extensions (shopping, etc.) during the first page load. When an
  // extension that can intercept web requests comes online, Chromium rebuilds
  // the renderer's request channels and drops in-flight fetches with
  // ERR_ABORTED before they ever reach the network: T12's "every request
  // aborted at once" (NetLog showed attempt 1's API calls never left the
  // renderer).
  const args = ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
                '--no-first-run', '--no-default-browser-check',
                '--disable-extensions', '--disable-component-extensions-with-background-pages',
                '--disable-component-update', '--disable-background-networking', '--disable-sync',
                '--disable-default-apps', '--disable-features=msEdgeShopping,EdgeCollections',
                'about:blank'];
  // Chrome's sandbox needs unprivileged user namespaces, which ubuntu-24.04
  // runners restrict via AppArmor; the pages are our own build, so in CI (or
  // as root) run without it.
  if (process.env.CI || process.getuid?.() === 0) args.unshift('--no-sandbox');
  // GFP_E2E_NETLOG=1 records Chromium's network log (every request's life,
  // including what cancelled it) to <LOG_DIR>/netlog.json — the tool for T12.
  if (process.env.GFP_E2E_NETLOG) {
    args.unshift(`--log-net-log=${path.join(LOG_DIR, 'netlog.json')}`, '--net-log-capture-mode=Everything');
  }
  const child = spawn(exe, args, { stdio: 'ignore', detached: process.platform !== 'win32' });
  started.push({ name: 'browser', child, logPath: null });
  const portFile = path.join(profile, 'DevToolsActivePort');
  await waitFor('browser DevTools port', () => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').trim(), 30_000);
  const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();
  return require('puppeteer-core').connect({ browserURL: `http://127.0.0.1:${port}` });
}

// Exports one web app through startService, so its output lands in LOG_DIR and
// teardown kills it if another phase fails first. Resolves with the outcome and
// never rejects: it may finish long before phaseUi looks at it.
async function exportApp(app) {
  return { app, ...await runTask(`${app}-export`, 'npm', ['run', 'build', '-w', `@gfp/${app}`],
    { EXPO_PUBLIC_API_URL: 'http://localhost:5000' }) };
}

// One after the other: both are CPU-bound and share Metro's transform cache,
// so the second is much faster after the first than beside it.
async function exportApps() {
  const done = [];
  for (const app of ['admin', 'mobile']) {
    done.push(await exportApp(app));
    if (!done.at(-1).ok) break;
  }
  return done;
}

// --only=browser starts the slow, independent work here, while the services
// boot and the test data is created. A run with the API checks does not: they
// time live pushes and bursts, and an export would compete with them for CPU.
function startUiPrep() {
  const exe = findBrowser();
  return {
    exports: exportApps(),
    browser: exe ? launchBrowser(exe).then(browser => ({ browser }), err => ({ err })) : null,
  };
}

// A page whose uncaught errors and console.error lines are recorded.
async function watchedPage(browser, options) {
  const page = await browser.newPage(options);
  await page.setViewport({ width: 420, height: 900 });
  const errors = [];
  const t0 = Date.now();
  const at = () => `+${Date.now() - t0}ms`;
  page.on('pageerror', e => errors.push(`pageerror ${at()}: ${String(e.stack || e.message).split('\n').slice(0, 3).join(' | ')}`));
  page.on('console', m => { if (m.type() === 'error') errors.push(`console.error: ${m.text().slice(0, 200)}`); });
  // Every API call the page makes (and every top-level navigation), so a
  // failed check says whether the app never asked, asked and failed, or got
  // an unexpected answer.
  const api = [];
  const short = u => u.replace('http://localhost:5000', '');
  const ours = u => u.startsWith('http://localhost:5000');
  page.on('request', r => { if (ours(r.url())) api.push(`${at()} → ${r.method()} ${short(r.url())}`); });
  page.on('response', r => { if (ours(r.url())) api.push(`${at()} ${r.status()} ${r.request().method()} ${short(r.url())}`); });
  page.on('requestfailed', r => { if (ours(r.url())) api.push(`${at()} FAILED ${r.method()} ${short(r.url())} (${r.failure()?.errorText})`); });
  page.on('framenavigated', f => { if (f === page.mainFrame()) api.push(`${at()} NAVIGATED ${f.url()}`); });
  const trace = () => `Page activity (${api.length}):\n` + (api.slice(-18).join('\n') || '(none)');
  return { page, errors, trace };
}

// Waits for text on the page; on failure says what the page shows instead.
async function sees({ page, errors, trace }, text, what) {
  try { await page.waitForFunction(t => document.body.innerText.includes(t), { timeout: 20_000 }, text); }
  catch {
    const body = (await page.evaluate(() => document.body.innerText)).slice(0, 500);
    fail(what, `"${text}" never appeared on ${page.url()}\n${trace()}\n${errors.join('\n')}\n${body}`);
  }
}

// Presses the button with this name (its label, or its text when it has none;
// a RegExp matches either), once it is there and enabled. The last match wins:
// a popup is drawn after the page under it.
async function press(tab, name) {
  const [source, flags] = name instanceof RegExp ? [name.source, name.flags] : [null, null];
  const clicked = tab.page.waitForFunction((want, src, fl) => {
    const fits = t => (src === null ? t === want : new RegExp(src, fl).test(t));
    const el = [...document.querySelectorAll('button,[role="button"],[role="radio"]')].reverse()
      .find(b => b.getAttribute('aria-disabled') !== 'true' && !b.disabled && b.getClientRects().length > 0
        && [b.getAttribute('aria-label'), b.textContent].some(t => t && fits(t.trim())));
    // Ready on two looks running: a button enabled this instant may not have
    // its handler yet.
    const ready = !!el && window.gfpPress === el;
    window.gfpPress = el;
    if (ready) { el.click(); window.gfpPress = null; }
    return ready;
  }, { timeout: 20_000, polling: 60 }, source === null ? name : '', source, flags);
  await clicked.catch(async () => {
    const buttons = await tab.page.evaluate(() => [...document.querySelectorAll('button,[role="button"],[role="radio"]')]
      .map(b => (b.getAttribute('aria-label') || b.textContent).trim()).join(' | '));
    fail(`press "${name}"`, `no such button on ${tab.page.url()}\n${tab.trace()}\n${tab.errors.join('\n')}\nbuttons: ${buttons.slice(0, 600)}`);
  });
}

// QR1: staff scan what is really on the golfer's phone. A screenshot of the
// phone's screen stands in for what the camera sees, so this covers the phone
// drawing the code, the camera reader, and the phone hearing it was checked in.
async function staffScan(ctx, browser) {
  phaseStart = Date.now();
  const e = await setupScoringEvent(ctx, 'Scramble', ['Scan Golfer', 'Scan Partner']);
  await syncAs(e, [{ holeNumber: 1, grossScore: 4 }, { holeNumber: 2, grossScore: 5 }]);

  // Two devices, so two windows: in one, the phone's tab would be hidden behind
  // the desk's, and the app drops its live connection while nobody is looking.
  const phone = await watchedPage(browser);
  const desk  = await watchedPage(browser, { type: 'window' });
  const showToCamera = async () => {
    const shot = await phone.page.screenshot({ encoding: 'base64' });
    await desk.page.evaluate(src => window.__showToCamera(src), `data:image/png;base64,${shot}`);
  };

  await phone.page.evaluateOnNewDocument((join, deviceId) => {
    localStorage.setItem('gfp:gfp:session', join);
    localStorage.setItem('gfp:gfp:deviceId', deviceId);
  }, JSON.stringify(e.join), e.deviceId);
  await phone.page.goto('http://localhost:8200/check-in-code', { waitUntil: 'networkidle2', timeout: 60_000 });
  await sees(phone, 'Show this to staff', 'check-in code on the phone');

  await desk.page.evaluateOnNewDocument(() => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 1920, height: 1080 });
    const g = canvas.getContext('2d');
    const img = new Image();
    setInterval(() => {
      g.fillStyle = '#444'; g.fillRect(0, 0, 1920, 1080);
      if (img.width) { const w = img.width * 1080 / img.height; g.drawImage(img, (1920 - w) / 2, 0, w, 1080); }
    }, 50);
    window.__showToCamera = src => { img.src = src; };
    navigator.mediaDevices.getUserMedia = async () => canvas.captureStream(20);
  });
  await desk.page.goto('http://localhost:8081/login', { waitUntil: 'networkidle2', timeout: 60_000 });
  if (await desk.page.$('input[placeholder="organizer@email.com"]')) {
    await desk.page.type('input[placeholder="organizer@email.com"]', ctx.orgEmail);
    await desk.page.type('input[placeholder="••••••••"]', ctx.orgPassword);
    await desk.page.click('[aria-label="Sign in"]');
  }
  await sees(desk, ctx.eventName, 'staff sign-in for scanning');
  await desk.page.goto(`http://localhost:8081/events/${e.eventId}/scan`, { waitUntil: 'networkidle2', timeout: 60_000 });
  await sees(desk, 'Start Camera', 'Scan tab');
  await press(desk, 'Start Camera');

  await showToCamera();
  await sees(desk, 'NO card on file', 'no-card warning on a scanned check-in');
  await press(desk, 'Check In Anyway');
  await sees(desk, 'Scan Golfer is checked in', 'check-in by camera');
  await sees(phone, "You're checked in", 'the phone hears about the check-in');

  await phone.page.goto('http://localhost:8200/qr-transfer', { waitUntil: 'networkidle2', timeout: 60_000 });
  await sees(phone, '2 holes', 'scorecard code on the phone');
  await showToCamera();
  await sees(desk, 'Team Scramble: 2 holes imported', 'scorecard import by camera');

  // A USB scanner types a code and presses Enter, golfer after golfer, with
  // nobody clicking back into the field in between.
  await desk.page.focus('input[aria-label="USB scanner or pasted code"]');
  for (const code of ['first-scan', 'second-scan']) {
    await desk.page.keyboard.type(code);
    await desk.page.keyboard.press('Enter');
    await sleep(300);
  }
  const read = await desk.page.evaluate(() => document.body.innerText.split('Not one of our codes').length - 1);
  if (read !== 2) fail('USB scans back to back', `${read} of 2 registered`);

  const errors = [...phone.errors, ...desk.errors];
  if (errors.length) fail('staff scanning', errors.join('\n'));
  pass("staff camera reads the phone's check-in and scorecard codes", 'and 2 USB scans in a row');
  await phone.page.close();
  await desk.page.close();
}

async function phaseUi(ctx, prep = null) {
  phase('Browser UI smoke');
  const exe = findBrowser();
  if (!exe) fail('browser', 'no Chromium-family browser found; set GFP_E2E_BROWSER to its executable');

  for (const { app, ok, ms, logPath } of await (prep?.exports ?? exportApps())) {
    if (!ok) fail(`${app} web export`, logTail(logPath));
    pass(`${app} web export`, prep ? c.dim('in the background') : '', ms);
  }

  const servers = [await serveStatic(path.join(ROOT, 'apps/admin/dist'), 8081),
                   await serveStatic(path.join(ROOT, 'apps/mobile/dist'), 8200)];
  let browser;
  try {
    phaseStart = Date.now();
    if (prep) {
      const launched = await prep.browser;
      if (launched.err) fail('browser', launched.err.message);
      browser = launched.browser;
    } else browser = await launchBrowser(exe);

    // Mobile scorer: seed the session /join returned, exactly where the web
    // db shim keeps it, then expect the scorecard to show the 9 synced holes.
    // (T12: this once failed ~1 run in 8 on Windows, with every request in
    // the page aborted. It was the fresh Edge profile's extensions coming
    // online, fixed by the quieting flags in launchBrowser, so no retry.)
    {
      phaseStart = Date.now();
      const { page, errors, trace } = await watchedPage(browser);
      await page.evaluateOnNewDocument((join, deviceId) => {
        localStorage.setItem('gfp:gfp:session', join);
        localStorage.setItem('gfp:gfp:deviceId', deviceId);
      }, JSON.stringify(ctx.join), ctx.deviceId);
      await page.goto('http://localhost:8200/', { waitUntil: 'networkidle2', timeout: 60_000 });
      try {
        await page.waitForSelector('[aria-label="Edit score for hole 1"]', { timeout: 30_000 });
      } catch {
        const text = (await page.evaluate(() => document.body.innerText)).slice(0, 300);
        fail('mobile scorecard', `no completed hole 1 on ${page.url()}\n${trace()}\n${errors.join('\n')}\n${text}`);
      }
      if (errors.length) fail('mobile scorecard', errors.join('\n'));
      pass('mobile scorecard renders the synced holes', c.dim(new URL(page.url()).pathname));
      await page.close();
    }

    // Admin: sign in through the real form and expect this run's event.
    {
      phaseStart = Date.now();
      const { page, errors, trace } = await watchedPage(browser);
      await page.goto('http://localhost:8081/login', { waitUntil: 'networkidle2', timeout: 60_000 });
      await page.type('input[placeholder="organizer@email.com"]', ctx.orgEmail);
      await page.type('input[placeholder="••••••••"]', ctx.orgPassword);
      await page.click('[aria-label="Sign in"]');
      try {
        await page.waitForFunction(name => document.body.innerText.includes(name), { timeout: 30_000 }, ctx.eventName);
      } catch {
        const text = (await page.evaluate(() => document.body.innerText)).slice(0, 300);
        fail('admin sign-in', `"${ctx.eventName}" never appeared on ${page.url()}\n${trace()}\n${errors.join('\n')}\n${text}`);
      }
      if (errors.length) fail('admin sign-in', errors.join('\n'));
      pass('admin signs in and lists the event', c.dim(new URL(page.url()).pathname));
      await page.close();
    }

    // D21: the login page leads to the forgot-password form.
    {
      phaseStart = Date.now();
      const { page, errors, trace } = await watchedPage(browser);
      // Signed out: the organizer check above left its tokens in this origin's storage.
      await page.evaluateOnNewDocument(() => localStorage.clear());
      await page.goto('http://localhost:8081/login', { waitUntil: 'networkidle2', timeout: 60_000 });
      await page.click('[aria-label="Forgot password?"]');
      try {
        await page.waitForFunction(() => document.body.innerText.includes('Forgot your password?'), { timeout: 15_000 });
      } catch { fail('forgot-password screen', `${page.url()}\n${trace()}\n${errors.join('\n')}`); }
      if (errors.length) fail('forgot-password screen', errors.join('\n'));
      pass('login → "Forgot password?" opens the reset form', c.dim(new URL(page.url()).pathname));
      await page.close();
    }

    // D20: a volunteer accepts an invite through the real form and lands in
    // the staff view: events listed, no Leagues or org Settings in the nav.
    {
      phaseStart = Date.now();
      const invite = await api('POST', '/orgs/me/invites', { token: ctx.token,
        body: { email: `e2e.uistaff.${ctx.stamp}@example.com`, role: 'EventStaff' } });
      const token = new URL(invite.inviteUrl).searchParams.get('token');
      const { page, errors, trace } = await watchedPage(browser);
      await page.evaluateOnNewDocument(() => { if (!sessionStorage.getItem('gfp-e2e-cleared')) {
        localStorage.clear(); sessionStorage.setItem('gfp-e2e-cleared', '1'); } });
      await page.goto(`http://localhost:8081/accept-invite?token=${encodeURIComponent(token)}`,
        { waitUntil: 'networkidle2', timeout: 60_000 });
      try {
        await page.waitForFunction(() => document.body.innerText.includes('Create account'), { timeout: 15_000 });
      } catch { fail('accept-invite screen', `${page.url()}\n${trace()}\n${errors.join('\n')}`); }
      const [nameIn, pwIn, confirmIn] = await page.$$('input');
      await nameIn.type('UI Volunteer');
      await pwIn.type('Volunteer1pass');
      await confirmIn.type('Volunteer1pass');
      await page.click('[aria-label="Create account"]');
      try {
        await page.waitForFunction(name => document.body.innerText.includes(name), { timeout: 30_000 }, ctx.eventName);
      } catch {
        const text = (await page.evaluate(() => document.body.innerText)).slice(0, 300);
        fail('invite accepted in the browser', `"${ctx.eventName}" never appeared on ${page.url()}\n${trace()}\n${errors.join('\n')}\n${text}`);
      }
      const nav = await page.evaluate(() => document.body.innerText);
      if (/\bLeagues\b/.test(nav)) fail('staff nav', 'a staff login is offered Leagues (organizer-only)');
      if (errors.length) fail('invite accepted in the browser', errors.join('\n'));
      pass('invite accepted in the browser → staff view of the event', c.dim(new URL(page.url()).pathname));
      await page.close();
    }

    // Team invite: the captain's link (web /join?token=) must land on the
    // event page with "Join <team>" open and the team shown — no code to paste.
    if (ctx.invite) {
      phaseStart = Date.now();
      const { page, errors, trace } = await watchedPage(browser);
      const link = `${WEB}/e/${ctx.orgSlug}/${ctx.invite.code}/join?token=${encodeURIComponent(ctx.invite.token)}`;
      await page.goto(link, { waitUntil: 'networkidle2', timeout: 90_000 });
      try {
        await page.waitForFunction(
          name => document.body.innerText.includes(`Join ${name}`) && /1 spot left/.test(document.body.innerText),
          { timeout: 45_000 }, ctx.invite.teamName);
      } catch {
        const text = (await page.evaluate(() => document.body.innerText)).slice(0, 400);
        fail('invite link opens Join <team>', `${page.url()}\n${trace()}\n${errors.join('\n')}\n${text}`);
      }
      const codeField = await page.$('input[placeholder="Paste your invite code"]');
      if (codeField) fail('invite link opens Join <team>', 'the invite-code field is still asked for');
      if (errors.length) fail('invite link opens Join <team>', errors.join('\n'));
      pass('team invite link opens "Join <team>" with the team shown', c.dim(new URL(page.url()).pathname));
      await page.close();
    }

    await journeys(ctx, browser);
    await staffScan(ctx, browser);
    await liveScoresFallback(ctx, browser);
  } finally {
    // A NetLog is only complete if the browser exits on its own; teardown's
    // kill would truncate it. Otherwise just detach and let teardown kill it.
    if (browser) await (process.env.GFP_E2E_NETLOG ? browser.close() : browser.disconnect());
    for (const s of servers) s.close();
  }
}

async function phaseVenueNat(ctx) {
  phase('Venue NAT — a whole field behind one IP');

  // ── the arrival burst ────────────────────────────────────────────────────
  // Reuses the roster already registered by phaseTournament — by now the event
  // is in Scoring and won't accept new teams, which is itself the realistic
  // case: golfers arrive and join after the organizer has opened scoring.
  //
  // A distinct deviceId per request is what makes each of these a *first* join
  // for that device, i.e. the expensive two-call verification path a real field
  // walks through on the morning.
  const GOLFERS = 40;

  const joinStart = Date.now();
  const joins = await Promise.all(
    Array.from({ length: GOLFERS }, async (_, i) => {
      const email = `e2e.${i % 4}.${ctx.stamp}@example.com`;
      const r = await http(`${API}/events/${ctx.code}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, deviceId: `nat-${ctx.stamp}-${i}`, verificationCode: '999999' }),
      });
      return r.status;
    }));
  const joinMs = Date.now() - joinStart;

  const joined429 = joins.filter(s => s === 429).length;
  if (joined429 > 0) {
    fail('join burst', `${joined429}/${GOLFERS} golfers rate-limited (429) joining from one IP`);
  }
  pass('40 concurrent joins, none rate-limited', c.dim(`${joinMs}ms`));

  // ── the anonymous spectator pool ─────────────────────────────────────────
  // No X-GFP-Device header anywhere here: this is the bucket web browsers and
  // TV boards fall into.
  const mixed = await Promise.all([
    ...Array.from({ length: 120 }, () => http(`${API}/pub/events/${ctx.code}/leaderboard`)),
    ...Array.from({ length: 60 },  () => http(`${API}/pub/events/${ctx.code}/status`)),
    ...Array.from({ length: 40 },  () => http(`${API}/pub/events/${ctx.code}`)),
  ]);
  const mixed429 = mixed.filter(r => r.status === 429).length;
  if (mixed429 > 0) {
    fail('spectator burst', `${mixed429}/${mixed.length} anonymous reads rate-limited (429)`);
  }
  pass('220 anonymous spectator reads, none rate-limited');

  // ── the organizer, on the same address ───────────────────────────────────
  // The identity-keyed bucket: staff traffic must not compete with the
  // anonymous pool it shares a NAT with. This only holds because the rate
  // limiter now runs after authentication.
  const staff = await Promise.all([
    ...Array.from({ length: 300 }, () => http(`${API}/pub/events/${ctx.code}/leaderboard`)),
    ...Array.from({ length: 60 }, () =>
      http(`${API}/events/${ctx.eventId}`, { headers: { Authorization: 'Bearer ' + ctx.token } })),
  ]);
  const staffCalls = staff.slice(300);
  const staff429   = staffCalls.filter(r => r.status === 429).length;
  if (staff429 > 0) {
    fail('organizer isolation',
      `${staff429}/60 authenticated organizer reads rate-limited while spectators loaded the same IP`);
  }
  pass('organizer never 429s behind a saturated venue IP');
}

// The join payload used to be built from a four-collection Include whose row
// count was holes × sponsors × players — ~13,000 rows to serve one golfer their
// own scorecard. Count the statements instead of trusting the shape.
async function phaseJoinCost(ctx) {
  phase('Join query cost');

  const logPath = started.find(s => s.name === 'api')?.logPath;
  if (!logPath || !fs.existsSync(logPath)) {
    record('join cost', 'api log not found — cannot count SQL statements');
    return;
  }

  const countStatements = () =>
    (fs.readFileSync(logPath, 'utf8').match(/Executed DbCommand/g) || []).length;

  const before = countStatements();
  const r = await http(`${API}/events/${ctx.code}/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: `e2e.1.${ctx.stamp}@example.com`,
      deviceId: `cost-${ctx.stamp}`,
      verificationCode: '999999',
    }),
  });
  if (r.status !== 200) { record('join cost', `join returned ${r.status}`); return; }

  await sleep(500);
  const used = countStatements() - before;

  // Narrow reads: event(+org,+course), player, team(+players), sponsors, holes,
  // plus the session-token write. A cartesian Include would show far fewer
  // statements but move orders of magnitude more rows, so the ceiling is a
  // regression guard on the OTHER direction — an N+1 creeping in.
  // A join always reads the event and the player, so 0 means the log is not
  // showing SQL, not that the join is free. This passed on 0 for weeks.
  if (used === 0) fail('join cost', 'no SQL statements in the api log — is EF command logging still at Information?');
  if (used > 15) fail('join cost', `${used} SQL statements for one join (expected ≤ 15)`);
  pass('join stays a handful of narrow reads', c.dim(`${used} statements`));
}

// Bidding is the one path that opens an explicit database transaction
// (SELECT … FOR UPDATE, to serialise simultaneous bids). Enabling connection
// retry made EF reject user-initiated transactions unless they run inside the
// execution strategy, and that failure only reproduces against real Postgres —
// the unit tests use the InMemory provider, which has no retrying strategy and
// will happily pass a broken build. So the transaction has to be driven here.
//
// Organizer registration, the other explicit transaction, is already exercised
// by the first step of phaseTournament.
// ── Stripe webhooks (T9) ──────────────────────────────────────────────────────
// Features/Webhooks had 0% coverage, and it is what marks entry fees,
// donations and auction charges paid. Events are built and signed the way
// Stripe does it (Stripe-Signature: t=<unix>,v1=HMAC-SHA256(secret, "t.payload"));
// Stripe.net 45 checks api_version, so it must be 2024-06-20.

let stripeEventSeq = 0;
function stripeEvent(type, pi, created = Math.floor(Date.now() / 1000)) {
  const n = `${Date.now()}_${++stripeEventSeq}`;
  return JSON.stringify({
    id: `evt_e2e_${n}`, object: 'event', api_version: '2024-06-20', created, livemode: false,
    pending_webhooks: 1, request: { id: null, idempotency_key: null }, type,
    data: { object: { id: `pi_e2e_${n}`, object: 'payment_intent', currency: 'usd',
                      amount_received: pi.status === 'succeeded' ? pi.amount : 0, ...pi } },
  });
}

function stripeSignature(payload, secret = E2E_WHSEC, t = Math.floor(Date.now() / 1000)) {
  const v1 = require('node:crypto').createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

function postWebhook(payload, signature) {
  return http(`${API}/webhooks/stripe`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(signature ? { 'Stripe-Signature': signature } : {}) },
    body: payload });
}

async function phaseWebhooks(ctx) {
  phase('Stripe webhooks');
  const fees = async () => Object.fromEntries((await api('GET', `/events/${ctx.eventId}/players`, { token: ctx.token }))
    .map(p => [p.id, p.entryFeePaidCents]));
  const [a, b] = (ctx.join.team?.players ?? []).map(p => p.id);
  if (!a || !b) fail('webhook setup', 'need two golfers on the joined team');
  const before = await fees();
  if (before[a] !== 0 || before[b] !== 0) fail('webhook setup', `golfers already paid: ${JSON.stringify(before)}`);

  const entryFee = stripeEvent('payment_intent.succeeded', { amount: 10000, status: 'succeeded',
    metadata: { entry_fee: 'true', player_ids: `${a},${b}`, fee_per_player: '5000', event_name: 'E2E' } });

  // 1. The gate. Each of these is a forged "entry fee paid": none may land.
  const noSig  = await postWebhook(entryFee, null);
  const wrong  = await postWebhook(entryFee, stripeSignature(entryFee, 'whsec_attacker'));
  const stale  = await postWebhook(entryFee, stripeSignature(entryFee, E2E_WHSEC, Math.floor(Date.now() / 1000) - 600));
  const tamper = await postWebhook(entryFee.replace('"5000"', '"1"'), stripeSignature(entryFee));
  const codes = [noSig, wrong, stale, tamper].map(r => r.status);
  if (codes.some(c => c !== 400)) fail('forged webhooks refused', `expected 400 ×4 (no sig, wrong secret, stale, tampered), got ${codes}`);
  const afterForgery = await fees();
  if (afterForgery[a] !== 0 || afterForgery[b] !== 0) fail('forged webhooks refused', `a forgery marked golfers paid: ${JSON.stringify(afterForgery)}`);
  pass('forged webhooks refused, nothing marked paid', c.dim('no sig · wrong secret · stale · tampered → 400'));

  // 2. Entry fee: exactly the named golfers, once.
  phaseStart = Date.now();
  for (let i = 0; i < 2; i++) {   // Stripe retries deliveries: the second must change nothing
    const r = await postWebhook(entryFee, stripeSignature(entryFee));
    if (r.status !== 200) fail('entry-fee webhook', `delivery ${i + 1}: ${r.status} ${r.text}`);
  }
  const paid = await fees();
  const others = Object.entries(paid).filter(([id]) => id !== a && id !== b);
  if (paid[a] !== 5000 || paid[b] !== 5000 || others.some(([id, cents]) => cents !== before[id])) {
    fail('entry-fee webhook', `expected ${a}/${b} = 5000 and nobody else, got ${JSON.stringify(paid)}`);
  }
  pass('entry fee marks exactly the named golfers, idempotently', c.dim('2 × $50 · redelivered'));

  // 3. Donation: a public pledge becomes collected; Stripe's amount wins.
  phaseStart = Date.now();
  const pledge = await api('POST', `/pub/events/${ctx.code}/donate`, { body: {
    donorName: 'Webhook Donor', donorEmail: `donor.${ctx.stamp}@example.com`, amountCents: 2500 } });
  const donationEvt = stripeEvent('payment_intent.succeeded', { amount: 3000, status: 'succeeded',
    metadata: { donation: 'true', donation_id: pledge.id, event_id: ctx.eventId, event_name: 'E2E' } });
  const dr = await postWebhook(donationEvt, stripeSignature(donationEvt));
  if (dr.status !== 200) fail('donation webhook', `${dr.status} ${dr.text}`);
  const donation = (await api('GET', `/events/${ctx.eventId}/donations`, { token: ctx.token })).find(d => d.id === pledge.id);
  if (donation?.amountCents !== 3000) fail('donation webhook', `expected Stripe's 3000¢ to replace the 2500¢ pledge, got ${JSON.stringify(donation)}`);
  pass("donation collected at Stripe's amount", c.dim('pledged $25 → paid $30'));

  // 4. Auction winner: end the auction (nothing charges on close), then the
  //    charge's webhooks move the line Pending → Failed → Succeeded.
  phaseStart = Date.now();
  await api('POST', `/events/${ctx.eventId}/auction/end`, { token: ctx.token });
  await checkBidQuoteCharges(ctx);
  const line = async () => (await api('GET', `/events/${ctx.eventId}/auction/checkout/${ctx.joinPlayerId}`,
    { token: ctx.token })).lines?.[0];
  const won = await line();
  if (!won || won.chargeStatus !== 'Pending') fail('auction winner', `expected a Pending line after close, got ${JSON.stringify(won)}`);
  const states = [];
  for (const [type, status] of [['payment_intent.payment_failed', 'requires_payment_method'], ['payment_intent.succeeded', 'succeeded']]) {
    const evt = stripeEvent(type, { amount: won.amountCents, status, metadata: { winner_id: won.winnerId } });
    const r = await postWebhook(evt, stripeSignature(evt));
    if (r.status !== 200) fail('auction webhook', `${type}: ${r.status} ${r.text}`);
    states.push((await line()).chargeStatus);
  }
  if (states.join() !== 'Failed,Succeeded') fail('auction webhook', `expected Failed then Succeeded, got ${states}`);
  pass('auction charge follows its webhooks', c.dim('Pending → Failed → Succeeded'));
}

async function phaseTransactions(ctx) {
  phase('Explicit transactions (execution strategy)');

  const item = await api('POST', `/events/${ctx.eventId}/auction/items`, {
    token: ctx.token,
    body: {
      title: 'E2E Signed Flag', description: 'For the transaction path',
      auctionType: 'Silent', startingBidCents: 5000, bidIncrementCents: 500,
      closesAt: new Date(Date.now() + 36e5).toISOString(),
    },
  });
  pass('auction lot created');

  // A bid needs the golfer checked in (or carrying a card) — check-in is the
  // path that doesn't involve Stripe.
  const playerId = ctx.joinPlayerId;
  if (!playerId) { record('bid', 'no player id captured at join'); return; }
  await api('POST', `/events/${ctx.eventId}/players/${playerId}/check-in`, { token: ctx.token, body: {} });

  const bid = await api('POST', `/auction/items/${item.id}/bid`, { body: {
    playerId, amountCents: 5000, sessionToken: ctx.sessionToken,
  }});
  if (bid.currentHighBidCents !== 5000) {
    fail('bid', `expected high bid 5000, got ${JSON.stringify(bid)}`);
  }
  pass('bid committed through SELECT … FOR UPDATE', c.dim('$50.00'));

  // A second bid proves the transaction path survives a repeat write, not just
  // the first one on a fresh row.
  //
  // The price deliberately does NOT move: Silent lots are proxy-bid, the raise
  // is the same golfer lifting their own ceiling, and nobody bids against
  // themselves. Asserting the price *held* is the stronger check — it would
  // catch the execution-strategy wrapper re-running the delegate and recording
  // a phantom second bidder.
  const raise = await api('POST', `/auction/items/${item.id}/bid`, { body: {
    playerId, amountCents: 6000, sessionToken: ctx.sessionToken,
  }});
  if (!raise.isWinning) {
    fail('raise', `raising bidder should still hold the lot: ${JSON.stringify(raise)}`);
  }
  if (raise.currentHighBidCents !== 5000) {
    fail('raise', `sole proxy bidder must not bid against themselves — ` +
                  `expected the price to hold at 5000, got ${raise.currentHighBidCents}`);
  }
  pass('proxy raise holds the public price', c.dim('$50.00, lot still held'));

  // The mobile offline queue resends a bid until it hears back, so a resend
  // after a lost response must return the original, not record it again. A
  // pledge is the case that costs money: a second row would double the gift.
  const fan = await api('POST', `/events/${ctx.eventId}/auction/items`, {
    token: ctx.token,
    body: {
      title: 'E2E Fund-a-Need', description: 'For the resend path',
      auctionType: 'DonationSilent', startingBidCents: 1000, bidIncrementCents: 100,
      closesAt: new Date(Date.now() + 36e5).toISOString(),
    },
  });
  const clientRequestId = require('crypto').randomUUID();
  const send = () => api('POST', `/auction/items/${fan.id}/pledge`, { body: {
    playerId, amountCents: 2500, sessionToken: ctx.sessionToken, clientRequestId,
  }});
  const first  = await send();
  const second = await send();
  if (first.id !== second.id) {
    fail('pledge resend', `a resent pledge made a second row: ${first.id} then ${second.id}`);
  }
  const items  = await api('GET', `/events/${ctx.eventId}/auction/items/public`);
  const raised = items.find(i => i.id === fan.id)?.totalRaisedCents;
  if (raised !== 2500) {
    fail('pledge resend', `expected the $25 pledge counted once (2500), got ${raised}`);
  }
  pass('resent pledge counted once', c.dim('same client request id → same pledge, $25.00 raised'));

  // U6 (2026-12-11): a bid never buys a lot; buy-now is its own request at the
  // posted price, and a bid reaching 75% of that price withdraws it.
  const newLot = title => api('POST', `/events/${ctx.eventId}/auction/items`, {
    token: ctx.token,
    body: {
      title, description: 'Buy-now rule', auctionType: 'Silent', startingBidCents: 5000,
      bidIncrementCents: 500, buyNowPriceCents: 20000,
      closesAt: new Date(Date.now() + 36e5).toISOString(),
    },
  });
  const publicLot = async id =>
    (await api('GET', `/events/${ctx.eventId}/auction/items/public`)).find(i => i.id === id);
  const bidOn = (id, amountCents) => api('POST', `/auction/items/${id}/bid`, { body: {
    playerId, amountCents, sessionToken: ctx.sessionToken,
  }});
  const buyIt = (id, amountCents, expect) => api('POST', `/auction/items/${id}/buy-now`, {
    body: { playerId, amountCents, sessionToken: ctx.sessionToken }, expect,
  });

  const keep = await newLot('E2E Buy-Now Kept');
  await bidOn(keep.id, 25000);   // over the price, but a bid never buys
  if ((await publicLot(keep.id))?.status !== 'Open') {
    fail('buy-now rule', 'a bid over the buy-now price closed the lot');
  }
  const gone = await publicLot(keep.id);
  if (gone.buyNowPriceCents !== null) {
    fail('buy-now rule', `a bid at 75%+ should withdraw buy-now, got ${gone.buyNowPriceCents}`);
  }
  await buyIt(keep.id, 20000, [400]);
  pass('a bid never buys; one at 75% withdraws buy-now', c.dim('$250 max on a $200 buy-now → still open, offer gone'));

  const buy = await newLot('E2E Buy-Now Bought');
  await bidOn(buy.id, 14999);    // just under 75% of $200
  await buyIt(buy.id, 19000, [400]);   // not the posted price → refused
  const bought = await buyIt(buy.id, 20000);
  const after  = await api('GET', `/events/${ctx.eventId}/auction/items`, { token: ctx.token });
  const lot    = after.find(i => i.id === buy.id);
  if (lot?.status !== 'Closed' || bought.currentHighBidCents !== 20000) {
    fail('buy-now', `expected Closed at 20000, got ${lot?.status} at ${bought.currentHighBidCents}`);
  }
  pass('buy-now closes the lot at the posted price', c.dim('$200.00, under a $149.99 standing max'));
}

// U7(m): the golfer's confirmation dialog quotes money the server bills. The
// cases live in one file, read here and by the shared-types vitest that pins
// the dialog copy (bidQuoteContract.test.ts): each lot is bid on or bought
// through the real PlaceBidAsync, and once the auction ends the golfer's
// checkout must charge what the dialog quoted. A pricing change on either side
// alone fails one of the two.
const BID_QUOTES = require(path.join(ROOT, 'packages/shared-types/src/bidQuoteCases.json')).cases;

async function phaseBidQuotes(ctx) {
  phase('Bid confirmation quotes vs billing (U7m)');
  const playerId = ctx.joinPlayerId;
  if (!playerId) { record('bid quotes', 'no player id captured at join'); return; }
  const who = { playerId, sessionToken: ctx.sessionToken };
  ctx.bidQuoteLots = [];
  for (const q of BID_QUOTES) {
    const lot = await api('POST', `/events/${ctx.eventId}/auction/items`, {
      token: ctx.token,
      body: {
        title: `E2E Quote ${q.id}`, description: 'U7m quote contract',
        ...q.lot, closesAt: new Date(Date.now() + 36e5).toISOString(),
      },
    });
    const route = q.action === 'pledge' ? 'pledge' : q.action === 'buy-now' ? 'buy-now' : 'bid';
    await api('POST', `/auction/items/${lot.id}/${route}`, { body: { ...who, amountCents: q.amountCents } });
    if (q.withdrawsBuyNow) {
      const pub = (await api('GET', `/events/${ctx.eventId}/auction/items/public`)).find(i => i.id === lot.id);
      if (pub?.buyNowPriceCents !== null) {
        fail(`bid quote ${q.id}`, `the dialog says this bid takes buy-now away, but the lot still offers ${pub?.buyNowPriceCents}`);
      }
    }
    ctx.bidQuoteLots.push({ q, itemId: lot.id });
  }
  pass('quote-contract lots bid on', c.dim(`${BID_QUOTES.length} cases`));
}

/** After the auction ends: each quote lot's checkout line is what the dialog quoted. */
async function checkBidQuoteCharges(ctx) {
  if (!ctx.bidQuoteLots?.length) return;
  const cart = await api('GET', `/events/${ctx.eventId}/auction/checkout/${ctx.joinPlayerId}`, { token: ctx.token });
  const wrong = [];
  for (const { q, itemId } of ctx.bidQuoteLots) {
    const line = cart.lines?.find(l => l.auctionItemId === itemId);
    if (line?.amountCents !== q.chargeCents) {
      wrong.push(`${q.id}: dialog quoted ${q.quotedCents} (${q.quoteKind}), expected a ${q.chargeCents} line, got ${line ? line.amountCents : 'no line'}`);
    }
  }
  if (wrong.length) fail('bid quotes billed as quoted', wrong.join('\n'));
  pass('bid quotes billed as quoted', c.dim(`${ctx.bidQuoteLots.length} lots · bid, max, buy-now, last chance, pledge`));
}

// Phases in their own files. They get what they need from here.
// The API creates this account at start, in the throwaway database only.
const SUPER_ADMIN = { email: 'e2e.super@example.com', password: 'E2eSuper!2026#pw' };
const shared = { phase, pass, fail, dim: c.dim, http, api, API, setupScoringEvent, syncAs, sleep, E2E_PARS,
  watchedPage, sees, press, WEB, superAdmin: SUPER_ADMIN };
const phaseSimultaneous = require('./e2e/simultaneous')(shared);
const phaseAccess = require('./e2e/access')(shared);
const phaseEventDay = require('./e2e/event-day')(shared);
const phaseBackOffice = require('./e2e/back-office')(shared);
const journeys = require('./e2e/journeys')(shared);

// ── main ──────────────────────────────────────────────────────────────────────
(async () => {
  const t0 = Date.now();
  console.log(c.hd(`\nGolf Fundraiser Pro — end-to-end on a clean build${FAST ? ' (--fast)' : ''}${ONLY ? ` (${ONLY} only)` : ''}`));
  try {
    await phasePorts();
    let uiPrep = CI ? await phaseSetup() : null;
    await phaseClean();
    await phaseGates();
    if (ONLY === 'browser') uiPrep ??= startUiPrep();
    await phaseBoot();
    const ctx = await phaseTournament();
    if (ONLY === 'browser') {
      await phaseTeamInvite(ctx);   // phaseUi opens the invite link this creates
      await phaseUi(ctx, uiPrep);
    } else {
      await phaseLogos(ctx);
      await phaseWeb(ctx);
      await phaseTeamInvite(ctx);
      await phaseJoinCost(ctx);
      await phaseTransactions(ctx);
      await phaseBidQuotes(ctx);
      await phaseWebhooks(ctx);
      await phaseFormats(ctx);
      await phaseConflict(ctx);
      await phaseSimultaneous(ctx);
      await phaseAccess(ctx);
      await phaseEventDay(ctx);
      await phaseSignalR(ctx);
      await phaseLeague(ctx);
      await phaseBackOffice(ctx);
      await phaseQrTransfer(ctx);
      await phaseCheckinQr(ctx);
      await phaseAccounts(ctx);
      if (ONLY !== 'api') await phaseUi(ctx);
      await phaseVenueNat(ctx);
    }
  } catch (e) {
    // fail() prints and records its own detail; anything else lands here and
    // must be recorded, or the summary reports a pass that never happened.
    if (!results.some(r => !r.ok)) record('unhandled error', (e && (e.stack || e.message)) || e);
  } finally {
    if (!KEEP) { phase('Teardown'); stopAll(); }
    else console.log(`\n  ${c.dim('--keep: services left running')}`);
  }

  const failed = results.filter(r => !r.ok);
  console.log(c.hd(`\n── summary ─────────────────────────────────────────`));
  for (const r of results) {
    console.log(`  ${r.ok ? c.ok('✓') : c.bad('✗')} ${r.name}`);
  }
  console.log(`\n  ${failed.length ? c.bad(`${failed.length} failed`) : c.ok('all passed')} ` +
              c.dim(`in ${((Date.now() - t0) / 1000 / 60).toFixed(1)} min`));
  if (failed.length) console.log(c.dim(`  logs: ${LOG_DIR}`));
  process.exit(failed.length ? 1 : 0);
})();
