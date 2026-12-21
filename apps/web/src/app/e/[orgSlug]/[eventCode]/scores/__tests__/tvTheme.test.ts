import { describe, it, expect } from 'vitest';
import { getContrastRatio } from '@gfp/theme';
import { buildTvThemeCss, TV_STATUS } from '../scoresPollerStyles';

/**
 * U7g: the TV board's status colours (to-par, prices, dimmed columns) and its
 * LIVE / Final badges used to be fixed literals, checked only on the palettes
 * tried by hand. These tests hold the derivation to its contract on a spread
 * of brands chosen to break it: pale, black, saturated, and brands that match
 * the badge fills.
 */

const vars = (css: string) =>
  Object.fromEntries(css.split(';').filter(Boolean).map(d => {
    const i = d.indexOf(':');
    return [d.slice(0, i), d.slice(i + 1)];
  })) as Record<string, string>;

const theme = (primary: string, action?: string) =>
  JSON.stringify({ primary, ...(action ? { action } : {}) });

const PALETTES: Record<string, string> = {
  white:        '#ffffff',
  black:        '#000000',
  hotMagenta:   '#ff00ff',
  paleYellow:   '#fff3b0',
  navy:         '#1b2a4a',
  // Brands that sit on top of the badge fills — the case U7g warned about.
  liveRed:      '#da3633',
  brickRed:     '#c0392b',
  finalGreen:   '#238636',
  leafGreen:    '#409151',
};

// The untinted surfaces — what an unthemed board renders, and what the
// fallbacks in the style consts are drawn on.
const NEUTRAL_SURFACES = ['#0d1117', '#161b22', '#1c2128'];

describe('buildTvThemeCss — status colours (U7g)', () => {
  it('emits nothing for an unthemed event, so the fixed fallbacks apply', () => {
    expect(buildTvThemeCss(null)).toBe('');
    expect(buildTvThemeCss('{}')).toBe('');
  });

  it('the fixed fallbacks clear AA on every untinted surface', () => {
    for (const surface of NEUTRAL_SURFACES) {
      for (const c of [TV_STATUS.good, TV_STATUS.bad, TV_STATUS.dim]) {
        expect(getContrastRatio(c, surface), `${c} on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('white badge text clears AA on both fixed badge fills', () => {
    expect(getContrastRatio('#ffffff', TV_STATUS.live)).toBeGreaterThanOrEqual(4.5);
    expect(getContrastRatio('#ffffff', TV_STATUS.final)).toBeGreaterThanOrEqual(4.5);
  });

  for (const [name, primary] of Object.entries(PALETTES)) {
    describe(`brand ${name} (${primary})`, () => {
      const v = vars(buildTvThemeCss(theme(primary)));
      const surfaces = [v['--tv-board'], v['--tv-panel'], v['--tv-row-even'], v['--tv-row-odd']];

      it('derives every status colour', () => {
        for (const k of ['--tv-good', '--tv-bad', '--tv-ink-dim', '--tv-live-ring', '--tv-final-ring']) {
          expect(v[k], k).toBeTruthy();
        }
      });

      it('to-par, price and dimmed text clear AA on every board surface', () => {
        for (const surface of surfaces) {
          for (const k of ['--tv-good', '--tv-bad', '--tv-ink-dim']) {
            expect(getContrastRatio(v[k], surface), `${k} ${v[k]} on ${surface}`)
              .toBeGreaterThanOrEqual(4.5);
          }
        }
      });

      it('each badge stands out from the header: 3:1 by its fill, or a ring that does', () => {
        const header = v['--tv-header-bg'];
        for (const [fill, ringKey] of [[TV_STATUS.live, '--tv-live-ring'], [TV_STATUS.final, '--tv-final-ring']] as const) {
          const ring = v[ringKey];
          if (getContrastRatio(fill, header) >= 3) {
            expect(ring, ringKey).toBe('none');
          } else {
            const ringColor = ring.split(' ').pop()!;
            expect(getContrastRatio(ringColor, header), `${ringKey} on ${header}`)
              .toBeGreaterThanOrEqual(3);
          }
        }
      });
    });
  }

  it('rings the LIVE pill on a red brand and leaves it bare on navy', () => {
    expect(vars(buildTvThemeCss(theme('#da3633')))['--tv-live-ring']).not.toBe('none');
    expect(vars(buildTvThemeCss(theme('#1b2a4a')))['--tv-live-ring']).toBe('none');
  });
});
