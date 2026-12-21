import { describe, it, expect } from 'vitest';
import { ECO_GREEN_DEFAULT, status } from '@gfp/theme';
import { statusBarStyleOn } from '../lib/statusBar';

describe('statusBarStyleOn', () => {
  // The bug: white icons on the default cream page.
  it('takes dark icons on the default page colour', () => {
    expect(statusBarStyleOn(ECO_GREEN_DEFAULT.surface)).toBe('dark');
  });

  it('takes light icons on the banners that paint the top inset', () => {
    expect(statusBarStyleOn('#6a0dad')).toBe('light');          // test mode
    expect(statusBarStyleOn('#b45309')).toBe('light');          // scoring not open
    expect(statusBarStyleOn(status.dangerText)).toBe('light');  // offline
    expect(statusBarStyleOn('#111111')).toBe('light');          // QR transfer
  });

  it('follows a dark brand surface (brandPriority)', () => {
    expect(statusBarStyleOn('#1a1a2e')).toBe('light');
  });
});
