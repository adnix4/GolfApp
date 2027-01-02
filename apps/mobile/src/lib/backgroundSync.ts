import { Platform } from 'react-native';
import * as TaskManager  from 'expo-task-manager';
import * as BackgroundTask from 'expo-background-task';
import {
  getDeviceId, loadSession,
  loadUnsyncedScores, markScoresSynced, incrementSyncAttempts,
} from './store';
import { batchSync } from './api';

export const TASK_NAME = 'GFP_BACKGROUND_SYNC';

// ── In-memory backoff state ───────────────────────────────────────────────────
// Resets on app restart; the mutex prevents concurrent sync runs.

let running: Promise<boolean> | null = null;
let consecutiveFails = 0;
let lastAttemptMs    = 0;
let offlineModeActive = false; // updated each run from session; drives longer intervals

/** Resets module-level sync state. Only used in tests. */
export function __resetSyncState(): void {
  running = null; consecutiveFails = 0; lastAttemptMs = 0; offlineModeActive = false;
}

function backoffMs(): number {
  // Normal:  30 s → 60 s → 120 s → 240 s → 480 s (8 min cap)
  // Offline: 150 s → 300 s → 600 s → … → 40 min cap  (conserves battery)
  const base = offlineModeActive ? 150_000 : 30_000;
  const cap  = offlineModeActive ? 2_400_000 : 480_000;
  return Math.min(base * Math.pow(2, consecutiveFails), cap);
}

// ── Core sync logic ───────────────────────────────────────────────────────────

/**
 * Drains pending_scores WHERE synced_at IS NULL.
 * Returns true when at least one score was accepted or a conflict resolved.
 * Safe to call from both the in-app foreground timer and the OS background task.
 *
 * `networkChanged` skips the backoff. That wait is for a server that isn't
 * answering; a phone that has just found a signal should send what it holds
 * now, not up to eight minutes from now. It also waits out a run already under
 * way, which may be stuck on the network the phone has just lost.
 */
export async function attemptSync({ networkChanged = false } = {}): Promise<boolean> {
  while (running) {
    if (!networkChanged) return false;
    await running;
  }
  if (!networkChanged && Date.now() - lastAttemptMs < backoffMs()) return false;

  lastAttemptMs = Date.now();
  running = sendUnsynced().finally(() => { running = null; });
  return running;
}

/** One run. Never rejects. */
async function sendUnsynced(): Promise<boolean> {
  try {
    const [session, deviceId] = await Promise.all([loadSession(), getDeviceId()]);
    if (!session) return false;

    offlineModeActive = session.event.offlineMode ?? false;
    const { event, team } = session;
    if (!team) return false; // free agent awaiting assignment — nothing to sync
    const unsynced = await loadUnsyncedScores(event.id, team.id);
    if (unsynced.length === 0) return false;

    await incrementSyncAttempts(event.id, team.id);
    const result = await batchSync(event.id, team.id, deviceId, unsynced, session.sessionToken);

    // Accept conflicts as "resolved by server" — mark synced so we don't retry
    if (result.accepted > 0 || result.conflicts > 0) {
      await markScoresSynced(event.id, team.id, unsynced);
      consecutiveFails = 0;
      return true;
    }

    return false;
  } catch {
    consecutiveFails++;
    return false;
  }
}

// ── Task Manager registration ─────────────────────────────────────────────────

/**
 * Must be called at module level in app/_layout.tsx — before any component
 * renders. This satisfies expo-task-manager's requirement that defineTask()
 * runs synchronously during module initialisation.
 */
export function defineBackgroundSyncTask(): void {
  if (Platform.OS === 'web') return;
  TaskManager.defineTask(TASK_NAME, async () => {
    // attemptSync never throws: "nothing to send" and "send failed, back off"
    // both end the run normally. Failed is for a task that crashed.
    await attemptSync();
    return BackgroundTask.BackgroundTaskResult.Success;
  });
}

/**
 * Registers the periodic OS background task. Call once inside a useEffect
 * after the root layout mounts. Safe to call multiple times — skips if
 * already registered.
 */
export async function registerBackgroundSync(): Promise<void> {
  if (Platform.OS === 'web') return;
  try {
    const registered = await TaskManager.isTaskRegisteredAsync(TASK_NAME);
    if (registered) return;
    // Minutes, and 15 is the floor on both platforms. The OS treats it as a
    // minimum and batches wakeups (iOS often into overnight windows), so this
    // is a backstop: the in-app foreground timer does the round-time syncing.
    await BackgroundTask.registerTaskAsync(TASK_NAME, { minimumInterval: 15 });
  } catch {
    // Not critical — in-app foreground timer handles the common case
  }
}

export async function unregisterBackgroundSync(): Promise<void> {
  try { await BackgroundTask.unregisterTaskAsync(TASK_NAME); } catch { /* not critical */ }
}
