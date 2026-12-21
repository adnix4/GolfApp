'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { hasPublicWinners, useLiveLeaderboard } from '@gfp/shared-types';
import type {
  PublicAuctionItem, PublicAwards, PublicEventData, PublicIndividualEntry, PublicLeaderboard, PublicLeaderboardEntry,
} from '@/lib/api';
import {
  deviceHeaders, fetchPublicAuctionItems, fetchPublicAwards, fetchPublicEventFresh, fetchPublicEventStatus,
} from '@/lib/api';
import {
  buildThemeCss, buildTvThemeCss, cssKeyframes, hio, nm, tv,
} from './scoresPollerStyles';
import { ScoresRow, GolferScoresRow } from './ScoresRow';
import EventTicker from './EventTicker';
import UpdatedAgo from './UpdatedAgo';
import AwardsCard from '../AwardsCard';
import { useTvAutoScroll } from './tvAutoScroll';
import TvWinnersPanel from './TvWinnersPanel';
import { activeTvSlide, nextTvSlide, type TvSlide } from './tvSlides';

const FALLBACK_POLL_MS = 15_000; // spec: 15-second SSE/HTTP fallback when WebSocket unavailable

/**
 * The auction ticker's own fallback cadence. Slower than the standings poll
 * because it has no version counter to check cheaply — every tick is a full
 * refetch — and because a lot's price moving a minute late costs a spectator
 * nothing, while the standings are what they are actually watching.
 */
const AUCTION_FALLBACK_POLL_MS = 60_000;

/** Retry cadence for the winners when the board saw the event complete but the fetch failed. */
const AWARDS_RETRY_MS = 60_000;

const BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:5000';

async function fetchStandings(eventCode: string): Promise<{
  standings: PublicLeaderboardEntry[]; individuals: PublicIndividualEntry[] | null;
} | null> {
  try {
    const res = await fetch(`${BASE}/api/v1/pub/events/${eventCode}/leaderboard`, {
      cache: 'no-store',
      headers: deviceHeaders(),
    });
    if (!res.ok) return null;
    const data: PublicLeaderboard = await res.json();
    return { standings: data.standings, individuals: data.individuals ?? null };
  } catch {
    return null;
  }
}

// ── COMPONENT ─────────────────────────────────────────────────────────────────

export default function ScoresPoller({
  event,
  initialLeaderboard,
  initialAuctionItems,
  awards: initialAwards = null,
  eventCode,
  tvMode = false,
}: {
  event:               PublicEventData;
  initialLeaderboard:  PublicLeaderboard | null;
  initialAuctionItems: PublicAuctionItem[];
  /** Winners, fetched server-side once the event is Completed (AW1). */
  awards?:             PublicAwards | null;
  eventCode:           string;
  tvMode?:             boolean;
}) {
  // Lifecycle status, live. SSR alone froze it: a board left running from the
  // round into the ceremony kept its LIVE pill and never showed the winners.
  // Lower-cased like the SSR value (the server sends "Completed").
  const [eventStatus, setEventStatus] = useState(event.status);
  const applyStatus = useCallback((s: string) => setEventStatus(s.toLowerCase()), []);

  // Live sponsor list — seeded from SSR, refreshed when the event's
  // SponsorsVersion bumps (via the SponsorsChanged signal, or the poll
  // fallback while the socket is down) so a sponsor added mid-event appears
  // on the board without a page reload.
  const [sponsors, setSponsors]     = useState(event.sponsors);
  const sponsorsVersionRef          = useRef(event.sponsorsVersion);

  const refreshSponsors = useCallback(async () => {
    const fresh = await fetchPublicEventFresh(eventCode);
    if (!fresh || fresh.sponsorsVersion === sponsorsVersionRef.current) return;
    sponsorsVersionRef.current = fresh.sponsorsVersion;
    setSponsors(fresh.sponsors);
  }, [eventCode]);

  /**
   * Poll-fallback sponsor check. Reads the single-row status projection and only
   * pays for the full event payload when the version has actually moved — which,
   * over a tournament, is approximately never.
   */
  const checkSponsorsVersion = useCallback(async () => {
    const status = await fetchPublicEventStatus(eventCode);
    if (!status) return;
    // The same single-row read carries the lifecycle status, so the fallback
    // notices the event completing too.
    applyStatus(status.status);
    if (status.sponsorsVersion === sponsorsVersionRef.current) return;
    await refreshSponsors();
  }, [eventCode, refreshSponsors, applyStatus]);

  // Open auction lots for the ticker. Unlike sponsors there's no version
  // counter to compare against, so every signal costs a refetch — hence the
  // debounce: one bid emits BidPlaced and can emit AuctionExtended with it.
  const [auctionItems, setAuctionItems] = useState(initialAuctionItems);
  const auctionDebounceRef              = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refreshAuction = useCallback(async () => {
    // fresh: a signal already told us the lot moved, so a cached body would
    // defeat the point. The server render uses the cached path instead.
    setAuctionItems(await fetchPublicAuctionItems(event.id, { fresh: true }));
  }, [event.id]);

  const scheduleAuctionRefresh = useCallback(() => {
    if (auctionDebounceRef.current) clearTimeout(auctionDebounceRef.current);
    auctionDebounceRef.current = setTimeout(refreshAuction, 400);
  }, [refreshAuction]);

  useEffect(() => () => {
    if (auctionDebounceRef.current) clearTimeout(auctionDebounceRef.current);
  }, []);

  const {
    standings: liveStandings,
    individuals: liveIndividuals,
    connected,
    error: fetchError,
    lastUpdated,
    hioAlert,
    dismissHioAlert,
  } = useLiveLeaderboard<PublicLeaderboardEntry, PublicIndividualEntry>({
    baseUrl:          BASE,
    eventCode,
    initialStandings: initialLeaderboard?.standings ?? null,
    pollIntervalMs:   FALLBACK_POLL_MS,
    fetchStandings,
    // Signal carries the new version; refetch only when it's ahead of ours.
    onSponsorsChanged: (version) => {
      if (version !== sponsorsVersionRef.current) refreshSponsors();
    },
    // Reuses this hook's socket rather than opening a second one for the ticker.
    onAuctionChanged: scheduleAuctionRefresh,
    onEventStatusChanged: applyStatus,
  });

  // Poll fallback: while the hub is disconnected, check for a sponsor change on
  // the same cadence as the standings fallback. No-op while connected — the
  // SponsorsChanged signal covers that case.
  //
  // This tick used to refetch the FULL landing payload plus the whole auction
  // list every 15 s, which together with the standings poll meant three
  // expensive requests per spectator per tick. At a venue every browser shares
  // one NAT bucket, so a few dozen scoreboards could exhaust it between them —
  // and they only ever did so when the hub was down, i.e. exactly when the
  // fallback was the one thing keeping the board alive.
  //
  // Now it reads the single-row status projection and only pulls the full event
  // when sponsorsVersion has actually moved.
  useEffect(() => {
    if (connected) return;
    const id = setInterval(checkSponsorsVersion, FALLBACK_POLL_MS);
    return () => clearInterval(id);
  }, [connected, checkSponsorsVersion]);

  // The auction ticker is decorative and has no version counter, so every check
  // costs a full refetch. While the hub is down it therefore runs on its own,
  // slower cadence rather than riding the 15 s standings tick.
  useEffect(() => {
    if (connected) return;
    const id = setInterval(refreshAuction, AUCTION_FALLBACK_POLL_MS);
    return () => clearInterval(id);
  }, [connected, refreshAuction]);

  const tableRef   = useRef<HTMLDivElement>(null);
  const winnersRef = useRef<HTMLElement>(null);

  // Reconstruct the leaderboard object the rest of the page expects — keep
  // the SSR metadata (eventId/eventName/status) and swap in fresh standings.
  const leaderboard: PublicLeaderboard | null = liveStandings === null
    ? initialLeaderboard
    : initialLeaderboard
      ? {
          ...initialLeaderboard,
          standings:   liveStandings,
          individuals: liveIndividuals ?? initialLeaderboard.individuals,
        }
      : null;

  // Auto-dismiss the HIO banner after 30s. Mobile dismisses after 5s in its
  // own overlay; this lets each surface tune the dwell time.
  useEffect(() => {
    if (!hioAlert) return;
    const id = setTimeout(dismissHioAlert, 30_000);
    return () => clearTimeout(id);
  }, [hioAlert, dismissHioAlert]);

  const isLive      = ['active', 'scoring'].includes(eventStatus);
  const isCompleted = eventStatus === 'completed';
  const standings   = leaderboard?.standings ?? [];

  // ── Winners (AW1) ───────────────────────────────────────────────────────────
  // SSR fetches them for a page opened after the event completed. A board that
  // was already up when it completed fetches them here, retrying while the
  // fetch fails (or the API doesn't yet call them final) so the ceremony slide
  // still turns up.
  const [awards, setAwards] = useState(initialAwards);
  const awardsFinal = awards?.final ?? false;
  useEffect(() => {
    if (!isCompleted || awardsFinal) return;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const fresh = await fetchPublicAwards(eventCode, { fresh: true });
      if (cancelled) return;
      if (fresh?.final) setAwards(fresh);
      else retry = setTimeout(load, AWARDS_RETRY_MS);
    };
    load();
    return () => { cancelled = true; if (retry) clearTimeout(retry); };
  }, [isCompleted, awardsFinal, eventCode]);

  // ── TV slide rotation (AW1) ────────────────────────────────────────────────
  // Completed with winners: the board alternates the final standings and the
  // winners, switching when the panel on screen finishes a pass.
  const [requestedSlide, setRequestedSlide] = useState<TvSlide>('standings');
  const slide = activeTvSlide({
    requested:    requestedSlide,
    tvMode,
    completed:    isCompleted,
    hasWinners:   hasPublicWinners(awards),
    hasStandings: standings.length > 0,
  });
  const advanceSlide = useCallback(() => setRequestedSlide(nextTvSlide), []);

  // ── TV mode auto-scroll ────────────────────────────────────────────────────
  // Nobody is at a TV to scroll it, so a field taller than the screen cycles
  // through on its own (see tvAutoScroll.ts). Only the panel on screen runs;
  // the end of its pass is the cue to rotate. With nothing to rotate to the
  // cue is a no-op, because activeTvSlide holds the standings.
  useTvAutoScroll(tableRef,   tvMode && slide === 'standings', advanceSlide);
  useTvAutoScroll(winnersRef, tvMode && slide === 'winners',   advanceSlide);
  // Stroke Play is individual (Rule 3.3, U8): the golfers ARE the board.
  // Stableford ranks on points, scored per golfer and summed.
  const format      = leaderboard?.format ?? event.format;
  const golfers     = format === 'Stroke' ? leaderboard?.individuals ?? null : null;
  const stableford  = format === 'Stableford';
  const eventUrl    = `/e/${event.orgSlug}/${eventCode}`;

  const st = tvMode ? tv : nm;
  // Brand tokens for both modes; the derived dark-board palette only for TV,
  // where the brand has to survive being placed on a near-black surface.
  const themeCss = [
    buildThemeCss(event.resolvedThemeJson),
    tvMode ? buildTvThemeCss(event.resolvedThemeJson) : '',
  ].filter(Boolean).join(';');

  return (
    <>
      <style>{cssKeyframes + (themeCss ? `\n:root{${themeCss}}` : '')}</style>

      {/* ── HOLE-IN-ONE BANNER ──
          The status region is always in the page and the banner is put inside
          it, so screen readers announce the alert. A live region inserted
          together with its text is often skipped (MCAG 1.3.2). */}
      <div role="status" aria-live="polite" aria-atomic="true">
        {hioAlert && (
          <div style={hio.banner} className="gfp-motion">
            <span style={hio.flag} className="gfp-motion" aria-hidden="true">⛳</span>
            <div style={hio.textBlock}>
              <span style={hio.label}>Hole in One!</span>
              <span style={hio.text}>
                {hioAlert.playerName} — Hole {hioAlert.holeNumber} · {hioAlert.teamName}
              </span>
            </div>
            <button style={hio.close} onClick={dismissHioAlert} aria-label="Close hole-in-one alert">✕</button>
          </div>
        )}
      </div>

      <div style={st.page}>

        {/* ── HEADER ── */}
        <header style={st.header}>
          <div style={st.headerInner}>
            <div style={st.headerLeft}>
              {/* Always-visible way back. TV mode previously had none at all,
                  and in normal mode the only link sat below the whole table. */}
              <a href={eventUrl} style={st.backBtn} aria-label="Back to event page">
                ← Event
              </a>
              {/* TV only: the normal-mode header is a narrow strip above a
                  scrollable page, and the event page one screen away already
                  leads with the logo. A board left running on a screen has no
                  such context — it has to identify itself. */}
              {tvMode && event.resolvedLogoUrl && (
                <img src={event.resolvedLogoUrl} alt="" style={tv.logo} />
              )}
              <div>
                <p style={st.orgName}>{event.orgName}</p>
                <h1 style={st.eventName}>{event.name}</h1>
              </div>
            </div>
            <div style={st.badges}>
              {isCompleted && <span style={st.finalBadge}>Final</span>}
              {isLive && (
                <span style={st.liveBadge}>
                  <span style={st.liveDot} className="gfp-motion" aria-hidden="true" />
                  {connected ? 'Live' : 'Live ↻'}
                </span>
              )}
            </div>
          </div>
        </header>

        {/* ── SPONSOR + AUCTION TICKER (top, under the header) ── */}
        <EventTicker sponsors={sponsors} auctionItems={auctionItems} tvMode={tvMode} />


        {/* ── TABLE ── */}
        <main style={st.main}>
          {slide === 'winners' && awards ? (
            <TvWinnersPanel ref={winnersRef} awards={awards} />
          ) : standings.length === 0 ? (
            <div style={st.empty}>
              <p style={st.emptyIcon}>🏆</p>
              <p style={st.emptyText}>No scores submitted yet.</p>
            </div>
          ) : golfers ? (
            <div ref={tableRef} style={st.tableWrap} className={tvMode ? 'gfp-motion' : undefined}>
              <table style={st.table}>
                <thead>
                  <tr>
                    <th style={{ ...st.th, width: 48, textAlign: 'center' }}>#</th>
                    <th style={{ ...st.th, textAlign: 'left' }}>Golfer</th>
                    <th style={{ ...st.th, textAlign: 'left' }}>Team</th>
                    <th style={{ ...st.th, width: 90, textAlign: 'right' }}>To Par</th>
                    <th style={{ ...st.th, width: 70, textAlign: 'right' }}>Back</th>
                    <th style={{ ...st.th, width: 80, textAlign: 'right' }}>Gross</th>
                    <th style={{ ...st.th, width: 70, textAlign: 'right' }}>Thru</th>
                  </tr>
                </thead>
                <tbody>
                  {golfers.map((entry, i) => (
                    <GolferScoresRow key={entry.playerId} entry={entry} index={i} tvMode={tvMode} />
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div ref={tableRef} style={st.tableWrap} className={tvMode ? 'gfp-motion' : undefined}>
              <table style={st.table}>
                <thead>
                  <tr>
                    <th style={{ ...st.th, width: 48, textAlign: 'center' }}>#</th>
                    <th style={{ ...st.th, textAlign: 'left' }}>Team</th>
                    <th style={{ ...st.th, width: 90, textAlign: 'right' }}>{stableford ? 'Points' : 'To Par'}</th>
                    <th style={{ ...st.th, width: 70, textAlign: 'right' }}>Back</th>
                    <th style={{ ...st.th, width: 70, textAlign: 'right' }}>Best Hole</th>
                    <th style={{ ...st.th, width: 70, textAlign: 'right' }}>Best Score</th>
                    <th style={{ ...st.th, width: 80, textAlign: 'right' }}>Gross</th>
                    <th style={{ ...st.th, width: 70, textAlign: 'right' }}>Thru</th>
                  </tr>
                </thead>
                <tbody>
                  {standings.map((entry, i) => (
                    <ScoresRow key={entry.teamId} entry={entry} index={i} tvMode={tvMode} stableford={stableford} />
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Final standings, then the winners. Normal mode only: the TV board
              auto-scrolls the table and has no room for a second panel. */}
          {!tvMode && isCompleted && (
            <div style={{ marginTop: '1.5rem' }}>
              <AwardsCard awards={awards} />
            </div>
          )}
        </main>

        {/* ── FOOTER (normal mode) ── */}
        {/* The back link moved into the header; the footer keeps the freshness
            meta so "Updated Ns ago" still sits under the board. */}
        {!tvMode && (
          <footer style={nm.footer}>
            <div style={nm.footerInner}>
              <UpdatedAgo
                lastUpdated={lastUpdated}
                connected={connected}
                fetchError={fetchError}
                tvMode={false}
              />
            </div>
          </footer>
        )}

        {/* ── TV STATUS BAR ── */}
        {tvMode && (
          <div style={tv.statusBar}>
            <UpdatedAgo
              lastUpdated={lastUpdated}
              connected={connected}
              fetchError={fetchError}
              tvMode={true}
            />
          </div>
        )}

      </div>
    </>
  );
}
