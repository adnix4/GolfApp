// The scoreboard marquee's content, kept free of React so its rules are
// testable (problemList T10). EventTicker renders these cells; see the
// component for why there is one combined track (U2 + U3).
// formatCents, not formatCentsShort: this can end up on a projector, and a
// five-figure lot reading "$25000.00" without grouping is hard to take in at a
// glance. Matches the event page's fundraising totals.
import { formatCents, isDonationItem } from '@gfp/shared-types';
import type { PublicAuctionItem, PublicEventData } from '@/lib/api';

export type Cell =
  | { kind: 'heading'; key: string; text: string }
  | { kind: 'gap';     key: string }
  | { kind: 'sponsor'; key: string; name: string; logoUrl: string; tagline: string | null }
  | { kind: 'lot';     key: string; title: string; label: string; amount: string;
      photoUrl: string | null };

export function buildCells(
  sponsors: PublicEventData['sponsors'],
  auctionItems: PublicAuctionItem[],
): Cell[] {
  const sponsorCells: Cell[] = sponsors.map((s, i) => ({
    kind:    'sponsor',
    key:     `s${i}-${s.name}`,
    name:    s.name,
    logoUrl: s.logoUrl,
    tagline: s.tagline,
  }));

  const lotCells: Cell[] = auctionItems.map(item => {
    const donation = isDonationItem(item.auctionType);
    return {
      kind:   'lot',
      key:    `a-${item.id}`,
      title:  item.title,
      // A Fund-a-Need has no "current bid" to beat — pledges stack — so quoting
      // one would invite people to try to top it.
      //
      // The label is the fallback for a lot with no photo. Where there IS one,
      // the thumbnail takes its place: a picture of the item sells it across a
      // ballroom better than the words "Bidding now", and the price beside it
      // already says the lot is live.
      label:  donation ? 'Fund a need' : 'Bidding now',
      // The small copy when there is one (U7f): the ticker shows this at
      // 64x44, and the full photo can be a 2048px PNG.
      photoUrl: item.photoThumbnailUrls?.[0] ?? item.photoUrls?.[0] ?? null,
      amount: donation
        ? `${formatCents(item.totalRaisedCents)} raised${
            item.goalCents ? ` of ${formatCents(item.goalCents)}` : ''}`
        : item.currentHighBidCents > 0
          ? `Current bid ${formatCents(item.currentHighBidCents)}`
          : 'Open for bids',
    };
  });

  // Two announced runs rather than one undifferentiated stream: a heading tells
  // the room what it's looking at, which is what makes the sponsor run read as
  // thanks and the lot run read as a call to bid. Each section is omitted whole
  // when it's empty — no heading over nothing.
  const cells: Cell[] = [];

  if (sponsorCells.length > 0) {
    cells.push({ kind: 'heading', key: 'h-sponsors', text: 'Thank You to Our Sponsors' });
    cells.push(...sponsorCells);
  }

  if (lotCells.length > 0) {
    if (cells.length > 0) cells.push({ kind: 'gap', key: 'g-mid' });
    cells.push({ kind: 'heading', key: 'h-lots', text: 'Bid on These Items' });
    cells.push(...lotCells);
  }

  // Trailing gap so the wrap — last lot straight into the repeated sponsor
  // heading — gets the same breathing room as the seam in the middle.
  if (cells.length > 0) cells.push({ kind: 'gap', key: 'g-end' });

  return cells;
}

// ── LOOP LENGTH (U7e) ─────────────────────────────────────────────────────────

/**
 * How long one full loop of the strip should take. A sponsor waits a whole
 * loop between appearances, so this is the wait the room sees. The strip used
 * to give every cell a flat 6 s, so a typical event (4 sponsors, 8 lots) ran a
 * ~96 s loop and the last sponsor in it waited over a minute and a half.
 */
export const TICKER_TARGET_CYCLE_S = 60;
/** Never slower than the old flat rate: a short strip shouldn't crawl. */
export const TICKER_MAX_SECONDS_PER_CELL = 6;
/**
 * Never faster than this, however long the list. At 3.5 s a TV-sized cell
 * moves about 110 px/s, which still leaves each one on a 1080p screen for
 * over 15 s. Past ~17 cells the loop grows again rather than turning into a
 * blur; splitting sponsors and lots into two tracks is the next step if one
 * ever needs to.
 */
export const TICKER_MIN_SECONDS_PER_CELL = 3.5;
export const TICKER_MIN_DURATION_S = 20;

/**
 * Seconds for one loop. Counts headings, sponsors and lots; the section gaps
 * are spacing, and counting them as cells (as the old formula did) lengthened
 * the loop without putting anything more on screen.
 */
export function tickerDurationS(cells: Cell[]): number {
  const content = cells.filter(c => c.kind !== 'gap').length;
  if (content === 0) return TICKER_MIN_DURATION_S;
  const perCell = Math.min(
    TICKER_MAX_SECONDS_PER_CELL,
    Math.max(TICKER_MIN_SECONDS_PER_CELL, TICKER_TARGET_CYCLE_S / content),
  );
  return Math.max(TICKER_MIN_DURATION_S, Math.round(content * perCell));
}
