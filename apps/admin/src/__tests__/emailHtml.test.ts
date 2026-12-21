import { describe, it, expect } from 'vitest';
import { getContrastRatio, ECO_GREEN_DEFAULT } from '@gfp/theme';
import { buildEmailHtml, DEFAULT_SECTIONS, emailColors } from '../lib/emailHtml';
import type { EmailBuilderData } from '../lib/api';

const DATA: EmailBuilderData = {
  eventName: 'Spring Scramble', orgName: 'Birdies for Charity', orgLogoUrl: null,
  eventDate: 'Mon, Jan 4', eventTime: '8:00 AM', startAt: null, startTypeLabel: 'Shotgun',
  eventLocation: 'Asheville, NC', courseName: 'Pine Links', courseAddress: '1 Pin Rd',
  directionsUrl: 'https://maps.example/x', entryFeeCents: 5000,
  registrationUrl: 'https://example.org/e/ABC', joinUrl: 'https://example.org/join/ABC',
  qrCodeUrl: 'https://example.org/qr.png', primaryColor: ECO_GREEN_DEFAULT.primary,
  missionStatement: 'Clubs for juniors', is501c3: true,
  sponsors: [{ name: 'Linked Hardware', logoUrl: null, tier: 'Gold' }],
};

// Every inline text colour in the email, as written.
const textColors = (html: string) =>
  [...html.matchAll(/(?<![-\w])color:(#[0-9a-f]{6})/gi)].map(m => m[1].toLowerCase());

describe('emailColors (AX4 follow-up)', () => {
  const PRIMARIES = [ECO_GREEN_DEFAULT.primary, '#0b3d91', '#ffd700', '#ecf39e', '#8ba955', '#ffffff'];

  it('keeps the band label and hero lines readable on any primary', () => {
    for (const p of PRIMARIES) {
      const k = emailColors(p);
      expect(getContrastRatio(k.label, p)).toBeGreaterThanOrEqual(4.5);
      expect(getContrastRatio(k.labelSoft, p)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps links readable on white and on the footer band', () => {
    for (const p of PRIMARIES) {
      const k = emailColors(p);
      expect(getContrastRatio(k.link, '#ffffff')).toBeGreaterThanOrEqual(4.5);
      expect(getContrastRatio(k.footerLink, '#f0f0f0')).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps the brand primary exact where it already reads', () => {
    const k = emailColors(ECO_GREEN_DEFAULT.primary);
    expect(k.band).toBe(ECO_GREEN_DEFAULT.primary);
    expect(k.link).toBe(ECO_GREEN_DEFAULT.primary);
    expect(k.label).toBe('#ffffff');
  });

  it('turns the label dark on a pale (brandPriority) primary', () => {
    expect(emailColors('#ffd700').label).toBe('#1a1a1a');
  });
});

describe('buildEmailHtml colours', () => {
  it('has no failing grey captions left', () => {
    const html = buildEmailHtml(DATA, DEFAULT_SECTIONS, 'Join us');
    const k = emailColors(DATA.primaryColor);
    expect(html).not.toMatch(/color:#(999|888);/);
    for (const c of textColors(html)) {
      // Off the primary band, every text colour reads on white, the lightest
      // box it sits on (the band's own colours are checked above).
      if (c !== k.label && c !== k.labelSoft) expect(getContrastRatio(c, '#ffffff')).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('writes a dark hero and button label on a pale primary', () => {
    const html = buildEmailHtml({ ...DATA, primaryColor: '#ffd700' }, DEFAULT_SECTIONS, 'Join us');
    expect(html).not.toContain('color:#ffffff');
    expect(html).toContain('<h1 style="color:#1a1a1a;');
  });
});
