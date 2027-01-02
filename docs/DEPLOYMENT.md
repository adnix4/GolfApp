# Golf Fundraiser Pro — Deployment Runbook

How to deploy the platform for staging / a real-world pilot. Written against
the D2/D3 phases in `problemList.txt`. `.env.example` is the authoritative
env-var reference — this document is the runbook that strings it together.

## Topology

| App | What ships | Suggested target |
|-----|-----------|------------------|
| `apps/api` | ASP.NET Core 10 container | Railway / Render / any container host |
| `apps/web` | Next.js (`next build`) | Vercel or the same container host |
| `apps/admin` | Static bundle (`expo export --platform web`) | Any static host / CDN / nginx |
| `apps/mobile` | Native builds via EAS | TestFlight (iOS) + Play internal track (Android) |
| Postgres | **postgis/postgis:16-3.6** or managed PostGIS | Managed DB (plain postgres breaks GPS features) |
| Redis 8 | SignalR backplane + caching | Managed Redis |
| Object storage | Uploads (logos, auction photos) | S3 / Cloudflare R2 (IFileStorage; MinIO-verified) |

**Changing the PostGIS image on an existing database** (self-hosted only;
managed providers handle this): after the new image first starts, run
`SELECT postgis_extensions_upgrade();` in each database that has PostGIS. If
the Postgres log reports a "collation version mismatch", the image's glibc
changed. Text indexes may then be out of order, so run `REINDEX DATABASE <db>;`
and then `ALTER DATABASE <db> REFRESH COLLATION VERSION;` in every database,
including `postgres` and `template1`. A new PostgreSQL major needs a
dump/restore. The steps are also in `infra/docker-compose.yml`.

DNS assumed by config defaults: `golffundraiser.pro` (web), `app.` (admin),
`api.` (API). All TLS.

## API — environment variables

Required (startup fails without them):

| Variable | Notes |
|----------|-------|
| `ASPNETCORE_ENVIRONMENT` | `Production` |
| `DATABASE_URL` | Postgres connection string — database must have PostGIS |
| `JWT_SECRET` | ≥ 32 bytes (`openssl rand -hex 64`); startup guard enforces length |
| `REDIS_URL` | Redis connection string |

Payments + email (required for a real event):

| Variable | Notes |
|----------|-------|
| `STRIPE_SECRET_KEY` | Live (or test-mode for a rehearsal). Registration survives Stripe outages (A8) but payments won't work |
| `STRIPE_WEBHOOK_SECRET` | From the Stripe dashboard after registering `https://api.<domain>/api/v1/webhooks/stripe`. Fail-closed outside Development |
| SendGrid/email vars | See `.env.example` EMAIL section. **Critical path**: join verification codes must arrive — the dev bypass is refused in Production |

Links the API puts in emails, invites and QR codes:

| Variable | Notes |
|----------|-------|
| `APP_BASE_URL` | Public web app, `https://<domain>`. Join and reminder emails, team invites, QR codes and email ads. Unset falls back to `https://golffundraiser.pro` |
| `ADMIN_BASE_URL` | Admin app, `https://app.<domain>`. Staff invites and password resets. Unset falls back to `https://app.golffundraiser.pro` |
| `API_PUBLIC_URL` | This API, `https://api.<domain>`. QR images and locally stored logos in emails, including golfers' check-in codes. **Unset falls back to `http://localhost:5000`**, so those images break |

Production hardening (added 2026-07-09, all documented in `.env.example`):

| Variable | Notes |
|----------|-------|
| `CORS_ALLOWED_ORIGINS` | Comma-separated web + admin origins. Unset falls back to canonical domains, never allow-all |
| `TRUST_FORWARDED_HEADERS` | **Required (`true`) behind a proxy/LB**; leave unset when directly exposed. Without it behind a proxy, all clients share one rate-limit bucket and a few mistyped joins block everyone. Assumes one proxy hop (`Common/TrustedProxy.cs`) |
| `DATA_PROTECTION_KEYS_PATH` | Persistent mounted volume for DataProtection keys |
| `GFP_MIGRATE_ON_STARTUP` | The API image sets `true`: each deploy applies its own migrations, and a failure stops startup on purpose. Set `false` only on a host that migrates in its own deploy step. Start the very first deploy (empty database) with one instance |
| `SUPER_ADMIN_EMAIL` / `_PASSWORD` / `_NAME` | Seeds the first platform admin on any environment (idempotent) |
| `Storage__Provider` | `S3` for production (S3 / R2 / MinIO). Unset = `Local` disk: dev only, doesn't survive redeploys or span instances |
| `Storage__S3__Bucket` + `Storage__S3__PublicBaseUrl` | Required with `S3` (startup fails without them). Uploads are served from `{PublicBaseUrl}/uploads/…`, so the bucket must be publicly readable there |
| `Storage__S3__ServiceUrl` | R2 (`https://<account>.r2.cloudflarestorage.com`) or MinIO endpoint; leave empty for AWS S3 (uses `Storage__S3__Region`) |
| `Storage__S3__AccessKey` / `__SecretKey` | Bucket credentials; leave empty on AWS to use the instance role / `AWS_*` chain. `Storage__S3__ForcePathStyle=true` for MinIO |

Guards that refuse to start in Production: `JoinVerification__TestBypassCode`
set (join-verification bypass), `JWT_SECRET` missing/short, `DATABASE_URL`
missing. Migration failure with `GFP_MIGRATE_ON_STARTUP=true` also crashes
startup so the platform keeps the previous deployment serving. With it off, the
API refuses to start on a database that is missing migrations.

CI starts the image on an empty database and on an old one with data before any
merge (`scripts/image-check.js`). To run it here:

```
docker build -f apps/api/Dockerfile -t gfp-api:check . && node scripts/image-check.js gfp-api:check
```

Migrations without the startup flag:

```
cd apps/api && dotnet ef database update --connection "$DATABASE_URL"
```

Health check: `GET /api/health` (anonymous, 200 + timestamp). Swagger and the
Hangfire dashboard are Development-only and never exposed in Production.

## Web (`apps/web`)

Build-time env (embedded in the bundle — set BEFORE `next build`):

- `NEXT_PUBLIC_API_URL` — `https://api.<domain>`
- `NEXT_PUBLIC_ADMIN_URL` — `https://app.<domain>`
- `NEXT_PUBLIC_SITE_URL` — `https://<domain>` (metadataBase for OG images)
- `NEXT_PUBLIC_IOS_APP_URL` / `NEXT_PUBLIC_ANDROID_APP_URL` — store listings
  once published (join hand-off page falls back gracefully while unset)

```
cd apps/web && npm run build && npm run start   # or deploy to Vercel
```

## Admin (`apps/admin`)

Build-time env: `EXPO_PUBLIC_API_URL=https://api.<domain>`.

```
npm run build -w @gfp/admin   # outputs dist/, including dist/_headers
```

Serve `dist/` statically (SPA fallback to `index.html` required — expo-router
handles client routing).

**Security headers:** use `npm run build -w @gfp/admin`, which runs the export
and then writes `dist/_headers` with the API address above. Netlify and
Cloudflare Pages apply that file by themselves. On any other host, copy its
lines into the host's own header config, and again whenever the build changes
them. Check with `curl -I https://app.<domain>`: without them the admin can be
framed by another site. The web app and API send their own headers.

`Content-Security-Policy-Report-Only` blocks nothing; what it would have blocked
shows in the browser console. See the EA8 follow-ups in `problemList.txt`.

## Mobile (`apps/mobile`)

- `EXPO_PUBLIC_API_URL=https://api.<domain>` at build time.
- EAS builds: iOS requires Apple Developer Program; SDK 58 builds set
  **iOS 16.4 minimum** (drops older devices — confirm before release). The floor
  did not move with the SDK 56 → 57 or 57 → 58 upgrades: ExpoModulesCore.podspec
  still declares `:ios => '16.4'`, so the device-support commitment is unchanged.
- iOS + Stripe: `@stripe/stripe-react-native` ≥ 0.78 resolves the Stripe iOS
  SDK through Swift Package Manager and needs dynamic frameworks, so
  `apps/mobile/app.json` sets `expo-build-properties` `ios.useFrameworks:
  "dynamic"`. Not yet exercised — the first iOS build after SDK 58 must confirm
  it (watch for pods that don't build as dynamic frameworks).
- Android release builds run R8 (SDK 58 default,
  `android.enableMinifyInReleaseBuilds=true`). If a release build crashes on a
  missing class that debug didn't, add a ProGuard keep rule to
  `expo-build-properties` `android.extraProguardRules` in `apps/mobile/app.json`
  rather than turning R8 off.
- Push notifications ride the EAS project credentials; verify a real push
  end-to-end during the dress rehearsal.
- Expo Go is NOT viable for a real event — distribute installable builds
  (TestFlight / Play internal track / direct APK).

## Pre-pilot checklist (dress rehearsal — D4)

1. `/seed-demo-event` against staging; walk Draft → Completed.
2. Score from real phones, including airplane-mode offline entry + sync-back.
3. Join verification email arrives on Gmail + Outlook (SPF/DKIM authenticated
   domain).
4. Stripe test charge end-to-end: registration → PaymentIntent → webhook marks
   paid → fundraising totals. Also the cash mark-paid path.
5. TV leaderboard (`/scores?tv=1`) on a real screen.
6. Backups: nightly `pg_dump` scheduled and a restore actually tested once.
7. Error monitoring (e.g. Sentry) wired in all three apps + uptime ping on
   `/api/health`.
