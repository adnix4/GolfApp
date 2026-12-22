import { describe, expect, it } from 'vitest';
import { formatLine } from '../formatLine';

describe('formatLine (U8)', () => {
  it('names the format alone when no option is set', () => {
    expect(formatLine({ format: 'BestBall' })).toBe('Best Ball');
    expect(formatLine({ format: 'Stroke', maxHoleScore: 'None', bestBallRule: 'One' })).toBe('Stroke Play');
  });

  it('adds the balls counted and the cap', () => {
    expect(formatLine({ format: 'BestBall', maxHoleScore: 'DoublePar', bestBallRule: 'Two' }))
      .toBe('Best Ball · 2 best balls count · pick up at double par');
  });

  it('ignores a balls-counted rule off Best Ball', () => {
    expect(formatLine({ format: 'Scramble', maxHoleScore: 'DoubleBogey', bestBallRule: 'Three' }))
      .toBe('Scramble · pick up at double bogey');
  });

  it('falls back to title case for a format it does not know', () => {
    expect(formatLine({ format: 'shamble_plus' })).toBe('Shamble Plus');
  });
});
