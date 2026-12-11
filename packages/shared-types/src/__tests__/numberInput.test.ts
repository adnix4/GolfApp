import { describe, it, expect } from 'vitest';
import { checkNumber, NUMBER_LIMITS } from '../numberInput';
import { describeFailure } from '../popup';
import { parseApiError } from '../apiClient';

const rounds = { label: 'Total rounds', ...NUMBER_LIMITS.seasonRounds, integer: true, required: true };
const hcp    = { label: 'Handicap', ...NUMBER_LIMITS.handicapIndex };

describe('checkNumber', () => {
  it('accepts a value inside the range', () => {
    expect(checkNumber('18', rounds)).toEqual({ value: 18, error: null });
    expect(checkNumber(' 12.4 ', hcp)).toEqual({ value: 12.4, error: null });
  });

  it('accepts the range ends exactly', () => {
    expect(checkNumber('1', rounds).error).toBeNull();
    expect(checkNumber('52', rounds).error).toBeNull();
    expect(checkNumber('0', hcp).error).toBeNull();
    expect(checkNumber('54', hcp).error).toBeNull();
  });

  it('says when a value is out of range, with the range', () => {
    expect(checkNumber('0', rounds).error).toBe('Total rounds must be between 1 and 52.');
    expect(checkNumber('53', rounds).error).toBe('Total rounds must be between 1 and 52.');
    expect(checkNumber('-1', hcp).error).toBe('Handicap must be between 0 and 54.');
    expect(checkNumber('54.1', hcp).error).toBe('Handicap must be between 0 and 54.');
  });

  it('adds the unit to the range when given', () => {
    const rule = { label: 'Tee interval', ...NUMBER_LIMITS.teeIntervalMinutes, integer: true, unit: 'minutes' };
    expect(checkNumber('90', rule).error).toBe('Tee interval must be between 1 and 60 minutes.');
  });

  it('rejects text that is not a number instead of defaulting it', () => {
    // parseInt('abc') || 18 used to send 18 without a word.
    expect(checkNumber('abc', rounds).error).toBe('Total rounds must be a whole number.');
    expect(checkNumber('12abc', rounds).error).toBe('Total rounds must be a whole number.');
    expect(checkNumber('1e3', hcp).error).toBe('Handicap must be a number.');
    expect(checkNumber('12.5.1', hcp).error).toBe('Handicap must be a number.');
  });

  it('rejects a decimal where a whole number is needed', () => {
    expect(checkNumber('4.5', rounds).error).toBe('Total rounds must be a whole number.');
  });

  it('treats blank as missing: an error only when required', () => {
    expect(checkNumber('', rounds).error).toBe('Total rounds is required.');
    expect(checkNumber('   ', rounds).error).toBe('Total rounds is required.');
    expect(checkNumber('', hcp)).toEqual({ value: null, error: null });
    expect(checkNumber(undefined, hcp)).toEqual({ value: null, error: null });
  });

  it('ignores thousands separators', () => {
    expect(checkNumber('1,000', { label: 'Order', ...NUMBER_LIMITS.auctionDisplayOrder, integer: true }))
      .toEqual({ value: 1000, error: null });
  });
});

describe('API validation errors reach the person who typed the value', () => {
  // The API now answers a rejected field with { error, code: VALIDATION_ERROR, details } (TT13).
  it('shows the API sentence, not the generic "Some entries are invalid"', async () => {
    const res = new Response(JSON.stringify({
      error: 'Gross score must be between 1 and 160.',
      code:  'VALIDATION_ERROR',
      details: { grossScore: ['Gross score must be between 1 and 160.'] },
    }), { status: 400 });

    const err = await parseApiError(res);
    expect(describeFailure(err, { dev: false }).message).toBe('Gross score must be between 1 and 160.');
  });
});
