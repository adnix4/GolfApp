import React, {
  createContext, useCallback, useContext,
  useEffect, useRef, useState, type ReactNode,
} from 'react';
import { authApi, superAdminApi } from './api';
import { storage, type SupportSessionInfo } from './storage';

export interface AuthUser {
  email:       string;
  orgId:       string;
  role:        string;       // "OrgAdmin" | "EventStaff" | "SuperAdmin"
  displayName: string;
  token:       string;
  /**
   * Set while the Super Admin is working inside an org (a support session):
   * role is then OrgAdmin and orgId the org being helped.
   */
  support?:    SupportSessionInfo;
}

export interface RegisterPayload {
  email:       string;
  password:    string;
  displayName: string;
  orgName:     string;
  orgSlug:     string;
  is501c3?:    boolean;
}

interface AuthContextValue {
  user:     AuthUser | null;
  loading:  boolean;
  login:    (email: string, password: string) => Promise<void>;
  logout:   () => Promise<void>;
  register: (payload: RegisterPayload) => Promise<void>;
  /** Accepts a staff invite (problemList D20): creates the account and signs in. */
  acceptInvite: (token: string, displayName: string, password: string) => Promise<void>;
  /** Super Admin: open an org with the normal organizer screens (an audited support session). */
  startSupport: (orgId: string, reason?: string) => Promise<void>;
  /** Leave the support session and go back to the Super Admin console. */
  endSupport:   () => Promise<void>;
  /** Why the last support session closed on its own (expired or ended elsewhere). */
  supportNotice: string | null;
  clearSupportNotice: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/** The signed-in user from whichever token is in use (a support session's, if one is on). */
function currentUser(): AuthUser | null {
  const token = storage.getAccessToken();
  if (!token) return null;
  const user = decodeUser(token);
  const support = storage.getSupport();
  return support ? { ...user, support } : user;
}

function decodeUser(token: string): AuthUser {
  const payload = JSON.parse(atob(token.split('.')[1]));
  // ClaimTypes.Role maps to short "role" via JwtSecurityTokenHandler.OutboundClaimTypeMap.
  // Fall back to the long .NET claim URI in case the map is disabled.
  const role =
    payload['role'] ??
    payload['http://schemas.microsoft.com/ws/2008/06/identity/claims/role'] ??
    'OrgAdmin';
  return {
    email:       payload.email       ?? '',
    orgId:       payload.orgId       ?? '',
    role,
    displayName: payload.displayName ?? '',
    token,
  };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser]       = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [supportNotice, setSupportNotice] = useState<string | null>(null);

  // Restore session from storage on mount
  useEffect(() => {
    try {
      setUser(currentUser());
    } catch {
      storage.clearTokens();
    }
    setLoading(false);
  }, []);

  // The tokens can change outside this provider: the API client clears a
  // support session whose token was refused (expired, or ended in another
  // tab). Follow it, and say why the org closed, unless the Super Admin closed
  // it on purpose (quiet).
  const userRef  = useRef<AuthUser | null>(null);
  const quietRef = useRef(false);
  useEffect(() => { userRef.current = user; }, [user]);
  useEffect(() => storage.subscribe(() => {
    let next: AuthUser | null = null;
    try { next = currentUser(); } catch { /* unreadable token: signed out */ }
    const prev = userRef.current;
    if (prev?.support && !next?.support && !quietRef.current) {
      setSupportNotice(`Your support session for ${prev.support.orgName} has ended. Open the organization again to keep working in it.`);
    }
    quietRef.current = false;
    userRef.current  = next;
    setUser(next);
  }), []);

  // A support session lasts an hour and can't be refreshed: close it on time
  // rather than letting the next request fail.
  const supportExpiresAt = user?.support?.expiresAt;
  useEffect(() => {
    if (!supportExpiresAt) return;
    const ms = Date.parse(supportExpiresAt) - Date.now();
    const id = setTimeout(() => storage.clearSupport(), Math.max(0, ms));
    return () => clearTimeout(id);
  }, [supportExpiresAt]);

  const startSupport = useCallback(async (orgId: string, reason?: string) => {
    const s = await superAdminApi.startSupportSession(orgId, reason);
    setSupportNotice(null);
    storage.setSupport({
      sessionId: s.sessionId, orgId: s.orgId, orgName: s.orgName,
      accessToken: s.accessToken, expiresAt: s.expiresAt,
    });
  }, []);

  const endSupport = useCallback(async () => {
    const support = storage.getSupport();
    if (!support) return;
    // Put the support token away first: ending the session is a Super Admin
    // call and must go out on the Super Admin's own token.
    quietRef.current = true;
    storage.clearSupport();
    setSupportNotice(null);
    try { await superAdminApi.endSupportSession(support.sessionId); } catch { /* it expires within the hour anyway */ }
  }, []);

  const clearSupportNotice = useCallback(() => setSupportNotice(null), []);

  const login = useCallback(async (email: string, password: string) => {
    const data = await authApi.login(email, password);
    storage.setAccessToken(data.accessToken);
    storage.setRefreshToken(data.refreshToken);
    setUser(decodeUser(data.accessToken));
  }, []);

  const logout = useCallback(async () => {
    // Close a support session first, so the sign-out below is the Super Admin's own.
    const support = storage.getSupport();
    if (support) {
      quietRef.current = true;
      storage.clearSupport();
      try { await superAdminApi.endSupportSession(support.sessionId); } catch { /* best effort */ }
    }
    const refreshToken = storage.getRefreshToken();
    if (refreshToken) {
      try { await authApi.logout(refreshToken); } catch { /* best effort */ }
    }
    storage.clearTokens();
    setUser(null);
  }, []);

  const register = useCallback(async (payload: RegisterPayload) => {
    const data = await authApi.register(payload);
    storage.setAccessToken(data.accessToken);
    storage.setRefreshToken(data.refreshToken);
    setUser(decodeUser(data.accessToken));
  }, []);

  const acceptInvite = useCallback(async (token: string, displayName: string, password: string) => {
    const data = await authApi.acceptInvite(token, displayName, password);
    storage.setAccessToken(data.accessToken);
    storage.setRefreshToken(data.refreshToken);
    setUser(decodeUser(data.accessToken));
  }, []);

  return (
    <AuthContext.Provider value={{
      user, loading, login, logout, register, acceptInvite,
      startSupport, endSupport, supportNotice, clearSupportNotice,
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
