import React, {
  createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode,
} from 'react';
import { useRouter } from 'expo-router';
import type { JoinEventResponse } from './api';
import { useEventHub } from './eventHub';
import { SessionStore, type SessionState } from './sessionStore';
import { useNetworkTier, POLL_INTERVAL_MS, type NetworkTier } from './useNetworkTier';

interface SessionContextValue extends SessionState, Pick<SessionStore,
  | 'setSession' | 'upsertScore' | 'completeHole' | 'reopenHole' | 'syncScores' | 'refreshFromServer'
  | 'confirmQrHandover' | 'updateEventStatus' | 'onEventStatus' | 'dismissEndedNotice'> {
  networkTier:   NetworkTier;
  clearSession:  () => Promise<void>;
  /** The event hub is connected: status, theme and check-in arrive as pushes (PF1). */
  liveConnected: boolean;
}

const SessionContext = createContext<SessionContextValue | null>(null);

/** Connects React to the SessionStore, which holds the session and all its logic. */
export function SessionProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [store] = useState(() => new SessionStore(() => router.replace('/join')));
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const networkTier = useNetworkTier();
  const session: JoinEventResponse | null = state.session;
  const eventId = session?.event.id;
  const teamId  = session?.team?.id;
  const online  = networkTier !== 'offline';

  useEffect(() => { void store.restore(); }, [store]);

  // Both polls restart when the network changes: the interval follows it, and
  // the first run sends at once whatever was waiting for a signal.
  useEffect(() => {
    if (eventId && teamId && online) return store.startScorePolling(POLL_INTERVAL_MS[networkTier]);
  }, [store, eventId, teamId, online, networkTier]);

  useEffect(() => {
    if (eventId && online) return store.startStatusPolling(POLL_INTERVAL_MS[networkTier]);
  }, [store, eventId, online, networkTier]);

  // PF1: the event hub (src/lib/eventHub.ts). Off for offline-mode events and
  // with no network, like the leaderboard's socket.
  const liveConnected = useEventHub(
    session?.event.eventCode,
    session?.player.id,
    !!session && online && !session.event.offlineMode,
    { onStatus: store.applyPush, onNudge: store.refreshStatus, onConnected: store.refreshStatus },
  );
  useEffect(() => { store.setHubConnected(liveConnected); }, [store, liveConnected]);

  // Memoized so consumers only re-render when something actually changes.
  const value = useMemo<SessionContextValue>(() => ({
    ...state, networkTier, liveConnected,
    setSession: store.setSession, clearSession: store.clear, upsertScore: store.upsertScore,
    completeHole: store.completeHole, reopenHole: store.reopenHole, syncScores: store.syncScores,
    refreshFromServer: store.refreshFromServer, confirmQrHandover: store.confirmQrHandover,
    updateEventStatus: store.updateEventStatus, onEventStatus: store.onEventStatus,
    dismissEndedNotice: store.dismissEndedNotice,
  }), [state, networkTier, liveConnected, store]);

  return (
    <SessionContext.Provider value={value}>
      {children}
    </SessionContext.Provider>
  );
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be inside SessionProvider');
  return ctx;
}

export { getHoleOrder } from './holeUtils';
