import { describe, it, expect } from 'vitest';
import { buildThemeCss, FINAL_PILL_FILL, LIVE_PILL_FILL, badgeRingCss } from '../../eventPageStyles';

/**
 * The normal-mode scoreboard's LIVE and Final pills sit on the primary-coloured
 * header with fixed fills, so the default green brand swallowed the green Final
 * pill (1.6:1). Under 3:1 they get a ring in the header's text colour.
 */
const varOf = (css: string, name: string) =>
  css.split(';').find(d => d.startsWith(`${name}:`))?.slice(name.length + 1);

describe('scoreboard badge rings', () => {
  it('rings the Final pill on a green header', () => {
    expect(badgeRingCss(FINAL_PILL_FILL, '#31572c')).toBe('0 0 0 2px #ffffff');
  });

  it('leaves the pills alone on a pale header', () => {
    expect(badgeRingCss(LIVE_PILL_FILL, '#f4f1de')).toBe('none');
    expect(badgeRingCss(FINAL_PILL_FILL, '#f4f1de')).toBe('none');
  });

  it('emits both ring variables from the event theme', () => {
    const css = buildThemeCss(JSON.stringify({ primary: '#8b1a1a', action: '#c0392b' }));
    expect(varOf(css, '--color-live-ring')).toBe('0 0 0 2px #ffffff');
    expect(varOf(css, '--color-final-ring')).toMatch(/^(none|0 0 0 2px #[0-9a-f]{6})$/);
  });
});
