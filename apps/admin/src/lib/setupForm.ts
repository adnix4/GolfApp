import { checkNumber, dollarsToCents, NUMBER_LIMITS, formatCentsShort } from '@gfp/shared-types';
import type { SetupKind, SetupRequest, SetupRequestAsk, SetupStatus } from '@/lib/api';

/*
 * The "Have GFP set this up" request form (organizer, and the Super Admin
 * entering one taken by phone): its fields as typed, and the request they make.
 */

export interface SetupFormState {
  name: string;
  format: string;
  notes: string;
  phone: string;
  // event
  date: string; courseName: string; courseLocation: string; teams: string; fee: string;
  // league
  handicapSystem: string; members: string; flights: string;
  seasonStart: string; seasonEnd: string; roundDay: string; holes: number; dues: string;
}

export function emptySetupForm(kind: SetupKind): SetupFormState {
  return {
    name: '', format: kind === 'Event' ? 'Scramble' : 'Stableford', notes: '', phone: '',
    date: '', courseName: '', courseLocation: '', teams: '', fee: '',
    handicapSystem: 'Club', members: '', flights: '', seasonStart: '', seasonEnd: '', roundDay: '', holes: 18, dues: '',
  };
}

const blank = (s: string) => (s.trim() ? s.trim() : null);

/** The request to send, or the first problem with the form. */
export function setupAskFromForm(kind: SetupKind, f: SetupFormState): { ask?: SetupRequestAsk; error?: string } {
  if (!f.name.trim()) return { error: kind === 'Event' ? 'Event name is required.' : 'League name is required.' };
  if (f.name.trim().length > 200) return { error: 'The name must be 200 characters or fewer.' };
  if (f.notes.length > 2000) return { error: 'Keep the notes under 2,000 characters.' };
  if (f.phone.trim().length > 40) return { error: 'That phone number is too long.' };

  if (kind === 'Event') {
    const teams = checkNumber(f.teams, { label: 'Expected teams', ...NUMBER_LIMITS.eventMaxTeams, integer: true });
    if (teams.error) return { error: teams.error };
    const fee = dollarsToCents(f.fee);
    return {
      ask: {
        kind, contactPhone: blank(f.phone), league: null,
        event: {
          eventName: f.name.trim(), preferredDate: f.date || null, format: f.format || null,
          courseName: blank(f.courseName), courseLocation: blank(f.courseLocation),
          expectedTeams: teams.value, entryFeeCents: f.fee.trim() ? fee : null, notes: blank(f.notes),
        },
      },
    };
  }

  const members = checkNumber(f.members, { label: 'Expected members', min: 1, max: 500, integer: true });
  if (members.error) return { error: members.error };
  const flights = checkNumber(f.flights, { label: 'Flights', ...NUMBER_LIMITS.leagueFlights, integer: true });
  if (flights.error) return { error: flights.error };
  if (f.seasonStart && f.seasonEnd && f.seasonEnd < f.seasonStart) return { error: "The season can't end before it starts." };
  return {
    ask: {
      kind, contactPhone: blank(f.phone), event: null,
      league: {
        leagueName: f.name.trim(), format: f.format || null, handicapSystem: f.handicapSystem || null,
        expectedMembers: members.value, flights: flights.value,
        seasonStart: f.seasonStart || null, seasonEnd: f.seasonEnd || null, roundDay: f.roundDay || null,
        holes: f.holes, duesCents: f.dues.trim() ? dollarsToCents(f.dues) : null, notes: blank(f.notes),
      },
    },
  };
}

export const SETUP_STATUS_LABELS: Record<SetupStatus, string> = {
  AwaitingPayment: 'Awaiting payment',
  Paid:            'Paid — waiting to start',
  InProgress:      'In progress',
  Completed:       'Ready',
  Cancelled:       'Cancelled',
};

/** "Paid by card · $250.00" and the like. */
export function setupPaymentLine(r: Pick<SetupRequest, 'priceCents' | 'paidVia'>): string {
  const price = formatCentsShort(r.priceCents);
  switch (r.paidVia) {
    case 'Card':    return `Paid by card · ${price}`;
    case 'Offline': return `Paid offline · ${price}`;
    case 'Waived':  return 'No charge (waived)';
    default:        return `${price} due`;
  }
}

/** What the Create Event form opens with when the Super Admin builds a requested event. */
export function eventPrefill(r: SetupRequest): { name: string; format?: string; startDate?: string; entryFeeCents?: number } | null {
  if (r.kind !== 'Event' || !r.event) return null;
  return {
    name:          r.event.eventName,
    format:        r.event.format ?? undefined,
    startDate:     r.event.preferredDate ?? undefined,
    entryFeeCents: r.event.entryFeeCents ?? undefined,
  };
}

/** What the Create League form opens with when the Super Admin builds a requested league. */
export function leaguePrefill(r: SetupRequest): {
  name: string; format?: string; handicapSystem?: string; flights?: number; duesCents?: number;
} | null {
  if (r.kind !== 'League' || !r.league) return null;
  return {
    name:           r.league.leagueName,
    format:         r.league.format ?? undefined,
    handicapSystem: r.league.handicapSystem ?? undefined,
    flights:        r.league.flights ?? undefined,
    duesCents:      r.league.duesCents ?? undefined,
  };
}

const DAY = 24 * 60 * 60 * 1000;

/** Requests worth showing: open ones, plus finished ones for a month (cancelled for a week). */
export function visibleSetupRequests(all: SetupRequest[], kind: SetupKind, now = Date.now()): SetupRequest[] {
  return all.filter(r => {
    if (r.kind !== kind) return false;
    if (r.status === 'Completed') return !!r.completedAt && now - Date.parse(r.completedAt) < 30 * DAY;
    if (r.status === 'Cancelled') return !!r.cancelledAt && now - Date.parse(r.cancelledAt) < 7 * DAY;
    return true;
  });
}
