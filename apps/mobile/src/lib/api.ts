import {
  ApiError, normalizePublicAwards, type AgeGroup, type PlayerInput, type PublicAwards, type SkillLevel,
} from '@gfp/shared-types';
import { useAuthStore } from './authStore';
import { getCardId, getDeviceId } from './store';

const BASE = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:5000';

export function resolveUrl(url: string): string {
  return url.startsWith('/') ? `${BASE}${url}` : url;
}

// ── Device-tagged fetch ────────────────────────────────────────────────────
// Every API call carries X-GFP-Device (the stable install id) so the server's
// rate limiter can give each device its own bucket — without it, all devices
// at a venue share the ONE WiFi NAT IP and a busy tournament throttles itself.
// The id is cached after the first SQLite read; on storage failure we proceed
// without the header (the request still rides the per-IP bucket).
let cachedDeviceId: string | null = null;
async function deviceHeader(): Promise<Record<string, string>> {
  try {
    cachedDeviceId ??= await getDeviceId();
    return { 'X-GFP-Device': cachedDeviceId };
  } catch {
    return {};
  }
}

/**
 * A failed response as an ApiError: keeps the server's message (so existing
 * copy and describeBidError keep working) plus its status and code, so failure
 * popups can describe it plainly and show the code in dev builds.
 */
async function apiFailure(res: Response, fallback: string): Promise<ApiError> {
  const err = await res.json().catch(() => ({})) as { error?: string; detail?: string; code?: string };
  return new ApiError(res.status, err.code ?? 'UNKNOWN_ERROR', err.detail ?? err.error ?? `${fallback} (${res.status})`);
}

// Deadlines (EA5). Native fetch has none on Android, so on a weak signal a
// request could hang for good, and a hung score upload blocked every later
// background sync. Writes get longer: giving up on one that the server did
// receive is worse than waiting.
export const READ_TIMEOUT_MS  = 20_000;
export const WRITE_TIMEOUT_MS = 45_000;

async function gfpFetch(url: string, init?: RequestInit): Promise<Response> {
  const device = await deviceHeader();
  const isRead = !init?.method || init.method === 'GET';
  const signal = init?.signal
    ?? AbortSignal.timeout(isRead ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS);
  try {
    return await fetch(url, {
      ...init,
      signal,
      headers: { ...device, ...(init?.headers as Record<string, string> | undefined) },
    });
  } catch (e) {
    // Worded like React Native's own offline error, so describeFailure gives
    // the golfer the "check your connection" copy instead of "aborted".
    if (signal.aborted) throw new TypeError('Network request failed (timed out)', { cause: e });
    throw e;
  }
}

// Reads the in-memory access token and returns an Authorization header when
// one is present. Safe to call from non-React contexts (Zustand .getState()).
function authHeader(): Record<string, string> {
  const token = useAuthStore.getState().accessToken;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * `isCheckedIn` mirrors the second input to the server's bid rule
 * (AuctionBidRules.NeedsPaymentMethod): a checked-in golfer may bid without a
 * saved card. Check-in happens after join, so this is refreshed by the status
 * poll in session.tsx rather than being fixed at join time.
 */
export interface PlayerCacheDto  { id: string; firstName: string; lastName: string; email: string; /** Only on your own record; null for teammates. */ phone?: string | null; hasPaymentMethod: boolean; isCheckedIn: boolean; /** What your check-in QR holds. Only on your own record; missing from sessions saved before it existed. */ checkInCode?: string | null; }
export interface HoleCacheDto    { holeNumber: number; par: number; handicapIndex: number; yardageWhite: number | null; yardageBlue: number | null; yardageRed: number | null; sponsorName: string | null; sponsorLogoUrl: string | null; }
export interface CourseCacheDto  { id: string; name: string; city: string; state: string; holes: HoleCacheDto[]; }
export interface SponsorCacheDto { id: string; name: string; logoUrl: string; websiteUrl: string | null; tagline: string | null; tier: string; holeNumbers: number[]; }
export interface OrgCacheDto     { id: string; name: string; slug: string; logoUrl: string | null; themeJson: string | null; }

export interface TeamCacheDto {
  id: string; name: string;
  startingHole: number | null;
  teeTime: string | null;
  players: PlayerCacheDto[];
}

export interface EventCacheDto {
  id: string; name: string; eventCode: string;
  format: string; startType: string; holes: number;
  /** The format's options (U8). Absent in a session cached by an older build: read as the defaults. */
  maxHoleScore?: string; bestBallRule?: string;
  status: string; startAt: string | null;
  logoUrl: string | null; themeJson: string | null;
  missionStatement: string | null; is501c3: boolean;
  offlineMode: boolean;
}

export interface JoinEventResponse {
  event:     EventCacheDto;
  /** Null when awaitingAssignment is true (free agent not yet assigned to a team). */
  team?:     TeamCacheDto;
  player:    PlayerCacheDto;
  org:       OrgCacheDto;
  course:    CourseCacheDto | null;
  sponsors:  SponsorCacheDto[];
  leagueId?: string;
  seasonId?: string;
  memberId?: string;
  /**
   * True when the golfer registered as a free agent and the organizer has not yet
   * assigned them to a team. `team` will be undefined in this case.
   * The join screen shows a "Check Again" button that re-polls until assigned.
   */
  awaitingAssignment?: boolean;
  /**
   * True for a non-golfer guest (spouse, sponsor, banquet attendee) registered
   * only to bid. `team` is undefined and always will be — unlike
   * awaitingAssignment there is nothing to wait for, so they go straight in
   * with scoring hidden.
   */
  isGuest?: boolean;
  /**
   * Opaque per-player session token minted by the server at join. Stored in the
   * session and sent back to authorize this player's own actions (profile edit,
   * score sync, auction bids, card setup) — golfers have no password.
   */
  sessionToken: string;
  /**
   * True when the server wants email-ownership proof before joining (A3): a
   * one-time code was just emailed to the registered address and every other
   * field is empty. Check this FIRST, then re-call joinEvent with the code.
   * Devices that already verified once are remembered and skip this.
   */
  verificationRequired?: boolean;
  /**
   * Set when no new code was emailed because one just went out: seconds until
   * another can be asked for. The last code still works.
   */
  verificationResendSeconds?: number | null;
}

export interface SyncConflictDto {
  holeNumber:      number;
  existingScore:   number;
  submittedScore:  number;
}

export interface BatchSyncResponse {
  accepted: number;
  conflicts: number;
  conflictDetails: SyncConflictDto[];
}

export interface PlayerShotBreakdown {
  drive:    number;
  approach: number;
  putt:     number;
}

/**
 * One golfer's shots on a hole: the drive / approach / putt split the phone
 * records, or a plain number when the organizer typed the golfer's total on
 * the admin scorecard (no split exists). Same shape the server stores and
 * returns — see FormatScoring.ParseShotDetail.
 */
export type PlayerShotEntry = PlayerShotBreakdown | number;

export interface PendingScore {
  holeNumber:        number;
  grossScore:        number;
  putts:             number | null;
  playerShots?:      Record<string, PlayerShotEntry>; // playerId → { drive, approach, putt } | admin total
  clientTimestampMs: number;
  /** True when the golfer's value for this hole is awaiting admin approval (server-flagged conflict). */
  conflict?:         boolean;
}

export interface ActiveEventSummary {
  id:               string;
  name:             string;
  eventCode:        string;
  format:           string;
  status:           string;
  startAt:          string | null;
  orgName:          string;
  courseName:       string | null;
  courseCity:       string | null;
  courseState:      string | null;
  logoUrl:          string | null;
  freeAgentEnabled: boolean;
}

export async function fetchActiveEvents(): Promise<ActiveEventSummary[]> {
  try {
    const res = await gfpFetch(`${BASE}/api/v1/pub/events/active`);
    if (!res.ok) return [];
    return res.json();
  } catch {
    return [];
  }
}

export async function joinEvent(
  eventCode: string,
  email: string,
  deviceId: string,
  // One-time email verification code (A3). Omitted on the first call — the
  // server emails a code and responds verificationRequired; the retry carries
  // the code the golfer typed (or the dev-only test bypass code).
  verificationCode?: string,
): Promise<JoinEventResponse> {
  const res = await gfpFetch(`${BASE}/api/v1/events/${eventCode}/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, deviceId, verificationCode }),
  });
  if (!res.ok) {
    throw await apiFailure(res, 'Join failed');
  }
  return res.json();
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
  eventId:   string;
  eventName: string;
  format:    string;
  status:    string;
  standings: PublicLeaderboardEntry[];
  /** Stroke Play only; null for team formats. */
  individuals?: PublicIndividualEntry[] | null;
}

export async function fetchLeaderboard(eventCode: string): Promise<PublicLeaderboard> {
  const res = await gfpFetch(`${BASE}/api/v1/pub/events/${eventCode}/leaderboard`);
  if (!res.ok) {
    throw await apiFailure(res, 'Leaderboard fetch failed');
  }
  return res.json();
}

// ── TEAM SCORECARD PULL (server → device) ────────────────────────────────────
// Lets admin corrections and resolved conflicts flow back to the golfer's
// local scorecard. See store.mergeServerScores for the reconciliation rules.

export interface TeamHoleScore {
  holeNumber:    number;
  grossScore:    number;
  putts:         number | null;
  isConflicted:  boolean;
  proposedScore: number | null;
  /** Per-golfer shots as the server stores them; null/absent = no breakdown. */
  playerShots?:  Record<string, PlayerShotEntry> | null;
}

export interface TeamScorecard {
  teamId: string;
  holes:  TeamHoleScore[];
}

/** Returns the authoritative server scores for a team, or null on failure. */
export async function fetchTeamScores(
  eventCode: string,
  teamId:    string,
): Promise<TeamScorecard | null> {
  try {
    const res = await gfpFetch(`${BASE}/api/v1/pub/events/${eventCode}/teams/${teamId}/scorecard`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export interface EventStatusResult {
  status:    string;
  /** Resolved branding (event value, else org value). Null when unset. */
  themeJson: string | null;
  /** Monotonic sponsor-set version — bumps when sponsors change. */
  sponsorsVersion: number;
  /** The format's options (U8). Undefined from an API that predates them. */
  maxHoleScore?: string;
  bestBallRule?: string;
  /**
   * The caller's own player state — present only when session auth was passed
   * and accepted. Null for anonymous callers and stale/invalid tokens.
   */
  player: { isCheckedIn: boolean; hasPaymentMethod: boolean } | null;
}

/**
 * The server has no event with this code: it was removed (an e2e run drops its
 * database) or the device points at a different server. Distinct from a network
 * or server error so the session can drop a saved event that no longer exists
 * without doing so just because the golfer is offline.
 */
export class EventNotFoundError extends Error {
  constructor(eventCode: string) {
    super(`No event found with code '${eventCode}'.`);
    this.name = 'EventNotFoundError';
  }
}

/**
 * Polls event status. Passing session auth also returns the caller's own
 * check-in / payment-method state, which is how a device notices it was checked
 * in — that happens after join, so the cached session would otherwise stay
 * stale until a rejoin. Piggybacking here keeps it at zero extra requests.
 */
export async function fetchEventStatus(
  eventCode: string,
  auth?: { playerId: string; sessionToken: string },
): Promise<EventStatusResult> {
  // Dedicated polling micro-endpoint — a single-row projection server-side.
  // (The full /pub/events/{code} landing payload loads sponsors/teams/
  // donations and 404s Draft/Cancelled; this one reports every status, so
  // test-mode theme refresh and Completed/Cancelled detection work too.)
  const res = await gfpFetch(`${BASE}/api/v1/pub/events/${eventCode}/status`, {
    headers: auth
      ? { 'X-GFP-Player-Id': auth.playerId, 'X-GFP-Session-Token': auth.sessionToken }
      : undefined,
  });
  // The status endpoint 404s only for an unknown event code; a bad session
  // token just omits `player`, so a 404 here really means the event is gone.
  if (res.status === 404) throw new EventNotFoundError(eventCode);
  if (!res.ok) throw new Error(`Status check failed (${res.status})`);
  const data = await res.json();
  return {
    status:    data.status as string,
    themeJson: (data.resolvedThemeJson ?? null) as string | null,
    sponsorsVersion: (data.sponsorsVersion ?? 0) as number,
    // The format's options (U8); absent from an older API, which never had any.
    maxHoleScore: typeof data.maxHoleScore === 'string' ? data.maxHoleScore : undefined,
    bestBallRule: typeof data.bestBallRule === 'string' ? data.bestBallRule : undefined,
    player: data.player
      ? {
          isCheckedIn:      !!data.player.isCheckedIn,
          hasPaymentMethod: !!data.player.hasPaymentMethod,
        }
      : null,
  };
}

/**
 * Fetches the event's current sponsor list (same shape cached at /join).
 * Called by the scorer after the SponsorsVersion changes so a sponsor added
 * mid-event appears without a rejoin. Returns null on failure so the caller
 * can keep the existing cached list.
 *
 * The optional session auth exists for Draft (test-mode) events: the endpoint
 * 404s anonymously (Draft isn't public), but serves a caller who proves they
 * already joined via the per-player session token — so a test-mode preview
 * still picks up live sponsor edits (problemList S4).
 */
export async function fetchPublicSponsors(
  eventCode: string,
  auth?: { playerId: string; sessionToken: string },
): Promise<SponsorCacheDto[] | null> {
  try {
    const res = await gfpFetch(`${BASE}/api/v1/pub/events/${eventCode}/sponsors`, {
      headers: auth
        ? { 'X-GFP-Player-Id': auth.playerId, 'X-GFP-Session-Token': auth.sessionToken }
        : undefined,
    });
    if (!res.ok) return null;
    const data = await res.json();
    return (data.sponsors ?? []) as SponsorCacheDto[];
  } catch {
    return null;
  }
}

// Returns true if the API server is reachable within 5 s.
// AbortSignal.timeout (standard via expo/fetch, SDK 56) bounds the request AND
// cancels it when the deadline passes — the old Promise.race left the fetch
// running in the background after the timeout won.
export async function checkConnectivity(): Promise<boolean> {
  try {
    await gfpFetch(`${BASE}/api/v1/pub/events/PING`, { signal: AbortSignal.timeout(5000) });
    return true;
  } catch {
    return false;
  }
}

// The /join session token proves this is the golfer's own device: player ids
// are public, so without it anyone could redirect or silence their outbid
// alerts (problemList D5).
export async function registerPushToken(
  playerId: string,
  token: string | null,
  sessionToken: string,
): Promise<void> {
  const res = await gfpFetch(`${BASE}/api/v1/players/${playerId}/push-token`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ token, sessionToken }),
  });
  if (!res.ok) {
    throw await apiFailure(res, 'Push token registration failed');
  }
}

// ── HOLE CHALLENGES (public, no auth) ────────────────────────────────────────

export interface ChallengeCacheDto {
  id:               string;
  holeNumber:       number | null;
  challengeType:    string;
  description:      string;
  prizeDescription: string | null;
  sponsorName:      string | null;
  sponsorLogoUrl:   string | null;
}

/**
 * The event's hole challenges, or null when they couldn't be read (offline, a
 * non-2xx). Null rather than [] so a refetch after a SponsorsVersion change can
 * keep the list on screen instead of wiping it on a dropped request; [] means
 * the organizer really has no challenges.
 *
 * `auth` is what lets a Draft (test-mode) event answer: the server hides Draft
 * events from anonymous callers but serves a golfer who joined it, the same
 * gate as fetchPublicSponsors.
 */
export async function fetchPublicChallenges(
  eventCode: string,
  auth?: { playerId: string; sessionToken: string },
): Promise<ChallengeCacheDto[] | null> {
  try {
    const res = await gfpFetch(`${BASE}/api/v1/pub/events/${eventCode}/challenges`, {
      headers: auth
        ? { 'X-GFP-Player-Id': auth.playerId, 'X-GFP-Session-Token': auth.sessionToken }
        : undefined,
    });
    if (!res.ok) return null;
    const data = await res.json();
    return (data.challenges ?? []) as ChallengeCacheDto[];
  } catch {
    return null;
  }
}

/**
 * Award and hole-challenge winners (AW1). The API announces them only once
 * the event is Completed; before that, or on any error, this is "nothing to
 * show" (null) — the round summary just leaves the section out.
 */
export async function fetchPublicAwards(eventCode: string): Promise<PublicAwards | null> {
  try {
    const res = await gfpFetch(`${BASE}/api/v1/pub/events/${eventCode}/awards`);
    if (!res.ok) return null;
    return normalizePublicAwards(await res.json());
  } catch {
    return null;
  }
}

// ── PHASE 4: AUCTION ──────────────────────────────────────────────────────────

export interface AuctionItemDto {
  id: string;
  eventId: string;
  title: string;
  description: string;
  photoUrls: string[];
  auctionType: string;
  status: string;
  startingBidCents: number;
  bidIncrementCents: number;
  buyNowPriceCents: number | null;
  currentHighBidCents: number;
  closesAt: string | null;
  maxExtensionMin: number;
  donationDenominations: number[] | null;
  minimumBidCents: number | null;
  fairMarketValueCents: number;
  goalCents: number | null;
  totalRaisedCents: number;
  /**
   * This golfer's standing on the lot — present only when the list was fetched
   * with their session (fetchAuctionItems' auth) and they have bid on it (U7i).
   * amountCents is their standing amount: their top bid (a PRIVATE ceiling on a
   * Silent lot), or on Fund-a-Need the total they have pledged, since pledges
   * stack. status is Winning / Outbid / Pledged, decided server-side with the
   * price it came with.
   */
  mine?: { amountCents: number; status: string } | null;
}

export interface BidResponse {
  id: string;
  auctionItemId: string;
  playerId: string;
  /** What was submitted. On a Silent item that's the bidder's own private max. */
  amountCents: number;
  placedAt: string;
  isWinning: boolean;
  /** The item's public price after the bid — under proxy bidding this is usually
   *  lower than amountCents, and a bid can be accepted while isWinning is false. */
  currentHighBidCents: number;
  newClosesAt: string | null;
}

export interface AuctionSessionDto {
  id: string;
  eventId: string;
  isActive: boolean;
  currentItemId: string | null;
  currentCalledAmountCents: number;
  startedAt: string;
  endedAt: string | null;
}

export interface PlayerBidHistoryItem {
  auctionItemId: string;
  itemTitle: string;
  auctionType: string;
  /** On a Silent (proxy) item this is the golfer's own maximum, not the price. */
  amountCents: number;
  status: string;
  placedAt: string;
}

/**
 * The open lots. With `auth` each lot the golfer has bid on carries `mine`, so
 * the cards need no bid-history request alongside every refresh (U7i). A bad
 * token is not an error — the server just returns the anonymous list.
 */
export async function fetchAuctionItems(
  eventId: string,
  auth?: { playerId: string; sessionToken: string },
): Promise<AuctionItemDto[]> {
  const res = await gfpFetch(`${BASE}/api/v1/events/${eventId}/auction/items/public`, {
    headers: auth
      ? { 'X-GFP-Player-Id': auth.playerId, 'X-GFP-Session-Token': auth.sessionToken }
      : undefined,
  });
  if (!res.ok) {
    throw await apiFailure(res, 'Auction items fetch failed');
  }
  return res.json();
}

export async function placeBid(
  itemId: string,
  playerId: string,
  amountCents: number,
  sessionToken: string,
  /** Sent so a resend returns the original bid instead of a second one (bidQueue.ts). */
  clientRequestId?: string,
): Promise<BidResponse> {
  const res = await gfpFetch(`${BASE}/api/v1/auction/items/${itemId}/bid`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playerId, amountCents, sessionToken, clientRequestId }),
  });
  if (!res.ok) {
    throw await apiFailure(res, 'Bid failed');
  }
  return res.json();
}

/**
 * Buys the item outright at its posted price (U6). `priceCents` must be the
 * price the golfer was shown: the API refuses the purchase if the organizer
 * has changed it since, or if bidding has already withdrawn the offer.
 */
export async function buyNow(
  itemId: string,
  playerId: string,
  priceCents: number,
  sessionToken: string,
  clientRequestId?: string,
): Promise<BidResponse> {
  const res = await gfpFetch(`${BASE}/api/v1/auction/items/${itemId}/buy-now`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playerId, amountCents: priceCents, sessionToken, clientRequestId }),
  });
  if (!res.ok) {
    throw await apiFailure(res, 'Buy it now failed');
  }
  return res.json();
}

export async function pledge(
  itemId: string,
  playerId: string,
  amountCents: number,
  sessionToken: string,
  /** Sent so a resend returns the original pledge instead of a second one (bidQueue.ts). */
  clientRequestId?: string,
): Promise<BidResponse> {
  const res = await gfpFetch(`${BASE}/api/v1/auction/items/${itemId}/pledge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playerId, amountCents, sessionToken, clientRequestId }),
  });
  if (!res.ok) {
    throw await apiFailure(res, 'Pledge failed');
  }
  return res.json();
}

export async function createSetupIntent(
  playerId: string,
  sessionToken: string,
): Promise<{ clientSecret: string }> {
  const res = await gfpFetch(`${BASE}/api/v1/payments/setup-intent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playerId, sessionToken }),
  });
  if (!res.ok) {
    throw await apiFailure(res, 'Setup intent failed');
  }
  return res.json();
}

export async function confirmSetup(
  playerId: string,
  setupIntentId: string,
  sessionToken: string,
): Promise<{ hasPaymentMethod: boolean }> {
  const res = await gfpFetch(`${BASE}/api/v1/payments/confirm-setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playerId, setupIntentId, sessionToken }),
  });
  if (!res.ok) {
    throw await apiFailure(res, 'Confirm setup failed');
  }
  return res.json();
}

/**
 * Tells the API a Stripe entry-fee payment just succeeded so the golfers show
 * as paid immediately (the Stripe webhook is the backstop). The server
 * re-verifies the intent with Stripe, so no session token is needed.
 */
export async function confirmEntryFee(
  paymentIntentId: string,
): Promise<{ recorded: boolean }> {
  const res = await gfpFetch(`${BASE}/api/v1/payments/confirm-entry-fee`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paymentIntentId }),
  });
  if (!res.ok) {
    throw await apiFailure(res, 'Confirm entry fee failed');
  }
  return res.json();
}

export async function updateMyProfile(
  playerId: string,
  // Identity proof — the session token minted at join, verified server-side so
  // only the real player can edit their own profile (see UpdateSelfRequest).
  sessionToken: string,
  patch: { firstName?: string; lastName?: string; phone?: string },
): Promise<PlayerCacheDto> {
  const res = await gfpFetch(`${BASE}/api/v1/players/${playerId}/self`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionToken, ...patch }),
  });
  if (!res.ok) {
    throw await apiFailure(res, 'Profile update failed');
  }
  return res.json();
}

/** The Team tab's "Invite a teammate" (TeammateInviteResponse server-side). */
export interface TeammateInvite {
  canInvite: boolean;
  /** Why not, worded for the golfer; null when canInvite. */
  reason:    string | null;
  spotsLeft: number;
  teamName:  string;
  eventName: string;
  /** Only from issueTeammateInvite. */
  inviteUrl?: string | null;
  expiresAt?: string | null;
}

/**
 * Whether this golfer can invite someone right now: registration still open
 * and the team not full. Any teammate may. Read-only — nothing is created.
 */
export async function fetchTeammateInvite(
  playerId: string, sessionToken: string,
): Promise<TeammateInvite> {
  const res = await gfpFetch(`${BASE}/api/v1/players/${playerId}/team-invite`, {
    headers: { 'X-GFP-Session-Token': sessionToken },
  });
  if (!res.ok) throw await apiFailure(res, 'Invite check failed');
  return res.json();
}

/**
 * The team's join link to share, created on the server if the team has none
 * yet. A link that already works comes back unchanged, so ones sent earlier
 * keep working. Fails with the reason when inviting isn't possible any more.
 */
export async function issueTeammateInvite(
  playerId: string, sessionToken: string,
): Promise<TeammateInvite & { inviteUrl: string }> {
  const res = await gfpFetch(`${BASE}/api/v1/players/${playerId}/team-invite`, {
    method:  'POST',
    headers: { 'X-GFP-Session-Token': sessionToken },
  });
  if (!res.ok) throw await apiFailure(res, "Couldn't get an invite link");
  return res.json();
}

// The history carries this golfer's private Silent maxima, so the server wants the
// same session token a bid does — a player id on its own no longer reads it.
export async function fetchPlayerBidHistory(
  playerId: string, sessionToken: string,
): Promise<PlayerBidHistoryItem[]> {
  const res = await gfpFetch(
    `${BASE}/api/v1/players/${playerId}/bids`
    + `?sessionToken=${encodeURIComponent(sessionToken)}`);
  if (!res.ok) {
    throw await apiFailure(res, 'Bid history fetch failed');
  }
  return res.json();
}

// ── AUCTION CHECKOUT ──────────────────────────────────────────────────────────
//
// Closing a lot no longer charges the winner: they settle at the checkout desk
// when they collect the item, or confirm their saved card here first so the desk
// visit is just a handover.

export interface CheckoutLineDto {
  winnerId:         string;
  auctionItemId:    string;
  itemTitle:        string;
  amountCents:      number;
  /** A Fund-a-Need pledge — paid like any line, but nothing to pick up. */
  isPledge:         boolean;
  chargeStatus:     'Pending' | 'Succeeded' | 'Failed' | 'Waived';
  settlementMethod: 'Card' | 'Cash' | 'Check' | null;
  /** Recorded at the desk when paid by check. */
  checkNumber:      string | null;
  checkedOutAt:     string | null;
  pickedUpAt:       string | null;
}

export interface CheckoutCartDto {
  playerId:         string;
  playerName:       string;
  playerEmail:      string;
  hasPaymentMethod: boolean;
  totalCents:       number;
  settledCents:     number;
  outstandingCents: number;
  lines:            CheckoutLineDto[];
}

export interface SettleResultDto {
  settled:      number;
  failed:       number;
  settledCents: number;
  cart:         CheckoutCartDto;
}

/** What this golfer won and still owes. Authorized by the /join session token. */
export async function fetchMyCheckout(
  playerId: string, sessionToken: string,
): Promise<CheckoutCartDto> {
  const res = await gfpFetch(
    `${BASE}/api/v1/players/${playerId}/auction/checkout`
    + `?sessionToken=${encodeURIComponent(sessionToken)}`);
  if (!res.ok) {
    throw await apiFailure(res, 'Checkout fetch failed');
  }
  return res.json();
}

/**
 * Confirms the saved card and pays for everything won. Card only — cash and
 * check are things staff physically receive at the desk.
 */
export async function confirmMyCheckout(
  playerId: string, sessionToken: string,
): Promise<SettleResultDto> {
  const res = await gfpFetch(
    `${BASE}/api/v1/players/${playerId}/auction/checkout/confirm`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionToken }),
    });
  if (!res.ok) {
    // NO_PAYMENT_METHOD is expected — the screen routes to card setup.
    throw await apiFailure(res, 'Checkout failed');
  }
  return res.json();
}

export async function fetchActiveAuctionSession(eventId: string): Promise<AuctionSessionDto | null> {
  const res = await gfpFetch(`${BASE}/api/v1/events/${eventId}/auction/sessions/active`);
  if (res.status === 204) return null;
  if (!res.ok) return null;
  return res.json();
}

/** Soft "I'm Bidding" paddle raise — increments the live bidder count. No auth required. */
export async function raiseHand(eventId: string): Promise<void> {
  await gfpFetch(`${BASE}/api/v1/events/${eventId}/auction/sessions/raise-hand`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
}

// ── PHASE 5: LEAGUE ───────────────────────────────────────────────────────────

export interface MemberSeasonSummary {
  memberId:      string;
  name:          string;
  handicapIndex: number;
  flightName:    string;
  rank:          number;
  totalPoints:   number;
  roundsPlayed:  number;
  handicapTrend: HandicapTrendRow[];
  roundHistory:  RoundResultRow[];
}

export interface HandicapTrendRow {
  id: string; roundId: string | null; roundDate: string | null;
  oldIndex: number; newIndex: number; differential: number;
  adminOverride: boolean; reason: string | null; createdAt: string;
}

export interface RoundResultRow {
  roundId:          string;
  roundDate:        string;
  grossTotal:       number;
  netTotal:         number;
  stablefordPoints: number;
  differential:     number;
}

export async function fetchMemberSeasonSummary(
  leagueId: string,
  seasonId: string,
  memberId: string,
): Promise<MemberSeasonSummary | null> {
  const res = await gfpFetch(
    `${BASE}/api/v1/leagues/${leagueId}/seasons/${seasonId}/members/${memberId}/summary`,
  );
  if (res.status === 404) return null;
  if (!res.ok) {
    throw await apiFailure(res, 'Summary fetch failed');
  }
  return res.json();
}

// ── REGISTRATION ─────────────────────────────────────────────────────────────

// The registration field set is defined once for all three apps.
export type { PlayerInput, SkillLevel, AgeGroup };

export interface RegistrationConfirmResponse {
  team: {
    id: string;
    name: string;
    captainPlayerId: string | null;
    maxPlayers: number;
    inviteToken: string | null;
    inviteExpiresAt: string | null;
  };
  player: {
    id: string;
    firstName: string;
    lastName: string;
    email: string;
    registrationType: string;
  };
  /** Absolute link the captain shares so teammates can join. Null once the team is full. */
  inviteUrl?: string | null;
  /** When inviteUrl stops working (ISO) — the event's start. */
  inviteExpiresAt?: string | null;
  /** Stripe PaymentIntent client_secret for in-app entry fee payment. Null when the event is free. */
  entryFeeClientSecret?: string | null;
  /** Total due for this registration in cents (per-golfer fee × golfers registered). */
  entryFeeCents?: number | null;
  /** The per-golfer fee in cents backing the total. */
  entryFeePerPlayerCents?: number | null;
}

export async function registerTeam(
  eventId: string,
  teamName: string,
  players: PlayerInput[],
): Promise<RegistrationConfirmResponse> {
  const res = await gfpFetch(`${BASE}/api/v1/events/${eventId}/register/team`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ teamName, players }),
  });
  if (!res.ok) {
    throw await apiFailure(res, 'Registration failed');
  }
  return res.json();
}

/** A captain's team, as shown to a golfer holding its invite (no emails pre-join). */
export interface TeamInvitePreview {
  teamId:         string;
  teamName:       string;
  eventName:      string;
  playerNames:    string[];
  spotsRemaining: number;
  isFull:         boolean;
}

/** Looks up the team behind an invite token. 404 when the token isn't for this event; 400 once expired. */
export async function fetchInvitePreview(eventId: string, token: string): Promise<TeamInvitePreview> {
  const res = await gfpFetch(
    `${BASE}/api/v1/events/${eventId}/invite?token=${encodeURIComponent(token)}`,
  );
  if (!res.ok) {
    throw await apiFailure(res, 'Invite lookup failed');
  }
  return res.json();
}

export interface JoinTeamPayload {
  inviteToken: string;
  player:      PlayerInput;
}

/** Joins the invite's team as one more golfer. */
export async function joinTeam(
  eventId: string,
  payload: JoinTeamPayload,
): Promise<RegistrationConfirmResponse> {
  const res = await gfpFetch(`${BASE}/api/v1/events/${eventId}/register/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw await apiFailure(res, 'Registration failed');
  }
  return res.json();
}

export interface RegisterFreeAgentPayload {
  player:      PlayerInput;
  skillLevel?: SkillLevel;
  ageGroup?:   AgeGroup;
  pairingNote?: string;
}

export async function registerFreeAgent(
  eventId: string,
  payload: RegisterFreeAgentPayload,
): Promise<RegistrationConfirmResponse> {
  const res = await gfpFetch(`${BASE}/api/v1/events/${eventId}/register/free-agent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw await apiFailure(res, 'Registration failed');
  }
  return res.json();
}

export async function batchSync(
  eventId: string,
  teamId: string,
  deviceId: string,
  scores: PendingScore[],
  sessionToken: string,
): Promise<BatchSyncResponse> {
  const cardId = await getCardId();
  const res = await gfpFetch(`${BASE}/api/v1/sync/scores`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeader() },
    body: JSON.stringify({
      eventId,
      teamId,
      sessionToken,
      deviceId,
      cardId,
      scores: scores.map(s => ({
        holeNumber:        s.holeNumber,
        grossScore:        s.grossScore,
        putts:             s.putts,
        // Sent as is: the split per golfer (an admin total stays a number).
        // The server sums it for the format and stores the split.
        playerShots:       s.playerShots ?? null,
        clientTimestampMs: s.clientTimestampMs,
      })),
    }),
  });
  if (!res.ok) {
    throw await apiFailure(res, 'Sync failed');
  }
  return res.json();
}
