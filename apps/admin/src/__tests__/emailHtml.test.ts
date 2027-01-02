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

// The preview writes this HTML into a window of the admin site, so a sponsor's
// name must never run there (TG8).
describe('names in the email are text, never markup', () => {
  const NASTY = `"><script>x('1')</script>&`;
  const SAFE  = '&quot;&gt;&lt;script&gt;x(&#39;1&#39;)&lt;/script&gt;&amp;';
  const nasty: EmailBuilderData = {
    ...DATA, eventName: NASTY, orgName: NASTY, orgLogoUrl: NASTY, eventDate: NASTY, eventTime: NASTY,
    courseName: NASTY, courseAddress: NASTY, directionsUrl: NASTY, registrationUrl: NASTY, joinUrl: NASTY,
    qrCodeUrl: NASTY, missionStatement: NASTY,
    sponsors: [{ name: NASTY, logoUrl: NASTY, tier: 'Gold' }, { name: NASTY, logoUrl: null, tier: 'Gold' }],
  };

  it.each(DEFAULT_SECTIONS)('%s', section => {
    const html = buildEmailHtml(nasty, [section], NASTY);
    expect(html).not.toContain('<script');
    expect(html).toContain(SAFE);
  });

  it('with no course, where the location stands in', () => {
    const html = buildEmailHtml({ ...nasty, courseName: '', eventLocation: NASTY }, ['details'], 'S');
    expect(html).not.toContain('<script');
  });

  it('keeps ordinary names and links readable', () => {
    const html = buildEmailHtml({ ...DATA, eventName: 'Golf & Give', directionsUrl: 'https://maps.example/x?api=1&q=a' }, ['header', 'details'], 'Golf & Give');
    expect(html).toContain('Golf &amp; Give</h1>');
    expect(html).toContain('<title>Golf &amp; Give</title>');
    expect(html).toContain('href="https://maps.example/x?api=1&amp;q=a"');
  });
});
