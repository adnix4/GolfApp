/**
 * Checking a number someone typed into a form (TestingToDoList TT13).
 *
 * Forms used to read number fields with `parseInt(text) || default`, so "abc"
 * or "-3" was silently replaced or sent as-is, and the person only learned
 * something was wrong when the API refused it (or never, when the default was
 * used instead). checkNumber() says exactly what is wrong, in the words the
 * form shows under the field, before anything is sent.
 *
 * The limits match the API's (Common/Validation/InputLimits.cs and the
 * request validators); NUMBER_LIMITS collects the ones forms need.
 */

export interface NumberRule {
  /** How the field is named in a message: "Total rounds". */
  label:     string;
  min:       number;
  max:       number;
  /** Whole numbers only (rounds, holes, minutes, counts). */
  integer?:  boolean;
  /** Blank is an error rather than "not given". */
  required?: boolean;
  /** Appended to the range in the message: "minutes", "golfers". */
  unit?:     string;
}

export interface NumberCheck {
  /** The parsed number, or null when the field was left blank (and may be). */
  value: number | null;
  /** The message to show, or null when the value is fine. */
  error: string | null;
}

const WHOLE   = /^-?\d+$/;
const DECIMAL = /^-?(\d+(\.\d*)?|\.\d+)$/;

/** Checks one typed number against its rule. */
export function checkNumber(text: string | null | undefined, rule: NumberRule): NumberCheck {
  const t = (text ?? '').trim().replace(/,/g, '');
  if (!t) {
    return rule.required
      ? { value: null, error: `${rule.label} is required.` }
      : { value: null, error: null };
  }

  if (!(rule.integer ? WHOLE : DECIMAL).test(t)) {
    return { value: null, error: `${rule.label} must be ${rule.integer ? 'a whole number' : 'a number'}.` };
  }

  const value = Number(t);
  if (value < rule.min || value > rule.max) {
    const unit = rule.unit ? ` ${rule.unit}` : '';
    return { value, error: `${rule.label} must be between ${rule.min} and ${rule.max}${unit}.` };
  }
  return { value, error: null };
}

/** The API's limits for the number fields the forms ask for. */
export const NUMBER_LIMITS = {
  handicapIndex:      { min: 0, max: 54 },
  holeNumber:         { min: 1, max: 18 },
  teamMaxPlayers:     { min: 1, max: 8 },
  leagueFlights:      { min: 1, max: 10 },
  seasonRounds:       { min: 1, max: 52 },
  pairingGroupSize:   { min: 1, max: 5 },
  teeIntervalMinutes: { min: 1, max: 60 },
  eventMaxTeams:      { min: 1, max: 500 },
  auctionDisplayOrder:{ min: 0, max: 10_000 },
  leagueHoleGross:    { min: 1, max: 20 },
} as const;
