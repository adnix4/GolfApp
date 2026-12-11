import { describe, expect, it } from 'vitest';
import {
  challengeHoleLabel, challengeResultLabel, hasPublicWinners, normalizePublicAwards, winnerLabel,
} from '../awards';

describe('public award winners (AW1)', () => {
  it('normalizes a partial or malformed body', () => {
    expect(normalizePublicAwards(undefined)).toEqual({ final: false, awards: [], challenges: [] });
    expect(normalizePublicAwards({ final: true })).toEqual({ final: true, awards: [], challenges: [] });
    // Anything but a literal true is not final.
    expect(normalizePublicAwards({ final: 'yes' as unknown as boolean }).final).toBe(false);
  });

  it('has winners only when final and something was won', () => {
    expect(hasPublicWinners(null)).toBe(false);
    expect(hasPublicWinners({ final: true, awards: [], challenges: [] })).toBe(false);
    const one = {
      key: 'mvp', name: 'MVP', description: '', playerName: 'Ann Lee', teamName: 'Eagles', display: null,
    };
    expect(hasPublicWinners({ final: false, awards: [one], challenges: [] })).toBe(false);
    expect(hasPublicWinners({ final: true, awards: [one], challenges: [] })).toBe(true);
  });

  it('labels the winner, the hole and the result', () => {
    expect(winnerLabel({ playerName: 'Ann Lee', teamName: 'Eagles' })).toBe('Ann Lee · Eagles');
    expect(winnerLabel({ playerName: '  ', teamName: 'Eagles' })).toBe('Eagles');
    expect(winnerLabel({ playerName: null, teamName: 'Eagles' })).toBe('Eagles');
    expect(challengeHoleLabel(7)).toBe('Hole 7');
    expect(challengeHoleLabel(null)).toBe('All day');
    expect(challengeResultLabel({ value: 4.5, notes: ' 4 ft 6 in ' })).toBe('4.5 · 4 ft 6 in');
    expect(challengeResultLabel({ value: 0, notes: null })).toBe('0');
    expect(challengeResultLabel({ value: null, notes: '' })).toBeNull();
  });
});
