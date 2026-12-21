import { describe, it, expect } from 'vitest';
import { ECO_GREEN_DEFAULT, buildThemeContext, getContrastRatio, status } from '@gfp/theme';
import { chipSpeech, formatToPar, spokenToPar, toParColor } from '../lib/toPar';


describe('formatToPar', () => {
  it('writes even par as E, not 0', () => {
    expect(formatToPar(0)).toBe('E');
  });

  it('signs over-par scores', () => {
    expect(formatToPar(1)).toBe('+1');
    expect(formatToPar(12)).toBe('+12');
  });

  it('keeps the minus on under-par scores', () => {
    expect(formatToPar(-1)).toBe('-1');
    expect(formatToPar(-4)).toBe('-4');
  });

  // Nothing scored yet is not "+0" — there is no comparison to make.
  it('shows a dash when there is no score', () => {
    expect(formatToPar(null)).toBe('—');
  });
});

describe('toParColor', () => {
  const theme = buildThemeContext(ECO_GREEN_DEFAULT);

  it('greens an under-par score and reds an over-par one', () => {
    expect(toParColor(-2, theme)).toBe(theme.statusText.success);
    expect(toParColor(3, theme)).toBe(theme.statusText.danger);
  });

  // The status FILLS (#27ae60, #e74c3c) were used here and are 2.87 / 3.82:1.
  it('is readable as text on white', () => {
    expect(getContrastRatio(toParColor(-1, theme), '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(getContrastRatio(toParColor(1, theme), '#ffffff')).toBeGreaterThanOrEqual(4.5);
  });

  // AX8: on a grey surface at the save gate's floor the fixed shades fail.
  it('is readable on a dull surface', () => {
    const grey = buildThemeContext({ ...ECO_GREEN_DEFAULT, surface: '#a8a8a8' });
    expect(getContrastRatio(toParColor(-1, grey), '#a8a8a8')).toBeGreaterThanOrEqual(4.5);
    expect(getContrastRatio(toParColor(1, grey), '#a8a8a8')).toBeGreaterThanOrEqual(4.5);
  });

  it('mutes even par and no score', () => {
    expect(toParColor(0, theme)).toBe(theme.mutedText);
    expect(toParColor(null, theme)).toBe(theme.mutedText);
  });

  // The theming contract keeps these two away from the brand colours: a
  // primary must never make "under par" read as a warning.
  it('stays green and red whatever the brand', () => {
    const red = buildThemeContext({ ...ECO_GREEN_DEFAULT, primary: '#8b0000', action: '#ff00ff' });
    expect(toParColor(-1, red)).toBe(status.successText);
    expect(toParColor(1, red)).toBe(status.dangerText);
  });
});

describe('spokenToPar', () => {
  it('reads even, under and over par in words', () => {
    expect(spokenToPar(0)).toBe('even par');
    expect(spokenToPar(-2)).toBe('2 under par');
    expect(spokenToPar(1)).toBe('1 over par');
  });
});

describe('chipSpeech', () => {
  it('reads a score with its to-par', () => expect(chipSpeech('Score', '7', 2)).toBe('Score 7, 2 over par'));
  it('reads an empty score', () => expect(chipSpeech('Score', '—', null)).toBe('Score: none yet'));
  it('spells out the hole handicap', () => expect(chipSpeech('HCP', '2')).toBe('Hole handicap 2'));
  it('reads yardages as tees and yards', () => expect(chipSpeech('White', '500y')).toBe('White tees, 500 yards'));
  it('reads plain chips as label and value', () => {
    expect(chipSpeech('Through', '3')).toBe('Through 3');
    expect(chipSpeech('Round', '30', -2)).toBe('Round 30, 2 under par');
  });
});
