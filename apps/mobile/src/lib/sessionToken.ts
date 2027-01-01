import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';

// The golfer's session token, in the iOS Keychain / Android Keystore instead of
// the SQLite file (EA10). Web has no secure store: there the token stays in the
// session row (localStorage), and these functions report "not stored here".

const TOKEN_KEY = 'gfp.sessionToken';

// Readable from the first unlock after a restart: background score sync runs
// while the phone is locked, and the iOS default (WHEN_UNLOCKED) would leave it
// without a token. THIS_DEVICE_ONLY keeps it out of device backups.
const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

// The session is saved and loaded on every poll tick; the keychain isn't
// touched again while the token is unchanged.
let cached: string | null = null;

/** True once the token is in the secure store; false means keep it elsewhere. */
export async function writeSessionToken(token: string): Promise<boolean> {
  if (Platform.OS === 'web') return false;
  if (token === cached) return true;
  try {
    await SecureStore.setItemAsync(TOKEN_KEY, token, OPTIONS);
    cached = token;
    return true;
  } catch {
    return false;
  }
}

export async function readSessionToken(): Promise<string | null> {
  if (Platform.OS === 'web') return null;
  if (cached) return cached;
  try {
    cached = await SecureStore.getItemAsync(TOKEN_KEY, OPTIONS);
    return cached;
  } catch {
    return null;
  }
}

export async function clearSessionToken(): Promise<void> {
  cached = null;
  if (Platform.OS === 'web') return;
  try { await SecureStore.deleteItemAsync(TOKEN_KEY, OPTIONS); } catch { /* nothing stored */ }
}

/** Test seam: forget the in-memory copy, as an app restart does. */
export function __resetSessionTokenCache(): void { cached = null; }
