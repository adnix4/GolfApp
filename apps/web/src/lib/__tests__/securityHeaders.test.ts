import { describe, it, expect } from 'vitest';
import { contentSecurityPolicy, securityHeaders } from '../securityHeaders';

const live = { apiUrl: 'https://api.example.com/', isDev: false };
const names = (o: typeof live) => securityHeaders(o).map(h => h.key);
const directive = (csp: string, name: string) =>
  csp.split('; ').find(d => d.startsWith(`${name} `))?.split(' ').slice(1) ?? [];

describe('securityHeaders', () => {
  it('blocks framing now, and only reports on the full policy', () => {
    const headers = Object.fromEntries(securityHeaders(live).map(h => [h.key, h.value]));
    expect(headers['Content-Security-Policy']).toContain("frame-ancestors 'none'");
    expect(headers['Content-Security-Policy']).not.toContain('script-src');
    expect(headers['Content-Security-Policy-Report-Only']).toContain('script-src');
    expect(headers['X-Frame-Options']).toBe('DENY');
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
  });

  it('sends HSTS only outside development', () => {
    expect(names(live)).toContain('Strict-Transport-Security');
    expect(names({ ...live, isDev: true })).not.toContain('Strict-Transport-Security');
  });
});

describe('contentSecurityPolicy', () => {
  it('allows the API over https and its live hub over wss', () => {
    const connect = directive(contentSecurityPolicy(live), 'connect-src');
    expect(connect).toContain('https://api.example.com');
    expect(connect).toContain('wss://api.example.com');
  });

  it('allows the local API over http and ws', () => {
    const csp = contentSecurityPolicy({ apiUrl: 'http://localhost:5000', isDev: true });
    expect(directive(csp, 'connect-src')).toEqual(expect.arrayContaining(['http://localhost:5000', 'ws://localhost:5000']));
    expect(directive(csp, 'img-src')).toContain('http://localhost:5000');
  });

  it('allows Stripe to load its script, frames and API', () => {
    const csp = contentSecurityPolicy(live);
    expect(directive(csp, 'script-src')).toContain('https://js.stripe.com');
    expect(directive(csp, 'frame-src')).toContain('https://hooks.stripe.com');
    expect(directive(csp, 'connect-src')).toContain('https://api.stripe.com');
  });

  it('allows eval only in development', () => {
    expect(contentSecurityPolicy(live)).not.toContain('unsafe-eval');
    expect(contentSecurityPolicy({ ...live, isDev: true })).toContain('unsafe-eval');
  });
});
