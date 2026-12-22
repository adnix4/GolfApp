import { describe, it, expect } from 'vitest';
import {
  sumPlayerShots, resolveGrossScore, needsAceConfirmation, aceGolferIds, parseStoredShots, buildShotsJson, storedShotTotal,
  storedSplit, applySplitTap, holeFullySplit,
} from '../lib/scoring';
import { scoringRules } from '@gfp/shared-types';

describe('sumPlayerShots', () => {
  it('adds every golfer on the hole', () => {
    expect(sumPlayerShots({ a: 4, b: 5, c: 3 })).toBe(12);
  });

  it('treats undefined and empty as zero', () => {
    expect(sumPlayerShots(undefined)).toBe(0);
    expect(sumPlayerShots({})).toBe(0);
  });
});

describe('resolveGrossScore — Scramble', () => {
  // U1 regression: this is the case that was broken. With a score already on
  // the hole, the old `existingGross ?? total` returned the stale gross, so
  // the team total never moved as strokes were entered.
  it('lets the strokes drive the team score even when a gross already exists', () => {
    expect(resolveGrossScore('Scramble', { a: 4, b: 5 }, 12)).toBe(9);
  });

  it('sums the strokes when no gross exists yet', () => {
    expect(resolveGrossScore('Scramble', { a: 4, b: 5 }, null)).toBe(9);
  });

  it('updates as each golfer is entered', () => {
    expect(resolveGrossScore('Scramble', { a: 4 }, null)).toBe(4);
    expect(resolveGrossScore('Scramble', { a: 4, b: 5 }, null)).toBe(9);
    expect(resolveGrossScore('Scramble', { a: 4, b: 5, c: 3 }, null)).toBe(12);
  });

  it('keeps a directly-entered score when no strokes are recorded', () => {
    expect(resolveGrossScore('Scramble', {}, 5)).toBe(5);
    expect(resolveGrossScore('Scramble', undefined, 5)).toBe(5);
  });

  it('returns null when there is nothing to save', () => {
    expect(resolveGrossScore('Scramble', {}, null)).toBeNull();
    expect(resolveGrossScore('Scramble', undefined, undefined)).toBeNull();
  });
});

// U8: the format picked for the event decides what the strokes add up to.
describe('resolveGrossScore — own-ball formats', () => {
  const foursome = { a: 4, b: 5, c: 5, d: 6 };

  it('Best Ball takes the lowest golfer, not the sum', () => {
    expect(resolveGrossScore('BestBall', foursome, null)).toBe(4);
    // and ignores a stale gross, like the scramble path
    expect(resolveGrossScore('BestBall', foursome, 20)).toBe(4);
  });

  it('Stroke and Stableford store the aggregate on the team row', () => {
    expect(resolveGrossScore('Stroke', foursome, null)).toBe(20);
    expect(resolveGrossScore('Stableford', foursome, null)).toBe(20);
  });

  it('keeps a directly-entered score when no strokes are recorded', () => {
    expect(resolveGrossScore('BestBall', {}, 5)).toBe(5);
  });

  it("follows the organizer's options: balls counted on the hole, the per-hole cap", () => {
    const twoBalls = scoringRules('BestBall', 'None', 'Two');
    expect(resolveGrossScore(twoBalls, foursome, null, 1, 4)).toBe(9);
    const oneTwoThree = scoringRules('BestBall', 'None', 'OneTwoThree');
    expect(resolveGrossScore(oneTwoThree, foursome, null, 3, 4)).toBe(14);
    const capped = scoringRules('Stroke', 'DoubleBogey');
    expect(resolveGrossScore(capped, { a: 4, b: 9 }, null, 1, 4)).toBe(10);
  });
});

describe('aceGolferIds', () => {
  it('names the golfers whose own ball went in with one', () => {
    expect(aceGolferIds('BestBall', { a: 1, b: 4 })).toEqual(['a']);
    expect(aceGolferIds('Stroke', { a: 3, b: 1 })).toEqual(['b']);
  });

  it('has no individual aces in a scramble — the team ball is the ace', () => {
    expect(aceGolferIds('Scramble', { a: 1 })).toEqual([]);
  });
});

describe('needsAceConfirmation', () => {
  it('asks before announcing a scramble ace', () => {
    expect(needsAceConfirmation(true, 'Scramble', 1)).toBe(true);
  });

  it('stays out of the way on an ordinary hole', () => {
    expect(needsAceConfirmation(true, 'Scramble', 3)).toBe(false);
    expect(needsAceConfirmation(true, 'Scramble', 4)).toBe(false);
  });

  // Reopening publishes nothing and can never raise an alert, so a hole sitting
  // at 1 stroke mid-entry must not prompt on "Edit Score".
  it('never prompts when reopening a hole', () => {
    expect(needsAceConfirmation(false, 'Scramble', 1)).toBe(false);
    expect(needsAceConfirmation(false, 'Stroke', 5, { a: 1, b: 4 })).toBe(false);
  });

  it('does not prompt on a hole with no score', () => {
    expect(needsAceConfirmation(true, 'Scramble', null)).toBe(false);
    expect(needsAceConfirmation(true, 'Scramble', undefined)).toBe(false);
    expect(needsAceConfirmation(true, 'Scramble', 0)).toBe(false);
  });

  // U8: an aggregate Stroke row is never 1, and a Scramble "1 shot used" by
  // one golfer is not an ace — only an own ball at 1 is.
  it('prompts on a golfer ace in an own-ball format even though the team row is not 1', () => {
    expect(needsAceConfirmation(true, 'Stroke', 9, { a: 1, b: 4, c: 4 })).toBe(true);
    expect(needsAceConfirmation(true, 'Stableford', 5, { a: 1, b: 4 })).toBe(true);
  });

  it('does not prompt when no golfer is at 1', () => {
    expect(needsAceConfirmation(true, 'BestBall', 3, { a: 3, b: 4 })).toBe(false);
  });

  it('does not treat one golfer’s single used shot in a scramble as an ace', () => {
    expect(needsAceConfirmation(true, 'Scramble', 4, { a: 1, b: 2, c: 1 })).toBe(false);
  });
});

describe('stored per-golfer shots (phone split or desk total)', () => {
  const phone = { drive: 1, approach: 2, putt: 1 };

  it('reads totals from both shapes and skips what it cannot read', () => {
    const { totals, entries } = parseStoredShots(JSON.stringify({ ann: phone, bo: 3, cal: 0, dee: 'x' }));
    expect(totals).toEqual({ ann: 4, bo: 3 });
    expect(entries).toEqual({ ann: phone, bo: 3 });
    expect(parseStoredShots('not json').totals).toEqual({});
    expect(parseStoredShots(null).totals).toEqual({});
    expect(storedShotTotal({ putt: 2 })).toBe(2);
  });

  it('saves the edited golfer as a desk total and keeps teammates’ phone splits', () => {
    const { entries } = parseStoredShots(JSON.stringify({ ann: phone, bo: 3 }));
    const json = buildShotsJson({ ann: 4, bo: 2 }, entries, 'bo');
    expect(JSON.parse(json!)).toEqual({ ann: phone, bo: 2 });
  });

  it('turns an edited phone golfer into a desk total', () => {
    const { entries } = parseStoredShots(JSON.stringify({ ann: phone }));
    expect(JSON.parse(buildShotsJson({ ann: 5 }, entries, 'ann')!)).toEqual({ ann: 5 });
  });

  it('saves nothing once every golfer is back at zero', () => {
    expect(buildShotsJson({ ann: 0 }, { ann: 1 }, 'ann')).toBeUndefined();
  });
});

describe('drive / approach / putt split typed at the desk (AW2)', () => {
  const phone = { drive: 1, approach: 2, putt: 1 };

  it('reads a split with missing parts as 0, and none from a plain total', () => {
    expect(storedSplit({ putt: 2 })).toEqual({ drive: 0, approach: 0, putt: 2 });
    expect(storedSplit(phone)).toEqual(phone);
    expect(storedSplit(3)).toBeNull();
    expect(storedSplit(undefined)).toBeNull();
  });

  it('a tap moves one part and the golfer total follows', () => {
    const next = applySplitTap({ ann: 4 }, { ann: phone }, 'ann', 'putt', 1)!;
    expect(next.entries.ann).toEqual({ drive: 1, approach: 2, putt: 2 });
    expect(next.totals.ann).toBe(5);
  });

  it('starts a golfer who had a typed total from an empty split, replacing it', () => {
    const next = applySplitTap({ bo: 3 }, { bo: 3 }, 'bo', 'drive', 1)!;
    expect(next.entries.bo).toEqual({ drive: 1, approach: 0, putt: 0 });
    expect(next.totals.bo).toBe(1);
  });

  it('leaves teammates as they were', () => {
    const next = applySplitTap({ ann: 4, bo: 3 }, { ann: phone, bo: 3 }, 'ann', 'drive', -1)!;
    expect(next.entries.bo).toBe(3);
    expect(next.totals.bo).toBe(3);
  });

  it('removes a golfer whose split is back to zero', () => {
    const next = applySplitTap({ cal: 1 }, { cal: { drive: 1, approach: 0, putt: 0 } }, 'cal', 'drive', -1)!;
    expect(next.totals).toEqual({});
    expect(next.entries).toEqual({});
  });

  it('changes nothing below zero or above the stroke cap', () => {
    expect(applySplitTap({}, {}, 'ann', 'putt', -1)).toBeNull();
    expect(applySplitTap({ ann: 20 }, { ann: { drive: 0, approach: 18, putt: 2 } }, 'ann', 'putt', 1)).toBeNull();
  });

  it("stops at the event's per-hole limit when there is one (U8)", () => {
    const atCap = { ann: { drive: 1, approach: 4, putt: 1 } };
    expect(applySplitTap({ ann: 6 }, atCap, 'ann', 'putt', 1, 6)).toBeNull();
    expect(applySplitTap({ ann: 6 }, atCap, 'ann', 'putt', -1, 6)?.totals).toEqual({ ann: 5 });
  });

  it('saves the new split and keeps it on the golfer that was tapped', () => {
    const next = applySplitTap({ ann: 4, bo: 2 }, { ann: phone, bo: 2 }, 'bo', 'approach', 1)!;
    const json = buildShotsJson(next.totals, next.entries, null);
    expect(JSON.parse(json!)).toEqual({ ann: phone, bo: { drive: 0, approach: 1, putt: 0 } });
  });

  it('a hole is fully split only when every golfer with strokes has a split', () => {
    expect(holeFullySplit({ ann: 4, bo: 1 }, { ann: phone, bo: { putt: 1 } })).toBe(true);
    expect(holeFullySplit({ ann: 4, bo: 2 }, { ann: phone, bo: 2 })).toBe(false);
    expect(holeFullySplit({}, {})).toBe(false);
    expect(holeFullySplit(undefined, undefined)).toBe(false);
  });
});
