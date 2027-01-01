/// <reference types="node" />  // reads the phone/API contract fixture
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRepeatFilter, decodeQrPayload, readScan } from '../lib/qrUtils';

// Helper: create a valid base64 QR payload matching the mobile scorecard format
function makePayload(overrides: Record<string, unknown> = {}): string {
  const data = {
    tid: 'team-uuid-123',
    tn:  'Eagles',
    ec:  'ABCD1234',
    scores: [4, 3, 5],   // 3 holes
    ts:  1_700_000_000,
    ...overrides,
  };
  return btoa(JSON.stringify(data));
}

describe('decodeQrPayload', () => {
  // ── Happy path ────────────────────────────────────────────────────────────

  it('decodes a valid payload', () => {
    const result = decodeQrPayload(makePayload());
    expect(result).not.toBeNull();
    expect(result!.teamId).toBe('team-uuid-123');
    expect(result!.teamName).toBe('Eagles');
    expect(result!.eventCode).toBe('ABCD1234');
    expect(result!.holeCount).toBe(3);
    expect(result!.ts).toBe(1_700_000_000);
  });

  it('trims leading and trailing whitespace from the raw input', () => {
    const result = decodeQrPayload('  ' + makePayload() + '  ');
    expect(result).not.toBeNull();
    expect(result!.teamId).toBe('team-uuid-123');
  });

  it('falls back to teamId when tn (teamName) is missing', () => {
    const raw = makePayload({ tn: undefined });
    const result = decodeQrPayload(raw);
    expect(result!.teamName).toBe('team-uuid-123');
  });

  it('sets ts to 0 when timestamp is not included', () => {
    const raw = makePayload({ ts: undefined });
    const result = decodeQrPayload(raw);
    expect(result!.ts).toBe(0);
  });

  it('includes part and total when present (multi-part QR)', () => {
    const raw = makePayload({ part: 2, total: 3 });
    const result = decodeQrPayload(raw);
    expect(result!.part).toBe(2);
    expect(result!.total).toBe(3);
  });

  it('leaves part and total undefined when not in payload', () => {
    const result = decodeQrPayload(makePayload());
    expect(result!.part).toBeUndefined();
    expect(result!.total).toBeUndefined();
  });

  it('counts the correct number of holes from the scores array', () => {
    const tenHoles = Array(10).fill(4);
    const result = decodeQrPayload(makePayload({ scores: tenHoles }));
    expect(result!.holeCount).toBe(10);
  });

  // ── Missing required fields → null ────────────────────────────────────────

  it('returns null when tid (teamId) is missing', () => {
    expect(decodeQrPayload(makePayload({ tid: undefined }))).toBeNull();
  });

  it('returns null when ec (eventCode) is missing', () => {
    expect(decodeQrPayload(makePayload({ ec: undefined }))).toBeNull();
  });

  it('returns null when scores is missing', () => {
    expect(decodeQrPayload(makePayload({ scores: undefined }))).toBeNull();
  });

  it('returns null when scores is not an array', () => {
    expect(decodeQrPayload(makePayload({ scores: 'not-an-array' }))).toBeNull();
  });

  // ── Malformed input → null ────────────────────────────────────────────────

  it('returns null for a completely invalid string', () => {
    expect(decodeQrPayload('NOTVALIDBASE64!!!!')).toBeNull();
  });

  it('returns null for a valid base64 that is not JSON', () => {
    expect(decodeQrPayload(btoa('hello world'))).toBeNull();
  });

  it('returns null for an empty string', () => {
    expect(decodeQrPayload('')).toBeNull();
  });

  it('returns null for whitespace-only input', () => {
    expect(decodeQrPayload('   ')).toBeNull();
  });
});

describe('readScan', () => {
  const token = `${'aB3_-xYz'.repeat(5)}abc.${'Qw9-_zXcVbN'.repeat(2)}`;

  it('tells a check-in code from a scorecard', () => {
    expect(readScan(` ${token}\n`)).toEqual({ kind: 'checkin', token });
    const payload = makePayload();
    expect(readScan(payload)).toMatchObject({ kind: 'scorecard', payload, card: { teamName: 'Eagles' } });
  });

  it("reads the phone's own payload, accents included", () => {
    const [part1, part2] = readFileSync(
      resolve(__dirname, '../../../api-tests/Fixtures/qr-payload-v1.txt'), 'utf8').split(/\r?\n/);
    expect(readScan(part1)).toMatchObject({ kind: 'scorecard', card: { teamName: 'Les Aigles Dorés', part: 1, total: 2 } });
    expect(readScan(part2)).toMatchObject({ kind: 'scorecard', card: { part: 2, total: 2 } });
  });

  it('refuses anything else', () => {
    for (const other of ['', 'https://example.com/e/acme/GALA0001', 'GALA0001', token.slice(1), token + 'x']) {
      expect(readScan(other)).toBeNull();
    }
  });
});

describe('createRepeatFilter', () => {
  it('passes a code once while it stays in view, and again after it leaves', () => {
    const isNew = createRepeatFilter(1000);
    expect(isNew('a', false, 0)).toBe(true);
    for (let t = 100; t <= 5000; t += 100) expect(isNew('a', false, t)).toBe(false);
    expect(isNew('a', false, 5900)).toBe(false);
    expect(isNew('a', false, 7000)).toBe(true);
  });

  it('passes a different code at once', () => {
    const isNew = createRepeatFilter(1000);
    expect(isNew('a', false, 0)).toBe(true);
    expect(isNew('b', false, 100)).toBe(true);
  });

  it('keeps the code being handled from counting twice, and a new one from being lost', () => {
    const isNew = createRepeatFilter(1000);
    expect(isNew('a', false, 0)).toBe(true);
    for (let t = 500; t <= 4000; t += 500) expect(isNew('a', true, t)).toBe(false);
    expect(isNew('a', false, 4500)).toBe(false);   // still held up after the answer
    expect(isNew('b', true, 4600)).toBe(false);
    expect(isNew('b', false, 4700)).toBe(true);
  });
});
