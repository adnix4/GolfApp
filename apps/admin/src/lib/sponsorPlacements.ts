import type { SponsorPlacements } from './api';

/**
 * Builds the placements object the sponsor form saves.
 *
 * The API replaces the sponsor's whole placements object on every save.
 * Starting from the existing placements keeps the settings the form does not
 * show (leaderboard, emailHeader), so a save cannot silently undo them
 * (problemList U7(b)).
 *
 * `showPublicly` is the form's "Show on public pages" switch; it writes
 * `landingPage`, which hides the sponsor from the public event page's banner
 * and the live scores / TV ticker when false. Left out, the stored value is
 * kept as is.
 */
export function mergeSponsorPlacements(
  existing: SponsorPlacements | null | undefined,
  holeNumbers: number[],
  showPublicly?: boolean,
): SponsorPlacements {
  return {
    ...(existing ?? {}),
    holeNumbers,
    ...(showPublicly === undefined ? {} : { landingPage: showPublicly }),
  };
}

/**
 * Whether a sponsor appears on the public pages. Opt-out, like the API's
 * EventService.IsLandingPageSponsor: only an explicit `landingPage: false`
 * hides it, so sponsors saved before the switch existed stay public.
 */
export function showsPublicly(placements: SponsorPlacements | null | undefined): boolean {
  return placements?.landingPage !== false;
}
