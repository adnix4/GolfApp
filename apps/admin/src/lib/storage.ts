const ACCESS_KEY  = 'gfp_access_token';
const REFRESH_KEY = 'gfp_refresh_token';
const SUPPORT_KEY = 'gfp_support_session';

/**
 * A Super Admin support session: an organizer token for the org being
 * helped. Kept in sessionStorage, so it belongs to one browser tab (another
 * tab stays in the Super Admin console) and survives a reload of that tab.
 */
export interface SupportSessionInfo {
  sessionId:   string;
  orgId:       string;
  orgName:     string;
  accessToken: string;
  expiresAt:   string;
}

const listeners = new Set<() => void>();
const notify = () => listeners.forEach(l => l());

function readSupport(): SupportSessionInfo | null {
  try {
    const raw = sessionStorage.getItem(SUPPORT_KEY);
    return raw ? (JSON.parse(raw) as SupportSessionInfo) : null;
  } catch {
    return null;
  }
}

/**
 * Token storage for the API client. While a support session is on, requests
 * carry its token and there is NO refresh token, so when it expires the
 * client's refresh fails and calls clearTokens — which then ends only the
 * support session and leaves the Super Admin's own sign-in in place.
 */
export const storage = {
  getAccessToken:  ()        => readSupport()?.accessToken ?? localStorage.getItem(ACCESS_KEY),
  setAccessToken:  (t: string) => localStorage.setItem(ACCESS_KEY, t),
  getRefreshToken: ()        => (readSupport() ? null : localStorage.getItem(REFRESH_KEY)),
  setRefreshToken: (t: string) => localStorage.setItem(REFRESH_KEY, t),
  clearTokens:     ()        => {
    if (readSupport()) {
      sessionStorage.removeItem(SUPPORT_KEY);
    } else {
      localStorage.removeItem(ACCESS_KEY);
      localStorage.removeItem(REFRESH_KEY);
    }
    notify();
  },

  /** The Super Admin's own access token, even during a support session. */
  getOwnAccessToken: () => localStorage.getItem(ACCESS_KEY),
  getSupport:   readSupport,
  setSupport:   (s: SupportSessionInfo) => { sessionStorage.setItem(SUPPORT_KEY, JSON.stringify(s)); notify(); },
  clearSupport: () => { sessionStorage.removeItem(SUPPORT_KEY); notify(); },
  /** Called whenever the tokens in use change outside AuthProvider (a support session ending). */
  subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
};
