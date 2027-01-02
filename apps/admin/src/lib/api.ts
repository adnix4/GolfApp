import { ApiError, createApiClient, formatDate, formatTime, type ChallengeTypeOption, type PlayerInput } from '@gfp/shared-types';
import type { GFPTheme } from '@gfp/theme';
import { storage } from './storage';
import { uploadWithProgress, type UploadOptions } from './upload';

const BASE = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:5000';

const client = createApiClient({ baseUrl: BASE, storage });

const request = client.request;
export const resolveUrl = client.resolveUrl;

// ── AUTH ──────────────────────────────────────────────────────────────────────

export const authApi = {
  login: (email: string, password: string) =>
    request<{ accessToken: string; refreshToken: string; orgId: string }>(
      '/api/v1/auth/login',
      { method: 'POST', body: { email, password }, public: true },
    ),

  register: (payload: {
    email: string; password: string; displayName: string;
    orgName: string; orgSlug: string; is501c3?: boolean;
  }) =>
    request<{ accessToken: string; refreshToken: string; orgId: string }>(
      '/api/v1/auth/register',
      { method: 'POST', body: payload, public: true },
    ),

  logout: (refreshToken: string) =>
    request<void>('/api/v1/auth/logout', { method: 'POST', body: { refreshToken } }),

  // ── Staff invites (problemList D20) ──
  /** What an invite link is for; 404 for any bad, used, revoked or expired link. */
  previewInvite: (token: string) =>
    request<InvitePreview>(`/api/v1/auth/invites/${encodeURIComponent(token)}`, { public: true }),

  /** Creates the account from the invite and signs in (same shape as login). */
  acceptInvite: (token: string, displayName: string, password: string) =>
    request<{ accessToken: string; refreshToken: string; orgId: string }>(
      '/api/v1/auth/invites/accept',
      { method: 'POST', body: { token, displayName, password }, public: true },
    ),

  // ── Password reset (problemList D21) ──
  /** Always succeeds, account or not, so it cannot reveal which emails exist. */
  forgotPassword: (email: string) =>
    request<{ message: string }>('/api/v1/auth/forgot-password', { method: 'POST', body: { email }, public: true }),

  resetPassword: (email: string, token: string, newPassword: string) =>
    request<void>('/api/v1/auth/reset-password', { method: 'POST', body: { email, token, newPassword }, public: true }),
};

export type StaffRole = 'EventStaff' | 'OrgAdmin';

export interface InvitePreview { orgName: string; email: string; role: StaffRole }

export interface OrgMember {
  userId: string; email: string; displayName: string; role: string; isYou: boolean;
}

export interface OrgInvite {
  id: string; email: string; role: StaffRole; createdAt: string; expiresAt: string;
}

export interface CreateInviteResult {
  invite: OrgInvite;
  /** Share this directly if the email doesn't arrive (or email isn't set up yet). */
  inviteUrl: string;
  emailSent: boolean;
}

// ── EVENTS ────────────────────────────────────────────────────────────────────

export const eventsApi = {
  list: () =>
    request<EventSummary[]>('/api/v1/events'),

  get: (id: string) =>
    request<EventDetail>(`/api/v1/events/${id}`),

  create: (payload: CreateEventPayload) =>
    request<EventDetail>('/api/v1/events', { method: 'POST', body: payload }),

  update: (id: string, payload: Partial<UpdateEventPayload>) =>
    request<EventDetail>(`/api/v1/events/${id}`, { method: 'PATCH', body: payload }),

  attachCourse: (id: string, payload: AttachCoursePayload) =>
    request<EventDetail>(`/api/v1/events/${id}/course`, { method: 'POST', body: payload }),
  // In-place edit of course name/address — holes (pars/handicaps) preserved,
  // unlike attachCourse which replaces the whole course.
  updateCourse: (id: string, payload: UpdateCoursePayload) =>
    request<EventDetail>(`/api/v1/events/${id}/course`, { method: 'PATCH', body: payload }),

  assignShotgun: (id: string, assignments: { teamId: string; startingHole: number }[]) =>
    request<void>(`/api/v1/events/${id}/shotgun-assignments`, {
      method: 'POST', body: { assignments },
    }),

  getLeaderboard: (id: string) =>
    request<LeaderboardEntry[]>(`/api/v1/events/${id}/leaderboard`),

  /** Per-golfer standings — Stroke Play only (U8); [] for other formats. */
  getIndividualLeaderboard: (id: string) =>
    request<IndividualLeaderboardEntry[]>(`/api/v1/events/${id}/leaderboard/individuals`),

  getFundraising: (id: string) =>
    request<FundraisingTotals>(`/api/v1/events/${id}/fundraising`),
};

// ── TEST DATA ─────────────────────────────────────────────────────────────────

export const testDataApi = {
  seed: (eventId: string) =>
    request<TestDataSummary>(`/api/v1/events/${eventId}/test-data/seed`, { method: 'POST' }),

  getSummary: (eventId: string) =>
    request<TestDataSummary>(`/api/v1/events/${eventId}/test-data/summary`),

  clearAll: (eventId: string) =>
    request<TestDataSummary>(`/api/v1/events/${eventId}/test-data`, { method: 'DELETE' }),

  clearRegistration: (eventId: string) =>
    request<TestDataSummary>(`/api/v1/events/${eventId}/test-data/registration`, { method: 'DELETE' }),

  setTestMode: (eventId: string, enabled: boolean) =>
    request<EventDetail>(`/api/v1/events/${eventId}/test-mode`, { method: 'PATCH', body: { enabled } }),
};

// ── EVENT BRANDING ────────────────────────────────────────────────────────────

export interface UpdateEventBrandingPayload {
  logoUrl?: string | null;
  themeJson?: string | null;
  missionStatement?: string | null;
  is501c3?: boolean;
}

/** Suggested branding derived from a website (not yet persisted — review + save). */
export interface BrandExtractionResult {
  theme: GFPTheme;
  logoUrl: string | null;
  sourceUrl: string;
}

export const eventBrandingApi = {
  update: (id: string, payload: UpdateEventBrandingPayload) =>
    request<EventDetail>(`/api/v1/events/${id}/branding`, { method: 'PATCH', body: payload }),

  /** Derive a palette + logo from a website URL. Server fetch is SSRF-guarded. */
  extractFromWebsite: (id: string, websiteUrl: string) =>
    request<BrandExtractionResult>(`/api/v1/events/${id}/branding/extract`, {
      method: 'POST', body: { websiteUrl },
    }),

  uploadLogo: (id: string, file: File, opts?: UploadOptions): Promise<{ url: string }> =>
    uploadWithProgress<{ url: string }>(`/api/v1/events/${id}/branding/logo`, file, opts),
};

// ── TEAMS ─────────────────────────────────────────────────────────────────────

export const teamsApi = {
  list: (eventId: string) =>
    request<Team[]>(`/api/v1/events/${eventId}/teams`),

  get: (eventId: string, teamId: string) =>
    request<Team>(`/api/v1/events/${eventId}/teams/${teamId}`),

  registerTeam: (eventId: string, payload: RegisterTeamPayload) =>
    request<{ team: Team; message: string }>(
      `/api/v1/events/${eventId}/register/team`,
      { method: 'POST', body: payload },
    ),

  checkIn: (eventId: string, teamId: string) =>
    request<Team>(`/api/v1/events/${eventId}/teams/${teamId}/check-in`, {
      method: 'POST', body: {},
    }),

  markFeePaid: (eventId: string, teamId: string) =>
    request<Team>(`/api/v1/events/${eventId}/teams/${teamId}/fee-paid`, {
      method: 'POST', body: {},
    }),

  update: (eventId: string, teamId: string, payload: { name?: string; maxPlayers?: number; entryFeePaid?: boolean }) =>
    request<Team>(`/api/v1/events/${eventId}/teams/${teamId}`, { method: 'PATCH', body: payload }),

  remove: (eventId: string, teamId: string) =>
    request<void>(`/api/v1/events/${eventId}/teams/${teamId}`, { method: 'DELETE' }),
};

// ── PLAYERS ───────────────────────────────────────────────────────────────────

export interface AddPlayerPayload {
  firstName:     string;
  lastName:      string;
  email?:        string;
  phone?:        string;
  handicapIndex?: number;
  teamId?:       string | null;
  /**
   * Register a non-golfer guest (spouse, sponsor, banquet attendee) so they can
   * bid in the auction. Forces a team-less player, so they stay off the
   * leaderboard and out of the check-in counts that gate Open Scoring.
   */
  isAttendee?:   boolean;
}

export interface UpdatePlayerPayload {
  firstName?:    string;
  lastName?:     string;
  email?:        string;
  phone?:        string;
  handicapIndex?: number;
  teamId?:       string;
  clearTeam?:    boolean;
}

export const playersApi = {
  /** Every player on the event, including team-less guests (registrationType 'Attendee'). */
  list: (eventId: string) =>
    request<Player[]>(`/api/v1/events/${eventId}/players`),

  listFreeAgents: (eventId: string) =>
    request<Player[]>(`/api/v1/events/${eventId}/free-agents`),

  /**
   * Records (or clears) ONE golfer's entry fee — the cash taken at the desk.
   * EventStaff-callable, unlike teamsApi.markFeePaid which marks a whole roster
   * and stays OrgAdmin.
   */
  markFeePaid: (eventId: string, playerId: string, paid = true) =>
    request<Player>(`/api/v1/events/${eventId}/players/${playerId}/fee-paid`, {
      method: 'POST', body: { paid },
    }),

  assignToTeam: (eventId: string, playerId: string, teamId: string) =>
    request<Team>(`/api/v1/events/${eventId}/free-agents/assign`, {
      method: 'POST', body: { playerId, teamId },
    }),

  add: (eventId: string, payload: AddPlayerPayload) =>
    request<Player>(`/api/v1/events/${eventId}/players`, { method: 'POST', body: payload }),

  update: (eventId: string, playerId: string, payload: UpdatePlayerPayload) =>
    request<Player>(`/api/v1/events/${eventId}/players/${playerId}`, { method: 'PATCH', body: payload }),

  remove: (eventId: string, playerId: string) =>
    request<void>(`/api/v1/events/${eventId}/players/${playerId}`, { method: 'DELETE' }),

  /**
   * Checks in one golfer. Idempotent server-side, and the only call that sets
   * a PLAYER's check-in status — the team check-in cascades to this same state.
   * Requires the event to be Active.
   */
  checkIn: (eventId: string, playerId: string) =>
    request<Player>(`/api/v1/events/${eventId}/players/${playerId}/check-in`, {
      method: 'POST', body: {},
    }),
};

// ── CHALLENGES ────────────────────────────────────────────────────────────────

export const challengesApi = {
  list: (eventId: string) =>
    request<HoleChallenge[]>(`/api/v1/events/${eventId}/challenges`),

  upsert: (eventId: string, holeNumber: number, payload: UpsertChallengePayload) =>
    request<HoleChallenge>(`/api/v1/events/${eventId}/challenges/${holeNumber}`, {
      method: 'PUT', body: payload,
    }),

  remove: (eventId: string, holeNumber: number) =>
    request<void>(`/api/v1/events/${eventId}/challenges/${holeNumber}`, {
      method: 'DELETE',
    }),

  /** Makes a team (and optionally one of its golfers) the challenge's winner, replacing any earlier one. */
  setWinner: (eventId: string, challengeId: string, payload: SetChallengeWinnerPayload) =>
    request<HoleChallenge>(`/api/v1/events/${eventId}/challenges/${challengeId}/winner`, {
      method: 'PUT', body: payload,
    }),

  clearWinner: (eventId: string, challengeId: string) =>
    request<HoleChallenge>(`/api/v1/events/${eventId}/challenges/${challengeId}/winner`, {
      method: 'DELETE',
    }),
};

// ── AWARDS ────────────────────────────────────────────────────────────────────

export const awardsApi = {
  /** Award settings plus live rankings for the awards the event's format offers. */
  get: (eventId: string) =>
    request<AwardsResponse>(`/api/v1/events/${eventId}/awards`),

  /** Replaces the award settings (OrgAdmin). Awards left out return to their defaults. */
  save: (eventId: string, awards: SaveAwardItem[]) =>
    request<AwardsResponse>(`/api/v1/events/${eventId}/awards`, {
      method: 'PUT', body: { awards },
    }),
};

// ── SCORES ────────────────────────────────────────────────────────────────────

export const scoresApi = {
  getAll: (eventId: string) =>
    request<Score[]>(`/api/v1/events/${eventId}/scores`),

  getScorecard: (eventId: string, teamId: string) =>
    request<Scorecard>(`/api/v1/events/${eventId}/teams/${teamId}/scorecard`),

  submit: (eventId: string, payload: SubmitScorePayload) =>
    request<Score>(`/api/v1/events/${eventId}/scores`, { method: 'POST', body: payload }),

  /** Marks a hole finished, or reopens it for editing ("Edit Score"). */
  setHoleComplete: (eventId: string, teamId: string, holeNumber: number, complete: boolean) =>
    request<ScorecardHole>(
      `/api/v1/events/${eventId}/teams/${teamId}/holes/${holeNumber}/complete`,
      { method: 'POST', body: { complete } },
    ),

  update: (eventId: string, scoreId: string, payload: { grossScore?: number; putts?: number }) =>
    request<Score>(`/api/v1/events/${eventId}/scores/${scoreId}`, {
      method: 'PATCH', body: payload,
    }),

  resolveConflict: (eventId: string, scoreId: string, acceptedScore: number, note?: string) =>
    request<Score>(`/api/v1/events/${eventId}/scores/${scoreId}/resolve`, {
      method: 'POST', body: { acceptedScore, resolutionNote: note },
    }),

  qrCollect: (eventId: string, payload: string) =>
    request<QrCollectResult>(`/api/v1/events/${eventId}/scores/qr-collect`, {
      method: 'POST', body: { payload },
    }),
};

/** Staff scanning a golfer's check-in code. Says who it is; playersApi.checkIn checks them in. */
export const qrApi = {
  checkInLookup: (eventId: string, token: string) =>
    request<{ player: Player; teamName: string | null }>(`/api/v1/events/${eventId}/qr/check-in-lookup`, {
      method: 'POST', body: { token },
    }),
};

// ── SPONSORS ──────────────────────────────────────────────────────────────────

export const sponsorsApi = {
  list: (eventId: string) =>
    request<Sponsor[]>(`/api/v1/events/${eventId}/sponsors`),

  create: (eventId: string, payload: CreateSponsorPayload) =>
    request<Sponsor>(`/api/v1/events/${eventId}/sponsors`, { method: 'POST', body: payload }),

  update: (eventId: string, sponsorId: string, payload: Partial<CreateSponsorPayload>) =>
    request<Sponsor>(`/api/v1/events/${eventId}/sponsors/${sponsorId}`, {
      method: 'PATCH', body: payload,
    }),

  delete: (eventId: string, sponsorId: string) =>
    request<void>(`/api/v1/events/${eventId}/sponsors/${sponsorId}`, { method: 'DELETE' }),

  uploadLogo: (eventId: string, sponsorId: string, file: File, opts?: UploadOptions): Promise<Sponsor> =>
    uploadWithProgress<Sponsor>(`/api/v1/events/${eventId}/sponsors/${sponsorId}/logo`, file, opts),
};

export const emailBuilderApi = {
  // The server formats eventDate/eventTime in UTC (no event time zone is
  // stored), so rebuild them in the organizer's zone, the one they entered.
  getData: async (eventId: string): Promise<EmailBuilderData> => {
    const d = await request<EmailBuilderData>(`/api/v1/events/${eventId}/email-builder/data`);
    if (!d.startAt) return d;
    return {
      ...d,
      eventDate: formatDate(d.startAt, { month: 'long' }),
      eventTime: `${formatTime(d.startAt)} · ${d.startTypeLabel}`,
    };
  },

  send: (eventId: string, payload: { toAddress: string; subject: string; html: string }) =>
    request<{ sent: boolean }>(`/api/v1/events/${eventId}/email-builder/send`, {
      method: 'POST', body: payload,
    }),

  export: async (eventId: string, html: string): Promise<Blob> => {
    const token   = storage.getAccessToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const BASE_URL = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:5000';
    const res = await fetch(`${BASE_URL}/api/v1/events/${eventId}/email-builder/export`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ html }),
    });
    if (!res.ok) throw new ApiError(res.status, 'EXPORT_FAILED', 'Email export failed.');
    return res.blob();
  },
};

/** One of the emails league golfers get, as this org has it worded. */
export interface LeagueEmail {
  triggerType: string; name: string; sentWhen: string;
  subject: string; message: string; isActive: boolean;
  defaultSubject: string; defaultMessage: string;
  tokens: { name: string; label: string; sample: string }[];
}

export const leagueEmailsApi = {
  /** canSend is false while the server has no email provider. */
  list: () => request<{ canSend: boolean; templates: LeagueEmail[] }>('/api/v1/email-templates'),

  save: (trigger: string, payload: { subject: string; message: string; isActive: boolean }) =>
    request<LeagueEmail>(`/api/v1/email-templates/${trigger}`, { method: 'PUT', body: payload }),

  /** The draft as it would arrive, with sample details filled in. Saves nothing. */
  preview: (trigger: string, payload: { subject: string; message: string }) =>
    request<{ subject: string; html: string }>(`/api/v1/email-templates/${trigger}/preview`, { method: 'POST', body: payload }),

  sendTest: (trigger: string, payload: { subject: string; message: string; toEmail: string }) =>
    request<{ success: boolean; message: string }>(`/api/v1/email-templates/${trigger}/test`, { method: 'POST', body: payload }),
};

export interface EmailBuilderData {
  eventName:        string;
  orgName:          string;
  orgLogoUrl:       string | null;
  eventDate:        string;
  /** "7:30 AM · Shotgun start" — empty when the event has no start time yet. */
  eventTime:        string;
  /** Raw start (ISO, UTC); eventDate/eventTime are re-derived from it locally. */
  startAt:          string | null;
  startTypeLabel:   string;
  eventLocation:    string;
  courseName:       string;
  courseAddress:    string;
  /** Google Maps link for the WHERE block's "Get Directions"; empty when no course. */
  directionsUrl:    string;
  /** Per-golfer entry fee from the event config; null when free/unset. */
  entryFeeCents:    number | null;
  registrationUrl:  string;
  /**
   * Device-aware join hand-off (…/join): deep-links phones into the GFP Scorer
   * app, forwards desktop to web registration. Target of the Register button
   * and the QR code.
   */
  joinUrl:          string;
  /** Self-hosted per-event QR PNG (encodes the join hand-off URL). */
  qrCodeUrl:        string;
  primaryColor:     string;
  missionStatement: string | null;
  is501c3:          boolean;
  sponsors:         Array<{ name: string; logoUrl: string | null; tier: string }>;
}

// ── LOCAL TYPES (mirror shared-types DTOs, explicit for this app) ─────────────

export interface EventSummary {
  id: string; name: string; eventCode: string;
  format: string; status: string; startAt: string | null; teamCount: number;
}

export interface TestDataSummary {
  teamsCount: number;
  playersCount: number;
  scoresCount: number;
  donationsCount: number;
  challengeResultsCount: number;
  bidsCount: number;
  auctionItemsCount: number;
  auctionWinnersCount: number;
  totalCount: number;
}

export interface EventDetail extends EventSummary {
  orgId: string; startType: string; holes: number;
  config: Record<string, unknown>;
  course: Course | null;
  counts: { teamsRegistered: number; playersRegistered: number; teamsCheckedIn: number; holesScored: number };
  logoUrl: string | null; themeJson: string | null;
  missionStatement: string | null; is501c3: boolean;
  isTestMode: boolean;
  testDataSummary: TestDataSummary;
}

export interface Course {
  id: string; name: string; address: string; city: string; state: string; zip: string;
  holes: CourseHole[];
}

export interface CourseHole {
  id: string; holeNumber: number; par: number; handicapIndex: number;
  yardageWhite: number | null; yardageBlue: number | null; yardageRed: number | null;
}

export interface Team {
  id: string; eventId: string; name: string;
  startingHole: number | null; teeTime: string | null;
  /** True when every golfer on the roster has paid (or the team was marked paid). */
  entryFeePaid: boolean;
  /** Golfers on the roster who have paid the per-golfer entry fee. */
  playersPaid: number;
  maxPlayers: number; checkInStatus: string;
  players: Player[];
}

export interface Player {
  id: string; teamId: string | null; eventId: string;
  firstName: string; lastName: string; email: string;
  phone?: string | null;
  handicapIndex: number | null; checkInStatus: string;
  /** 'FullTeam' | 'IndividualJoin' | 'FreeAgent' | 'FreeAgentAssigned' | 'WalkUp' | 'Attendee' */
  registrationType: string;
  skillLevel?: string | null;
  ageGroup?: string | null;
  pairingNote?: string | null;
  /** Cents this golfer has paid toward the per-golfer entry fee. 0 = unpaid. */
  entryFeePaidCents: number;
  entryFeePaidAt?: string | null;
  /**
   * True when this golfer has a card saved with Stripe. Checking in a golfer
   * without one lets them bid anyway, so the check-in UI warns first.
   */
  hasPaymentMethod: boolean;
}

export interface Score {
  id: string; eventId: string; teamId: string; teamName: string;
  holeNumber: number; grossScore: number; putts: number | null;
  submittedAt: string; source: string; isConflicted: boolean;
  proposedScore: number | null;
}

export interface ScorecardHole {
  holeNumber: number; par: number;
  grossScore: number | null; putts: number | null;
  playerShotsJson: string | null;
  hasConflict: boolean; proposedScore: number | null;
  /**
   * Set once the hole is marked finished — by the desk, or by a golfer's phone
   * (a synced hole is complete by definition). Null while a hole is still being
   * transcribed: it already holds a partial gross score at that point, so the
   * score alone does not mean "done".
   */
  completedAt: string | null;
}

export interface Scorecard {
  teamId: string; teamName: string;
  holes: ScorecardHole[];
  grossTotal: number; parTotal: number; toPar: number;
  /** Team Stableford points (per golfer, summed); 0 for other formats. */
  stablefordPoints: number;
  /** The event's scoring format (U8). */
  format: string;
  holesComplete: number; hasConflicts: boolean;
}

export interface LeaderboardEntry {
  rank: number; teamId: string; teamName: string;
  toPar: number; grossTotal: number; stablefordPoints: number;
  holesComplete: number; isComplete: boolean;
  startingHole: number | null; teeTime: string | null;
  strokesBack: number;
  bestHole: number | null;
  bestHoleScore: number | null;
}

/** One golfer's line on a Stroke Play leaderboard (U8 — Rule 3.3 scores golfers). */
export interface IndividualLeaderboardEntry {
  rank: number;
  playerId: string; playerName: string;
  teamId: string; teamName: string;
  toPar: number; grossTotal: number;
  holesComplete: number; isComplete: boolean;
  strokesBack: number;
}

export interface FundraisingTotals {
  entryFeesCents: number; donationsCents: number; grandTotalCents: number;
  sponsorAmountCents: number; challengeAmountCents: number;
  /** Won bids on closed items plus what is committed on items still open. */
  auctionCents: number;
  teamsPaid: number; teamsTotal: number;
  playersPaid: number; playersTotal: number;
  donationCount: number;
  auctionItemsSold: number;
  /** Slice of auctionCents still owed — charges Pending or Failed. */
  auctionUncollectedCents: number;
}

export interface SponsorPlacements {
  holeNumbers?: number[];
  leaderboard?: boolean;
  landingPage?: boolean;
  emailHeader?: boolean;
}

export interface Sponsor {
  id: string; eventId: string; name: string; logoUrl: string;
  websiteUrl: string | null; tagline: string | null; tier: string;
  donationAmountCents: number | null;
  placements: SponsorPlacements;
}

export interface QrCollectResult {
  teamId: string; teamName: string;
  scoresImported: number; conflicts: number;
  conflictDetails: { holeNumber: number; existingScore: number; qrScore: number }[];
}

export interface ChallengeResult {
  id:          string;
  challengeId: string;
  teamId:      string;
  teamName:    string;
  playerId:    string | null;
  playerName:  string | null;
  resultValue: number | null;
  resultNotes: string | null;
  recordedAt:  string;
  isWinner:    boolean;
}

export interface HoleChallenge {
  id:                  string;
  holeNumber:          number;
  challengeType:       string;
  description:         string;
  prizeDescription:    string | null;
  sponsorName:         string | null;
  sponsorLogoUrl:      string | null;
  donationAmountCents: number | null;
  results:             ChallengeResult[];
  /** The result the organizer marked as the winner (Scoring → Awards). */
  winner:              ChallengeResult | null;
}

export interface SetChallengeWinnerPayload {
  teamId:       string;
  playerId?:    string | null;
  resultValue?: number | null;
  resultNotes?: string | null;
}

/** One golfer's place on an award (see apps/api/Features/Awards). */
export interface AwardEntry {
  playerId:   string;
  playerName: string;
  teamId:     string;
  teamName:   string;
  /** Null for a picked winner who isn't in the ranking. */
  rank:       number | null;
  value:      number;
  display:    string;
}

export interface Award {
  key:          string;
  name:         string;
  defaultName:  string;
  description:  string;
  enabled:      boolean;
  /** What the metric reads: per-golfer totals, the phone's shot split, or course pars. */
  needs:        'totals' | 'shot_split' | 'pars';
  standings:    AwardEntry[];
  /** The organizer's pick, else the sole leader; null on a tie or with no data. */
  winner:       AwardEntry | null;
  winnerChosen: boolean;
  tied:         boolean;
}

export interface AwardsResponse {
  eventId:   string;
  format:    string;
  /** False when the format offers no player awards (Match play); the list is then empty. */
  supported: boolean;
  hasPars:   boolean;
  coverage: {
    teamHolesScored:             number;
    teamHolesWithoutPlayerShots: number;
    teamHolesWithoutShotSplit:   number;
  };
  awards: Award[];
}

export interface SaveAwardItem {
  key:             string;
  enabled:         boolean;
  name?:           string | null;
  winnerPlayerId?: string | null;
}

// Payload types
export interface CreateEventPayload {
  name: string; format: string; startType: string; holes: number; startAt?: string;
  /** Initial config keys, e.g. { entryFeeCents } (per golfer). */
  config?: Record<string, unknown>;
}
export interface UpdateEventPayload {
  name?: string; format?: string; startType?: string; holes?: number;
  status?: string; startAt?: string;
  config?: Record<string, unknown>;
}
export interface AttachCoursePayload {
  name: string; address: string; city: string; state: string; zip: string;
  holes?: { holeNumber: number; par: number; handicapIndex: number; yardageWhite?: number; yardageBlue?: number; yardageRed?: number }[];
}
export interface UpdateCoursePayload {
  name: string; address: string; city: string; state: string; zip: string;
}
export interface RegisterTeamPayload {
  teamName: string;
  /** Built with toPlayerInput() so the handicap goes out as handicapIndex. */
  players: PlayerInput[];
}
export interface SubmitScorePayload {
  teamId: string; holeNumber: number; grossScore: number; putts?: number; deviceId?: string;
  playerShotsJson?: string;
}
export interface UpsertChallengePayload {
  description: string;
  /** The API's ChallengeType. Omitted on an edit, the challenge keeps its type. */
  challengeType?: ChallengeTypeOption;
  sponsorName?: string;
  sponsorLogoUrl?: string;
  donationAmountCents?: number;
}

export interface CreateSponsorPayload {
  name: string; logoUrl?: string; tier: string; websiteUrl?: string; tagline?: string;
  donationAmountCents?: number;
  placements?: SponsorPlacements;
}

// ── AUCTION ───────────────────────────────────────────────────────────────────

export const auctionApi = {
  getItems: (eventId: string) =>
    request<AuctionItem[]>(`/api/v1/events/${eventId}/auction/items`),

  createItem: (eventId: string, payload: CreateAuctionItemPayload) =>
    request<AuctionItem>(`/api/v1/events/${eventId}/auction/items`, {
      method: 'POST', body: payload,
    }),

  updateItem: (eventId: string, itemId: string, payload: Partial<CreateAuctionItemPayload>) =>
    request<AuctionItem>(`/api/v1/events/${eventId}/auction/items/${itemId}`, {
      method: 'PATCH', body: payload,
    }),

  deleteItem: (eventId: string, itemId: string) =>
    request<void>(`/api/v1/events/${eventId}/auction/items/${itemId}`, { method: 'DELETE' }),

  startSession: (eventId: string) =>
    request<AuctionSession>(`/api/v1/events/${eventId}/auction/sessions/start`, { method: 'POST', body: {} }),

  nextItem: (eventId: string) =>
    request<AuctionSession>(`/api/v1/events/${eventId}/auction/sessions/next-item`, { method: 'POST', body: {} }),

  /**
   * Ends the live auction — the organizer's "auction is over" signal, separate
   * from the event's own Completed status. Returns 204 (void) when nothing was
   * running, so the response may be empty.
   */
  endSession: (eventId: string) =>
    request<AuctionSession | void>(`/api/v1/events/${eventId}/auction/sessions/end`, { method: 'POST', body: {} }),

  updateCalledAmount: (eventId: string, amountCents: number) =>
    request<AuctionSession>(`/api/v1/events/${eventId}/auction/sessions/called-amount`, {
      method: 'POST', body: { amountCents },
    }),

  getActiveSession: (eventId: string) =>
    request<AuctionSession | null>(`/api/v1/events/${eventId}/auction/sessions/active`, { public: true })
      .then(r => r ?? null),

  awardItem: (itemId: string, playerId: string, amountCents: number) =>
    request<{ awarded: boolean }>(`/api/v1/auction/items/${itemId}/award`, {
      method: 'POST', body: { playerId, amountCents },
    }),

  /**
   * What ending the auction now would do — no side effects. Drives the confirm
   * dialog so the organizer sees the damage before committing to something the
   * app cannot undo.
   */
  endPreview: (eventId: string) =>
    request<AuctionEndSummary>(`/api/v1/events/${eventId}/auction/end/preview`),

  /**
   * Closes every lot still taking bids and ends any running live session. Live
   * lots the host never awarded are deliberately left Open for a manual award.
   */
  endAuction: (eventId: string) =>
    request<AuctionEndSummary>(`/api/v1/events/${eventId}/auction/end`, { method: 'POST', body: {} }),

  getFailedCharges: (eventId: string) =>
    request<FailedCharge[]>(`/api/v1/events/${eventId}/auction/failed-charges`),

  rechargeWinner: (winnerId: string) =>
    request<void>(`/api/v1/auction/winners/${winnerId}/recharge`, { method: 'POST', body: {} }),

  waiveWinner: (winnerId: string) =>
    request<void>(`/api/v1/auction/winners/${winnerId}/waive`, { method: 'POST', body: {} }),

  raiseHand: (eventId: string) =>
    request<{ count: number }>(`/api/v1/events/${eventId}/auction/sessions/raise-hand`, {
      method: 'POST', body: {}, public: true,
    }),

  uploadPhoto: async (eventId: string, itemId: string, file: File): Promise<AuctionItem> => {
    const token = storage.getAccessToken();
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const form = new FormData();
    form.append('file', file);
    const res = await fetch(`${BASE}/api/v1/events/${eventId}/auction/items/${itemId}/photos`, {
      method: 'POST', headers, body: form,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new ApiError(res.status, 'UPLOAD_FAILED', (err as any).error ?? 'Photo upload failed.');
    }
    return res.json();
  },
};

export interface AuctionItem {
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
  displayOrder: number;
  donationDenominations: number[] | null;
  minimumBidCents: number | null;
  fairMarketValueCents: number;
  goalCents: number | null;
  totalRaisedCents: number;
}

export interface AuctionSession {
  id: string;
  eventId: string;
  isActive: boolean;
  currentItemId: string | null;
  currentCalledAmountCents: number;
  currentBidderCount: number;
  startedAt: string;
  endedAt: string | null;
}

export interface FailedCharge {
  winnerId: string;
  auctionItemId: string;
  itemTitle: string;
  playerName: string;
  playerEmail: string;
  amountCents: number;
  stripePaymentIntentId: string;
  failedAt: string;
}

export interface ParkedLiveLot {
  itemId: string;
  title: string;
  currentHighBidCents: number;
}

export interface AuctionEndSummary {
  lotsClosed: number;
  lotsSold: number;
  lotsUnsold: number;
  winnersCreated: number;
  /** Owed at the checkout desk, Fund-a-Need pledges included (nothing charges on close). */
  outstandingCents: number;
  /** Winners with no card on file — they can still pay by card, cash or check at the desk. */
  winnersWithoutCard: number;
  liveSessionEnded: boolean;
  liveLotsAwaitingAward: ParkedLiveLot[];
}

// ── AUCTION CHECKOUT ─────────────────────────────────────────────────────────

export type SettlementMethod = 'Card' | 'Cash' | 'Check';

export interface CheckoutDeskRow {
  playerId: string;
  playerName: string;
  playerEmail: string;
  /** Items to hand over; Fund-a-Need pledges are counted in `pledges`. */
  itemsWon: number;
  itemsPickedUp: number;
  pledges: number;
  totalCents: number;
  settledCents: number;
  outstandingCents: number;
  hasPaymentMethod: boolean;
  /** Paid in full AND every item handed over (pledges have nothing to hand over). */
  isComplete: boolean;
}

export interface CheckoutLine {
  winnerId: string;
  auctionItemId: string;
  itemTitle: string;
  amountCents: number;
  /** A Fund-a-Need pledge — paid like any line, but nothing to pick up. */
  isPledge: boolean;
  chargeStatus: 'Pending' | 'Succeeded' | 'Failed' | 'Waived';
  settlementMethod: SettlementMethod | null;
  /** Recorded when settled by check (optional at the desk). */
  checkNumber: string | null;
  checkedOutAt: string | null;
  pickedUpAt: string | null;
}

export interface CheckoutCart {
  playerId: string;
  playerName: string;
  playerEmail: string;
  hasPaymentMethod: boolean;
  totalCents: number;
  settledCents: number;
  outstandingCents: number;
  lines: CheckoutLine[];
}

export interface SettleResult {
  settled: number;
  failed: number;
  settledCents: number;
  cart: CheckoutCart;
}

/**
 * Saving a card on a golfer's behalf, keyed in by staff with the cardholder
 * present. Authorized by the staff JWT plus org+event ownership of the player —
 * deliberately not the golfer's session token, which they would have to produce.
 */
export const paymentMethodApi = {
  createSetupIntent: (eventId: string, playerId: string) =>
    request<{ clientSecret: string }>(
      `/api/v1/events/${eventId}/players/${playerId}/payment-method/setup-intent`,
      { method: 'POST', body: {} }),

  confirmSetup: (eventId: string, playerId: string, setupIntentId: string) =>
    request<{ hasPaymentMethod: boolean }>(
      `/api/v1/events/${eventId}/players/${playerId}/payment-method/confirm`,
      { method: 'POST', body: { setupIntentId } }),
};

/**
 * The auction checkout desk. Winners are no longer charged when a lot closes —
 * they settle here when they collect the item.
 */
export const checkoutApi = {
  getDesk: (eventId: string) =>
    request<CheckoutDeskRow[]>(`/api/v1/events/${eventId}/auction/checkout`),

  getCart: (eventId: string, playerId: string) =>
    request<CheckoutCart>(`/api/v1/events/${eventId}/auction/checkout/${playerId}`),

  /** Settles everything one golfer owes: card on file, or cash/check taken at the desk. */
  settle: (
    eventId: string, playerId: string, method: SettlementMethod, markPickedUp: boolean,
    checkNumber?: string,
  ) =>
    request<SettleResult>(`/api/v1/events/${eventId}/auction/checkout/${playerId}/settle`, {
      method: 'POST', body: { method, markPickedUp, checkNumber },
    }),

  /** Hands one item over, independently of payment. */
  markPickedUp: (winnerId: string) =>
    request<void>(`/api/v1/auction/winners/${winnerId}/pickup`, { method: 'POST', body: {} }),
};

// ── ORG SETTINGS ─────────────────────────────────────────────────────────────

export interface OrgProfile {
  id: string; name: string; slug: string;
  logoUrl: string | null; missionStatement: string | null;
  is501c3: boolean; themeJson: string | null; createdAt: string;
}

export interface UpdateOrgPayload {
  name?: string;
  logoUrl?: string | null;
  missionStatement?: string | null;
  is501c3?: boolean;
  themeJson?: string | null;
}

export const orgApi = {
  getMe: () => request<OrgProfile>('/api/v1/orgs/me'),

  // ── Members and staff invites (problemList D20; organizer only) ──
  members: () =>
    request<{ members: OrgMember[]; invites: OrgInvite[] }>('/api/v1/orgs/me/members'),

  invite: (email: string, role: StaffRole) =>
    request<CreateInviteResult>('/api/v1/orgs/me/invites', { method: 'POST', body: { email, role } }),

  revokeInvite: (inviteId: string) =>
    request<void>(`/api/v1/orgs/me/invites/${inviteId}`, { method: 'DELETE' }),

  removeMember: (userId: string) =>
    request<void>(`/api/v1/orgs/me/members/${encodeURIComponent(userId)}`, { method: 'DELETE' }),

  updateMe: (payload: UpdateOrgPayload) =>
    request<OrgProfile>('/api/v1/orgs/me', { method: 'PATCH', body: payload }),

  uploadLogo: async (file: File): Promise<{ logoUrl: string; fullUrl: string }> => {
    const token   = storage.getAccessToken();
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const form = new FormData();
    form.append('file', file);

    const BASE_URL = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:5000';
    const res = await fetch(`${BASE_URL}/api/v1/orgs/me/logo`, {
      method: 'POST', headers, body: form,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new ApiError(res.status, 'UPLOAD_FAILED', (err as any).detail ?? 'Logo upload failed.');
    }
    return res.json();
  },
};

// ── SUPER ADMIN ───────────────────────────────────────────────────────────────

export interface OrgSummary {
  id: string; name: string; slug: string;
  is501c3: boolean; eventCount: number; leagueCount: number;
  /** Organizer logins in the org; the directory lists only orgs with one. */
  userCount: number; createdAt: string;
}

export interface OrgDetail {
  id: string; name: string; slug: string;
  events: { id: string; name: string; eventCode: string; status: string; startAt: string | null; teamCount: number }[];
  leagues: {
    id: string; name: string; format: string;
    seasons: { id: string; name: string; status: string; startDate: string }[];
  }[];
  users: OrgLogin[];
  invites: { id: string; email: string; role: string; createdAt: string; expiresAt: string }[];
  /** Latest Super Admin actions in the org, newest first. */
  recentActions: {
    action: string; method: string | null; path: string | null;
    statusCode: number | null; targetEmail: string | null; at: string;
  }[];
}

export interface OrgLogin {
  id: string; email: string; displayName: string; role: string;
  emailConfirmed: boolean;
  /** Set while the account is locked out after failed sign-ins. */
  lockedOutUntil: string | null;
  failedAttempts: number;
  /** Newest sign-in or session refresh; null if never signed in. */
  lastActiveAt: string | null;
}

export interface SupportSessionStart {
  sessionId: string; orgId: string; orgName: string;
  accessToken: string; expiresAt: string;
}

export interface AllEventSummary {
  id: string; name: string; status: string; eventCode: string;
  orgId: string; orgName: string; orgSlug: string;
  teamCount: number; startAt: string | null;
}

export const superAdminApi = {
  listOrganizations: () =>
    request<OrgSummary[]>('/api/v1/super-admin/organizations'),

  listAllEvents: () =>
    request<AllEventSummary[]>('/api/v1/super-admin/events'),

  getOrganization: (orgId: string) =>
    request<OrgDetail>(`/api/v1/super-admin/organizations/${orgId}`),

  /** Opens the org: an hour-long organizer token for it, every change audited. */
  startSupportSession: (orgId: string, reason?: string) =>
    request<SupportSessionStart>(`/api/v1/super-admin/organizations/${orgId}/support-session`, {
      method: 'POST', body: { reason: reason || null },
    }),

  /** Call with the Super Admin's own token (after the support token is put away). */
  endSupportSession: (sessionId: string) =>
    request<void>(`/api/v1/super-admin/support-sessions/${sessionId}/end`, { method: 'POST' }),

  unlockUser: (orgId: string, userId: string) =>
    request<void>(`/api/v1/super-admin/organizations/${orgId}/users/${encodeURIComponent(userId)}/unlock`, { method: 'POST' }),

  /** A fresh reset link (1 h, single use), also emailed when sendEmail is true. */
  passwordReset: (orgId: string, userId: string, sendEmail: boolean) =>
    request<{ url: string; emailSent: boolean }>(
      `/api/v1/super-admin/organizations/${orgId}/users/${encodeURIComponent(userId)}/password-reset`,
      { method: 'POST', body: { sendEmail } }),

  signOutEverywhere: (orgId: string, userId: string) =>
    request<void>(`/api/v1/super-admin/organizations/${orgId}/users/${encodeURIComponent(userId)}/sign-out`, { method: 'POST' }),

  getDefaults: () =>
    request<PlatformDefaults>('/api/v1/super-admin/settings/defaults'),

  /** Only events and leagues created afterwards use these. */
  saveDefaults: (defaults: PlatformDefaults) =>
    request<PlatformDefaults>('/api/v1/super-admin/settings/defaults', { method: 'PUT', body: defaults }),

  getSetupService: () =>
    request<SetupServiceSettings>('/api/v1/super-admin/settings/setup-service'),

  saveSetupService: (settings: SetupServiceSettings) =>
    request<SetupServiceSettings>('/api/v1/super-admin/settings/setup-service', { method: 'PUT', body: settings }),

  listSetupRequests: () =>
    request<SetupRequest[]>('/api/v1/super-admin/setup-requests'),

  /** A request taken by phone or email. paidVia null = the organizer pays by card. */
  createSetupRequest: (orgId: string, body: {
    request: SetupRequestAsk; contactName: string; contactEmail: string;
    paidVia: 'Offline' | 'Waived' | null; priceCents: number | null; note: string | null;
  }) =>
    request<SetupRequest>(`/api/v1/super-admin/organizations/${orgId}/setup-requests`, { method: 'POST', body }),

  markSetupPaid: (id: string, via: 'Offline' | 'Waived', note?: string) =>
    request<SetupRequest>(`/api/v1/super-admin/setup-requests/${id}/mark-paid`, { method: 'POST', body: { via, note: note || null } }),

  startSetupRequest: (id: string) =>
    request<SetupRequest>(`/api/v1/super-admin/setup-requests/${id}/start`, { method: 'POST' }),

  completeSetupRequest: (id: string, body: { eventId?: string; leagueId?: string; message?: string }) =>
    request<SetupRequest>(`/api/v1/super-admin/setup-requests/${id}/complete`, { method: 'POST', body }),

  cancelSetupRequest: (id: string, note?: string) =>
    request<SetupRequest>(`/api/v1/super-admin/setup-requests/${id}/cancel`, { method: 'POST', body: { note: note || null } }),
};

// ── Paid setup service ("Have GFP set this up") ──────────────────────────────

export interface SetupOffer { priceCents: number; description: string | null }
export interface SetupOfferResponse {
  event:  SetupOffer | null;
  league: SetupOffer | null;
  /** False: requests are still taken and paid by arrangement. */
  cardPaymentAvailable: boolean;
}

export interface SetupServiceSettings {
  event:  { enabled: boolean; priceCents: number; description: string | null };
  league: { enabled: boolean; priceCents: number; description: string | null };
}

export interface EventSetupDetails {
  eventName: string; preferredDate?: string | null; format?: string | null;
  courseName?: string | null; courseLocation?: string | null; expectedTeams?: number | null;
  entryFeeCents?: number | null; notes?: string | null;
}
export interface LeagueSetupDetails {
  leagueName: string; format?: string | null; handicapSystem?: string | null;
  expectedMembers?: number | null; flights?: number | null;
  seasonStart?: string | null; seasonEnd?: string | null; roundDay?: string | null;
  holes?: number | null; duesCents?: number | null; notes?: string | null;
}

export type SetupKind = 'Event' | 'League';
export type SetupStatus = 'AwaitingPayment' | 'Paid' | 'InProgress' | 'Completed' | 'Cancelled';

export interface SetupRequestAsk {
  kind: SetupKind; contactPhone: string | null;
  event: EventSetupDetails | null; league: LeagueSetupDetails | null;
}

export interface SetupRequest {
  id: string; orgId: string; orgName: string; kind: SetupKind; status: SetupStatus; title: string;
  contactName: string; contactEmail: string; contactPhone: string | null;
  event: EventSetupDetails | null; league: LeagueSetupDetails | null;
  priceCents: number; paidVia: 'Card' | 'Offline' | 'Waived' | null;
  eventId: string | null; leagueId: string | null; adminNotes: string | null;
  createdAt: string; paidAt: string | null; startedAt: string | null; completedAt: string | null; cancelledAt: string | null;
}

export interface SetupPayment { request: SetupRequest; clientSecret: string | null }

export const setupRequestsApi = {
  offer:  () => request<SetupOfferResponse>('/api/v1/setup-requests/offer'),
  list:   () => request<SetupRequest[]>('/api/v1/setup-requests'),
  get:    (id: string) => request<SetupRequest>(`/api/v1/setup-requests/${id}`),
  create: (ask: SetupRequestAsk) => request<SetupPayment>('/api/v1/setup-requests', { method: 'POST', body: ask }),
  pay:    (id: string) => request<SetupPayment>(`/api/v1/setup-requests/${id}/pay`, { method: 'POST' }),
  confirmPayment: (id: string, paymentIntentId: string) =>
    request<SetupRequest>(`/api/v1/setup-requests/${id}/confirm-payment`, { method: 'POST', body: { paymentIntentId } }),
  cancel: (id: string) => request<SetupRequest>(`/api/v1/setup-requests/${id}/cancel`, { method: 'POST' }),
};

/** Event options a new event starts with (a subset of the event's config). */
export interface EventDefaultConfig {
  entryFeeCents?:      number | null;
  maxHoleScore?:       string | null;
  bestBallRule?:       string | null;
  allowWalkUps?:       boolean | null;
  freeAgentEnabled?:   boolean | null;
  offlineMode?:        boolean | null;
  maxTeams?:           number | null;
  teeIntervalMinutes?: number | null;
}

/** What new events and leagues start with, set by the Super Admin. */
export interface PlatformDefaults {
  event:  { format: string; startType: string; holes: number; config: EventDefaultConfig };
  league: { format: string; handicapSystem: string; handicapCap: number; maxFlights: number; duesCents: number };
}

/** Today's built-in starting values: used until the defaults load, or if they can't. */
export const BUILT_IN_DEFAULTS: PlatformDefaults = {
  event:  { format: 'Scramble', startType: 'Shotgun', holes: 18, config: {} },
  league: { format: 'Stableford', handicapSystem: 'Club', handicapCap: 36, maxFlights: 1, duesCents: 0 },
};

export const defaultsApi = {
  /** What the Create Event and Create League forms open with. */
  get: () => request<PlatformDefaults>('/api/v1/defaults'),
};

export interface CreateAuctionItemPayload {
  title: string;
  description: string;
  photoUrls?: string[];
  auctionType: string;
  startingBidCents: number;
  bidIncrementCents?: number;
  buyNowPriceCents?: number;
  closesAt?: string;
  maxExtensionMin?: number;
  displayOrder?: number;
  donationDenominations?: number[];
  minimumBidCents?: number;
  fairMarketValueCents?: number;
  goalCents?: number;
}

// ── LEAGUE ────────────────────────────────────────────────────────────────────

export interface LeagueSummary {
  id: string; orgId: string; name: string;
  format: string; handicapSystem: string; handicapCap: number;
  maxFlights: number; duesCents: number; seasonCount: number; createdAt: string;
}

export interface SeasonSummary {
  id: string; leagueId: string; name: string;
  totalRounds: number; startDate: string; endDate: string;
  status: string; roundsCounted: number; standingMethod: string;
  syncHandicapToPlayer: boolean;
  memberCount: number; roundCount: number; createdAt: string;
}

export interface FlightSummary {
  id: string; seasonId: string; name: string;
  minHandicap: number | null; maxHandicap: number | null; memberCount: number;
}

export interface LeagueMember {
  id: string; seasonId: string; playerId: string | null; flightId: string | null;
  flightName: string | null; firstName: string; lastName: string; email: string;
  handicapIndex: number; duesPaid: boolean; roundsPlayed: number;
  absences: number; status: string; isSandbagger: boolean;
}

export interface LeagueRound {
  id: string; seasonId: string; courseId: string | null; courseName: string | null;
  roundDate: string; status: string; notes: string | null;
  pairingCount: number; scoredCount: number; absenceCount: number;
  holeCount: number;
}

export interface LeagueHoleScore {
  holeNumber: number; par: number; grossScore: number;
  netScore: number; stablefordPoints: number;
}

export interface LeagueScorecard {
  memberId: string; memberName: string; handicapIndex: number;
  grossTotal: number; netTotal: number; stablefordTotal: number;
  holes: LeagueHoleScore[];
}

export interface RoundAbsence {
  id: string; roundId: string; memberId: string; memberName: string;
  subMemberId: string | null; subMemberName: string | null; reportedAt: string;
}

export interface HeadToHeadRow {
  opponentId: string; opponentName: string;
  wins: number; losses: number; ties: number;
}

export interface PairingGroup {
  id: string; groupNumber: number; memberIds: string[]; memberNames: string[];
  teeTime: string | null; startingHole: number | null; isLocked: boolean;
}

export interface StandingRow {
  rank: number; memberId: string; memberName: string; flightName: string;
  handicapIndex: number; totalPoints: number; netStrokes: number;
  seasonAvgNet: number; roundsPlayed: number;
  matchWins: number; matchLosses: number; matchHalves: number;
}

export interface SkinRow {
  id: string; holeNumber: number; winnerMemberId: string | null;
  winnerName: string | null; potCents: number; carriedOverFromHole: number | null;
}

export interface HandicapHistoryRow {
  id: string; roundId: string | null; roundDate: string | null;
  oldIndex: number; newIndex: number; differential: number;
  adminOverride: boolean; reason: string | null; createdAt: string;
}

export interface SeasonDashboard {
  season: SeasonSummary; rounds: LeagueRound[]; roster: LeagueMember[];
  flights: FlightSummary[]; standings: StandingRow[];
}

export const leagueApi = {
  list: () => request<LeagueSummary[]>('/api/v1/leagues'),

  create: (payload: { name: string; format: string; handicapSystem?: string; handicapCap?: number; maxFlights?: number; duesCents?: number }) =>
    request<LeagueSummary>('/api/v1/leagues', { method: 'POST', body: payload }),

  update: (leagueId: string, payload: Partial<{ name: string; format: string; handicapSystem: string; handicapCap: number; maxFlights: number; duesCents: number }>) =>
    request<LeagueSummary>(`/api/v1/leagues/${leagueId}`, { method: 'PATCH', body: payload }),

  getSeasons: (leagueId: string) =>
    request<SeasonSummary[]>(`/api/v1/leagues/${leagueId}/seasons`),

  getDashboard: (leagueId: string, seasonId: string) =>
    request<SeasonDashboard>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}`),

  createSeason: (leagueId: string, payload: { name: string; totalRounds: number; startDate: string; endDate: string; roundsCounted?: number; standingMethod?: string }) =>
    request<SeasonSummary>(`/api/v1/leagues/${leagueId}/seasons`, { method: 'POST', body: payload }),

  getFlights: (leagueId: string, seasonId: string) =>
    request<FlightSummary[]>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/flights`),

  createFlight: (leagueId: string, seasonId: string, payload: { name: string; minHandicap?: number; maxHandicap?: number }) =>
    request<FlightSummary>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/flights`, { method: 'POST', body: payload }),

  getMembers: (leagueId: string, seasonId: string) =>
    request<LeagueMember[]>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/members`),

  // League play needs a handicap index — the API rejects a member without one.
  addMember: (leagueId: string, seasonId: string, payload: { firstName: string; lastName: string; email: string; handicapIndex: number; flightId?: string; status?: string }) =>
    request<LeagueMember>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/members`, { method: 'POST', body: payload }),

  updateMember: (leagueId: string, seasonId: string, memberId: string, payload: Partial<{ flightId: string; clearFlight: boolean; handicapIndex: number; duesPaid: boolean; status: string }>) =>
    request<LeagueMember>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/members/${memberId}`, { method: 'PATCH', body: payload }),

  overrideHandicap: (leagueId: string, seasonId: string, memberId: string, newIndex: number, reason: string) =>
    request<void>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/members/${memberId}/handicap`, {
      method: 'PATCH', body: { newIndex, reason },
    }),

  getHandicapHistory: (leagueId: string, seasonId: string, memberId: string) =>
    request<HandicapHistoryRow[]>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/members/${memberId}/handicap-history`),

  getRounds: (leagueId: string, seasonId: string) =>
    request<LeagueRound[]>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/rounds`),

  createRound: (leagueId: string, seasonId: string, payload: { roundDate: string; courseId?: string; notes?: string }) =>
    request<LeagueRound>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/rounds`, { method: 'POST', body: payload }),

  generatePairings: (leagueId: string, seasonId: string, roundId: string, maxPerGroup?: number) =>
    request<PairingGroup[]>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/rounds/${roundId}/generate-pairings?maxPerGroup=${maxPerGroup ?? 4}`, { method: 'POST', body: {} }),

  savePairings: (leagueId: string, seasonId: string, roundId: string, groups: { memberIds: string[]; teeTime?: string; startingHole?: number }[], lock?: boolean) =>
    request<void>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/rounds/${roundId}/pairings`, {
      method: 'PATCH', body: { groups, lock: lock ?? true },
    }),

  openScoring: (leagueId: string, seasonId: string, roundId: string) =>
    request<void>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/rounds/${roundId}/open-scoring`, { method: 'POST', body: {} }),

  closeRound: (leagueId: string, seasonId: string, roundId: string, skinsPotCents?: number) =>
    request<void>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/rounds/${roundId}/close?skinsPotCentsPerHolePerPlayer=${skinsPotCents ?? 0}`, { method: 'POST', body: {} }),

  getStandings: (leagueId: string, seasonId: string) =>
    request<StandingRow[]>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/standings`),

  getSkins: (leagueId: string, seasonId: string, roundId: string) =>
    request<SkinRow[]>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/rounds/${roundId}/skins`),

  getScorecards: (leagueId: string, seasonId: string, roundId: string) =>
    request<LeagueScorecard[]>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/rounds/${roundId}/scorecards`),

  submitScore: (leagueId: string, seasonId: string, roundId: string, payload: { memberId: string; holeNumber: number; grossScore: number }) =>
    request<void>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/rounds/${roundId}/scores`, { method: 'POST', body: payload }),

  reportAbsence: (leagueId: string, seasonId: string, roundId: string, memberId: string) =>
    request<RoundAbsence>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/rounds/${roundId}/absence`, {
      method: 'POST', body: { memberId },
    }),

  getAbsences: (leagueId: string, seasonId: string, roundId: string) =>
    request<RoundAbsence[]>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/rounds/${roundId}/absences`),

  addSubstitute: (leagueId: string, seasonId: string, roundId: string, payload: { absentMemberId: string; firstName: string; lastName: string; email: string; handicapIndex: number }) =>
    request<LeagueMember>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/rounds/${roundId}/substitutes`, {
      method: 'POST', body: payload,
    }),

  getHeadToHead: (leagueId: string, seasonId: string, memberId: string) =>
    request<HeadToHeadRow[]>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/members/${memberId}/head-to-head`),

  updateSeasonSync: (leagueId: string, seasonId: string, syncHandicapToPlayer: boolean) =>
    request<void>(`/api/v1/leagues/${leagueId}/seasons/${seasonId}/sync-handicap`, {
      method: 'PATCH', body: { syncHandicapToPlayer },
    }),

  downloadPdf: async (path: string, filename: string) => {
    const token = storage.getAccessToken();
    const res = await fetch(`${BASE}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) throw new ApiError(res.status, 'DOWNLOAD_FAILED', 'Download failed');
    const blob = await res.blob();
    if (typeof window !== 'undefined') {
      const url = URL.createObjectURL(blob);
      const a = window.document.createElement('a');
      a.href = url; a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }
  },

  getPairingsPdfPath: (leagueId: string, seasonId: string, roundId: string) =>
    `/api/v1/leagues/${leagueId}/seasons/${seasonId}/rounds/${roundId}/pairings/pdf`,

  getStandingsPdfPath: (leagueId: string, seasonId: string) =>
    `/api/v1/leagues/${leagueId}/seasons/${seasonId}/standings/pdf`,
};

export { ApiError };
