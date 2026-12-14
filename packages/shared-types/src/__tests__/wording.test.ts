import { describe, it, expect } from 'vitest';
import { possessive, countLabel } from '../wording';

describe('possessive', () => {
  it("adds 's to a name not ending in s", () => {
    expect(possessive('Ashley')).toBe("Ashley's");
    expect(possessive('Eagle Eyez')).toBe("Eagle Eyez's");
  });
  it('adds a bare apostrophe to a name ending in s', () => {
    expect(possessive('Birdie Hunters')).toBe("Birdie Hunters'");
    expect(possessive('Putt Pirates ')).toBe("Putt Pirates'");
    expect(possessive('THE BOGEY BROS')).toBe("THE BOGEY BROS'");
  });
});

describe('countLabel', () => {
  it('uses the singular only for exactly one', () => {
    expect(countLabel(1, 'stroke')).toBe('1 stroke');
    expect(countLabel(0, 'stroke')).toBe('0 strokes');
    expect(countLabel(4, 'stroke')).toBe('4 strokes');
  });
  it('takes an irregular plural', () => {
    expect(countLabel(2, 'birdie putt', 'birdie putts')).toBe('2 birdie putts');
  });
});
