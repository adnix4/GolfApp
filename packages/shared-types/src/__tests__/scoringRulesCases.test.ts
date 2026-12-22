import { describe, it, expect } from 'vitest';
import {
  scoringRules, scoringRulesSummary, capShots, teamHoleGross, teamHolePar, countingPlayerIds, maxGolferStrokes, holeCap,
  MAX_HOLE_SCORE_OPTIONS, BEST_BALL_RULE_OPTIONS, MAX_GOLFER_HOLE_STROKES,
} from '../formatScoring';
import table from '../scoringRulesCases.json';

// U8 scoring options. The same table runs against the server's copy
// (apps/api-tests/Scores/ScoringRulesCasesTests.cs), so what the desk and the
// phone preview is what the server stores.

const golfer = (i: number) => `g${i}`;

describe('scoring options match the shared case table', () => {
  for (const c of table.cases) {
    it(c.id, () => {
      const rules = scoringRules(c.format, c.maxHoleScore, c.bestBallRule);
      const raw   = Object.fromEntries(c.shots.map((n, i) => [golfer(i), n]));
      const shots = capShots(rules, c.par, raw);

      expect(c.shots.map((_, i) => shots[golfer(i)])).toEqual(c.capped);
      // A typed gross has nothing to preview: the clients show what was typed
      // and the server applies the cap (C# runs those cases).
      if (!('typedGross' in c)) expect(teamHoleGross(rules, shots, c.hole, c.par)).toBe(c.gross);
      expect(teamHolePar(rules, shots, c.par, c.hole)).toBe(c.teamPar);
      expect(countingPlayerIds(rules, shots, c.hole).map(id => Number(id.slice(1))).sort((a, b) => a - b))
        .toEqual(c.counting);
    });
  }

  it('covers every option', () => {
    for (const cap of MAX_HOLE_SCORE_OPTIONS) expect(table.cases.some(c => c.maxHoleScore === cap)).toBe(true);
    for (const rule of BEST_BALL_RULE_OPTIONS)
      expect(table.cases.some(c => c.format === 'BestBall' && c.bestBallRule === rule)).toBe(true);
  });
});

describe('scoringRules', () => {
  it('reads unknown or missing options as the defaults', () => {
    expect(scoringRules('BestBall')).toEqual({ format: 'BestBall', maxHoleScore: 'None', bestBallRule: 'One' });
    expect(scoringRules('BestBall', 'Quadruple', '7')).toEqual({ format: 'BestBall', maxHoleScore: 'None', bestBallRule: 'One' });
  });
});

describe('maxGolferStrokes', () => {
  it('stops an own ball at the cap and a scramble at the single-ball limit', () => {
    expect(maxGolferStrokes(scoringRules('Stroke', 'DoublePar'), 3)).toBe(6);
    expect(maxGolferStrokes(scoringRules('Scramble', 'DoublePar'), 3)).toBe(MAX_GOLFER_HOLE_STROKES);
    expect(maxGolferStrokes('Stroke', 3)).toBe(MAX_GOLFER_HOLE_STROKES);
  });

  it('never goes past the single-ball limit', () => {
    expect(holeCap(scoringRules('Stroke', 'DoublePar'), 15)).toBe(MAX_GOLFER_HOLE_STROKES);
  });
});

describe('scoringRulesSummary', () => {
  it('is empty at the defaults and names each option otherwise', () => {
    expect(scoringRulesSummary(scoringRules('BestBall'))).toBe('');
    expect(scoringRulesSummary(scoringRules('BestBall', 'DoublePar', 'Two'))).toBe('2 best balls count · pick up at double par');
    expect(scoringRulesSummary(scoringRules('Scramble', 'TripleBogey', 'Two'))).toBe('pick up at triple bogey');
  });
});
