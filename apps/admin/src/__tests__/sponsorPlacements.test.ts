import { describe, it, expect } from 'vitest';
import { mergeSponsorPlacements, showsPublicly } from '../lib/sponsorPlacements';

describe('mergeSponsorPlacements', () => {
  it('keeps the landing-page opt-out when only the holes change', () => {
    const merged = mergeSponsorPlacements({ landingPage: false, holeNumbers: [3] }, [3, 7]);
    expect(merged).toEqual({ landingPage: false, holeNumbers: [3, 7] });
  });

  it('keeps every other placement flag', () => {
    const merged = mergeSponsorPlacements(
      { leaderboard: true, emailHeader: false, landingPage: true, holeNumbers: [1] },
      [],
    );
    expect(merged).toEqual({ leaderboard: true, emailHeader: false, landingPage: true, holeNumbers: [] });
  });

  it('starts from nothing for a new sponsor', () => {
    expect(mergeSponsorPlacements(undefined, [5])).toEqual({ holeNumbers: [5] });
    expect(mergeSponsorPlacements(null, [])).toEqual({ holeNumbers: [] });
  });

  it('does not modify the existing object', () => {
    const existing = { landingPage: false, holeNumbers: [2] };
    mergeSponsorPlacements(existing, [4]);
    expect(existing).toEqual({ landingPage: false, holeNumbers: [2] });
  });
});

describe('the "Show on public pages" switch', () => {
  it('writes landingPage when the switch is given', () => {
    expect(mergeSponsorPlacements({ holeNumbers: [1] }, [1], false)).toEqual({ holeNumbers: [1], landingPage: false });
    expect(mergeSponsorPlacements({ landingPage: false, holeNumbers: [] }, [], true)).toEqual({ holeNumbers: [], landingPage: true });
  });

  it('keeps the other flags when hiding', () => {
    expect(mergeSponsorPlacements({ leaderboard: true, holeNumbers: [2] }, [2], false))
      .toEqual({ leaderboard: true, holeNumbers: [2], landingPage: false });
  });

  // Mirrors the API's opt-out rule (EventService.IsLandingPageSponsor).
  it('treats a sponsor as public unless landingPage is false', () => {
    expect(showsPublicly(undefined)).toBe(true);
    expect(showsPublicly(null)).toBe(true);
    expect(showsPublicly({ holeNumbers: [3] })).toBe(true);
    expect(showsPublicly({ landingPage: true })).toBe(true);
    expect(showsPublicly({ landingPage: false })).toBe(false);
  });
});
