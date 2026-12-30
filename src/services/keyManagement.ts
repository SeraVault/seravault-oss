import { AUTH_CONFIG } from '../constants/authConfig';
/**
 * Centralized Key Management Service
 * Handles all key generation, encryption, decryption, and storage operations
 * Eliminates the need for complex event listeners and timing dependencies
 */

import { generateKeyPair, bytesToHex, hexToBytes, encryptData, decryptData } from '../crypto/quantumSafeCrypto';
import { encryptString, decryptString } from '../crypto/quantumSafeCrypto';

/**
 * Run Argon2id in a Web Worker to keep the UI thread responsive during unlock.
 * Falls back to synchronous on-thread if workers are unavailable.
 */
function decryptStringOffThread(
  encrypted: { ciphertext: string; salt: string; nonce: string },
  passphrase: string
): Promise<string> {
  // Workers are universally supported in modern browsers; this guard is defensive.
  if (typeof Worker === 'undefined') {
    return Promise.resolve(decryptString(encrypted, passphrase));
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL('../workers/argon2.worker.ts', import.meta.url),
      { type: 'module' }
    );
    const timeout = setTimeout(() => {
      worker.terminate();
      reject(new Error('Decryption timed out. Please try again.'));
    }, 60_000);
    worker.onmessage = (e: MessageEvent) => {
      clearTimeout(timeout);
      worker.terminate();
      if (e.data.ok) resolve(e.data.result);
      else reject(new Error(e.data.error ?? 'Argon2 worker error'));
    };
    worker.onerror = (err) => {
      clearTimeout(timeout);
      worker.terminate();
      reject(new Error(err.message ?? 'Argon2 worker crashed'));
    };
    worker.postMessage({ encrypted, passphrase });
  });
}
import { createUserProfile, getUserProfile, getOwnProfileWithKeys, updateUserProfile, clearUserProfileCache, type UserProfile } from '../database';

export interface KeyPair {
  publicKey: string;
  privateKey: string;
}

export interface EncryptedKeyPair {
  publicKey: string;
  encryptedPrivateKey: {
    ciphertext: string;
    salt: string;
    nonce: string;
  };
}

/**
 * Generate a new ML-KEM-768 (quantum-safe) key pair and encrypt the private key with Argon2id
 */
export async function generateAndEncryptKeyPair(passphrase: string): Promise<EncryptedKeyPair> {
  const { publicKey, privateKey } = await generateKeyPair();
  const publicKeyHex = bytesToHex(publicKey);
  const privateKeyHex = bytesToHex(privateKey);

  try {
    const testData = new TextEncoder().encode('mlkem_test_data');
    const encrypted = await encryptData(testData, publicKey);
    const decrypted = await decryptData(encrypted, privateKey);
    const decryptedText = new TextDecoder().decode(decrypted);
    if (decryptedText !== 'mlkem_test_data') {
      throw new Error('ML-KEM-768 key pair failed self-test');
    }
  } catch (keyTestError) {
    throw new Error(`ML-KEM-768 key pair is invalid: ${keyTestError instanceof Error ? keyTestError.message : String(keyTestError)}`);
  }

  const encryptedPrivateKey = encryptString(privateKeyHex, passphrase);
  
  return {
    publicKey: publicKeyHex,
    encryptedPrivateKey
  };
}

/**
 * Decrypt an Argon2id encrypted private key
 */
export async function decryptPrivateKey(
  encryptedPrivateKey: { ciphertext: string; salt: string; nonce: string },
  passphrase: string
): Promise<string> {
  // Runs Argon2id in a worker — keeps the UI responsive on mobile during the
  // ~1-3 s it takes to hash 64 MiB of memory.
  const decryptedHex = await decryptStringOffThread(encryptedPrivateKey, passphrase);

  // Note on error text: decryptStringOffThread uses ChaCha20-Poly1305, an AEAD.
  // A wrong passphrase fails the Poly1305 tag check and throws before we get
  // here, so reaching this point with malformed plaintext means the stored
  // ciphertext is corrupt, not that the passphrase was wrong. Both are
  // reported as a passphrase problem to avoid leaking anything about stored
  // state, but the shape below is a real integrity check, not a guess.
  if (!/^[a-fA-F0-9]+$/.test(decryptedHex)) {
    throw new Error('Incorrect passphrase. Please try again.');
  }

  // ML-KEM-768 private keys are exactly 2400 bytes / 4800 hex chars. Anything
  // else cannot be used: encryptData/decryptData reject it outright (see the
  // length guard in quantumSafeCrypto). Accepting other lengths here — as a
  // previous permissive 64..8192 branch did — only deferred the failure to the
  // first encrypt/decrypt, long after the unlock dialog closed and with a far
  // more confusing error.
  if (decryptedHex.length !== 4800) {
    throw new Error('Incorrect passphrase. Please try again.');
  }
  try {
    if (hexToBytes(decryptedHex).length !== 2400) {
      throw new Error('bad length');
    }
  } catch {
    throw new Error('Incorrect passphrase. Please try again.');
  }

  return decryptedHex;
}

/**
 * Verify that a private key matches a public key by testing encryption/decryption
 */
export async function verifyKeyPair(privateKeyHex: string, publicKeyHex: string): Promise<boolean> {
  try {
    const privateKeyBytes = hexToBytes(privateKeyHex);
    const publicKeyBytes = hexToBytes(publicKeyHex);
    const testData = new TextEncoder().encode(`quantum_test_${Date.now()}`);
    const encrypted = await encryptData(testData, publicKeyBytes);
    const decrypted = await decryptData(encrypted, privateKeyBytes);
    return new TextDecoder().decode(decrypted) === new TextDecoder().decode(testData);
  } catch {
    return false;
  }
}

/**
 * Create new user profile with generated keys
 * If passphrase is empty, keys are generated but encryptedPrivateKey is not stored (hardware-only mode)
 */
export async function createUserWithKeys(
  userId: string,
  displayName: string,
  email: string,
  passphrase: string,
  theme: 'light' | 'dark' = 'dark'
): Promise<{ profile: UserProfile; privateKey: string }> {
  // Always generate a key pair
  const { publicKey, privateKey } = await generateKeyPair();
  const publicKeyHex = bytesToHex(publicKey);
  const privateKeyHex = bytesToHex(privateKey);
  
  // Test the generated key pair
  try {
    const testData = new TextEncoder().encode('mlkem_test_data');
    const encrypted = await encryptData(testData, publicKey);
    const decrypted = await decryptData(encrypted, privateKey);
    const decryptedText = new TextDecoder().decode(decrypted);
    
    if (decryptedText !== 'mlkem_test_data') {
      throw new Error('Quantum-safe ML-KEM-768 key pair failed verification');
    }
  } catch (keyTestError) {
    console.error('❌ Quantum-safe ML-KEM-768 key pair test failed:', keyTestError);
    throw new Error(`Quantum-safe ML-KEM-768 key pair is invalid: ${keyTestError instanceof Error ? keyTestError.message : String(keyTestError)}`);
  }
  
  const profile: UserProfile = {
    uid: userId,
    displayName,
    email: email.toLowerCase(), // Normalize email for case-insensitive matching
    theme,
    publicKey: publicKeyHex,
  };
  
  // Only encrypt and store private key if passphrase is provided
  if (passphrase && passphrase.length >= AUTH_CONFIG.passphrase.minLength) {
    const encryptedPrivateKey = encryptString(privateKeyHex, passphrase);
    profile.encryptedPrivateKey = encryptedPrivateKey;
  }
  
  // Store in the database
  await createUserProfile(userId, profile);
  
  // Fetch the complete profile from the database to ensure we have all fields
  // including termsAcceptedAt and other fields that were merged
  const completeProfile = await getOwnProfileWithKeys(userId);
  if (!completeProfile) {
    throw new Error('Failed to fetch complete user profile after creation');
  }
  
  return { profile: completeProfile, privateKey: privateKeyHex };
}

/**
 * Regenerate keys for existing user
 */
export async function regenerateUserKeys(
  userId: string,
  displayName: string,
  email: string,
  passphrase: string,
  theme: 'light' | 'dark' = 'dark'
): Promise<{ profile: UserProfile; privateKey: string }> {
  // Same as create - just overwrites existing profile
  return await createUserWithKeys(userId, displayName, email, passphrase, theme);
}

/**
 * Unlock user's private key using passphrase
 */
export async function unlockPrivateKey(
  userId: string,
  passphrase: string
): Promise<{ privateKey: string; profile: UserProfile }> {
  const profile = await getOwnProfileWithKeys(userId);
  if (!profile) {
    throw new Error('User profile not found');
  }

  // ── dek-v4 envelope path ────────────────────────────────────────────────
  // Prefer the envelope when this account has one AND the passphrase has a
  // wrap. Returns null on a mixed-state account (sealed, but no passphrase
  // wrap yet) or a wrong passphrase, in which case we fall through to the v1
  // path so failures surface through its existing error handling.
  const { tryUnlockViaDekEnvelope, migrateToDekEnvelope } = await import('./dekMigration');
  const viaEnvelope = await tryUnlockViaDekEnvelope(profile, { kind: 'passphrase', passphrase });
  if (viaEnvelope) {
    // Validate exactly as the v1 path does — same shape guarantees, one place.
    if (!/^[a-fA-F0-9]+$/.test(viaEnvelope) || viaEnvelope.length !== 4800) {
      throw new Error('Incorrect passphrase. Please try again.');
    }
    // An ML-KEM-768 secret key embeds its own public key (bytes 1152..2336).
    // If that is not the account's CURRENT public key, this envelope belongs
    // to a superseded key pair: key regeneration rewrites publicKey and the v1
    // encryptedPrivateKey but leaves the old envelope behind, so re-using the
    // same passphrase would otherwise unlock the OLD key and nothing encrypted
    // since would decrypt. Prefer the v1 record when it yields the current
    // key; if it does not, behave exactly as before (never lock anyone out).
    const currentPub = (profile.publicKey || '').toLowerCase();
    const embeddedPub = viaEnvelope.slice(2304, 4672).toLowerCase();
    if (currentPub.length === 2368 && embeddedPub !== currentPub && profile.encryptedPrivateKey) {
      try {
        const v1Key = await decryptPrivateKey(profile.encryptedPrivateKey, passphrase);
        if (v1Key.length === 4800 && v1Key.slice(2304, 4672).toLowerCase() === currentPub) {
          console.warn('⚠️ Ignored a stale key envelope from before key regeneration.');
          return { privateKey: v1Key, profile };
        }
      } catch {
        // v1 does not open with this passphrase — keep the envelope result.
      }
    }
    return { privateKey: viaEnvelope, profile };
  }

  if (!profile.encryptedPrivateKey) {
    throw new Error('No encrypted private key found. Please regenerate your keys.');
  }

  const privateKey = await decryptPrivateKey(profile.encryptedPrivateKey, passphrase);

  // Unlock succeeded on v1 — seal under a DEK and/or add the passphrase wrap.
  // Additive only, never throws, never blocks the unlock.
  void migrateToDekEnvelope(userId, privateKey, { kind: 'passphrase', passphrase });

  // Verify key pair integrity (non-blocking - just warn if there's an issue)
  try {
    const isValid = await verifyKeyPair(privateKey, profile.publicKey || '');
    if (!isValid) {
      console.warn('⚠️ Private key verification failed — you may encounter encryption issues.');
    }
  } catch (error) {
    console.warn('⚠️ Could not verify key pair compatibility:', error);
  }
  
  return { privateKey, profile };
}

/**
 * Re-encrypt the user's private key with a new passphrase.
 * Verifies the current passphrase first (off-thread Argon2id), then re-encrypts
 * with the new passphrase and persists to the database.
 * Returns the decrypted private key hex so the caller can update in-memory session state.
 */
export async function reencryptPrivateKey(
  userId: string,
  currentPassphrase: string,
  newPassphrase: string
): Promise<string> {
  const profile = await getOwnProfileWithKeys(userId);
  if (!profile?.encryptedPrivateKey) {
    throw new Error('User profile or encrypted private key not found');
  }

  // Decrypt with current passphrase (runs Argon2id in a Web Worker)
  let privateKeyHex: string;
  try {
    privateKeyHex = await decryptPrivateKey(profile.encryptedPrivateKey, currentPassphrase);
  } catch {
    throw new Error('Current passphrase is incorrect');
  }

  // Re-encrypt with new passphrase
  const newEncryptedPrivateKey = encryptString(privateKeyHex, newPassphrase);

  // Verify round-trip before persisting
  let verified: string;
  try {
    verified = await decryptPrivateKey(newEncryptedPrivateKey, newPassphrase);
  } catch {
    throw new Error('Failed to verify new passphrase. Please try again.');
  }
  if (verified !== privateKeyHex) {
    throw new Error('Failed to verify new passphrase. Please try again.');
  }

  // Persist to the database, wait for server acknowledgement, read back from
  // the server to confirm the correct ciphertext was stored, then bust the
  // in-memory cache so the next unlock reads the new key.
  //
  // The dek-v4 passphrase wrap is built FIRST and written in the SAME update
  // (both live in the one private keys doc). Written separately, a closed tab
  // or dropped connection between the two left the old-passphrase wrap in
  // place — and the envelope is tried first on unlock, so the OLD passphrase
  // kept working. If the wrap cannot be prepared (no envelope, or the old
  // passphrase has no wrap) the change proceeds v1-only, exactly as before.
  let preparedWraps: UserProfile['wrappedDeks'] | null = null;
  try {
    const { prepareWrapForKek } = await import('./dekMigration');
    preparedWraps = await prepareWrapForKek(
      userId,
      { kind: 'passphrase', passphrase: currentPassphrase },
      { kind: 'passphrase', passphrase: newPassphrase }
    );
  } catch {
    preparedWraps = null;
  }

  await updateUserProfile(userId, {
    encryptedPrivateKey: newEncryptedPrivateKey,
    ...(preparedWraps ? { wrappedDeks: preparedWraps } : {}),
  });
  try {
    const { waitForDatabaseSync } = await import('@backend-provider');
    await waitForDatabaseSync();
  } catch (syncErr: any) {
    if (/offline|network|unavailable/i.test(syncErr?.message ?? '')) {
      throw new Error('Passphrase change could not be saved — your device appears to be offline. Please reconnect and try again.');
    }
  }

  // Read back directly from the database server (bypassing all local caches) to
  // confirm the correct ciphertext was stored. This catches silent write failures
  // and any scenario where a stale value would be served on the next session.
  clearUserProfileCache();
  const { getUserProfileFromServer } = await import('@backend-provider');
  const confirmedProfile = await getUserProfileFromServer(userId);
  if (confirmedProfile?.encryptedPrivateKey?.ciphertext !== newEncryptedPrivateKey.ciphertext) {
    throw new Error('Passphrase change could not be verified — please try again.');
  }

  // ── dek-v4: re-wrap the DEK under the new passphrase ─────────────────────
  // The old passphrase wrap no longer opens anything useful, so replace it.
  // We hold both passphrases here, which is the only moment the OLD wrap can be
  // used to reach the DEK — exactly the case backfillWrapForKek exists for.
  //
  // If the account is sealed but has no passphrase wrap (migrated via PRF), the
  // backfill is a no-op and migrateToDekEnvelope cannot help either, since the
  // new passphrase cannot reach the DEK. Such users acquire a passphrase wrap
  // on their next PRF unlock. Either way the v1 path above already succeeded,
  // so the passphrase change itself is complete and durable.
  try {
    const { migrateToDekEnvelope, backfillWrapForKek, hasV4Envelope } =
      await import('./dekMigration');
    if (preparedWraps) {
      // Already re-wrapped atomically with the v1 record above.
    } else if (hasV4Envelope(confirmedProfile)) {
      await backfillWrapForKek(
        userId,
        { kind: 'passphrase', passphrase: currentPassphrase },
        { kind: 'passphrase', passphrase: newPassphrase },
        { replaceExisting: true }
      );
    } else {
      // Not yet sealed — seal now under the new passphrase.
      await migrateToDekEnvelope(userId, privateKeyHex, {
        kind: 'passphrase',
        passphrase: newPassphrase,
      });
    }
  } catch (err) {
    console.warn('[DEK] Passphrase-change re-wrap skipped:', err instanceof Error ? err.message : err);
  }

  return privateKeyHex;
}

/**
 * Get public key for encryption (prefers database but validates with private key if available)
 */
export async function getPublicKeyForEncryption(
  userId: string,
  privateKey?: string
): Promise<string> {
  // Get public key from the database
  const profile = await getUserProfile(userId);
  if (!profile?.publicKey) {
    throw new Error('Public key not found. Please regenerate your keys.');
  }
  
  // If we have the private key, verify it matches the public key (non-blocking)
  if (privateKey) {
    try {
      const isValid = await verifyKeyPair(privateKey, profile.publicKey);
      if (!isValid) {
        console.warn('⚠️ WARNING: Private key does not match stored public key. You may encounter issues.');
      } else {
        console.log('✅ Public key verification successful');
      }
    } catch (error) {
      console.warn('⚠️ WARNING: Could not verify key pair compatibility for encryption:', error);
    }
  }
  
  return profile.publicKey;
}