import { describe, it, expect } from 'vitest';
import {
  ECO_GREEN_DEFAULT,
  MIN_SURFACE_LUMINANCE,
  validateContrast,
  getContrastRatio,
  readableTextOn,
  readableOn,
  outlineFor,
  surfaceText,
  relativeLuminance,
  status,
  neutral,
  mixHex,
  isLightSurface,
  buildCSSVars,
  buildThemeContext,
  auditTheme,
  buildEmailVars,
  type GFPTheme,
} from '../index';

// ── WCAG contrast math ──────────────────────────────────────────────────────

describe('getContrastRatio', () => {
  it('returns 21:1 for black on white', () => {
    expect(getContrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 0);
  });

  it('returns 1:1 for identical colors', () => {
    expect(getContrastRatio('#888888', '#888888')).toBeCloseTo(1, 5);
  });

  it('is commutative (order of arguments does not matter)', () => {
    const a = getContrastRatio('#31572c', '#f4f7de');
    const b = getContrastRatio('#f4f7de', '#31572c');
    expect(a).toBeCloseTo(b, 10);
  });

  it('handles 3-digit shorthand hex', () => {
    // #fff === #ffffff, #000 === #000000
    expect(getContrastRatio('#000', '#fff')).toBeCloseTo(21, 0);
  });

  it('ECO_GREEN primary on surface passes AAA (≥7:1)', () => {
    const ratio = getContrastRatio(ECO_GREEN_DEFAULT.primary, ECO_GREEN_DEFAULT.surface);
    expect(ratio).toBeGreaterThanOrEqual(7);
  });

  it('ECO_GREEN action on surface is ~3.6:1 (decorative use only — not AA body text)', () => {
    const ratio = getContrastRatio(ECO_GREEN_DEFAULT.action, ECO_GREEN_DEFAULT.surface);
    // Intentionally below 4.5 — action is used for links and icons, not body text on surface.
    expect(ratio).toBeGreaterThan(3);
    expect(ratio).toBeLessThan(4.5);
  });
});

describe('mixHex', () => {
  it('returns the first color at weight 1 and the second at weight 0', () => {
    expect(mixHex('#ff0000', '#0000ff', 1)).toBe('#ff0000');
    expect(mixHex('#ff0000', '#0000ff', 0)).toBe('#0000ff');
  });

  it('lands halfway at weight 0.5', () => {
    expect(mixHex('#000000', '#ffffff', 0.5)).toBe('#808080');
  });

  it('clamps weights outside 0–1', () => {
    expect(mixHex('#ff0000', '#0000ff', 2)).toBe('#ff0000');
    expect(mixHex('#ff0000', '#0000ff', -1)).toBe('#0000ff');
  });

  it('handles shorthand hex on either side', () => {
    expect(mixHex('#000', '#fff', 0.5)).toBe('#808080');
  });
});

describe('readableOn', () => {
  it('leaves a color that already clears the ratio untouched', () => {
    expect(readableOn('#ffffff', '#000000', 4.5)).toBe('#ffffff');
  });

  it('lightens a dark brand color placed on a dark surface until it reads', () => {
    // A dark-navy primary is invisible on the TV board until it is lifted.
    const board  = '#0d1117';
    const before = getContrastRatio('#1f3a5f', board);
    const after  = readableOn('#1f3a5f', board, 4.5);

    expect(before).toBeLessThan(4.5);
    expect(getContrastRatio(after, board)).toBeGreaterThanOrEqual(4.5);
  });

  it('darkens a pale brand color placed on a light surface', () => {
    const after = readableOn('#ffe680', '#ffffff', 4.5);
    expect(getContrastRatio(after, '#ffffff')).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps the brand hue rather than collapsing to white', () => {
    // Result should still be recognizably blue: blue channel dominant.
    const after = readableOn('#1f3a5f', '#0d1117', 4.5);
    const r = parseInt(after.slice(1, 3), 16);
    const b = parseInt(after.slice(5, 7), 16);
    expect(b).toBeGreaterThan(r);
    expect(after).not.toBe('#ffffff');
  });

  it('meets the requested ratio for every token of the default palette on the TV board', () => {
    for (const color of Object.values(ECO_GREEN_DEFAULT)) {
      const out = readableOn(color, '#0d1117', 4.5);
      expect(getContrastRatio(out, '#0d1117')).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('validateContrast', () => {
  it('returns true for high-contrast pairs', () => {
    expect(validateContrast('#000000', '#ffffff')).toBe(true);
  });

  it('returns false for low-contrast pairs', () => {
    // Very similar greys — fails WCAG AA
    expect(validateContrast('#777777', '#888888')).toBe(false);
  });

  it('validates ECO_GREEN primary on surface as true', () => {
    expect(validateContrast(ECO_GREEN_DEFAULT.primary, ECO_GREEN_DEFAULT.surface)).toBe(true);
  });

  it('returns false for a clearly sub-threshold pair', () => {
    // #888888 on #ffffff is ~3.5:1 — well below AA
    expect(validateContrast('#888888', '#ffffff')).toBe(false);
  });

  it('returns true when ratio meets exactly 4.5:1', () => {
    // #595959 on #ffffff ≈ 7.0:1 — well above threshold
    expect(validateContrast('#595959', '#ffffff')).toBe(true);
  });
});

// ── Platform adapters ───────────────────────────────────────────────────────

describe('buildCSSVars', () => {
  it('produces a :root block with all 5 tokens', () => {
    const css = buildCSSVars(ECO_GREEN_DEFAULT);
    expect(css).toContain(':root');
    expect(css).toContain(`--color-primary:   ${ECO_GREEN_DEFAULT.primary}`);
    expect(css).toContain(`--color-action:    ${ECO_GREEN_DEFAULT.action}`);
    expect(css).toContain(`--color-accent:    ${ECO_GREEN_DEFAULT.accent}`);
    expect(css).toContain(`--color-highlight: ${ECO_GREEN_DEFAULT.highlight}`);
    expect(css).toContain(`--color-surface:   ${ECO_GREEN_DEFAULT.surface}`);
  });

  it('trims leading/trailing whitespace', () => {
    const css = buildCSSVars(ECO_GREEN_DEFAULT);
    expect(css.startsWith(':root')).toBe(true);
    expect(css.trimEnd()).toBe(css);
  });

  it('uses the custom theme values when provided', () => {
    const custom: GFPTheme = {
      primary: '#123456', action: '#234567', accent: '#345678',
      highlight: '#456789', surface: '#567890',
    };
    const css = buildCSSVars(custom);
    expect(css).toContain('--color-primary:   #123456');
    expect(css).toContain('--color-surface:   #567890');
  });
});

describe('buildThemeContext', () => {
  const ctx = buildThemeContext(ECO_GREEN_DEFAULT);

  it('exposes raw colors unchanged', () => {
    expect(ctx.colors).toStrictEqual(ECO_GREEN_DEFAULT);
  });

  it('maps semantic aliases correctly', () => {
    expect(ctx.buttonBackground).toBe(ECO_GREEN_DEFAULT.primary);
    expect(ctx.buttonLabel).toBe(readableTextOn(ECO_GREEN_DEFAULT.primary));
    expect(ctx.ctaBackground).toBe(ECO_GREEN_DEFAULT.action);
    expect(ctx.ctaLabel).toBe(readableTextOn(ECO_GREEN_DEFAULT.action));
    expect(ctx.pageBackground).toBe(ECO_GREEN_DEFAULT.surface);
    expect(ctx.cardBackground).toBe(ECO_GREEN_DEFAULT.surface);
    // Links are action as TEXT: the default action is 3.6:1 on cream, so they
    // use the darker companion shade (brand.ts); fills keep the brand color.
    expect(ctx.linkColor).toBe(ctx.actionText);
    expect(ctx.linkColor).not.toBe(ECO_GREEN_DEFAULT.action);
    expect(ctx.hoverBackground).toBe(ECO_GREEN_DEFAULT.accent);
    expect(ctx.selectedBackground).toBe(ECO_GREEN_DEFAULT.highlight);
  });

  it('derives per-fill labels for the ECO_GREEN palette', () => {
    // Dark Forest primary → white. Leaf Green action is mid-tone: white 3.90:1,
    // #1a1a1a 4.47:1 (what the old cutoff gave), pure black 5.39:1.
    expect(ctx.buttonLabel).toBe('#ffffff');
    expect(ctx.ctaLabel).toBe('#000000');
    expect(getContrastRatio(ctx.ctaLabel, ECO_GREEN_DEFAULT.action)).toBeGreaterThanOrEqual(4.5);
  });

  it('derives dark labels when a theme uses light primary/action fills', () => {
    const lightBrand: GFPTheme = {
      primary: '#ffd700', action: '#ecf39e', accent: '#8ba955',
      highlight: '#ecf39e', surface: '#1a1a2e',
    };
    const light = buildThemeContext(lightBrand);
    expect(light.buttonLabel).toBe('#1a1a1a');
    expect(light.ctaLabel).toBe('#1a1a1a');
  });

  it('covers all ThemeContextValue properties', () => {
    const expectedKeys = [
      'colors', 'buttonBackground', 'buttonLabel', 'ctaBackground', 'ctaLabel',
      'pageBackground', 'cardBackground', 'linkColor', 'hoverBackground',
      'selectedBackground', 'actionText', 'highlightText', 'mutedText',
      'statusText', 'buttonPressed', 'ctaPressed',
    ];
    expectedKeys.forEach(k => expect(ctx).toHaveProperty(k));
  });

  // AX8: buttons flashed the raw accent while held, under a white label —
  // 2.7:1 on the default Sage.
  it('keeps the button label readable on the pressed fill', () => {
    const brands: GFPTheme[] = [
      ECO_GREEN_DEFAULT,
      { ...ECO_GREEN_DEFAULT, accent: '#ffffff' },
      { ...ECO_GREEN_DEFAULT, primary: '#0b3d91', action: '#ff6b35', accent: '#ffd23f' },
      { primary: '#ffd700', action: '#ecf39e', accent: '#2a2a2a', highlight: '#ecf39e', surface: '#1a1a2e', brandPriority: true },
    ];
    for (const b of brands) {
      const t = buildThemeContext(b);
      expect(getContrastRatio(t.buttonLabel, t.buttonPressed)).toBeGreaterThanOrEqual(4.5);
      expect(getContrastRatio(t.ctaLabel, t.ctaPressed)).toBeGreaterThanOrEqual(4.5);
    }
  });

  // Why the screens could keep white labels on Primary for so long: the save
  // gate makes Primary hold 4.5:1 on a light Surface, which leaves it dark
  // enough for white. Only brandPriority reaches a pale Primary, and that is
  // where buttonLabel turns dark.
  it('labels Primary in white for every palette the save gate accepts', () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const hex = () => '#' + Array.from({ length: 3 }, () => Math.floor(rnd() * 256).toString(16).padStart(2, '0')).join('');
    let accepted = 0;
    for (let i = 0; i < 4000; i++) {
      const b: GFPTheme = { primary: hex(), action: hex(), accent: hex(), highlight: hex(), surface: hex() };
      if (auditTheme(b).some(x => x.kind === 'blocking')) continue;
      accepted++;
      expect(buildThemeContext(b).buttonLabel).toBe('#ffffff');
    }
    expect(accepted).toBeGreaterThan(50);
  });

  it('keeps a readable accent as the pressed fill', () => {
    const t = buildThemeContext({ ...ECO_GREEN_DEFAULT, accent: '#2d5016' });
    expect(t.buttonPressed).toBe('#2d5016');
  });

  it('mutedText passes AA on white and on the default surface', () => {
    expect(getContrastRatio(ctx.mutedText, '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(getContrastRatio(ctx.mutedText, ECO_GREEN_DEFAULT.surface)).toBeGreaterThanOrEqual(4.5);
  });
});

// ── readableTextOn / isLightSurface ─────────────────────────────────────────

describe('readableTextOn', () => {
  it('returns white for dark fills', () => {
    expect(readableTextOn('#000000')).toBe('#ffffff');
    expect(readableTextOn('#31572c')).toBe('#ffffff');
    expect(readableTextOn('#c0392b')).toBe('#ffffff');
  });

  it('returns near-black for light fills', () => {
    expect(readableTextOn('#ffffff')).toBe('#1a1a1a');
    expect(readableTextOn('#ecf39e')).toBe('#1a1a1a');
    expect(readableTextOn('#ffd700')).toBe('#1a1a1a');
  });

  it('always yields at least 4.5:1 contrast for fully saturated fills', () => {
    ['#ff0000', '#00ff00', '#0000ff', '#ffff00', '#ff00ff', '#00ffff'].forEach(bg => {
      expect(getContrastRatio(readableTextOn(bg), bg)).toBeGreaterThanOrEqual(4.5);
    });
  });

  it('reaches 4.5:1 on every grey from black to white, mid-tones included', () => {
    for (let v = 0; v <= 255; v += 5) {
      const bg = '#' + v.toString(16).padStart(2, '0').repeat(3);
      expect(getContrastRatio(readableTextOn(bg), bg)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('falls back to pure black only where neither soft label reaches 4.5:1', () => {
    expect(readableTextOn('#7a7a7a')).toBe('#000000'); // white 4.29, #1a1a1a 4.2
    expect(readableTextOn('#ffffff')).toBe('#1a1a1a');
  });
});

describe('isLightSurface', () => {
  it('accepts white, cream, and light pastels', () => {
    expect(isLightSurface('#ffffff')).toBe(true);
    expect(isLightSurface(ECO_GREEN_DEFAULT.surface)).toBe(true);
    expect(isLightSurface('#ffc0cb')).toBe(true); // light pink
    expect(isLightSurface('#87ceeb')).toBe(true); // sky blue
  });

  it('rejects dark and mid-tone surfaces', () => {
    expect(isLightSurface('#000000')).toBe(false);
    expect(isLightSurface('#1a1a2e')).toBe(false); // navy
    expect(isLightSurface('#e74c3c')).toBe(false); // saturated red
    expect(isLightSurface('#8ba955')).toBe(false); // sage (mid-tone)
  });

  it('guarantees primary reads on white cards when combined with the AA gate', () => {
    // Any (primary, surface) pair that passes BOTH gates must give primary
    // ≥ 4.5:1 on a white card — the layout assumption across all three apps.
    const pairs: Array<[string, string]> = [
      ['#31572c', '#f4f7de'],
      ['#1a1a2e', '#ffc0cb'],
      ['#4a0d0d', '#87ceeb'],
    ];
    pairs.forEach(([primary, surface]) => {
      expect(validateContrast(primary, surface)).toBe(true);
      expect(isLightSurface(surface)).toBe(true);
      expect(getContrastRatio(primary, '#ffffff')).toBeGreaterThanOrEqual(4.5);
    });
  });

  it('exports the documented luminance floor', () => {
    expect(MIN_SURFACE_LUMINANCE).toBe(0.4);
  });
});

describe('buildEmailVars', () => {
  const vars = buildEmailVars(ECO_GREEN_DEFAULT);

  it('returns 5 brand placeholders and 4 readable companions', () => {
    expect(Object.keys(vars)).toHaveLength(9);
  });

  // AX4 follow-up: a pale Action used as a button fill or a link on white.
  it('gives readable label and text companions for a pale palette', () => {
    const pale = buildEmailVars({ ...ECO_GREEN_DEFAULT, action: '#ffd23f', primary: '#ecf39e', brandPriority: true });
    expect(getContrastRatio(pale['{{ACTION_LABEL}}'], '#ffd23f')).toBeGreaterThanOrEqual(4.5);
    expect(getContrastRatio(pale['{{PRIMARY_LABEL}}'], '#ecf39e')).toBeGreaterThanOrEqual(4.5);
    expect(getContrastRatio(pale['{{ACTION_TEXT}}'], '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(getContrastRatio(pale['{{PRIMARY_TEXT}}'], '#ffffff')).toBeGreaterThanOrEqual(4.5);
  });

  it('maps {{PRIMARY_COLOR}} to primary hex', () => {
    expect(vars['{{PRIMARY_COLOR}}']).toBe(ECO_GREEN_DEFAULT.primary);
  });

  it('maps {{SURFACE_COLOR}} to surface hex', () => {
    expect(vars['{{SURFACE_COLOR}}']).toBe(ECO_GREEN_DEFAULT.surface);
  });

  it('all keys use double-brace placeholder format', () => {
    Object.keys(vars).forEach(k => {
      expect(k).toMatch(/^\{\{[A-Z_]+\}\}$/);
    });
  });
});

// ── ECO_GREEN_DEFAULT palette ────────────────────────────────────────────────

describe('ECO_GREEN_DEFAULT', () => {
  it('all tokens are valid 6-digit lowercase hex', () => {
    Object.values(ECO_GREEN_DEFAULT).forEach(hex => {
      expect(hex).toMatch(/^#[0-9a-f]{6}$/);
    });
  });

  it('has exactly 5 tokens', () => {
    expect(Object.keys(ECO_GREEN_DEFAULT)).toHaveLength(5);
  });
});

describe('outlineFor', () => {
  it('outlines a badge that matches the brand fill it sits on', () => {
    // A green brand header and the green "synced" badge.
    expect(outlineFor(status.successText, '#1e7a45', '#ffffff')).toBe('#ffffff');
  });

  it('leaves a badge that already stands out alone', () => {
    expect(outlineFor(status.successText, ECO_GREEN_DEFAULT.highlight, '#1a1a1a')).toBeNull();
    expect(outlineFor('#c0392b', '#f4f1de', '#1a1a1a')).toBeNull();
  });

  // Two dark colours are under 3:1 even when the hues differ.
  it('outlines a dark badge on a dark brand fill', () => {
    expect(outlineFor('#c0392b', '#1a3a6b', '#ffffff')).toBe('#ffffff');
  });
});

// A label ON a status or grey fill: white on the fills themselves fails, so
// solid buttons use the *Text shades as fills (AX4 follow-up).
describe('status fills that carry a label', () => {
  it.each([
    ['successText', status.successText, '#ffffff'],
    ['dangerText', status.dangerText, '#ffffff'],
    ['warningText', status.warningText, '#ffffff'],
    ['infoText', status.infoText, '#ffffff'],
    ['greyFill', neutral.greyFill, '#ffffff'],
    ['warning + warningLabel', status.warning, status.warningLabel],
  ])('%s holds 4.5:1', (_name, fill, label) => {
    expect(getContrastRatio(label, fill)).toBeGreaterThanOrEqual(4.5);
  });
});

// AX8: status and muted text are drawn on the org's surface, not on white.
describe('surfaceText', () => {
  // Surfaces chosen to break it: the default cream, pale tints of each hue,
  // and grey/greens down to the save gate's floor (luminance 0.4).
  const surfaces = [
    '#ffffff', ECO_GREEN_DEFAULT.surface, '#f4f1de', '#e0e0e0', '#fdf2f2', '#e8f5e9',
    '#fff8e1', '#e3f2fd', '#c8e6c9', '#b0bec5', '#a8a8a8', '#aab7a0', '#d1c4e9',
  ];

  it('covers the floor', () => {
    expect(Math.min(...surfaces.map(relativeLuminance))).toBeLessThan(MIN_SURFACE_LUMINANCE + 0.02);
  });

  it.each(surfaces)('every colour reads 4.5:1 on %s and on white', surface => {
    const t = surfaceText(surface);
    for (const c of [t.mutedText, ...Object.values(t.statusText)]) {
      expect(getContrastRatio(c, surface)).toBeGreaterThanOrEqual(4.5);
      expect(getContrastRatio(c, '#ffffff')).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('changes nothing where the fixed colours already read', () => {
    const t = surfaceText('#ffffff');
    expect(t.mutedText).toBe(neutral.mutedText);
    expect(t.statusText).toEqual({
      danger: status.dangerText, success: status.successText, warning: status.warningText, info: status.infoText,
    });
  });

  // A slightly warmer cream than the default (#f4f7de, where it is 4.62).
  it('darkens successText on #f4f1de, where it was 4.44:1', () => {
    const cream = surfaceText('#f4f1de');
    expect(getContrastRatio(status.successText, '#f4f1de')).toBeLessThan(4.5);
    expect(cream.statusText.success).not.toBe(status.successText);
  });

  // A dark surface (brandPriority only) keeps the white-referenced colours:
  // lightening them would break the same text on white cards and panels.
  it('leaves a dark surface alone', () => {
    const t = surfaceText('#1a1a2e');
    expect(t.mutedText).toBe(neutral.mutedText);
    expect(t.statusText.danger).toBe(status.dangerText);
  });

  it('feeds buildThemeContext', () => {
    const ctx = buildThemeContext({ ...ECO_GREEN_DEFAULT, surface: '#a8a8a8' });
    expect(getContrastRatio(ctx.mutedText, '#a8a8a8')).toBeGreaterThanOrEqual(4.5);
    expect(getContrastRatio(ctx.statusText.success, '#a8a8a8')).toBeGreaterThanOrEqual(4.5);
  });
});
