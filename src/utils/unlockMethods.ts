/**
 * One view over every way the vault can be unlocked.
 *
 * The records live in two places for historical reasons:
 *   • profile.biometricKeys — the PRF-wrapped private key. EVERY credential has
 *     one, whichever flow registered it.
 *   • users/{uid}/hardwareKeys — extra metadata (nickname, attachment type,
 *     AAGUID) written only by the hardware-key flow.
 *
 * A credential registered through the hardware flow therefore appears in BOTH,
 * which is why the old two-card UI listed the same key twice with the two rows
 * disagreeing about scope. This module merges them into one entry per
 * credential, preferring the hardwareKeys metadata where it exists because it
 * knows the real attachment type.
 */
import { listBiometricCredentials } from './biometricAuth';
import { getRegisteredHardwareKeys, describeAuthenticator } from './hardwareKeyAuth';

export interface UnlockMethodEntry {
  /** Handle for removal. */
  credentialId: string;
  /** Database map key — the only handle for records with no stored id. */
  mapKey: string;
  /** User-facing label. */
  name: string;
  /** Where it can be used. 'unknown' when no hardwareKeys record pins it down. */
  scope: 'this-device' | 'portable' | 'unknown';
  /** Which passkey store holds it, when recorded. */
  provider: string;
  /** Held inside a signed-in account (Google, iCloud, a password manager). */
  accountBound: boolean;
  /** This device is listed in the record's deviceIds. */
  onThisDevice: boolean;
  /** Record predates device attribution — provenance unknowable. */
  unattributed: boolean;
  /** True when a hardwareKeys record exists (so removal must clear both). */
  hasHardwareRecord: boolean;
  /**
   * Registered, but with NO encrypted copy of the private key attached, so it
   * cannot unlock anything and is never offered at unlock. Left behind when
   * registration saved the key metadata and then failed before writing the
   * wrap. Surfaced so the user can remove and re-add it.
   */
  orphaned: boolean;
}

/**
 * Credential ids appear in several encodings — hex from the biometric path,
 * base64 from the hardware path, and a sanitized form as the database map key
 * (+ / = substituted). Compare on lowercase alphanumerics so one credential
 * matches itself across all of them.
 */
function normalizeId(id: string): string {
  return (id || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Remove one unlock method, clearing BOTH records.
 *
 * Routing matters: removeHardwareKey deletes the hardwareKeys entry, the
 * IndexedDB blob, AND delegates to removeBiometricKeyForCredential, whereas
 * calling the latter directly leaves an orphaned hardwareKeys row pointing at a
 * credential that can no longer unlock anything. The old split UI could produce
 * exactly that, depending on which card the user removed from.
 */
export async function removeUnlockMethod(
  userId: string,
  entry: UnlockMethodEntry,
  rotation?: {
    privateKeyHex: string;
    opener: import('../services/dekMigration').UnlockedKek;
    passphrase?: string;
  }
): Promise<{ rotated: boolean; unreachable: string[] }> {
  if (entry.hasHardwareRecord) {
    const { removeHardwareKey } = await import('./hardwareKeyAuth');
    return removeHardwareKey(userId, entry.credentialId, rotation);
  }
  const { removeBiometricKeyForCredential } = await import('./biometricAuth');
  return removeBiometricKeyForCredential(userId, entry.credentialId, rotation);
}

/**
 * Re-link an orphaned credential: the authenticator still holds it, only the
 * PRF-wrapped copy of the private key is missing (registration was interrupted
 * after the key record was saved). One assertion recovers the PRF secret and
 * writes the missing wrap — no re-registration, no stray credential left on
 * the key. Requires the vault to be unlocked (we need the plaintext to wrap).
 */
export async function repairUnlockMethod(
  userId: string,
  entry: UnlockMethodEntry,
  privateKeyHex: string
): Promise<void> {
  const { getAssertionWithOptionalPrf, storeBiometricEncryptedKey } = await import('./biometricAuth');
  const { prfOutput } = await getAssertionWithOptionalPrf(entry.credentialId);
  if (!prfOutput) {
    // The credential answered but cannot produce the PRF secret — usually a key
    // registered before the PRF extension was requested at creation. A wrap
    // derived from anything weaker would be decryptable without the key, so
    // the only honest path is a fresh registration.
    throw new Error(
      'This key responded, but cannot produce the secret needed to protect your vault key. ' +
      'Remove it and add it again to re-register it with that capability.'
    );
  }
  await storeBiometricEncryptedKey(privateKeyHex, entry.credentialId, userId, prfOutput);
}

export async function listUnlockMethods(userId: string): Promise<UnlockMethodEntry[]> {
  const [bio, hardware] = await Promise.all([
    listBiometricCredentials(userId).catch(() => []),
    getRegisteredHardwareKeys(userId).catch(() => []),
  ]);

  const hardwareByNorm = new Map(
    hardware.filter((k) => k.id).map((k) => [normalizeId(k.id), k])
  );

  const entries: UnlockMethodEntry[] = bio.map((c) => {
    const hw =
      hardwareByNorm.get(normalizeId(c.credentialId)) ??
      hardwareByNorm.get(normalizeId(c.mapKey));

    // Prefer the AAGUID actually recorded; either record may carry it.
    const provider = describeAuthenticator(c.aaguid || hw?.aaguid);

    return {
      credentialId: c.credentialId,
      mapKey: c.mapKey,
      name: hw?.nickname || provider.name,
      // Only a hardwareKeys record states the attachment type. Without one we
      // must not guess: a bare biometricKeys entry could have come from either
      // flow, and claiming 'this-device' for a roaming key (or the reverse) is
      // exactly the contradiction the two-card UI produced.
      scope: hw
        ? hw.type === 'internal'
          ? ('this-device' as const)
          : ('portable' as const)
        : ('unknown' as const),
      provider: provider.name,
      accountBound: provider.accountBound,
      onThisDevice: c.onThisDevice,
      unattributed: c.unattributed,
      hasHardwareRecord: !!hw,
      // Present in biometricKeys, so it HAS a wrap.
      orphaned: false,
    };
  });

  // A hardwareKeys record with no PRF wrap cannot unlock anything, but it is
  // still listed so the user can clear the orphan.
  const seen = new Set(entries.flatMap((e) => [normalizeId(e.credentialId), normalizeId(e.mapKey)]));
  for (const hw of hardware) {
    if (!hw.id || seen.has(normalizeId(hw.id))) continue;
    const provider = describeAuthenticator(hw.aaguid);
    entries.push({
      credentialId: hw.id,
      mapKey: hw.id,
      name: hw.nickname || provider.name,
      scope: hw.type === 'internal' ? ('this-device' as const) : ('portable' as const),
      provider: provider.name,
      accountBound: provider.accountBound,
      onThisDevice: false,
      unattributed: true,
      hasHardwareRecord: true,
      // Reached only when the credential has no biometricKeys entry.
      orphaned: true,
    });
  }

  return entries;
}
