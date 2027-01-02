#!/usr/bin/env node
/**
 * Starts the API's Docker image the way a deploy does and checks that it works
 * (problemList TG7). `dotnet run` in the other tests skips all of this: the
 * Production guards, the migrate-on-startup rule, and the Linux libraries that
 * draw PDFs, QR codes and logos.
 *
 *   docker build -f apps/api/Dockerfile -t gfp-api:check .
 *   node scripts/image-check.js gfp-api:check
 *
 * Uses the infra Postgres and Redis containers, with databases of its own
 * (gfp_image_*) and Redis db 2, so development data is never touched.
 */

const { execFileSync, spawnSync } = require('node:child_process');
const fs   = require('node:fs');
const path = require('node:path');

const ROOT  = path.resolve(__dirname, '..');
const IMAGE = process.argv[2];
if (!IMAGE) { console.error('usage: node scripts/image-check.js <image>'); process.exit(2); }

const PG = 'gfp-postgres', REDIS = 'gfp-redis';
const EMPTY = 'gfp_image_empty', OLD = 'gfp_image_old';
/** The organizer in scripts/fixtures/old-database.sql. */
const OLIVE = { email: 'organizer@example.com', password: 'OldEvent!2026#pw' };
/** Duplicates in the fixture, which Phase25 (scores) and Phase26 (templates) merge. Every other row must survive. */
const MERGED = { scores: 2, league_scores: 1, email_templates: 1 };

const docker = (...args) => execFileSync('docker', args, { cwd: ROOT, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
const sleep  = ms => new Promise(r => setTimeout(r, ms));
const psql   = (db, sql) => docker('exec', PG, 'psql', '-U', 'gfp', '-d', db, '-v', 'ON_ERROR_STOP=1', '-Atc', sql).trim();

let failed = 0;
function check(name, ok, detail = '') {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : `\n      ${String(detail).slice(0, 1500)}`}`);
  if (!ok) failed++;
}

// ── the container ─────────────────────────────────────────────────────────────
const containers = [];
function start(db, env = {}) {
  const network = docker('inspect', '-f', '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}', PG).trim().split(' ')[0];
  const vars = {
    DATABASE_URL: `postgres://gfp:gfp_local@${PG}:5432/${db}`,
    REDIS_URL: `${REDIS}:6379,defaultDatabase=2`,
    JWT_SECRET: 'image-check-only-not-a-real-secret-0123456789',
    TRUST_FORWARDED_HEADERS: 'true',
    ...env,
  };
  const id = docker('run', '-d', '--network', network, '-p', '127.0.0.1::5000',
    ...Object.entries(vars).flatMap(([k, v]) => ['-e', `${k}=${v}`]), IMAGE).trim();
  containers.push(id);
  return id;
}
const logs    = id => { const r = spawnSync('docker', ['logs', id], { encoding: 'utf8' }); return r.stdout + r.stderr; };
const state   = id => JSON.parse(docker('inspect', '-f', '{{json .State}}', id));
const tail    = id => logs(id).split('\n').slice(-25).join('\n      ');
const baseUrl = id => `http://${docker('port', id, '5000/tcp').trim().split('\n')[0]}`;

/** 'up' once it answers, 'exited' if it stopped, 'timeout' if neither. */
async function settled(id, ms = 90_000) {
  const url = baseUrl(id);
  for (const end = Date.now() + ms; Date.now() < end; await sleep(400)) {
    if (!state(id).Running) return 'exited';
    try { if ((await fetch(`${url}/api/health`, { headers: HTTPS })).ok) return 'up'; } catch { /* not yet */ }
  }
  return 'timeout';
}

// As the host's proxy sends it: TLS ends there.
const HTTPS = { 'X-Forwarded-Proto': 'https' };
async function call(id, method, p, { token, body } = {}) {
  const form = body instanceof FormData;
  const res = await fetch(`${baseUrl(id)}/api/v1${p}`, {
    method, redirect: 'manual',
    headers: { ...HTTPS, ...(body && !form && { 'Content-Type': 'application/json' }), ...(token && { Authorization: `Bearer ${token}` }) },
    body: form ? body : body && JSON.stringify(body),
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  let json = null;
  try { json = JSON.parse(bytes.toString()); } catch { /* not JSON */ }
  return { status: res.status, json, bytes, text: `${res.status} ${bytes.toString('utf8', 0, 300)}` };
}

// ── the database ──────────────────────────────────────────────────────────────
const dropDb = db => docker('exec', PG, 'psql', '-U', 'gfp', '-d', 'postgres', '-qc', `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
function createDb(db) {
  dropDb(db);
  docker('exec', PG, 'psql', '-U', 'gfp', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qc', `CREATE DATABASE ${db} OWNER gfp`);
}
const applied = db => psql(db, 'SELECT "MigrationId" FROM "__EFMigrationsHistory" ORDER BY 1').split('\n').filter(Boolean);
/** Every migration in the source, by the id EF runs it under. */
function inSource() {
  const dir = path.join(ROOT, 'apps/api/Data/Migrations');
  const ids = fs.readdirSync(dir).filter(f => f.endsWith('.cs'))
    .flatMap(f => [...fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/\[Migration\("([^"]+)"\)\]/g)].map(m => m[1]));
  return [...new Set(ids)].sort();
}
function rowCounts(db) {
  const tables = psql(db, "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name NOT IN ('spatial_ref_sys', '__EFMigrationsHistory')").split('\n');
  const out = psql(db, tables.map(t => `SELECT '${t}', count(*) FROM "${t}"`).join(' UNION ALL '));
  return Object.fromEntries(out.split('\n').map(l => l.split('|')).map(([t, n]) => [t, Number(n)]));
}

// ── the checks ────────────────────────────────────────────────────────────────

/** The very first deploy. */
async function emptyDatabase() {
  const id  = start(EMPTY);
  const got = await settled(id);
  console.log('\nFirst deploy: an empty database');
  check('the image starts', got === 'up', `${got}\n      ${tail(id)}`);
  if (got !== 'up') return;
  const missing = inSource().filter(m => !applied(EMPTY).includes(m));
  check('every migration in the source was applied', missing.length === 0, `missing: ${missing}`);

  const unknown = await call(id, 'GET', '/pub/events/ZZZZZZZZ');
  check('it answers from the database', unknown.status === 404, unknown.text);
  const org = await call(id, 'POST', '/auth/register', { body: {
    email: 'new@example.com', password: 'NewEvent!2027#pw', displayName: 'New', orgName: 'New Org', orgSlug: 'new-org', is501c3: true } });
  const token = org.json?.accessToken;
  check('an organizer can sign up', !!token, org.text);
  const event = await call(id, 'POST', '/events', { token, body: {
    name: 'First Event', format: 'Scramble', startType: 'Shotgun', holes: 18, startAt: new Date(Date.now() + 864e5).toISOString() } });
  check('and create an event', event.status === 201, event.text);

  const qr = await call(id, 'GET', `/pub/events/${event.json?.eventCode}/registration-qr.png`);
  check('QR codes are drawn', qr.status === 200 && qr.bytes.subarray(1, 4).toString() === 'PNG', qr.text);
  const sponsor = await call(id, 'POST', `/events/${event.json?.id}/sponsors`, { token, body: { name: 'Acorn', tier: 'gold', placements: {} } });
  const logo = new FormData();
  logo.append('file', new Blob(['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><rect width="100" height="50" fill="#1c1d1d"/></svg>'],
    { type: 'image/svg+xml' }), 'logo.svg');
  const drawn = await call(id, 'POST', `/events/${event.json?.id}/sponsors/${sponsor.json?.id}/logo`, { token, body: logo });
  check('an SVG logo is converted', drawn.status === 200 && /\.png/.test(drawn.text), drawn.text);
}

/** A later deploy: a database from an older version, with a real event in it. */
async function oldDatabase() {
  docker('cp', path.join(ROOT, 'scripts/fixtures/old-database.sql'), `${PG}:/tmp/gfp-old.sql`);
  docker('exec', PG, 'psql', '-U', 'gfp', '-d', OLD, '-v', 'ON_ERROR_STOP=1', '-q', '-f', '/tmp/gfp-old.sql');
  const before = applied(OLD), rows = rowCounts(OLD);
  const behind = inSource().filter(m => !before.includes(m)).length;

  const refused = start(OLD, { GFP_MIGRATE_ON_STARTUP: 'false' });
  const first   = await settled(refused);
  const why     = logs(refused);
  const after   = applied(OLD);
  console.log(`\nA later deploy: a database ${behind} migrations behind, holding an event and a league`);
  check('with migrations off, it refuses to start', first === 'exited' && state(refused).ExitCode !== 0, first);
  check('and says how far behind it is', why.includes(`missing ${behind} migration(s)`), why.slice(-800));
  check('and changes nothing', after.join() === before.join(), after);

  const id  = start(OLD);
  const got = await settled(id);
  check('with migrations on, it starts', got === 'up', `${got}\n      ${tail(id)}`);
  if (got !== 'up') return;
  const missing = inSource().filter(m => !applied(OLD).includes(m));
  check('every missing migration was applied', missing.length === 0, `missing: ${missing}`);
  const now  = rowCounts(OLD);
  const lost = Object.keys(rows).filter(t => !(now[t] >= rows[t] - (MERGED[t] ?? 0))).map(t => `${t}: ${rows[t]} → ${now[t]}`);
  check('no row was lost', lost.length === 0, lost.join(', '));

  const oaks = `team_id = (SELECT id FROM teams WHERE name = 'Oaks')`;
  const holes = psql(OLD, `SELECT hole_number, gross_score, is_conflicted, coalesce(proposed_score::text, '-') FROM scores WHERE ${oaks} AND hole_number < 3 ORDER BY 1, 2`);
  check('a score stored twice is merged; where they differed the desk is asked',
    holes === '1|3|f|-\n2|5|t|6', holes);
  const gus = psql(OLD, `SELECT count(*), max(gross_score) FROM league_scores s JOIN league_members m ON m.id = s.member_id WHERE m.first_name = 'Gus' AND hole_number = 1`);
  check('a league score stored twice keeps the last one', gus === '1|9', gus);

  const email = psql(OLD, `SELECT subject, message FROM email_templates`);
  check('a saved HTML email keeps its words as text', email === 'Your score|Hi {{FIRST_NAME}}\n\nGross {{GROSS_SCORE}}\nWell played', email);

  const token = (await call(id, 'POST', '/auth/login', { body: OLIVE })).json?.accessToken;
  check('the organizer can still sign in', !!token);
  const code  = psql(OLD, 'SELECT event_code FROM events');
  const board = await call(id, 'GET', `/pub/events/${code}/leaderboard`);
  check('the leaderboard still shows both teams', board.json?.standings?.length === 2, board.text);
  const [league, season, round] = psql(OLD, 'SELECT s.league_id, s.id, r.id FROM seasons s JOIN league_rounds r ON r.season_id = s.id').split('|');
  for (const p of ['standings/pdf', `rounds/${round}/pairings/pdf`]) {
    const pdf = await call(id, 'GET', `/leagues/${league}/seasons/${season}/${p}`, { token });
    check(`the league's ${p.includes('pairings') ? 'pairings' : 'standings'} PDF is drawn`,
      pdf.status === 200 && pdf.bytes.subarray(0, 4).toString() === '%PDF', pdf.text);
  }

  const again = start(OLD, { GFP_MIGRATE_ON_STARTUP: 'false' });
  check('once up to date, it starts with migrations off', await settled(again) === 'up', tail(again));
}

(async () => {
  const t0 = Date.now();
  try {
    docker('compose', '-f', 'infra/docker-compose.yml', 'up', '-d', '--wait', 'postgres', 'redis');
    docker('exec', REDIS, 'redis-cli', '-n', '2', 'FLUSHDB');
    createDb(EMPTY);
    createDb(OLD);
    // Each on its own database, so they can run side by side.
    for (const r of await Promise.allSettled([emptyDatabase(), oldDatabase()]))
      if (r.status === 'rejected') check('the checks ran to the end', false, r.reason?.stack ?? r.reason);
  } catch (e) {
    check('set up', false, e.stderr || e.stack);
  } finally {
    for (const id of containers) try { docker('rm', '-f', id); } catch { /* already gone */ }
    for (const db of [EMPTY, OLD]) try { dropDb(db); } catch { /* postgres never came up */ }
  }
  console.log(`\n${failed ? `${failed} check(s) failed` : 'The image deploys'} in ${Math.round((Date.now() - t0) / 1000)}s`);
  process.exit(failed ? 1 : 0);
})();
