# Golf Fundraiser Pro — Claude Code Guide

## Project structure

Monorepo with four apps:
- `apps/api` — ASP.NET Core 10 Web API (C#, EF Core, PostgreSQL)
- `apps/mobile` — Expo / React Native scorer app (TypeScript)
- `apps/admin` — Expo Router / React Native Web organizer dashboard (TypeScript), served by Metro (dev: `expo start --web` on `localhost:8081`; prod: `expo export --platform web` static bundle)
- `apps/web` — Next.js public front door / marketing + golfer find-your-event (TypeScript, `localhost:3000`)

Shared packages live in `packages/` (theme, UI components, shared types).

## Design & spec documents

Full design documents are in `docs/GolfFundPro/`. Read the relevant file before
making non-trivial changes in that area. Do not load all files at once.

| File | Covers |
|------|--------|
| `GFP_Foundation.docx.txt` | Data model, auth, org/event/team/player entities, status state machine |
| `GFP_Phase1_AdminTournament.docx.txt` | Admin dashboard — event creation, roster, check-in, scoring entry |
| `GFP_Phase2_ScoringApp.docx.txt` | Mobile scorer — join flow, offline SQLite, sync, preflight |
| `GFP_Phase3_LiveScoring.docx.txt` | SignalR real-time, Redis pub/sub, push notifications, hole-in-one alerts |
| `GFP_Phase4_PaymentsAuction.docx.txt` | Stripe payments, silent/live/donation auction |
| `GFP_Phase5_LeaguePlay.docx.txt` | League/season model, handicap engine, pairing, standings, skins |
| `GFP_Phase6_GPS.docx.txt` | Per-event branding, GPS cup location, mobile theme provider |
| `Golf_Fundraiser_Pro_TechSpec_v9.docx.txt` | Full technical specification (authoritative reference) |
| `Golf_Fundraiser_Pro_Pricing_Strategy.docx.txt` | Pricing tiers and feature gating |

## Key conventions

- **Commits** — always ask the user for confirmation before running `git add` / `git commit`. Stage only relevant files (never `git add -A`), propose a commit message, and wait for approval before executing.
  - **One exception: the scheduled weekly dependency routine** (unattended, so there is no one to ask). On a `deps/weekly-*` branch it may commit `package-lock.json`, root `package.json` `overrides` fixes, and `apps/*/package.json` pin changes that move a package to the exact target `check-updates` reports for the installed Expo SDK, plus `PackageReference` `Version` changes in `apps/api/WebAPI.csproj` and `apps/api-tests/WebAPI.Tests.csproj` written by `npm run check-updates:nuget -- --apply` (patch-level only, past the 72h cooldown), and the deletion of `.audit-allowlist.json` / `.audit-allowlist.nuget.json` entries that `npm run audit:prod` / `npm run audit:nuget` report as stale after its own bumps; then push that branch and open a PR without asking. It must never commit to `main`, never make any other `package.json` range edit or `.csproj` edit, never add or change an allowlist entry (deleting stale ones is the only allowlist edit), and never merge its own PR: branch protection requires CI and Vercel to pass, and the user merges.
  - **Approval PRs from the same routine** (approved by the user 2026-12-02). For updates the exception above does not cover, the routine may also open up to two **draft** PRs, each titled with "needs approval":
    - on a `deps/security-*` branch: fixes for CRITICAL advisories only, written by `npm run update-plan -- apply-security` (which may move an npm range to the fix within its major, and may write a fix younger than the 72h cooldown into `package-lock.json` without installing or running it) and `npm run check-updates:nuget -- --level=minor --critical-only --apply`;
    - on a `deps/plan-*` branch: edits written by `npm run check-updates:platform -- --apply` (same-line pins only: workflow actions and CLIs, `.node-version`, `package.json` `packageManager`, `global.json`, Dockerfile and docker-compose image tags), `npm run check-updates:nuget -- --level=minor --apply`, and `npm run update-plan -- apply-range-edits` (same-major `package.json` range edits, past the cooldown);
    - plus the `package-lock.json` those commands produce.
    It may commit and push only those files and edits, and must open each PR with `gh pr create --draft`. It must never mark either PR ready for review, never merge it, never apply a major version or a newer platform line (`--include-major`), and never hand-edit any of those files. The user approves by marking the PR ready and merging.
- **API auth** — organizer endpoints use JWT (`[Authorize(Policy = "OrgAdmin")]` or `"EventStaff"`); public/mobile endpoints are `[AllowAnonymous]`.
- **Event status machine** — Draft → Registration → Active → Scoring → Completed (or Cancelled). Enforce via `EventStatusRules.cs`.
- **Mobile offline** — scores queue in SQLite (`pending_scores`), synced by `backgroundSync.ts`. Don't assume connectivity.
- **Turborepo** — behavior varies by version; before changing `turbo.json` or turbo commands, read the docs bundled with the installed version (`node_modules/turbo/docs/README.md`). `"agentGuidance": false` in `turbo.json` stops turbo writing a root `AGENTS.md`.
- **Test mode** — Draft events are joinable by event code only and show a purple test-mode banner; they never appear in the public event list.
