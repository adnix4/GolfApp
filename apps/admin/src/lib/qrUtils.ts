export interface DecodedQrPayload {
  teamId:    string;
  teamName:  string;
  eventCode: string;
  holeCount: number;
  ts:        number;
  part?:     number;
  total?:    number;
}

/**
 * Decodes a base64-encoded QR payload from the mobile scorecard.
 * Returns null when the payload is malformed or missing required fields.
 */
export function decodeQrPayload(raw: string): DecodedQrPayload | null {
  try {
    // atob gives one character per byte; the phone encodes UTF-8 (team names have accents).
    const bytes  = Uint8Array.from(atob(raw.trim()), ch => ch.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed.tid || !parsed.ec || !Array.isArray(parsed.scores)) return null;
    return {
      teamId:    parsed.tid,
      teamName:  parsed.tn ?? parsed.tid,
      eventCode: parsed.ec,
      holeCount: parsed.scores.length,
      ts:        parsed.ts ?? 0,
      part:      parsed.part,
      total:     parsed.total,
    };
  } catch {
    return null;
  }
}

/** What staff can scan on the Scan tab. */
export type ScannedCode =
  | { kind: 'checkin';   token: string }
  | { kind: 'scorecard'; payload: string; card: DecodedQrPayload };

// A golfer's check-in token: signed data, a dot, and its signature (CheckInToken.cs).
// The server checks the signature; this only tells the two kinds of code apart.
const CHECK_IN_TOKEN = /^[\w-]{43}\.[\w-]{22}$/;

/** Which of our codes this is, or null for anything else. */
export function readScan(raw: string): ScannedCode | null {
  const text = raw.trim();
  if (CHECK_IN_TOKEN.test(text)) return { kind: 'checkin', token: text };
  const card = decodeQrPayload(text);
  return card && { kind: 'scorecard', payload: text, card };
}

/**
 * The camera reads the same code several times a second. This passes a code on
 * once, and again only after it has been out of view for `quietMs`.
 *
 * While `paused` (the last scan is still being handled) a new code is ignored
 * without being remembered, so it still counts when scanning resumes. The code
 * being handled keeps its place, or holding it in view would scan it twice.
 */
export function createRepeatFilter(quietMs = 2500) {
  let last = '';
  let seenAt = -Infinity;
  return (text: string, paused: boolean, now: number): boolean => {
    if (text === last && now - seenAt <= quietMs) { seenAt = now; return false; }
    if (paused) return false;
    last = text; seenAt = now;
    return true;
  };
}
