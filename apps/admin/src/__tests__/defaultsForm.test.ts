import { describe, it, expect } from 'vitest';
import { toForm, fromForm } from '../lib/defaultsForm';
import { activeNavSegment } from '../lib/navActive';
import { BUILT_IN_DEFAULTS, type PlatformDefaults } from '../lib/api';

describe('Super Admin defaults form', () => {
  it('saves the built-in defaults with no event options set', () => {
    const { defaults, error } = fromForm(toForm(BUILT_IN_DEFAULTS));
    expect(error).toBeUndefined();
    expect(defaults!.event).toEqual({
      format: 'Scramble', startType: 'Shotgun', holes: 18,
      config: {
        entryFeeCents: null, maxHoleScore: null, bestBallRule: null, maxTeams: null,
        teeIntervalMinutes: null, allowWalkUps: null, freeAgentEnabled: null, offlineMode: null,
      },
    });
    expect(defaults!.league).toEqual(BUILT_IN_DEFAULTS.league);
  });

  it('round-trips every value', () => {
    const saved: PlatformDefaults = {
      event: {
        format: 'BestBall', startType: 'TeeTimes', holes: 9,
        config: {
          entryFeeCents: 7550, maxHoleScore: 'DoublePar', bestBallRule: 'Two', maxTeams: 36,
          teeIntervalMinutes: 10, allowWalkUps: true, freeAgentEnabled: true, offlineMode: true,
        },
      },
      league: { format: 'Stroke', handicapSystem: 'USGA', handicapCap: 24.5, maxFlights: 3, duesCents: 12000 },
    };
    expect(fromForm(toForm(saved)).defaults).toEqual(saved);
  });

  it('names the first bad value', () => {
    const form = toForm(BUILT_IN_DEFAULTS);
    expect(fromForm({ ...form, maxTeams: '0' }).error).toMatch(/Team limit/);
    expect(fromForm({ ...form, teeInterval: '90' }).error).toMatch(/Tee interval/);
    expect(fromForm({ ...form, handicapCap: '' }).error).toMatch(/Handicap cap is required/);
    expect(fromForm({ ...form, maxFlights: '11' }).error).toMatch(/Flights/);
    expect(fromForm({ ...form, maxFlights: '2.5' }).error).toMatch(/whole number/);
  });
});

describe('activeNavSegment', () => {
  const items = [{ segment: 'admin' }, { segment: 'admin/settings' }, { segment: 'help' }];
  it('picks the longest matching path', () => {
    expect(activeNavSegment(items, ['admin'])).toBe('admin');
    expect(activeNavSegment(items, ['admin', 'settings'])).toBe('admin/settings');
    expect(activeNavSegment(items, ['help'])).toBe('help');
    expect(activeNavSegment(items, ['events', '[id]'])).toBeUndefined();
  });
  it('matches an organizer detail route by its first segment', () => {
    expect(activeNavSegment([{ segment: 'events' }, { segment: 'settings' }], ['events', '[id]', 'scoring'])).toBe('events');
  });
});
