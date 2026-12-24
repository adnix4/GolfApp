import { describe, it, expect } from 'vitest';
import {
  emptySetupForm, setupAskFromForm, setupPaymentLine, eventPrefill, leaguePrefill, visibleSetupRequests,
} from '../lib/setupForm';
import { toOfferForm, fromOfferForm } from '../lib/defaultsForm';
import type { SetupRequest } from '../lib/api';

const base: SetupRequest = {
  id: 'r1', orgId: 'o1', orgName: 'Acme', kind: 'Event', status: 'Paid', title: 'Spring Gala',
  contactName: 'Olive', contactEmail: 'o@example.com', contactPhone: null,
  event: { eventName: 'Spring Gala', format: 'BestBall', preferredDate: '2027-05-01', entryFeeCents: 15000 },
  league: null, priceCents: 25000, paidVia: 'Card', eventId: null, leagueId: null, adminNotes: null,
  createdAt: '2026-12-01T00:00:00Z', paidAt: null, startedAt: null, completedAt: null, cancelledAt: null,
};

describe('setup request form', () => {
  it('builds an event request, leaving blanks out', () => {
    const f = { ...emptySetupForm('Event'), name: ' Spring Gala ', date: '2027-05-01', teams: '24', fee: '150.00', phone: ' ', notes: 'Silent auction' };
    expect(setupAskFromForm('Event', f).ask).toEqual({
      kind: 'Event', contactPhone: null, league: null,
      event: {
        eventName: 'Spring Gala', preferredDate: '2027-05-01', format: 'Scramble', courseName: null, courseLocation: null,
        expectedTeams: 24, entryFeeCents: 15000, notes: 'Silent auction',
      },
    });
  });

  it('builds a league request', () => {
    const f = { ...emptySetupForm('League'), name: 'Tuesday Nine', flights: '2', members: '40', seasonStart: '2027-04-06', seasonEnd: '2027-08-31', roundDay: 'Tuesday', holes: 9, dues: '100' };
    const ask = setupAskFromForm('League', f).ask!;
    expect(ask.league).toMatchObject({ leagueName: 'Tuesday Nine', format: 'Stableford', handicapSystem: 'Club', flights: 2, expectedMembers: 40, roundDay: 'Tuesday', holes: 9, duesCents: 10000 });
    expect(ask.event).toBeNull();
  });

  it('names the first problem', () => {
    expect(setupAskFromForm('Event', emptySetupForm('Event')).error).toMatch(/Event name is required/);
    expect(setupAskFromForm('Event', { ...emptySetupForm('Event'), name: 'X', teams: '0' }).error).toMatch(/Expected teams/);
    expect(setupAskFromForm('League', { ...emptySetupForm('League'), name: 'X', flights: '11' }).error).toMatch(/Flights/);
    expect(setupAskFromForm('League', { ...emptySetupForm('League'), name: 'X', seasonStart: '2027-05-01', seasonEnd: '2027-04-01' }).error).toMatch(/end before it starts/);
  });

  it('describes the payment', () => {
    expect(setupPaymentLine({ priceCents: 25000, paidVia: 'Card' })).toBe('Paid by card · $250.00');
    expect(setupPaymentLine({ priceCents: 25000, paidVia: 'Waived' })).toBe('No charge (waived)');
    expect(setupPaymentLine({ priceCents: 25000, paidVia: null })).toBe('$250.00 due');
  });

  it('prefills the create forms from a request', () => {
    expect(eventPrefill(base)).toEqual({ name: 'Spring Gala', format: 'BestBall', startDate: '2027-05-01', entryFeeCents: 15000 });
    expect(leaguePrefill(base)).toBeNull();
    const lg: SetupRequest = { ...base, kind: 'League', event: null, league: { leagueName: 'Tuesday Nine', format: 'Stroke', flights: 3, duesCents: 5000 } };
    expect(leaguePrefill(lg)).toEqual({ name: 'Tuesday Nine', format: 'Stroke', handicapSystem: undefined, flights: 3, duesCents: 5000 });
  });

  it('shows open requests, and finished ones only for a while', () => {
    const now = Date.parse('2027-01-31T00:00:00Z');
    const rows: SetupRequest[] = [
      { ...base, id: 'open' },
      { ...base, id: 'league', kind: 'League' },
      { ...base, id: 'done-recent', status: 'Completed', completedAt: '2027-01-20T00:00:00Z' },
      { ...base, id: 'done-old', status: 'Completed', completedAt: '2026-12-01T00:00:00Z' },
      { ...base, id: 'cancel-recent', status: 'Cancelled', cancelledAt: '2027-01-28T00:00:00Z' },
      { ...base, id: 'cancel-old', status: 'Cancelled', cancelledAt: '2027-01-10T00:00:00Z' },
    ];
    expect(visibleSetupRequests(rows, 'Event', now).map(r => r.id)).toEqual(['open', 'done-recent', 'cancel-recent']);
  });
});

describe('setup service offer form', () => {
  it('round-trips and refuses an offer switched on below $1.00', () => {
    const s = { event: { enabled: true, priceCents: 25000, description: 'All of it' }, league: { enabled: false, priceCents: 0, description: null } };
    expect(fromOfferForm(toOfferForm(s)).settings).toEqual(s);
    expect(fromOfferForm({ ...toOfferForm(s), league: { enabled: true, price: '0.50', description: '' } }).error).toMatch(/league setup/);
  });
});
