import { describe, it, expect } from 'vitest';
import { logoSizeAdvice, logoSizeMessage, TV_LOGO_BOX, TV_LOGO_DENSITY } from '../lib/logoSize';

describe('logoSizeAdvice (U7h)', () => {
  it('flags a favicon-sized logo and asks for one twice the TV box', () => {
    // A 32 px .ico, as brand extraction can produce: shown 64 px tall on the board.
    expect(logoSizeAdvice(32, 32)).toEqual({ width: 32, height: 32, minWidth: 128, minHeight: 128 });
  });

  it('passes a logo with two source pixels per displayed pixel', () => {
    expect(logoSizeAdvice(128, 128)).toBeNull();
    expect(logoSizeAdvice(512, 256)).toBeNull();
  });

  it('judges a wide wordmark by the width it is shown at, not the height', () => {
    // 4:1 — limited by the 220 px width, so it needs 440 px across.
    expect(logoSizeAdvice(400, 100)).toEqual({ width: 400, height: 100, minWidth: 440, minHeight: 110 });
    expect(logoSizeAdvice(TV_LOGO_BOX.width * TV_LOGO_DENSITY, 110)).toBeNull();
  });

  it('never flags an SVG — it scales cleanly whatever size the browser reports', () => {
    expect(logoSizeAdvice(32, 32, 'https://cdn.example/logo.svg')).toBeNull();
    expect(logoSizeAdvice(32, 32, 'https://cdn.example/logo.SVG?v=2')).toBeNull();
    expect(logoSizeAdvice(32, 32, 'https://cdn.example/logo.png')).not.toBeNull();
  });

  it('gives no advice when the size is unknown', () => {
    expect(logoSizeAdvice(0, 0)).toBeNull();
    expect(logoSizeAdvice(Number.NaN, 64)).toBeNull();
  });

  it('says what it is, why it matters, and what to upload instead', () => {
    expect(logoSizeMessage(logoSizeAdvice(32, 32)!)).toBe(
      'This logo is 32×32 px, so it will look blurry on the TV scoreboard. ' +
      'For a sharp result, upload one at least 128×128 px, or an SVG.');
  });
});
