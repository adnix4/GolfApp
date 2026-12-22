import {
  normalizePublicAwards, resolveMediaUrl, type AgeGroup, type PlayerInput, type PublicAwards, type SkillLevel,
} from '@gfp/shared-types';
const BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:5000';

/** Organizer/admin app base URL for Sign-up / Log-in CTAs (separate app; a link, not SSO). */
export const ADMIN_URL = process.env.NEXT_PUBLIC_ADMIN_URL ?? 'http://localhost:8081';

// ── DEVICE IDENTITY (rate-limit fairness) ─────────────────────────────────────

const DEVICE_KEY = 'gfp:deviceId';
let cachedDeviceId: string | null = null;

/**
 * A stable per-browser install id, mirroring what the mobile scorer sends.
 *
 * WHY: the API's fairness bucket keys on X-GFP-Device and falls back to the
 * client IP when it is absent. At a venue every spectator browser, TV board and
 * phone shares one NAT address, so without this header they all contend for a
 * single 600/min bucket — which a few dozen browsers exhaust on their own the
 * moment SignalR drops and everyone falls back to HTTP polling.
 *
 * Returns null during SSR. Server-rendered calls originate from the web
 * server's own address, so a per-browser id would be meaningless there (and
 * touching localStorage would throw). Storage can also be unavailable in a
 * private window or with site data blocked, hence the try/catch: the id then
 * lives for the page session only, which still beats sharing the IP bucket.
 */
function getDeviceId(): string | null {
  if (typeof window === 'undefined') return null;
  if (cachedDeviceId) return cachedDeviceId;

  try {
    const stored = window.localStorage.getItem(DEVICE_KEY);
    if (stored) return (cachedDeviceId = stored);
  } catch { /* storage blocked — fall through to a session-only id */ }

  const id = `web-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try { window.localStorage.setItem(DEVICE_KEY, id); } catch { /* ignore */ }
  return (cachedDeviceId = id);
}

/**
 * Device header for client-side calls; empty object during SSR.
 *
 * Exported so components that fetch directly (the scoreboard's standings poll,
 * the highest-volume caller on the site) ride the same bucket as everything
 * else this browser sends.
 */
export function deviceHeaders(): Record<string, string> {
  const id = getDeviceId();
  return id ? { 'X-GFP-Device': id } : {};
}

/**
 * Stored logo/photo URLs are root-relative ("/uploads/…") when the API uses
 * local storage, so rendering one raw resolves it against THIS site's origin
 * and 404s. Always run a stored media URL through here before putting it in an
 * <img src>. Absolute URLs pass through untouched.
 */
export const resolveMedia = (urlOrPath: string | null | undefined): string =>
  resolveMediaUrl(urlOrPath, BASE);

/**
 * With local file storage the API stores logo URLs as API-relative paths
 * (/uploads/event-logos/…) served by the API host — rendering them as-is
 * makes the browser fetch them from THIS app's origin and 404. Absolutize
 * against the API base; blob-storage (S3/R2) URLs are already absolute and
 * pass through untouched. Applied at the fetch boundary (below) so every
 * consumer of these DTOs gets renderable URLs.
 */
function resolveUploadUrl<T extends string | null>(url: T): T {
  return (url !== null && url.startsWith('/') ? `${BASE}${url}` : url) as T;
}

export interface PublicCourseInfo {
  name:  string;
  city:  string;
  state: string;
}

export interface PublicSponsorInfo {
  name:                 string;
  logoUrl:              string;
  tagline:              string | null;
  tier:                 string;
  holeNumbers?:         number[];     // hole-sponsor associations
}

/** A hole contest from GET /pub/events/{code}/challenges (results omitted). */
export interface PublicChallenge {
  id:               string;
  holeNumber:       number | null;    // null = all-day challenge
  challengeType:    string;
  description:      string;           // e.g. "Closest to the Pin"
  prizeDescription: string | null;
  sponsorName:      string | null;
}

export interface PublicFundraisingInfo {
  donationsCents:  number;
  grandTotalCents: number;
  goalCents?:      number;
}

export interface PublicEventData {
  id:               string;
  name:             string;
  eventCode:        string;
  orgName:          string;
  orgSlug:          string;
  format:           string;
  status:           string;
  startAt:          string | null;
  spotsRemaining:   number | null;
  /** Per-golfer entry fee in cents; null when the event is free / no fee set. */
  entryFeeCents:    number | null;
  course:           PublicCourseInfo | null;
  sponsors:         PublicSponsorInfo[];
  fundraising:      PublicFundraisingInfo;
  freeAgentEnabled: boolean;
  /** The API will accept a sign-up now: Registration, or Active with walk-ups on. */
  registrationOpen: boolean;
  resolvedLogoUrl:   string | null;
  resolvedThemeJson: string | null;
  missionStatement:  string | null;
  is501c3:           boolean;
  sponsorsVersion:   number;
  /** Scoring options (U8). Optional: an older API leaves them out. */
  maxHoleScore?:     string;
  bestBallRule?:     string;
}

export interface PublicLeaderboardEntry {
  rank:          number;
  teamId:        string;
  teamName:      string;
  toPar:         number;
  grossTotal:    number;
  /** Team Stableford points — per golfer, summed (U8). 0 for other formats. */
  stablefordPoints: number;
  holesComplete: number;
  isComplete:    boolean;
  strokesBack:   number;
  bestHole:      number | null;
  bestHoleScore: number | null;
}

/** One golfer's line on a Stroke Play leaderboard (U8 — Rule 3.3 scores golfers). */
export interface PublicIndividualEntry {
  rank:          number;
  playerId:      string;
  playerName:    string;
  teamId:        string;
  teamName:      string;
  toPar:         number;
  grossTotal:    number;
  holesComplete: number;
  isComplete:    boolean;
  strokesBack:   number;
}

export interface PublicLeaderboard {
  eventId:           string;
  eventName:         string;
  format:            string;
  status:            string;
  standings:         PublicLeaderboardEntry[];
  /** Stroke Play only; null for team formats. */
  individuals?:      PublicIndividualEntry[] | null;
  resolvedLogoUrl:   string | null;
  resolvedThemeJson: string | null;
  orgName:           string | null;
}

/** Lightweight summary of a publicly-listed (Registration/Active/Scoring) event. */
export interface ActiveEventSummary {
  id:               string;
  name:             string;
  eventCode:        string;
  format:           string;
  status:           string;
  startAt:          string | null;
  orgName:          string;
  orgSlug:          string;
  courseName:       string | null;
  courseCity:       string | null;
  courseState:      string | null;
  logoUrl:          string | null;
  freeAgentEnabled: boolean;
}

function normalizePublicEvent(e: PublicEventData): PublicEventData {
  return {
    ...e,
    // API serializes the status enum as PascalCase ("Registration"); every
    // consumer under /e/… branches on lowercase, so normalize once here.
    status: e.status.toLowerCase(),
    // An API from before registrationOpen existed omits it (web and API deploy
    // separately). Fall back to the one status that is always open, so sign-up
    // never vanishes from a Registration event during a deploy.
    registrationOpen: e.registrationOpen ?? e.status.toLowerCase() === 'registration',
    resolvedLogoUrl: resolveUploadUrl(e.resolvedLogoUrl),
    sponsors: e.sponsors.map(s => ({ ...s, logoUrl: resolveUploadUrl(s.logoUrl) })),
  };
}

/**
 * All currently-open events across orgs (for the golfer "find your event"
 * directory). Fetched by the server page; a 30 s revalidate serves every
 * visitor from one API read.
 */
export async function fetchActiveEvents(): Promise<ActiveEventSummary[]> {
  try {
    const res = await fetch(`${BASE}/api/v1/pub/events/active`, { next: { revalidate: 30 } });
    if (!res.ok) return [];
    const events: ActiveEventSummary[] = await res.json();
    return events.map(e => ({ ...e, logoUrl: resolveUploadUrl(e.logoUrl) }));
  } catch {
    return [];
  }
}

export async function fetchPublicEvent(eventCode: string): Promise<PublicEventData | null> {
  try {
    const res = await fetch(`${BASE}/api/v1/pub/events/${eventCode}`, {
      next: { revalidate: 60 },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`API ${res.status}`);
    return normalizePublicEvent(await res.json());
  } catch {
    return null;
  }
}

/**
 * Client-side, cache-bypassing refetch of the public event. Used by the live
 * scoreboard to pull a fresh sponsor list (and sponsorsVersion) after a
 * SponsorsChanged signal or a poll-fallback tick. Unlike fetchPublicEvent,
 * this never serves a cached response, so a mid-event sponsor edit lands
 * immediately.
 */
export async function fetchPublicEventFresh(eventCode: string): Promise<PublicEventData | null> {
  try {
    const res = await fetch(`${BASE}/api/v1/pub/events/${eventCode}`, {
      cache: 'no-store',
      headers: deviceHeaders(),
    });
    if (!res.ok) return null;
    return normalizePublicEvent(await res.json());
  } catch {
    return null;
  }
}

/** Status/theme/sponsor-version only — what the poll micro-endpoint returns. */
export interface PublicEventStatus {
  status:            string;
  resolvedThemeJson: string | null;
  sponsorsVersion:   number;
}

/**
 * The cheap poll read: a single-row projection the API exposes precisely for
 * loops like the scoreboard's fallback.
 *
 * The scoreboard used to check for new sponsors by refetching the whole landing
 * payload — event, org, course, team count, donation sum and every sponsor row —
 * just to compare one integer. This is one indexed row instead, so while the hub
 * is down each spectator costs a standings fetch plus a rounding error, rather
 * than three expensive reads every fifteen seconds.
 *
 * Returns null on any failure; callers treat that as "nothing changed".
 */
export async function fetchPublicEventStatus(eventCode: string): Promise<PublicEventStatus | null> {
  try {
    const res = await fetch(`${BASE}/api/v1/pub/events/${eventCode}/status`, {
      cache: 'no-store',
      headers: deviceHeaders(),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/** An auction lot open for bidding, as shown on the public scoreboard ticker. */
export interface PublicAuctionItem {
  id:                   string;
  title:                string;
  auctionType:          string;
  status:               string;
  currentHighBidCents:  number;
  /** Pledge total on a Fund-a-Need item; the public price on a competitive one. */
  totalRaisedCents:     number;
  goalCents:            number | null;
  closesAt:             string | null;
  /** Lot photos in organizer order; the first is what the ticker shows. */
  photoUrls:            string[];
  /**
   * A small WebP copy of each photo, index for index; null where a photo has
   * none (older uploads, pasted URLs). The ticker prefers it (U7f). Optional
   * so a response from an API that predates it still type-checks.
   */
  photoThumbnailUrls?:  (string | null)[];
}

/**
 * Open auction lots for the ticker. Keyed by event ID rather than code because
 * that is what the auction endpoints take.
 *
 * Returns [] rather than throwing on any failure: the ticker is decorative, and
 * an event with the auction feature switched off answers 404 here. A scoreboard
 * must never fail to render because a marketing strip couldn't load.
 *
 * CACHING IS SPLIT BY CALLER, deliberately:
 *   • server (scores page render) — revalidate, matching the leaderboard. This
 *     was `no-store`, which meant one uncached API call per page view from the
 *     web server's single IP, and forced the whole route to render dynamically.
 *     The ticker is decorative; it does not need per-request freshness.
 *   • client (ScoresPoller) — `no-store`, because those refetches are triggered
 *     by a BidPlaced/AuctionExtended signal that has already told us the data
 *     moved. Serving a cached body there would defeat the signal.
 */
export async function fetchPublicAuctionItems(
  eventId: string,
  opts: { fresh?: boolean } = {},
): Promise<PublicAuctionItem[]> {
  try {
    const res = await fetch(`${BASE}/api/v1/events/${eventId}/auction/items/public`, {
      ...(opts.fresh
        ? { cache: 'no-store' as const, headers: deviceHeaders() }
        : { next: { revalidate: 30 } }),
    });
    if (!res.ok) return [];
    const items: PublicAuctionItem[] = await res.json();
    // Photos land here as API-relative /uploads/… paths under local storage;
    // absolutize them at the boundary like every other upload URL.
    return items.map(i => ({
      ...i,
      photoUrls: (i.photoUrls ?? []).map(u => resolveUploadUrl(u)),
      photoThumbnailUrls: (i.photoThumbnailUrls ?? []).map(u => (u ? resolveUploadUrl(u) : null)),
    }));
  } catch {
    return [];
  }
}

/**
 * Hole challenges for the event page sidebar. Same 60 s revalidate as the
 * event itself; an error or a 404 just means no challenges card ([]).
 */
export async function fetchPublicChallenges(eventCode: string): Promise<PublicChallenge[]> {
  try {
    const res = await fetch(`${BASE}/api/v1/pub/events/${eventCode}/challenges`, {
      next: { revalidate: 60 },
    });
    if (!res.ok) return [];
    const data: { challenges?: PublicChallenge[] } = await res.json();
    return data.challenges ?? [];
  } catch {
    return [];
  }
}

export type { PublicAwards, PublicAwardWinner, PublicChallengeWinner } from '@gfp/shared-types';

/**
 * Award and challenge winners — announced once the event is Completed, so
 * callers only ask then. An error or a 404 is "nothing to show" (null).
 */
export async function fetchPublicAwards(
  eventCode: string,
  opts: { fresh?: boolean } = {},
): Promise<PublicAwards | null> {
  try {
    // fresh: the scoreboard asks from the browser the moment it sees the event
    // complete, so a cached "not final yet" body would hide the winners.
    const res = await fetch(`${BASE}/api/v1/pub/events/${eventCode}/awards`,
      opts.fresh
        ? { cache: 'no-store', headers: deviceHeaders() }
        : { next: { revalidate: 60 } });
    if (!res.ok) return null;
    return normalizePublicAwards(await res.json());
  } catch {
    return null;
  }
}

export async function fetchPublicLeaderboard(eventCode: string): Promise<PublicLeaderboard | null> {
  try {
    const res = await fetch(`${BASE}/api/v1/pub/events/${eventCode}/leaderboard`, {
      next: { revalidate: 30 },
    });
    if (!res.ok) return null;
    const board: PublicLeaderboard = await res.json();
    return { ...board, status: board.status.toLowerCase(), resolvedLogoUrl: resolveUploadUrl(board.resolvedLogoUrl) };
  } catch {
    return null;
  }
}

// ── REGISTRATION ──────────────────────────────────────────────────────────────

// Players are built with toPlayerInput() (@gfp/shared-types) so the field
// names — handicapIndex especially — match the API in every app.
export interface RegisterTeamPayload {
  teamName: string;
  players:  PlayerInput[];
}

export interface JoinTeamPayload {
  inviteToken: string;
  player:      PlayerInput;
}

export interface RegisterFreeAgentPayload {
  player:       PlayerInput;
  skillLevel?:  SkillLevel;
  ageGroup?:    AgeGroup;
  pairingNote?: string;
}

/** The team a shared invite link points at, shown before the golfer joins. */
export interface InvitePreview {
  teamId:         string;
  teamName:       string;
  eventName:      string;
  /** First name + last initial only — the roster is not exposed before joining. */
  playerNames:    string[];
  spotsRemaining: number;
  isFull:         boolean;
}

/**
 * Looks up the team behind an invite token. Returns the API's message on
 * failure (expired, already full, not valid) so the page can show it.
 */
export async function fetchInvitePreview(
  eventId: string, token: string,
): Promise<{ ok: true; preview: InvitePreview } | { ok: false; message: string }> {
  try {
    const res = await fetch(
      `${BASE}/api/v1/events/${eventId}/invite?token=${encodeURIComponent(token)}`,
      { headers: deviceHeaders(), cache: 'no-store' },
    );
    let data: any = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    if (!res.ok) {
      return { ok: false, message: data?.detail ?? data?.error ?? data?.title ?? 'This invite link is not valid.' };
    }
    return { ok: true, preview: data as InvitePreview };
  } catch {
    return { ok: false, message: "Couldn't check your invite link. Check your connection and try again." };
  }
}

export interface RegistrationResult {
  ok:      boolean;
  message: string;
  /** Stripe PaymentIntent client_secret when the event charges an entry fee (null/absent for free events). */
  entryFeeClientSecret?: string | null;
  /** Total due for this registration in cents (per-golfer fee × golfers registered). */
  entryFeeCents?:        number | null;
  /** Invite link for the captain to share (team registration only). */
  inviteUrl?:            string | null;
  /** When the invite link stops working (ISO, the event's start). */
  inviteExpiresAt?:      string | null;
}

async function postJson(url: string, body: unknown): Promise<{ ok: boolean; status: number; data: any }> {
  const res = await fetch(url, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', ...deviceHeaders() },
    body:    JSON.stringify(body),
    cache:   'no-store',
  });
  let data: any = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  return { ok: res.ok, status: res.status, data };
}

/**
 * The message to show for a failed call. The API's own errors carry it in
 * `error` (ExceptionHandlingMiddleware); ASP.NET's model-binding 400s use
 * ProblemDetails `detail` / `title`. Reading only detail/title hid every
 * API reason behind the generic fallback.
 */
export function apiError(data: any, fallback: string): string {
  return data?.detail ?? data?.error ?? data?.title ?? fallback;
}

/** Pull the entry-fee payment fields off a RegistrationConfirmResponse. */
function paymentFields(data: any): Pick<RegistrationResult, 'entryFeeClientSecret' | 'entryFeeCents' | 'inviteUrl' | 'inviteExpiresAt'> {
  return {
    entryFeeClientSecret: data?.entryFeeClientSecret ?? null,
    entryFeeCents:        data?.entryFeeCents ?? null,
    inviteUrl:            data?.inviteUrl ?? null,
    inviteExpiresAt:      data?.inviteExpiresAt ?? null,
  };
}

export async function registerTeam(eventId: string, payload: RegisterTeamPayload): Promise<RegistrationResult> {
  const { ok, data } = await postJson(`${BASE}/api/v1/events/${eventId}/register/team`, payload);
  if (!ok) return { ok: false, message: apiError(data, 'Registration failed.') };
  return { ok: true, message: 'Team registered! Check your email for next steps.', ...paymentFields(data) };
}

export async function joinTeam(eventId: string, payload: JoinTeamPayload): Promise<RegistrationResult> {
  const { ok, data } = await postJson(`${BASE}/api/v1/events/${eventId}/register/join`, payload);
  if (!ok) return { ok: false, message: apiError(data, 'Could not join team.') };
  return { ok: true, message: "You've been added to the team!", ...paymentFields(data) };
}

export async function registerFreeAgent(eventId: string, payload: RegisterFreeAgentPayload): Promise<RegistrationResult> {
  const { ok, data } = await postJson(`${BASE}/api/v1/events/${eventId}/register/free-agent`, payload);
  if (!ok) return { ok: false, message: apiError(data, 'Registration failed.') };
  return { ok: true, message: "You're on the free agent list — the organizer will be in touch!", ...paymentFields(data) };
}

// ── ENTRY FEE PAYMENT ─────────────────────────────────────────────────────────

/**
 * Immediate paid-marking after an in-browser Stripe confirmation. Best-effort:
 * the Stripe webhook independently marks golfers paid, so a failure here only
 * delays the "paid" flag, it never loses the payment.
 */
export async function confirmEntryFee(paymentIntentId: string): Promise<boolean> {
  try {
    const { ok } = await postJson(`${BASE}/api/v1/payments/confirm-entry-fee`, { paymentIntentId });
    return ok;
  } catch {
    return false;
  }
}

// ── DONATION ──────────────────────────────────────────────────────────────────

export interface DonatePayload {
  donorName:   string;
  donorEmail:  string;
  amountCents: number;
}

export interface DonateResult {
  ok:      boolean;
  message: string;
}

export async function submitDonation(eventCode: string, payload: DonatePayload): Promise<DonateResult> {
  const { ok, data } = await postJson(`${BASE}/api/v1/pub/events/${eventCode}/donate`, payload);
  if (!ok) return { ok: false, message: apiError(data, 'Donation failed.') };
  return { ok: true, message: data?.message ?? 'Thank you for your donation!' };
}

export interface DonateIntentResult {
  ok:            boolean;
  message:       string;
  clientSecret?: string;
  amountCents?:  number;
}

/**
 * Starts an online card donation. The donation row is created PENDING and only
 * counts toward the fundraising total once Stripe confirms the payment.
 */
export async function createDonationIntent(
  eventCode: string,
  payload:   DonatePayload,
): Promise<DonateIntentResult> {
  const { ok, data } = await postJson(`${BASE}/api/v1/pub/events/${eventCode}/donate/intent`, payload);
  if (!ok) return { ok: false, message: apiError(data, 'Could not start the donation.') };
  return { ok: true, message: '', clientSecret: data.clientSecret, amountCents: data.amountCents };
}

/**
 * Best-effort: records the donation as collected immediately so the thermometer
 * moves without waiting for the Stripe webhook. The webhook is the backstop, so
 * a failure here only delays the total, it never loses the donation.
 */
export async function confirmDonation(paymentIntentId: string): Promise<boolean> {
  try {
    const { ok } = await postJson(`${BASE}/api/v1/payments/confirm-donation`, { paymentIntentId });
    return ok;
  } catch {
    return false;
  }
}
