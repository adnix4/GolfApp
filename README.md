# Golf Fundraiser Pro

**Golf Scramble Made Easy** — A complete tournament management platform for non-profit fundraising events.

Built in six feature phases, all delivered; work since has continued past them
(schema migrations run to `Phase24`). This is the monorepo housing all
applications and shared packages.

Who uses what:

| App | For | What they do there |
|---|---|---|
| **Admin dashboard** (`apps/admin`) | Organizers, event staff, the GFP Super Admin | Create and run events and leagues: registration, check-in, scoring, auction, fundraising, print kit, emails, branding |
| **Scorer app** (`apps/mobile`) | Golfers and auction guests | Join with an emailed code, score hole by hole (offline-safe), follow standings, bid in the auction, pay entry fees |
| **Public web** (`apps/web`) | Anyone | Find an event, register and pay, live leaderboard and TV scoreboard, donate |
| **API** (`apps/api`) | All of the above | REST + SignalR, Stripe, email, background jobs |

---

## Architecture Overview

```
golf-fundraiser-pro/              ← Turborepo monorepo root
  apps/
    api/       → ASP.NET Core .NET 10 — REST API (port 5000)
    admin/     → Expo Router web      — Organizer dashboard (port 8081)
    mobile/    → Expo SDK 58          — iOS/Android scoring app (Metro on port 8200)
    web/       → Next.js 16           — Public leaderboard + landing page (port 3000)
  packages/
    ui/          → Shared React Native components (mobile + admin)
    shared-types/→ TypeScript DTOs + Zod schemas (API contracts)
    theme/       → 5-token color system + WCAG validation
  infra/
    docker-compose.yml  → PostgreSQL/PostGIS, Redis, pgAdmin
    nginx.conf          → Local reverse proxy (port 8080)
    init-scripts/       → DB initialization SQL
  .github/
    workflows/          → ci, deploy-api, deploy-admin, eas-build
                          (web deploys via Vercel's own GitHub integration —
                           there is no deploy-web workflow)
```

---

## Technology Stack

| Layer | Technology | Notes |
|---|---|---|
| Backend API | ASP.NET Core Web API (.NET 10) | C# 14, EF Core, controller-based |
| Database | PostgreSQL 16 + PostGIS 3.6 | PostGIS required for GPS features |
| Cache | Redis 8 | Leaderboard cache + SignalR backplane |
| Admin Dashboard | Expo Router web (Expo SDK 58, React Native 0.88) | Shares UI components with mobile |
| Public Web | Next.js 16 App Router | SSR, Vercel, JSON-LD structured data |
| Mobile App | React Native 0.88 + Expo SDK 58 | New Architecture, EAS Build |
| Real-Time | ASP.NET SignalR | Live leaderboard, auction, alerts |
| Payments | Stripe | Entry fees, auction checkout, donations, paid setup service |
| File storage | Local disk, or S3 / R2 / MinIO | Logos and auction photos (`Storage__*` in `.env.example`) |
| Email | SendGrid | 100/day free tier |
| Auth | ASP.NET Identity + JWT | 15-min access tokens |

---

## Prerequisites

- **Node.js 24** — the exact version CI uses is in `.node-version` (nvm / fnm read
  it). `engines` in the root `package.json` requires 24.3+ and npm 10+;
  `packageManager` names the npm that version of Node ships with.
- **.NET 10 SDK** — the exact version is in `global.json` (newer patches in the
  same feature band also work) — [download](https://dotnet.microsoft.com/download/dotnet/10.0)
- **Docker Desktop** — for PostgreSQL, Redis, pgAdmin
- **EAS CLI** — `npm install -g eas-cli@27.11.0`, the version the build workflows
  pin (for mobile builds; the Expo CLI itself ships with the `expo` dependency and
  is run via `npx expo`)

---

## First-Time Setup

### 1. Clone and install

```bash
git clone https://github.com/adnix4/GolfApp.git
cd GolfApp

# Install all workspace dependencies in one command
npm install
```

### 2. Configure environment

```bash
# Copy the template — never commit .env.local
cp .env.example .env.local

# Edit .env.local and fill in:
#   JWT_SECRET          → openssl rand -hex 64
#   JWT_REFRESH_SECRET  → openssl rand -hex 64  (different value)
#   SENDGRID_API_KEY    → from https://app.sendgrid.com
#   SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD → the GFP Super Admin login
#     (created at API startup if the email isn't registered yet)
#   Stripe keys (STRIPE_*, EXPO_PUBLIC_/NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY) are
#     optional locally: without them payments fall back to "pay at check-in"
#     or "by arrangement", and everything else works.
```

`.env.example` documents every variable, with a comment on what each one does
and which are required in production.

### 3. Start the database stack

```bash
# Start PostgreSQL (PostGIS), Redis, and pgAdmin
cd infra && docker compose up -d

# Verify all three are healthy
docker compose ps

# Expected output:
#   gfp-postgres   running (healthy)
#   gfp-redis      running (healthy)
#   gfp-pgadmin    running (healthy)
```

Image tags are pinned to exact versions. When a pull brings a new PostGIS image
onto an existing database volume, follow the upgrade note above the `postgis`
image in `infra/docker-compose.yml`. That note covers a "collation version
mismatch" in the Postgres log and `SELECT postgis_extensions_upgrade();`.

**pgAdmin** is available at http://localhost:5050
- Email: `admin@local.dev`
- Password: `admin`
- The `golf_fundraiser` database connection is pre-configured.

### 4. Database migrations

In Development the API applies pending EF Core migrations **automatically at
startup**, so step 5 below is usually all you need. Run them by hand only if you
want the schema in place before the API boots:

```bash
cd apps/api
dotnet ef database update

# Verify PostGIS is enabled in pgAdmin or psql:
#   SELECT PostGIS_Version();
```

Outside Development this is off by default — migrations belong in the deploy
step, so a bad schema never silently reaches a running service. Single-container
hosts can opt in with `GFP_MIGRATE_ON_STARTUP=true`.

### 5. Start all development servers

Open **four terminals**:

**Terminal 1 — API:**
```bash
cd apps/api
dotnet run
# API available at http://localhost:5000
# Swagger UI at http://localhost:5000/swagger
```

**Terminal 2 — Admin Dashboard:**
```bash
cd apps/admin
npm run dev
# Admin at http://localhost:8081
# Sign in with an organizer account (register one at /register), or with the
# SUPER_ADMIN_EMAIL login for the Super Admin console.
```

**Terminal 3 — Public Web:**
```bash
cd apps/web
npm run dev
# Web at http://localhost:3000
```

**Terminal 4 — Mobile (optional):**
```bash
cd apps/mobile
npm run dev
# Metro on port 8200. Open it in a development build (expo-dev-client) —
# Expo Go can't load the app's native modules (Stripe, etc.)
```

Or start all JavaScript apps at once from the root:
```bash
npm run dev
# Turborepo starts admin + web + mobile in parallel
# (API still needs its own terminal — it's .NET, not JS)
```

---

## Super Admin console

The `SUPER_ADMIN_EMAIL` login opens a console in the admin dashboard instead of
an organization's own screens:

- **Organizations**: every org with at least one login, with its events and
  leagues. Opening one starts an audited **support session** (one hour, no
  refresh token): you use the normal organizer screens in that org's account,
  a purple banner shows whose account it is, and every change is written to
  `support_actions`.
- **Login help** on each org: unlock, send a reset email, copy a reset link,
  sign out everywhere.
- **Setup requests**: the paid "Have GFP set this up" service. Organizers
  request and pay for an event or league setup from their Events or Leagues
  page; the Super Admin builds it in a support session with the create form
  filled in from the request, then marks it complete, which emails the organizer.
- **Settings**: defaults for new events and leagues, and the setup-service
  offers and prices (stored in `platform_settings`).

The API code is in `apps/api/Features/SuperAdmin`, `Features/Settings` and
`Features/SetupRequests`; the screens are under `apps/admin/src/app/(app)/admin`.

---

## Monorepo Commands

All commands run from the repo root:

```bash
npm run build          # Build all workspaces (packages before apps)
npm run dev            # Start all JS dev servers in parallel
npm run lint           # ESLint across all TypeScript workspaces
npm run type-check     # tsc --noEmit across all TypeScript workspaces
npm run test           # Run tests in all workspaces
npm run e2e            # Clean-build end-to-end harness (e2e:fast skips the clean build)
npm run db:backup      # Dump the local database (db:restore loads a dump)
npm run clean          # Delete all build artifacts + node_modules
```

Dependency and version checks (see [Keeping versions current](#keeping-versions-current)):

```bash
npm run check-updates           # npm packages + Expo SDK pins (72h install cooldown)
npm run check-updates:nuget     # API NuGet packages (--level=minor, --apply)
npm run check-updates:platform  # Actions, Node, .NET, Docker images, workflow CLIs
npm run audit:prod              # Production npm audit gate — the same one CI runs
npm run audit:nuget             # NuGet audit gate — the same one CI runs
npm run check-lock-downgrades   # package-lock.json entries that went DOWN vs a base ref
npm run update-plan             # Builds the weekly routine's approval PRs
npm run test:scripts            # Tests for the scripts above
```

---

## Working with Shared Packages

The three packages in `packages/` are used by importing their scoped names:

```typescript
// In apps/admin, apps/mobile, or apps/web:
import { ECO_GREEN_DEFAULT, buildCSSVars, validateContrast } from '@gfp/theme'
import type { EventDTO, TeamDTO, LeaderboardEntryDTO }        from '@gfp/shared-types'
import { ScoreCard, LeaderboardRow, ThemeProvider, useTheme } from '@gfp/ui'
```

If you modify a package, Turborepo automatically rebuilds dependents on the next `npm run build`.

---

## Database Access

**Connection string (local):**
```
postgresql://gfp:gfp_local@localhost:5432/golf_fundraiser
```

**Useful psql commands:**
```bash
# Connect directly
psql postgresql://gfp:gfp_local@localhost:5432/golf_fundraiser

# Verify PostGIS
SELECT PostGIS_Version();

# List all tables
\dt

# Check migration history
SELECT * FROM "__EFMigrationsHistory";
```

**Reset database (wipe and recreate):**
```bash
cd infra && docker compose down -v   # -v removes the named volume
docker compose up -d
cd ../apps/api && dotnet ef database update
```

---

## CI/CD

| Workflow | Trigger | Action |
|---|---|---|
| `ci.yml` | Every PR + push to main | Lint, type-check, JS unit tests, .NET build + tests, Metro web-bundle builds, e2e harness (API and browser halves), production npm + NuGet audits (a PR only warns about high npm advisories main already has), dependency-pin check (Expo SDK pins and exact platform pins) |
| `pin-drift.yml` | Daily, on main | Strict Expo SDK pin check and strict npm + NuGet audits, because Expo targets and security advisories change with no commit here |
| `deploy-api.yml` | Merge to main (apps/api changed) | Docker build → ghcr.io, then Railway redeploy |
| `deploy-admin.yml` | Merge to main (apps/admin changed) | EAS Hosting deploy |
| `eas-build.yml` | Manual or version tag | EAS Build iOS + Android |

`apps/web` is **not** deployed by a workflow — Vercel's GitHub integration builds
it directly, which is why Vercel checks appear on PRs without a corresponding
file in `.github/workflows/`.

GitHub Secrets:
- `EXPO_TOKEN` — configured.
- `RAILWAY_TOKEN`, `RAILWAY_SERVICE_ID` — **not yet configured.** Without them
  `deploy-api.yml` still builds and pushes the image to ghcr.io, then skips the
  Railway call and reports success. The image can be deployed by hand.
- `TURBO_TOKEN`, `TURBO_TEAM` — optional, enables Turborepo remote cache.

The dependency audit gate is `npm run audit:prod`, not bare `npm audit`. Accepted
high/critical advisories live in `.audit-allowlist.json`, each with a reason and a
`reviewBy` date; the build fails on anything unlisted, on an expired entry, and on
an entry that no longer matches. NuGet works the same way through
`npm run audit:nuget` and `.audit-allowlist.nuget.json`.

---

## Keeping versions current

**72-hour cooldown.** Every update moves to the newest stable release that has
been public for at least 72 hours, never just the newest one. This gives a bad
or compromised release time to be noticed and pulled. npm installs use
`--before=<cutoff>` so transitive dependencies follow the same rule. The only
exception is a **CRITICAL** security advisory: then the smallest fixing release
is used, even if it is younger. A fix that is already past the cooldown is
preferred when one exists.

**Everything is pinned to an exact version,** so nothing changes underneath a
build:

| What | Pinned in | Checked by |
|---|---|---|
| npm packages | `package.json` ranges + `package-lock.json` | `check-updates` (Expo SDK targets come live from api.expo.dev) |
| NuGet packages | `apps/api*/*.csproj` | `check-updates:nuget` |
| GitHub Actions | `uses: owner/repo@vX.Y.Z` | `check-updates:platform` |
| Node / npm | `.node-version`, `packageManager` | `check-updates:platform` |
| .NET SDK + runtime images | `global.json`, `apps/api/Dockerfile` | `check-updates:platform` |
| Docker images | `infra/docker-compose.yml` | `check-updates:platform` |
| CLIs installed by workflows | `npm install -g <cli>@X.Y.Z` | `check-updates:platform` |

CI fails on any reference that floats (`@v4`, `@latest`, an untagged image, a
partial tag like `redis:8-alpine`, `node-version: '24'`, a `global.json`
`rollForward` above `latestPatch`), because a floating reference picks up new
releases with no cooldown. PostGIS is the one exception: it publishes no
patch-level tags, so `16-3.6` is as exact as it gets. The platform report warns
when that tag was re-pushed within the cooldown.

**Weekly routine (Fridays).** A scheduled Claude Code routine runs the checks
and opens pull requests. It never merges anything; you do.

1. **Weekly PR** (`deps/weekly-*`): lockfile updates within existing ranges,
   Expo SDK pin fixes and NuGet patches, all past the cooldown.
2. **Security PR** (`deps/security-*`, **draft**): fixes for CRITICAL
   advisories, in the same major only. This is the only place the cooldown
   can be skipped. A fix younger than 72 hours is written into the lockfile
   without being installed or run anywhere. CI's **Approval gate** holds the
   draft, so CI only installs it once you mark the PR ready. Vercel skips
   `deps/security-*` builds (`scripts/vercel-ignore.js`) until a commit says
   `[vercel-build]`. To approve, mark the PR ready, then run
   `git commit --allow-empty -m "Approve security fixes [vercel-build]"` and
   push it to the branch, or ask Claude. Merge once CI and Vercel pass on that
   commit. A skipped build also shows as a passing Vercel check ("Canceled by
   Ignored Build Step"), so a green check before the marker commit does not
   mean anything was built.
3. **Update-plan PR** (`deps/plan-*`, **draft**): exact-pin updates within the
   same line for Actions, Node, .NET, images and CLIs; NuGet minor updates; npm
   range edits within the same major. Each row links its release notes, and the
   PR lists the steps for you after merging, how to roll back, and the major
   updates available.

Draft PRs are titled "needs approval". To approve one, read it, mark it
**Ready for review**, and merge once CI and Vercel pass. To reject it, close it.
The next week's run builds a fresh one. Merge them in the order above: each
branch is built on the one before it, so its diff includes the earlier PR's
changes until that one merges.

**Major upgrades are never automatic.** New majors (a Node LTS line, a .NET
release, PostgreSQL, Expo SDK, or package majors) are listed in the plan PR and
in each checker's report. Each one is a separate project.

Run the checks by hand anytime with the commands under
[Monorepo Commands](#monorepo-commands). `--apply` on the platform and NuGet
checkers makes only the same-line updates the routine would make.

---

## Phase Roadmap

All six feature phases have shipped. Each row names code you can go read.

| Phase | Feature | Status | Lives in |
|---|---|---|---|
| Foundation | Monorepo, packages, infra | ✅ Shipped | `packages/`, `infra/` |
| Phase 1 | Admin tournament management, registration, leaderboard, emails | ✅ Shipped | `apps/api/Features/Events`, `apps/admin` |
| Phase 2 | Mobile scoring app, offline SQLite, QR scorecard transfer | ✅ Shipped | `apps/mobile/src/lib/db.ts`, `backgroundSync.ts` |
| Phase 3 | SignalR real-time updates, push notifications, email ad builder | ✅ Shipped | `apps/api/Hubs/TournamentHub.cs`, `Features/Notifications` |
| Phase 4 | Stripe payments, silent/live auction | ✅ Shipped | `apps/api/Features/Auction`, `Features/Payments` |
| Phase 5 | League play, handicap engine, season standings, skins | ✅ Shipped | `apps/api/Features/League` (`HandicapEngine`, `PairingEngine`, `SkinsCalculator`) |
| Phase 6 | Per-event branding, GPS cup location | ✅ Shipped | `packages/theme`, PostGIS columns |

Work has continued past the numbered phases — per-player session tokens
(`Phase11` migration), per-golfer entry fees (`Phase14`), auction checkout
(`Phase16`), organizer invites and the Event Staff role (`Phase18`), offline
bid resends (`Phase19`), player awards and challenge winners (`Phase20`),
auction photo thumbnails (`Phase21`), the Super Admin console with support
sessions (`Phase22`), defaults for new events and leagues (`Phase23`) and the
paid setup service (`Phase24`), plus blob storage and scoreboard branding.
Scoring follows each event's format (Scramble, Best Ball, Stableford, Stroke
Play), with a per-hole score cap and Best Ball balls-counted options.

**Feature-complete is not pilot-ready.** The remaining path to a real event —
accounts and domain, a staging environment, a dress rehearsal, mobile
distribution via TestFlight/EAS, and day-of ops — is tracked in
`docs/problemList.txt`, which carries its own P0–P5 priority index. Read that
before planning work; it is the authoritative to-do list, not this table.

---

## Documentation

| Where | What |
|---|---|
| `docs/GolfFundPro/` | Design documents: the foundation data model, one file per feature phase, the full tech spec (`Golf_Fundraiser_Pro_TechSpec_v9`) and pricing |
| `docs/problemList.txt` | Open work, with a P0–P5 priority index |
| `docs/completedFixes.txt` | What was fixed and shipped, newest last |
| `docs/DEPLOYMENT.md` | Hosting and deploy steps |
| `docs/PilotRunbook.md` | Running a real event day |
| `CLAUDE.md` | Conventions for working in this repo |
| In the apps | Help pages: admin **Help** (organizers and the Super Admin), each event's **Help** tab, and the scorer app's **Help** tab |
