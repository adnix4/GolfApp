import {
  checkNumber, dollarsToCents, centsToDollarsInput, NUMBER_LIMITS,
} from '@gfp/shared-types';
import type { PlatformDefaults, SetupServiceSettings } from '@/lib/api';

/*
 * The Super Admin Settings form (app/(app)/admin/settings.tsx) ↔ the saved
 * defaults for new events and leagues.
 */

/** The form's text fields, as typed. */
export interface FormState {
  format: string; startType: string; holes: number;
  entryFee: string; maxHoleScore: string; bestBallRule: string;
  maxTeams: string; teeInterval: string;
  allowWalkUps: boolean; freeAgentEnabled: boolean; offlineMode: boolean;
  leagueFormat: string; handicapSystem: string; handicapCap: string; maxFlights: string; dues: string;
}

export function toForm(d: PlatformDefaults): FormState {
  const cfg = d.event.config;
  return {
    format: d.event.format, startType: d.event.startType, holes: d.event.holes,
    entryFee:     cfg.entryFeeCents ? centsToDollarsInput(cfg.entryFeeCents) : '',
    maxHoleScore: cfg.maxHoleScore ?? 'None',
    bestBallRule: cfg.bestBallRule ?? 'One',
    maxTeams:     cfg.maxTeams != null ? String(cfg.maxTeams) : '',
    teeInterval:  cfg.teeIntervalMinutes != null ? String(cfg.teeIntervalMinutes) : '',
    allowWalkUps: !!cfg.allowWalkUps, freeAgentEnabled: !!cfg.freeAgentEnabled, offlineMode: !!cfg.offlineMode,
    leagueFormat: d.league.format, handicapSystem: d.league.handicapSystem,
    handicapCap:  String(d.league.handicapCap), maxFlights: String(d.league.maxFlights),
    dues:         d.league.duesCents > 0 ? centsToDollarsInput(d.league.duesCents) : '',
  };
}

/** The defaults to save, or the first field problem. Unset options are left out (null). */
export function fromForm(f: FormState): { defaults?: PlatformDefaults; error?: string } {
  const maxTeams = checkNumber(f.maxTeams,    { label: 'Team limit',   ...NUMBER_LIMITS.eventMaxTeams, integer: true });
  if (maxTeams.error) return { error: maxTeams.error };
  const tee      = checkNumber(f.teeInterval, { label: 'Tee interval', ...NUMBER_LIMITS.teeIntervalMinutes, integer: true, unit: 'minutes' });
  if (tee.error) return { error: tee.error };
  const cap      = checkNumber(f.handicapCap, { label: 'Handicap cap', ...NUMBER_LIMITS.handicapIndex, required: true });
  if (cap.error) return { error: cap.error };
  const flights  = checkNumber(f.maxFlights,  { label: 'Flights',      ...NUMBER_LIMITS.leagueFlights, integer: true, required: true });
  if (flights.error) return { error: flights.error };

  const fee = dollarsToCents(f.entryFee);
  return {
    defaults: {
      event: {
        format: f.format, startType: f.startType, holes: f.holes,
        config: {
          entryFeeCents:      fee > 0 ? fee : null,
          maxHoleScore:       f.maxHoleScore === 'None' ? null : f.maxHoleScore,
          bestBallRule:       f.bestBallRule === 'One' ? null : f.bestBallRule,
          maxTeams:           maxTeams.value,
          teeIntervalMinutes: tee.value,
          allowWalkUps:       f.allowWalkUps || null,
          freeAgentEnabled:   f.freeAgentEnabled || null,
          offlineMode:        f.offlineMode || null,
        },
      },
      league: {
        format: f.leagueFormat, handicapSystem: f.handicapSystem,
        handicapCap: cap.value!, maxFlights: flights.value!, duesCents: dollarsToCents(f.dues),
      },
    },
  };
}

// ── Paid setup service offer ────────────────────────────────────────────────

export interface OfferForm {
  event:  { enabled: boolean; price: string; description: string };
  league: { enabled: boolean; price: string; description: string };
}

export function toOfferForm(s: SetupServiceSettings): OfferForm {
  const one = (o: SetupServiceSettings['event']) => ({
    enabled: o.enabled, price: o.priceCents > 0 ? centsToDollarsInput(o.priceCents) : '', description: o.description ?? '',
  });
  return { event: one(s.event), league: one(s.league) };
}

/** An offer switched on needs a price of at least $1.00 (the API's floor). */
export function fromOfferForm(f: OfferForm): { settings?: SetupServiceSettings; error?: string } {
  const out = {} as SetupServiceSettings;
  for (const which of ['event', 'league'] as const) {
    const cents = dollarsToCents(f[which].price);
    if (f[which].enabled && cents < 100)
      return { error: `Set a price of at least $1.00 to offer ${which} setup.` };
    out[which] = { enabled: f[which].enabled, priceCents: cents, description: f[which].description.trim() || null };
  }
  return { settings: out };
}
