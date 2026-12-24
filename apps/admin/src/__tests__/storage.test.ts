// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { storage } from '../lib/storage';

// jsdom (vitest's default environment) provides a real localStorage implementation,
// so we test the wrapper against it without any extra mocking.

beforeEach(() => {
  localStorage.clear();
});

describe('storage.getAccessToken', () => {
  it('returns null when nothing is stored', () => {
    expect(storage.getAccessToken()).toBeNull();
  });

  it('returns the token after setAccessToken', () => {
    storage.setAccessToken('abc123');
    expect(storage.getAccessToken()).toBe('abc123');
  });
});

describe('storage.setAccessToken', () => {
  it('overwrites a previously stored token', () => {
    storage.setAccessToken('first');
    storage.setAccessToken('second');
    expect(storage.getAccessToken()).toBe('second');
  });
});

describe('storage.getRefreshToken', () => {
  it('returns null when nothing is stored', () => {
    expect(storage.getRefreshToken()).toBeNull();
  });

  it('returns the token after setRefreshToken', () => {
    storage.setRefreshToken('ref-xyz');
    expect(storage.getRefreshToken()).toBe('ref-xyz');
  });
});

describe('storage.setRefreshToken', () => {
  it('does not affect the access token', () => {
    storage.setAccessToken('acc');
    storage.setRefreshToken('ref');
    expect(storage.getAccessToken()).toBe('acc');
  });
});

describe('storage.clearTokens', () => {
  it('removes both tokens', () => {
    storage.setAccessToken('acc');
    storage.setRefreshToken('ref');
    storage.clearTokens();
    expect(storage.getAccessToken()).toBeNull();
    expect(storage.getRefreshToken()).toBeNull();
  });

  it('is safe to call when nothing is stored', () => {
    expect(() => storage.clearTokens()).not.toThrow();
  });

  it('does not clear unrelated localStorage keys', () => {
    localStorage.setItem('other-key', 'other-value');
    storage.setAccessToken('acc');
    storage.clearTokens();
    expect(localStorage.getItem('other-key')).toBe('other-value');
  });
});

// ── Super Admin support sessions ────────────────────────────────────────────
// A support session swaps in an organizer token for the org being helped. It
// must never touch the Super Admin's own tokens: when the API client gives up
// on it (no refresh token, so its expiry ends in clearTokens), only the
// support session goes.

describe('support sessions', () => {
  const support = {
    sessionId: 's1', orgId: 'org-9', orgName: 'Acme', accessToken: 'support-acc',
    expiresAt: '2030-01-01T00:00:00Z',
  };

  beforeEach(() => {
    sessionStorage.clear();
    storage.setAccessToken('own-acc');
    storage.setRefreshToken('own-ref');
  });

  it('serves the support token, and no refresh token, while one is on', () => {
    storage.setSupport(support);
    expect(storage.getAccessToken()).toBe('support-acc');
    expect(storage.getRefreshToken()).toBeNull();
    expect(storage.getOwnAccessToken()).toBe('own-acc');
    expect(storage.getSupport()).toEqual(support);
  });

  it('clearTokens ends only the support session, keeping the Super Admin signed in', () => {
    storage.setSupport(support);
    storage.clearTokens();
    expect(storage.getSupport()).toBeNull();
    expect(storage.getAccessToken()).toBe('own-acc');
    expect(storage.getRefreshToken()).toBe('own-ref');
  });

  it('clearTokens with no support session signs out as before', () => {
    storage.clearTokens();
    expect(storage.getAccessToken()).toBeNull();
    expect(storage.getRefreshToken()).toBeNull();
  });

  it('keeps the session per browser tab (sessionStorage), not shared', () => {
    storage.setSupport(support);
    expect(sessionStorage.getItem('gfp_support_session')).not.toBeNull();
    expect(localStorage.getItem('gfp_support_session')).toBeNull();
  });

  it('tells subscribers when the tokens in use change', () => {
    const seen: string[] = [];
    const off = storage.subscribe(() => seen.push(storage.getAccessToken() ?? 'none'));
    storage.setSupport(support);
    storage.clearTokens();
    off();
    storage.setSupport(support);
    expect(seen).toEqual(['support-acc', 'own-acc']);
  });
});
