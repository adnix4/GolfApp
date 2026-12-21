/**
 * Which panel the TV board shows (AW1).
 *
 * Once the event is Completed and something was won, the board alternates the
 * final standings with the winners, switching each time the panel on screen
 * finishes a pass of the auto-scroll (tvAutoScroll's cycleEnded) so neither is
 * cut off mid-scroll. Before then, or with nothing won, it is the standings
 * alone, as it always was.
 */
export type TvSlide = 'standings' | 'winners';

export function activeTvSlide(o: {
  /** The slide the rotation last asked for. */
  requested:    TvSlide;
  tvMode:       boolean;
  completed:    boolean;
  hasWinners:   boolean;
  /** False while no scores were submitted: the standings slide is just "No scores". */
  hasStandings: boolean;
}): TvSlide {
  if (!o.tvMode || !o.completed || !o.hasWinners) return 'standings';
  // An empty table has no pass to finish, so it would never hand over.
  if (!o.hasStandings) return 'winners';
  return o.requested;
}

/** The slide after `current` finishes its pass. */
export const nextTvSlide = (current: TvSlide): TvSlide =>
  current === 'standings' ? 'winners' : 'standings';
