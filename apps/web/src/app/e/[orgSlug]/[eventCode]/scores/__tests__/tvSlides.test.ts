import { describe, it, expect } from 'vitest';
import { activeTvSlide, nextTvSlide } from '../tvSlides';

const base = { requested: 'winners' as const, tvMode: true, completed: true, hasWinners: true, hasStandings: true };

describe('activeTvSlide (AW1)', () => {
  it('rotates on a completed TV board with winners', () => {
    expect(activeTvSlide(base)).toBe('winners');
    expect(activeTvSlide({ ...base, requested: 'standings' })).toBe('standings');
  });

  it('is the standings alone before the event is Completed', () => {
    expect(activeTvSlide({ ...base, completed: false })).toBe('standings');
  });

  it('is the standings alone when nothing was won', () => {
    expect(activeTvSlide({ ...base, hasWinners: false })).toBe('standings');
  });

  it('never rotates outside TV mode — the page shows the AwardsCard instead', () => {
    expect(activeTvSlide({ ...base, tvMode: false })).toBe('standings');
  });

  it('holds on the winners when there is no table to hand back to', () => {
    expect(activeTvSlide({ ...base, requested: 'standings', hasStandings: false })).toBe('winners');
  });

  it('alternates', () => {
    expect(nextTvSlide('standings')).toBe('winners');
    expect(nextTvSlide('winners')).toBe('standings');
  });
});
