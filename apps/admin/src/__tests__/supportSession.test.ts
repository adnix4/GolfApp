// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createApiClient } from '@gfp/shared-types';
import { storage } from '../lib/storage';

// The real API client over the real storage: what happens when a support
// session's token is refused (it expired, or was ended in another tab).

const mockFetch = vi.fn();
globalThis.fetch = mockFetch;
const client = createApiClient({ baseUrl: 'http://api', storage });

const res = (status: number, body: unknown = {}) =>
  ({ ok: status < 400, status, json: () => Promise.resolve(body) });

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  storage.setAccessToken('own-acc');
  storage.setRefreshToken('own-ref');
  storage.setSupport({
    sessionId: 's1', orgId: 'org-9', orgName: 'Acme', accessToken: 'support-acc',
    expiresAt: '2030-01-01T00:00:00Z',
  });
});

describe('a refused support token', () => {
  it('is sent on organizer requests while the session is on', async () => {
    mockFetch.mockResolvedValueOnce(res(200, []));
    await client.request('/api/v1/events');
    const headers = (mockFetch.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer support-acc');
  });

  it('ends the support session without refreshing, and leaves the Super Admin signed in', async () => {
    mockFetch.mockResolvedValueOnce(res(401, { code: 'SUPPORT_SESSION_ENDED' }));
    await expect(client.request('/api/v1/events')).rejects.toMatchObject({ status: 401 });

    // No refresh was attempted with the Super Admin's refresh token.
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(storage.getSupport()).toBeNull();
    expect(storage.getAccessToken()).toBe('own-acc');
    expect(storage.getRefreshToken()).toBe('own-ref');
  });
});
