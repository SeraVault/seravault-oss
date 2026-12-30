/**
 * Lazy migration of the vault private key to the dek-v4 envelope.
 *
 * ── Strategy ────────────────────────────────────────────────────────────────
 * Opportunistic and strictly additive. On a successful unlock we hold the
 * plaintext private key and exactly one working KEK — the one that just
 * unlocked. That is the only moment a wrap can be created, because the server
 * never sees the private key and no other component can derive a KEK.
 *
 * So: seal the key under a DEK if not already sealed, then wrap the DEK under
 * whichever KEK just succeeded. A user who unlocks by fingerprint gets a PRF
 * wrap now and a passphrase wrap the next time they type their passphrase.
 * Accounts therefore sit in a mixed v1/v4 state, potentially indefinitely —
 * hardware-only users (HardwareKeySetup deletes encryptedPrivateKey outright)
 * may never have a passphrase wrap at all. That is expected, not a failure.
 *
 * ── Non-negotiable invariants ───────────────────────────────────────────────
 * 1. NEVER delete or overwrite a v1 field. The v1 wrappings stay authoritative
 *    until the account is fully migrated and verified, and even then removal is
 *    a separate, later decision. A migration that removes the only working
 *    unlock path on a failed write is a permanent vault loss.
 * 2. NEVER surface a migration failure to the user or fail the unlock. Unlock
 *    already succeeded; migration is bookkeeping. On any error, log and move on
 *    — the next unlock retries.
 * 3. Verify before persisting. Every wrap is round-tripped in memory first, so
 *    an unopenable wrap is never written.
 * 4. Reuse the existing DEK when one is present. Re-sealing with a fresh DEK
 *    would orphan every wrap belonging to other credentials.
 */

import {
  DEK_ENVELOPE_VERSION,
  PASSPHRASE_WRAP_KEY,
  credentialWrapKey,
  decryptPrivateKeyWithDek,
  encryptPrivateKeyWithDek,
  generateDek,
  unwrapDekWithPassphraseKek,
  unwrapDekWithPrf,
  wrapDekWithPassphraseKek,
  wrapDekWithPrf,
  zeroDek,
} from '../crypto/dekEnvelope';
import { derivePassphraseKekOffThread } from '../crypto/argon2OffThread';
import { hexToBytes } from '../crypto/quantumSafeCrypto';
import type { UserProfile } from '../backend/BackendInterface';

/** The KEK that just unlocked the vault, and thus the wrap we can create. */
export type UnlockedKek =
  | { kind: 'passphrase'; passphrase: string }
  | { kind: 'prf'; prfOutput: ArrayBuffer; credentialId: string; deviceIds?: string[] };

type WrappedDekMap = NonNullable<UserProfile['wrappedDeks']>;

async function getDatabaseFns() {
  const { updateUserProfile, getOwnProfileWithKeys, clearUserProfileCache } = await import('../database');
  return { updateUserProfile, getUserProfile: getOwnProfileWithKeys, clearUserProfileCache };
}

/** True when the profile already carries a v4 envelope. */
export function hasV4Envelope(profile: Partial<UserProfile> | null | undefined): boolean {
  return !!profile?.encryptedPrivateKeyV4?.ciphertext;
}

/** True when the given KEK already has a wrap, so there is nothing to do. */
export function hasWrapFor(
  profile: Partial<UserProfile> | null | undefined,
  kek: UnlockedKek
): boolean {
  const key = kek.kind === 'passphrase' ? PASSPHRASE_WRAP_KEY : credentialWrapKey(kek.credentialId);
  return !!profile?.wrappedDeks?.[key];
}

/**
 * Recover the DEK for an already-migrated profile using the KEK that unlocked.
 * Returns null when this KEK has no wrap yet (the mixed-state case).
 */
async function recoverDek(
  profile: Partial<UserProfile>,
  kek: UnlockedKek
): Promise<Uint8Array | null> {
  const key = kek.kind === 'passphrase' ? PASSPHRASE_WRAP_KEY : credentialWrapKey(kek.credentialId);
  const wrapped = profile.wrappedDeks?.[key];
  if (!wrapped) return null;

  if (kek.kind === 'passphrase') {
    if (!wrapped.salt || !wrapped.nonce) return null;
    // Argon2id runs in a worker: this is on the interactive unlock path, and on
    // the UI thread it would freeze the page for the whole derivation.
    const passphraseKek = await derivePassphraseKekOffThread(kek.passphrase, hexToBytes(wrapped.salt));
    try {
      return unwrapDekWithPassphraseKek(
        { ciphertext: wrapped.ciphertext, nonce: wrapped.nonce },
        passphraseKek
      );
    } finally {
      zeroDek(passphraseKek);
    }
  }
  if (!wrapped.iv) return null;
  return unwrapDekWithPrf({ ciphertext: wrapped.ciphertext, iv: wrapped.iv }, kek.prfOutput);
}

/**
 * Build a wrap of `dek` for the given KEK, verifying it round-trips before it is
 * returned. Throws if the wrap cannot be reopened — the caller must not persist.
 */
async function buildVerifiedWrap(
  dek: Uint8Array,
  kek: UnlockedKek
): Promise<{ key: string; value: WrappedDekMap[string] }> {
  if (kek.kind === 'passphrase') {
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const passphraseKek = await derivePassphraseKekOffThread(kek.passphrase, salt);
    let wrap;
    try {
      wrap = wrapDekWithPassphraseKek(dek, passphraseKek, salt);
    } finally {
      zeroDek(passphraseKek);
    }
    // Verify the way a later unlock will open it: re-derive from the STORED
    // salt, not the KEK already in hand, so a mis-encoded salt is caught here.
    const verifyKek = await derivePassphraseKekOffThread(kek.passphrase, hexToBytes(wrap.salt));
    let check: Uint8Array;
    try {
      check = unwrapDekWithPassphraseKek(wrap, verifyKek);
    } finally {
      zeroDek(verifyKek);
    }
    if (check.length !== dek.length || !check.every((b, i) => b === dek[i])) {
      throw new Error('Passphrase DEK wrap failed verification');
    }
    zeroDek(check);
    return { key: PASSPHRASE_WRAP_KEY, value: wrap };
  }

  const wrap = await wrapDekWithPrf(dek, kek.prfOutput, kek.credentialId, kek.deviceIds);
  const check = await unwrapDekWithPrf(wrap, kek.prfOutput);
  if (check.length !== dek.length || !check.every((b, i) => b === dek[i])) {
    throw new Error('PRF DEK wrap failed verification');
  }
  zeroDek(check);
  return { key: credentialWrapKey(kek.credentialId), value: wrap };
}

/**
 * Migrate this account to the dek-v4 envelope, or add a wrap for a KEK that does
 * not have one yet.
 *
 * Safe to call after every successful unlock: it is idempotent, returns early
 * when there is nothing to do, and never throws — failures are logged and
 * retried on the next unlock.
 *
 * @param privateKeyHex the just-unlocked private key (4800 hex chars)
 * @param kek           the KEK that performed the unlock
 * @returns whether anything was written
 */
export async function migrateToDekEnvelope(
  userId: string,
  privateKeyHex: string,
  kek: UnlockedKek
): Promise<boolean> {
  let dek: Uint8Array | null = null;
  try {
    const { getUserProfile, updateUserProfile, clearUserProfileCache } = await getDatabaseFns();
    const profile = await getUserProfile(userId);
    if (!profile) return false;

    // Nothing to do: already sealed AND this KEK already has a wrap.
    if (hasV4Envelope(profile) && hasWrapFor(profile, kek)) return false;

    const update: Partial<UserProfile> = {};
    const existingWraps: WrappedDekMap = { ...(profile.wrappedDeks || {}) };

    if (hasV4Envelope(profile)) {
      // Sealed already — reuse the SAME DEK so other credentials' wraps stay
      // valid. Re-sealing under a fresh DEK here would orphan every one of them
      // and lock the user out of their other authenticators.
      dek = await recoverDek(profile, kek);
      if (!dek) {
        // Mixed state: the account is sealed, but this KEK has no wrap, so the
        // DEK is unreachable from here. We hold the plaintext private key, but
        // that does NOT let us recover the DEK — the seal goes key→DEK, not the
        // reverse.
        //
        // Re-sealing under a fresh DEK would orphan every other credential's
        // wrap and lock the user out of their other authenticators, so the only
        // safe action is to leave the envelope alone. This KEK gets its wrap
        // when the user next unlocks with a method that CAN reach the DEK (see
        // backfillWrapForKek), or on re-registration.
        console.warn(
          `[DEK] ${kek.kind} KEK has no wrap and cannot reach the existing DEK; leaving the envelope untouched.`
        );
        return false;
      }

      // Sanity: the sealed copy must actually be this user's key.
      const sealed = profile.encryptedPrivateKeyV4!;
      const recovered = await decryptPrivateKeyWithDek(
        { ciphertext: sealed.ciphertext, iv: sealed.iv },
        dek
      );
      if (recovered !== privateKeyHex) {
        console.error('[DEK] Sealed private key does not match the unlocked key; refusing to touch the envelope.');
        return false;
      }
    } else {
      // First migration for this account: seal the key under a fresh DEK.
      dek = generateDek();
      const sealed = await encryptPrivateKeyWithDek(privateKeyHex, dek);

      // Verify the seal round-trips before it is written anywhere.
      const check = await decryptPrivateKeyWithDek(sealed, dek);
      if (check !== privateKeyHex) {
        throw new Error('DEK seal failed verification');
      }
      update.encryptedPrivateKeyV4 = sealed;
    }

    const { key, value } = await buildVerifiedWrap(dek, kek);
    update.wrappedDeks = { ...existingWraps, [key]: value };

    // Additive write only. v1 fields (encryptedPrivateKey, biometricKeys,
    // biometricKey) are deliberately absent from `update` and remain the
    // authoritative unlock path.
    await updateUserProfile(userId, update);
    clearUserProfileCache();

    console.log(`[DEK] Migrated/extended envelope for ${kek.kind} KEK (version ${DEK_ENVELOPE_VERSION})`);
    return true;
  } catch (err) {
    // Never fail an unlock for a migration problem — see invariant 2.
    console.warn(
      '[DEK] Envelope migration skipped; will retry on next unlock:',
      err instanceof Error ? err.message : err
    );
    return false;
  } finally {
    if (dek) zeroDek(dek);
  }
}

/**
 * Add a wrap for `target` using a KEK that CAN already reach the DEK.
 *
 * This closes the mixed-state gap. migrateToDekEnvelope can only wrap the KEK
 * that just unlocked, so a passphrase-only KEK on a PRF-migrated account would
 * otherwise never acquire a wrap. Call this at the moments where two KEKs are
 * available at once — e.g. a passphrase change (passphrase + existing wrap), or
 * registering a new authenticator while unlocked.
 *
 * Never throws; returns whether a wrap was written.
 */
export async function backfillWrapForKek(
  userId: string,
  opener: UnlockedKek,
  target: UnlockedKek,
  options?: { replaceExisting?: boolean }
): Promise<boolean> {
  let dek: Uint8Array | null = null;
  try {
    const { getUserProfile, updateUserProfile, clearUserProfileCache } = await getDatabaseFns();
    const profile = await getUserProfile(userId);
    if (!profile || !hasV4Envelope(profile)) return false;
    // A passphrase change targets the SAME map key ('passphrase') that already
    // exists, so callers replacing a KEK must opt in explicitly — otherwise the
    // new passphrase would silently never get a wrap.
    if (!options?.replaceExisting && hasWrapFor(profile, target)) return false;

    dek = await recoverDek(profile, opener);
    if (!dek) return false;

    const { key, value } = await buildVerifiedWrap(dek, target);
    await updateUserProfile(userId, {
      wrappedDeks: { ...(profile.wrappedDeks || {}), [key]: value },
    });
    clearUserProfileCache();
    console.log(`[DEK] Backfilled ${target.kind} wrap using an existing ${opener.kind} wrap`);
    return true;
  } catch (err) {
    console.warn(
      '[DEK] Wrap backfill skipped:',
      err instanceof Error ? err.message : err
    );
    return false;
  } finally {
    if (dek) zeroDek(dek);
  }
}

/**
 * Build — but do NOT write — the complete wrappedDeks map that results from
 * replacing/adding `target`'s wrap, using `opener` to reach the DEK.
 *
 * For callers that must persist the new wrap in the SAME write as another
 * field. A passphrase change uses it so the v1 record and the passphrase wrap
 * flip together: written separately, an interruption between the two left the
 * OLD passphrase able to open the envelope indefinitely.
 *
 * Never throws. Returns null when there is no envelope or the opener cannot
 * reach the DEK — the caller then falls back to its v1-only behaviour.
 */
export async function prepareWrapForKek(
  userId: string,
  opener: UnlockedKek,
  target: UnlockedKek
): Promise<WrappedDekMap | null> {
  let dek: Uint8Array | null = null;
  try {
    const { getUserProfile } = await getDatabaseFns();
    const profile = await getUserProfile(userId);
    if (!profile || !hasV4Envelope(profile)) return null;
    dek = await recoverDek(profile, opener);
    if (!dek) return null;
    const { key, value } = await buildVerifiedWrap(dek, target);
    return { ...(profile.wrappedDeks || {}), [key]: value };
  } catch (err) {
    console.warn('[DEK] Could not prepare wrap:', err instanceof Error ? err.message : err);
    return null;
  } finally {
    if (dek) zeroDek(dek);
  }
}

/**
 * Retire the previous key pair's envelope after KEY REGENERATION.
 *
 * Regeneration writes a new publicKey + v1 encryptedPrivateKey, but the old
 * envelope (encryptedPrivateKeyV4 + every wrappedDeks / biometricKeys entry)
 * would otherwise stay: it seals the OLD private key, is tried first on unlock,
 * and any unlock method registered afterwards would wrap the OLD DEK. This
 * replaces it with one sealing the NEW key (wrapped for the passphrase), or
 * removes it when there is no passphrase to wrap for.
 *
 * Only call once the old key is no longer needed (files migrated, or the user
 * chose not to migrate): this discards the last stored copy of the old key.
 * Never throws; returns whether the stale envelope was retired.
 */
export async function resealEnvelopeAfterRegeneration(
  userId: string,
  newPrivateKeyHex: string,
  passphrase?: string
): Promise<boolean> {
  let dek: Uint8Array | null = null;
  try {
    const { getUserProfile, updateUserProfile, clearUserProfileCache } = await getDatabaseFns();
    clearUserProfileCache();
    const profile = await getUserProfile(userId);
    if (!profile) return false;

    const hasStale =
      hasV4Envelope(profile) ||
      Object.keys(profile.wrappedDeks || {}).length > 0 ||
      Object.keys(profile.biometricKeys || {}).length > 0;
    if (!hasStale) return false;

    // Empty maps are authoritative: writePrivateKeyMaterial tombstones every
    // existing entry, so the old key pair's wraps are actually deleted.
    const update: Record<string, unknown> = { biometricKeys: {}, wrappedDeks: {} };

    if (passphrase) {
      dek = generateDek();
      const sealed = await encryptPrivateKeyWithDek(newPrivateKeyHex, dek);
      if ((await decryptPrivateKeyWithDek(sealed, dek)) !== newPrivateKeyHex) {
        throw new Error('DEK seal failed verification');
      }
      const { key, value } = await buildVerifiedWrap(dek, { kind: 'passphrase', passphrase });
      update.encryptedPrivateKeyV4 = sealed;
      update.wrappedDeks = { [key]: value };
    } else if (hasV4Envelope(profile)) {
      const { backendService } = await import('../backend/BackendService');
      update.encryptedPrivateKeyV4 = backendService.utils.deleteField();
    }

    await updateUserProfile(userId, update as Partial<UserProfile>);
    clearUserProfileCache();
    console.log('[DEK] Retired the previous key pair\'s envelope after regeneration.');
    return true;
  } catch (err) {
    console.warn('[DEK] Could not retire stale envelope:', err instanceof Error ? err.message : err);
    return false;
  } finally {
    if (dek) zeroDek(dek);
  }
}

/**
 * Rotate the DEK so a revoked credential's previously-issued wrap becomes inert.
 *
 * ── Why rotation, and not just deleting the wrap ────────────────────────────
 * Deleting `wrappedDeks[revoked]` removes it from the live document, but anyone
 * holding a copy of that wrap (database history, a backup, a cached profile)
 * can still open it with the revoked authenticator and recover the DEK — which
 * still decrypts the sealed private key. Rotation re-seals under a NEW DEK, so
 * every previously-issued wrap, retained or not, opens nothing.
 *
 * ── The hard constraint ─────────────────────────────────────────────────────
 * A PRF wrap can only be rebuilt while the authenticator is physically present
 * to produce its PRF output. We hold exactly one KEK here — the one that
 * authorised the revocation. We therefore CANNOT re-wrap for the user's other
 * credentials, and re-sealing regardless would lock them all out.
 *
 * So rotation is only safe when the survivors are exactly the KEKs we can
 * rebuild: the opener, plus any passphrase wrap if the passphrase was supplied.
 * When other credentials survive, we fall back to deleting the revoked wrap and
 * report `rotated: false` — strictly better than the pre-DEK behaviour (the
 * live document no longer offers it) but not cryptographic revocation.
 *
 * Callers that want guaranteed rotation should collect the passphrase and pass
 * it, which makes the passphrase wrap rebuildable and covers the common
 * "revoke a lost key, keep my passphrase" case.
 *
 * @returns what actually happened, so callers can tell the user the truth
 */
export async function rotateDekAfterRevocation(
  userId: string,
  privateKeyHex: string,
  opener: UnlockedKek,
  revokedCredentialId: string,
  options?: { passphrase?: string }
): Promise<{ rotated: boolean; removed: boolean; unreachable: string[] }> {
  let oldDek: Uint8Array | null = null;
  let newDek: Uint8Array | null = null;
  try {
    const { getUserProfile, updateUserProfile, clearUserProfileCache } = await getDatabaseFns();
    const profile = await getUserProfile(userId);
    if (!profile || !hasV4Envelope(profile)) return { rotated: false, removed: false, unreachable: [] };

    const revokedKey = credentialWrapKey(revokedCredentialId);
    const openerKey = opener.kind === 'passphrase' ? PASSPHRASE_WRAP_KEY : credentialWrapKey(opener.credentialId);

    const surviving = { ...(profile.wrappedDeks || {}) };
    const hadRevoked = !!surviving[revokedKey];
    delete surviving[revokedKey];

    // Which survivors can we actually rebuild a wrap for?
    const rebuildable = new Set<string>([openerKey]);
    if (options?.passphrase) rebuildable.add(PASSPHRASE_WRAP_KEY);

    const unreachable = Object.keys(surviving).filter(k => !rebuildable.has(k));

    if (unreachable.length > 0) {
      // Cannot rotate without orphaning those credentials. Delete the revoked
      // wrap and stop. Deliberately NOT an error: removal still succeeded.
      if (hadRevoked) {
        await updateUserProfile(userId, { wrappedDeks: surviving });
        clearUserProfileCache();
      }
      console.warn(
        `[DEK] Revoked wrap removed but DEK not rotated — ${unreachable.length} other credential(s) could not be re-wrapped.`
      );
      return { rotated: false, removed: hadRevoked, unreachable };
    }

    // Every survivor is rebuildable: re-seal under a fresh DEK.
    oldDek = await recoverDek(profile, opener);
    if (!oldDek) {
      console.warn('[DEK] Cannot reach the DEK with the supplied KEK; skipping rotation.');
      return { rotated: false, removed: false, unreachable: [] };
    }

    // The sealed copy must be this user's key before we replace anything.
    const sealedNow = profile.encryptedPrivateKeyV4!;
    const check = await decryptPrivateKeyWithDek(
      { ciphertext: sealedNow.ciphertext, iv: sealedNow.iv },
      oldDek
    );
    if (check !== privateKeyHex) {
      console.error('[DEK] Sealed key does not match the unlocked key; refusing to rotate.');
      return { rotated: false, removed: false, unreachable: [] };
    }

    newDek = generateDek();
    const resealed = await encryptPrivateKeyWithDek(privateKeyHex, newDek);
    if ((await decryptPrivateKeyWithDek(resealed, newDek)) !== privateKeyHex) {
      throw new Error('Re-seal failed verification');
    }

    const rebuilt: WrappedDekMap = {};
    const openerWrap = await buildVerifiedWrap(newDek, opener);
    rebuilt[openerWrap.key] = openerWrap.value;
    if (options?.passphrase) {
      const pwWrap = await buildVerifiedWrap(newDek, { kind: 'passphrase', passphrase: options.passphrase });
      rebuilt[pwWrap.key] = pwWrap.value;
    }

    // Single write: new sealed key and the complete new wrap set replace the old
    // ones together, so there is no window where they disagree.
    await updateUserProfile(userId, {
      encryptedPrivateKeyV4: resealed,
      wrappedDeks: rebuilt,
    });
    clearUserProfileCache();

    console.log('[DEK] Rotated DEK after revocation; all previously-issued wraps are now inert.');
    return { rotated: true, removed: hadRevoked, unreachable: [] };
  } catch (err) {
    // Never throw: revocation of the v1 record has already happened and must
    // not be reported as failed because rotation had a problem.
    console.warn('[DEK] Rotation skipped:', err instanceof Error ? err.message : err);
    return { rotated: false, removed: false, unreachable: [] };
  } finally {
    if (oldDek) zeroDek(oldDek);
    if (newDek) zeroDek(newDek);
  }
}

/**
 * Rotate the DEK down to the passphrase wrap alone.
 *
 * For the full-reset path (removing ALL biometric/hardware unlock at once).
 * Unlike rotateDekAfterRevocation there is no per-credential bookkeeping and no
 * unreachable-survivor problem: every PRF wrap is being discarded, so the
 * passphrase is by definition the only survivor and is always rebuildable from
 * the supplied value.
 *
 * The caller is expected to have already cleared the PRF wraps; this re-seals
 * under a new DEK so any retained copy of those wraps opens nothing.
 *
 * Never throws; returns whether rotation happened.
 */
export async function rotateDekToPassphraseOnly(
  userId: string,
  privateKeyHex: string,
  passphrase: string
): Promise<boolean> {
  let newDek: Uint8Array | null = null;
  try {
    const { getUserProfile, updateUserProfile, clearUserProfileCache } = await getDatabaseFns();
    const profile = await getUserProfile(userId);
    if (!profile || !hasV4Envelope(profile)) return false;

    // Confirm the sealed copy is this user's key before replacing anything.
    const existingDek = await recoverDek(profile, { kind: 'passphrase', passphrase });
    if (!existingDek) {
      console.warn('[DEK] No usable passphrase wrap; skipping reset rotation.');
      return false;
    }
    try {
      const sealed = profile.encryptedPrivateKeyV4!;
      const recovered = await decryptPrivateKeyWithDek(
        { ciphertext: sealed.ciphertext, iv: sealed.iv },
        existingDek
      );
      if (recovered !== privateKeyHex) {
        console.error('[DEK] Sealed key does not match the unlocked key; refusing to rotate.');
        return false;
      }
    } finally {
      zeroDek(existingDek);
    }

    newDek = generateDek();
    const resealed = await encryptPrivateKeyWithDek(privateKeyHex, newDek);
    if ((await decryptPrivateKeyWithDek(resealed, newDek)) !== privateKeyHex) {
      throw new Error('Re-seal failed verification');
    }
    const pwWrap = await buildVerifiedWrap(newDek, { kind: 'passphrase', passphrase });

    await updateUserProfile(userId, {
      encryptedPrivateKeyV4: resealed,
      wrappedDeks: { [pwWrap.key]: pwWrap.value },
    });
    clearUserProfileCache();
    console.log('[DEK] Rotated to passphrase-only; all previously-issued wraps are now inert.');
    return true;
  } catch (err) {
    console.warn('[DEK] Reset rotation skipped:', err instanceof Error ? err.message : err);
    return false;
  } finally {
    if (newDek) zeroDek(newDek);
  }
}

/**
 * Unlock via the v4 envelope, or null when this account/KEK cannot use it yet.
 *
 * Returning null is the normal mixed-state path, not an error: the caller falls
 * back to the v1 wrappings.
 */
export async function tryUnlockViaDekEnvelope(
  profile: Partial<UserProfile> | null | undefined,
  kek: UnlockedKek
): Promise<string | null> {
  if (!hasV4Envelope(profile) || !profile) return null;
  let dek: Uint8Array | null = null;
  try {
    dek = await recoverDek(profile, kek);
    if (!dek) return null;
    const sealed = profile.encryptedPrivateKeyV4!;
    return await decryptPrivateKeyWithDek({ ciphertext: sealed.ciphertext, iv: sealed.iv }, dek);
  } catch {
    // A wrong passphrase/PRF fails the AEAD tag here. Fall back to v1 so the
    // caller reports the failure through its existing, well-tested error paths.
    return null;
  } finally {
    if (dek) zeroDek(dek);
  }
}
