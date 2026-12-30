import { backendService } from '../backend/BackendService';
import { offlineFileCache } from './offlineFileCache';
import { metadataCache } from './metadataCache';
import { fileCacheService } from './FileCacheService';
import { PushService } from './pushService';
import { clearFileKeyCache } from './fileKeyCache';
import { clearConversationKeyCache } from './chatService';
import { clearUserProfileCache } from '../database';
import { secureStorage } from '../utils/secureStorage';

/**
 * SECURITY-CRITICAL: drop every decrypted key and cached plaintext held in
 * memory. Synchronous on purpose, so it is complete before any awaited work
 * that could hang or throw.
 */
export function wipeKeysFromMemory(reason: string): void {
  secureStorage.clearAll();
  clearFileKeyCache();
  clearConversationKeyCache();
  clearUserProfileCache();
  try {
    metadataCache.clear();
    fileCacheService.clearCache();
    localStorage.removeItem('encryptedPrivateKey');
    localStorage.removeItem('privateKeyExpiry');
    localStorage.removeItem('i18nextLng'); // Clear language preference
    sessionStorage.clear();
  } catch { /* storage may be unavailable; non-fatal */ }

  // Notify components to drop any sensitive UI state.
  window.dispatchEvent(new CustomEvent('sessionTimeout', { detail: { reason } }));
}

// A network call or IndexedDB transaction that simply never settles would park
// the caller forever: sign-out that "does nothing". So every step is bounded.
async function bounded(work: Promise<unknown>, ms: number, label: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work.catch((err) => console.warn(`Sign-out: ${label} failed`, err)),
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        console.warn(`Sign-out: ${label} timed out after ${ms}ms, continuing`);
        resolve();
      }, ms);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * End the session on this device: wipe keys, delete offline files, stop push
 * notifications and sign out. Used by both sign-out and account deletion.
 * Never rejects; the caller reloads the page afterwards.
 */
export async function endLocalSession(uid: string | undefined, reason: string): Promise<void> {
  wipeKeysFromMemory(reason);
  if (uid) await bounded(PushService.unregister(uid), 3000, 'push unregister');
  await bounded(offlineFileCache.clearAll(), 3000, 'offline cache clear');
  await bounded(backendService.auth.signOut(), 5000, 'auth signOut');
}
