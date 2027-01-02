/**
 * Shared server data for the event tabs (TanStack Query).
 *
 * The event tabs mount under a <Slot />, so every tab switch remounts the
 * screen. Before this, each one refetched with a full-page spinner. Through
 * the query cache a tab that comes back shows what it last had at once and
 * refreshes behind it; two screens that need the same list share one request.
 *
 * The event itself still lives in eventContext.tsx (the layout owns it and
 * orders background refreshes against Saves); this covers the per-event lists.
 *
 * After a mutation, invalidate the key it changed (e.g. a score save →
 * eventKeys.leaderboard(id)) instead of patching local state.
 */
import { useCallback, useEffect, useRef, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider, keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/lib/auth';
import {
  eventsApi, teamsApi, playersApi, challengesApi, awardsApi, sponsorsApi, auctionApi, checkoutApi, emailBuilderApi, leagueApi, leagueEmailsApi, superAdminApi, scoresApi, defaultsApi, setupRequestsApi,
  type LeaderboardEntry, type IndividualLeaderboardEntry, type Team, type Player,
  type HoleChallenge, type AwardsResponse, type Sponsor, type AuctionItem, type AuctionSession,
  type FundraisingTotals, type FailedCharge, type CheckoutDeskRow, type EmailBuilderData,
  type EventSummary, type LeagueSummary, type SeasonSummary, type SeasonDashboard,
  type OrgSummary, type AllEventSummary, type OrgDetail, type PlatformDefaults,
  type SetupOfferResponse, type SetupRequest, type SetupServiceSettings,
} from '@/lib/api';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Scores move all round, so cached data is only a placeholder: a screen
      // that mounts after 10 s refetches behind what it shows.
      staleTime: 10_000,
      // request() already refreshes an expired token; a second failure is real.
      retry: 1,
    },
  },
});

export const eventKeys = {
  all:         (eventId: string) => ['event', eventId] as const,
  leaderboard: (eventId: string) => ['event', eventId, 'leaderboard'] as const,
  individuals: (eventId: string) => ['event', eventId, 'leaderboard', 'individuals'] as const,
  // Under 'leaderboard' on purpose: everything that invalidates the
  // leaderboard after a score change (a save, a resolve, a QR import) also
  // refreshes which teams have conflicts.
  conflictedTeams: (eventId: string) => ['event', eventId, 'leaderboard', 'conflicted-teams'] as const,
  teams:       (eventId: string) => ['event', eventId, 'teams'] as const,
  players:     (eventId: string) => ['event', eventId, 'players'] as const,
  freeAgents:  (eventId: string) => ['event', eventId, 'players', 'free-agents'] as const,
  sponsors:    (eventId: string) => ['event', eventId, 'sponsors'] as const,
  challenges:  (eventId: string) => ['event', eventId, 'challenges'] as const,
  awards:      (eventId: string) => ['event', eventId, 'awards'] as const,
  auctionItems:   (eventId: string) => ['event', eventId, 'auction', 'items'] as const,
  auctionSession: (eventId: string) => ['event', eventId, 'auction', 'session'] as const,
  failedCharges:  (eventId: string) => ['event', eventId, 'auction', 'failed-charges'] as const,
  fundraising:    (eventId: string) => ['event', eventId, 'fundraising'] as const,
  checkoutDesk:   (eventId: string) => ['event', eventId, 'auction', 'checkout'] as const,
  emailBuilder:   (eventId: string) => ['event', eventId, 'email-builder'] as const,
};

/** Lists above any one event, keyed outside ['event', id]. */
export const orgKeys = {
  events: ['events'] as const,
  leagueEmails: ['league-emails'] as const,
  leagueEmailPreview: (trigger: string, subject: string, message: string) =>
    ['league-emails', 'preview', trigger, subject, message] as const,
};

/**
 * League play. Rounds, members and handicaps move a league's counts and its
 * seasons' standings together, so a league mutation invalidates leagueKeys.all
 * rather than picking keys.
 */
export const leagueKeys = {
  all:       ['leagues'] as const,
  list:      ['leagues', 'list'] as const,
  seasons:   (leagueId: string) => ['leagues', leagueId, 'seasons'] as const,
  dashboard: (leagueId: string, seasonId: string) => ['leagues', leagueId, 'seasons', seasonId] as const,
};

/** The platform-wide lists on the super-admin dashboard. */
export const superAdminKeys = {
  orgs:   ['super-admin', 'orgs'] as const,
  events: ['super-admin', 'events'] as const,
  org:    (orgId: string) => ['super-admin', 'orgs', orgId] as const,
  defaults: ['super-admin', 'defaults'] as const,
  setupService:  ['super-admin', 'setup-service'] as const,
  setupRequests: ['super-admin', 'setup-requests'] as const,
};

/** The organizer's view of the paid setup service. */
export const setupKeys = {
  offer:    ['setup', 'offer'] as const,
  requests: ['setup', 'requests'] as const,
};

/** What the create forms open with (the Super Admin's defaults for new events and leagues). */
export const defaultsKeys = { all: ['defaults'] as const };

/** A list setter with useState's shape, written through to the cache. */
export type SetList<T> = (next: T[] | ((prev: T[]) => T[])) => void;

/**
 * A cached list a screen edits after its own mutations (check-in, add,
 * remove). The setter writes into the cache, so every other tab reading the
 * same key sees the change without a refetch. It also marks the event's
 * other lists stale: rosters overlap (a player moved onto a team leaves the
 * free-agent list; a new team joins the leaderboard), and refetching them on
 * the next visit is cheaper than tracking which edit touches which list.
 */
function useEditableList<T>(
  eventId: string, queryKey: readonly unknown[], queryFn: () => Promise<T[]>,
  options: { staleTime?: number; refetchOnWindowFocus?: boolean } = {},
) {
  const query = useQuery<T[]>({ queryKey, queryFn, ...options });
  const client = useQueryClient();
  const keyId  = JSON.stringify(queryKey);
  const setItems = useCallback<SetList<T>>(next => {
    client.setQueryData<T[]>(JSON.parse(keyId), prev =>
      typeof next === 'function' ? next(prev ?? []) : next);
    client.invalidateQueries({
      queryKey:  eventKeys.all(eventId),
      predicate: q => JSON.stringify(q.queryKey) !== keyId,
    });
  }, [client, keyId, eventId]);
  return {
    items:   query.data ?? [],
    setItems,
    loading: query.isPending,
    error:   query.error,
    refetch: query.refetch,
  };
}

export function useTeamList(eventId: string) {
  return useEditableList<Team>(eventId, eventKeys.teams(eventId), () => teamsApi.list(eventId));
}

export function usePlayerList(eventId: string) {
  return useEditableList<Player>(eventId, eventKeys.players(eventId), () => playersApi.list(eventId));
}

export function useFreeAgentList(eventId: string) {
  return useEditableList<Player>(eventId, eventKeys.freeAgents(eventId), () => playersApi.listFreeAgents(eventId));
}

export function useSponsorList(eventId: string) {
  return useEditableList<Sponsor>(eventId, eventKeys.sponsors(eventId), () => sponsorsApi.list(eventId));
}

/** Every lot, all types: Auction Items lists them, Live Auction filters to Live. */
export function useAuctionItemList(eventId: string) {
  return useEditableList<AuctionItem>(eventId, eventKeys.auctionItems(eventId), () => auctionApi.getItems(eventId));
}

/** The live session, or null when none is running. A failed lookup also reads as none, as the screen always treated it. */
export function useAuctionSession(eventId: string) {
  return useQuery<AuctionSession | null>({
    queryKey: eventKeys.auctionSession(eventId),
    queryFn:  () => auctionApi.getActiveSession(eventId).catch(() => null),
  });
}

// Money totals move from screens that don't share this cache (Checkout, the
// golfers' own bids and donations), so these always refetch on mount: a
// revisit shows the last numbers at once and corrects them behind.

export function useFundraising(eventId: string) {
  return useQuery<FundraisingTotals>({
    queryKey:  eventKeys.fundraising(eventId),
    queryFn:   () => eventsApi.getFundraising(eventId),
    staleTime: 0,
  });
}

/** Auction winners whose charge failed. A failed lookup reads as none, as the screen always treated it. */
export function useFailedCharges(eventId: string) {
  return useQuery<FailedCharge[]>({
    queryKey:  eventKeys.failedCharges(eventId),
    queryFn:   () => auctionApi.getFailedCharges(eventId).catch(() => [] as FailedCharge[]),
    staleTime: 0,
  });
}

/**
 * The checkout queue. Money, so it refetches on every mount like the totals
 * above. Not on window focus: the desk keeps rows where they were clicked
 * while a cart is open, and a focus refetch would re-sort the queue under it.
 */
export function useCheckoutDesk(eventId: string) {
  return useEditableList<CheckoutDeskRow>(
    eventId, eventKeys.checkoutDesk(eventId), () => checkoutApi.getDesk(eventId),
    { staleTime: 0, refetchOnWindowFocus: false });
}

/**
 * What the Email Builder renders: the event, course, branding and sponsors in
 * one payload. Settings and the Overview edit those without touching this key,
 * so it refetches on every mount; a revisit shows the last preview at once.
 */
export function useEmailBuilderData(eventId: string) {
  return useQuery<EmailBuilderData>({
    queryKey:  eventKeys.emailBuilder(eventId),
    queryFn:   () => emailBuilderApi.getData(eventId),
    staleTime: 0,
  });
}

/** Challenges as the Challenges tab edits them; Scoring reads the same key. */
export function useChallengeList(eventId: string) {
  return useEditableList<HoleChallenge>(eventId, eventKeys.challenges(eventId), () => challengesApi.list(eventId));
}

export function useLeaderboard(eventId: string) {
  return useQuery<LeaderboardEntry[]>({
    queryKey: eventKeys.leaderboard(eventId),
    queryFn:  () => eventsApi.getLeaderboard(eventId),
  });
}

export function useIndividualLeaderboard(eventId: string) {
  return useQuery<IndividualLeaderboardEntry[]>({
    queryKey: eventKeys.individuals(eventId),
    queryFn:  () => eventsApi.getIndividualLeaderboard(eventId),
  });
}

/**
 * Ids of the teams with at least one conflicted score: a phone synced a
 * different number for a hole someone else already recorded. The leaderboard
 * leaves those holes out until an admin resolves them, so Scoring marks the
 * team chips to show where that work is waiting.
 */
export function useConflictedTeamIds(eventId: string) {
  return useQuery<ReadonlySet<string>>({
    queryKey: eventKeys.conflictedTeams(eventId),
    queryFn:  async () => new Set(
      (await scoresApi.getAll(eventId)).filter(s => s.isConflicted).map(s => s.teamId)),
  });
}

export function useTeams(eventId: string) {
  return useQuery<Team[]>({
    queryKey: eventKeys.teams(eventId),
    queryFn:  () => teamsApi.list(eventId),
  });
}

/** Player awards: the organizer's settings plus live rankings from the scores. */
export function useAwards(eventId: string) {
  return useQuery<AwardsResponse>({
    queryKey: eventKeys.awards(eventId),
    queryFn:  () => awardsApi.get(eventId),
  });
}

export function useChallenges(eventId: string) {
  return useQuery<HoleChallenge[]>({
    queryKey: eventKeys.challenges(eventId),
    queryFn:  () => challengesApi.list(eventId),
  });
}

/**
 * The organizer's events. Every event screen changes a row here (its name,
 * status, date, team count) without touching this key, so it refetches on
 * each mount; returning to the list shows the last rows at once.
 */
export function useEventList() {
  const query  = useQuery<EventSummary[]>({
    queryKey:  orgKeys.events,
    queryFn:   () => eventsApi.list(),
    staleTime: 0,
  });
  const client = useQueryClient();
  const setItems = useCallback<SetList<EventSummary>>(next => {
    client.setQueryData<EventSummary[]>(orgKeys.events, prev =>
      typeof next === 'function' ? next(prev ?? []) : next);
  }, [client]);
  return {
    items:   query.data ?? [],
    setItems,
    loading: query.isPending,
    error:   query.error,
    refetch: query.refetch,
  };
}

/** The org's leagues; the league layout reads it too, for the tab title. */
export function useLeagueList() {
  return useQuery<LeagueSummary[]>({
    queryKey: leagueKeys.list,
    queryFn:  () => leagueApi.list(),
  });
}

export function useSeasonList(leagueId: string) {
  return useQuery<SeasonSummary[]>({
    queryKey: leagueKeys.seasons(leagueId),
    queryFn:  () => leagueApi.getSeasons(leagueId),
    enabled:  !!leagueId,
  });
}

/** The emails league golfers get, in this org's wording. */
export function useLeagueEmails() {
  return useQuery({ queryKey: orgKeys.leagueEmails, queryFn: () => leagueEmailsApi.list() });
}

/** A draft as it would arrive. Keeps the last preview on screen while the next one loads. */
export function useLeagueEmailPreview(trigger: string, subject: string, message: string) {
  return useQuery({
    queryKey: orgKeys.leagueEmailPreview(trigger, subject, message),
    queryFn:  () => leagueEmailsApi.preview(trigger, { subject, message }),
    enabled:  !!trigger && !!subject.trim() && !!message.trim(),
    placeholderData: keepPreviousData,
    retry:    false,
  });
}

/** One season's roster, rounds, handicaps and standings. */
export function useSeasonDashboard(leagueId: string, seasonId: string) {
  return useQuery<SeasonDashboard>({
    queryKey: leagueKeys.dashboard(leagueId, seasonId),
    queryFn:  () => leagueApi.getDashboard(leagueId, seasonId),
    enabled:  !!leagueId && !!seasonId,
  });
}

// Every organization writes to these, so they refetch on each mount; a
// revisit shows the last lists at once.

export function useAllOrganizations() {
  return useQuery<OrgSummary[]>({
    queryKey:  superAdminKeys.orgs,
    queryFn:   () => superAdminApi.listOrganizations(),
    staleTime: 0,
  });
}

export function useAllEvents() {
  return useQuery<AllEventSummary[]>({
    queryKey:  superAdminKeys.events,
    queryFn:   () => superAdminApi.listAllEvents(),
    staleTime: 0,
  });
}

/**
 * The defaults the Create Event / Create League forms open with. A failed
 * load is not shown: the forms fall back to BUILT_IN_DEFAULTS.
 */
export function usePlatformDefaults(enabled = true) {
  return useQuery<PlatformDefaults>({
    queryKey:  defaultsKeys.all,
    queryFn:   () => defaultsApi.get(),
    enabled,
    staleTime: 60_000,
    retry:     1,
  });
}

/** The Super Admin's Settings page: the saved defaults. */
export function useSuperAdminDefaults() {
  return useQuery<PlatformDefaults>({
    queryKey:  superAdminKeys.defaults,
    queryFn:   () => superAdminApi.getDefaults(),
    staleTime: 0,
  });
}

/** What the org is offered ("Have GFP set this up"). Organizers only. */
export function useSetupOffer(enabled: boolean) {
  return useQuery<SetupOfferResponse>({
    queryKey:  setupKeys.offer,
    queryFn:   () => setupRequestsApi.offer(),
    enabled,
    staleTime: 60_000,
    retry:     1,
  });
}

/** The org's own setup requests. Organizers only. */
export function useSetupRequests(enabled: boolean) {
  return useQuery<SetupRequest[]>({
    queryKey:  setupKeys.requests,
    queryFn:   () => setupRequestsApi.list(),
    enabled,
    staleTime: 0,
  });
}

/** The Super Admin's queue: every request, newest first. */
export function useAllSetupRequests() {
  return useQuery<SetupRequest[]>({
    queryKey:  superAdminKeys.setupRequests,
    queryFn:   () => superAdminApi.listSetupRequests(),
    staleTime: 0,
  });
}

export function useSetupServiceSettings() {
  return useQuery<SetupServiceSettings>({
    queryKey:  superAdminKeys.setupService,
    queryFn:   () => superAdminApi.getSetupService(),
    staleTime: 0,
  });
}

/** One org's events, leagues, logins and recent Super Admin actions; loaded when its row opens. */
export function useOrgDetail(orgId: string, enabled: boolean) {
  return useQuery<OrgDetail>({
    queryKey:  superAdminKeys.org(orgId),
    queryFn:   () => superAdminApi.getOrganization(orgId),
    enabled,
    staleTime: 0,
  });
}

/**
 * Provides the client and empties it whenever the signed-in user changes, so
 * one organizer's cached rosters never render for the next one on a shared
 * desk machine.
 */
export function QueryProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const userId   = user ? `${user.orgId}:${user.email}` : null;
  const previous = useRef(userId);
  useEffect(() => {
    // Only when leaving a signed-in user (sign-out, or another account). A
    // page load restores the session from null, and clearing then would
    // throw away the first screen's request and fetch it again.
    if (previous.current !== null && previous.current !== userId) queryClient.clear();
    previous.current = userId;
  }, [userId]);
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}
