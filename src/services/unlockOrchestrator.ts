import { unlockPrivateKey } from './keyManagement';
import {
  hasBiometricSetup,
  hasConfirmedDeviceCredential,
  isCredentialConfirmedForDevice,
  getLocalCredentialIds,
  hasLocalPrfCredential,
  isBiometricAvailable,
  syncLocalCredentialsFromDatabase,
  unlockPrivateKeyWithDevice,
} from '../utils/biometricAuth';
// hasBiometricSetup is used both for offering methods and for the
// post-eviction discoverable-unlock recovery path in unlockWithHardware.
import {
  getHardwareKeyCapabilities,
  getRegisteredHardwareKeys,
  hasStoredPrivateKey,
  retrievePrivateKeyFromHardware,
} from '../utils/hardwareKeyAuth';

export type UnlockMethod = 'hardware' | 'biometric' | 'passphrase' | 'keyfile';

export interface AvailableUnlockMethodsResult {
  methods: UnlockMethod[];
  primaryMethod: UnlockMethod;
  registeredKeyIsPlatform: boolean;
  // True only when a credential is CONFIRMED present on this device (stamped
  // for this deviceId in the database, or backed by a local IndexedDB blob).
  // The unlock dialog auto-launches the WebAuthn prompt only in that case;
  // otherwise the method is offered as a button the user must click. This is
  // what keeps devices from popping prompts for passkeys that live elsewhere.
  autoTrigger: boolean;
  /**
   * Names of security keys that are registered but cannot unlock (no PRF wrap).
   * The dialog surfaces these so a user who registered a key and then does not
   * see it offered is told why, instead of concluding the app forgot it.
   */
  unusableHardwareKeys: string[];
  /** True when security keys exist but the embedded shell cannot prompt for their PIN. */
  shellBlocksHardwareKeys: boolean;
}

interface LocalHardwareCredential {
  credentialId: string;
  isPlatform: boolean;
}

async function findLocalHardwareCredential(userId: string): Promise<LocalHardwareCredential | null> {
  const hwCaps = await getHardwareKeyCapabilities();
  if (!hwCaps.supported) return null;

  const keys = await getRegisteredHardwareKeys(userId);
  if (keys.length === 0) return null;

  await syncLocalCredentialsFromDatabase(userId);

  for (const key of keys) {
    if (hasLocalPrfCredential(userId, key.id) || await hasStoredPrivateKey(key.id, userId)) {
      return {
        credentialId: key.id,
        isPlatform: key.type === 'internal',
      };
    }
  }

  return null;
}

export async function getAvailableUnlockMethods(
  userId: string,
  options?: { isMobile?: boolean; isEmbeddedShell?: boolean }
): Promise<AvailableUnlockMethodsResult> {
  const methods: UnlockMethod[] = ['passphrase'];
  let registeredKeyIsPlatform = false;
  let autoTrigger = false;
  // Security keys that are registered but have no PRF wrap, so they cannot
  // unlock and are deliberately not offered. Reported so the dialog can say
  // WHY a key the user registered is missing, instead of silently omitting it.
  let unusableHardwareKeys: string[] = [];
  let shellBlocksHardwareKeys = false;
  const isMobile = options?.isMobile === true;
  // The desktop shell (Electron) can drive an allowlisted CTAP request but has
  // NO UI for the key's PIN entry — Chromium's PIN dialog is browser-layer,
  // not engine-layer. Since assertions require user verification (a PIN on
  // security keys), offering 'hardware' in the shell produces a request that
  // pends forever: the July shell verification passed only because assertions
  // then used userVerification 'preferred' (touch-only). Until Electron ships
  // FIDO PIN UI, the shell gets passphrase + an explanation, not a hang.
  const isEmbeddedShell =
    options?.isEmbeddedShell ??
    (typeof navigator !== 'undefined' && navigator.userAgent.includes('Electron'));

  try {
    // Cross-reference the two records: a hardwareKeys entry with no PRF wrap is
    // inert. This is the state left behind when registration saved the key and
    // then failed before writing the encrypted copy.
    try {
      const [hwKeys, { listBiometricCredentials }] = await Promise.all([
        getRegisteredHardwareKeys(userId),
        import('../utils/biometricAuth'),
      ]);
      const norm = (id: string) => (id || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const wrapped = new Set(
        (await listBiometricCredentials(userId)).flatMap((c) =>
          [norm(c.credentialId), norm(c.mapKey)].filter(Boolean)
        )
      );
      unusableHardwareKeys = hwKeys
        .filter((k) => k.id && !wrapped.has(norm(k.id)))
        .map((k) => k.nickname || k.id);
    } catch { /* best effort — never block unlock detection */ }

    const localHardware = await findLocalHardwareCredential(userId);
    if (isEmbeddedShell && (await getRegisteredHardwareKeys(userId)).some(k => k.type !== 'internal')) {
      shellBlocksHardwareKeys = true;
    }
    if (localHardware && !isEmbeddedShell && (!isMobile || localHardware.isPlatform)) {
      methods.unshift('hardware');
      // A database type of 'internal' is only trustworthy when this device
      // actually has a platform authenticator. Some USB keys mis-report their
      // transports as 'internal' at registration, and records written before
      // registerHardwareKey pinned the type still say 'internal'. On a desktop
      // with no platform authenticator (e.g. Linux), presenting such a key
      // with fingerprint/PIN framing is wrong — call it a security key.
      registeredKeyIsPlatform =
        localHardware.isPlatform && (isMobile || await isBiometricAvailable());
      // Auto-launch the prompt only when the credential is confirmed on this
      // device: stamped for this deviceId, or backed by a local IndexedDB
      // blob (hasStoredPrivateKey WITHOUT userId checks IndexedDB only —
      // passing userId would also consult the PRF cache, whose legacy entries
      // are exactly the unconfirmed ones).
      autoTrigger =
        (await isCredentialConfirmedForDevice(userId, localHardware.credentialId)) ||
        (await hasStoredPrivateKey(localHardware.credentialId));
    }
  } catch {
    // keep fallback methods
  }

  // NOT gated on the hardware branch above. A user may have BOTH a security
  // key and a device passkey registered; skipping this when a hardware
  // credential was found meant only one of them was ever offered, so the other
  // was unreachable from the unlock dialog.
  {
    try {
      await syncLocalCredentialsFromDatabase(userId);
      const localCredentialIds = getLocalCredentialIds(userId);
      // registerBiometric() stores hex credential IDs for platform passkeys.
      // If only base64 IDs are present, they are typically hardware-key records
      // and should not surface as a phone passkey/biometric option.
      const hasLikelyPlatformCredential = localCredentialIds.some(id => /^[0-9a-f]+$/.test(id) && id.length % 2 === 0);
      if (hasLikelyPlatformCredential && await hasBiometricSetup(userId) && !methods.includes('biometric')) {
        if (methods.includes('hardware')) {
          // Hardware was found first and stays primary; add biometric as an
          // alternative rather than displacing it. Do NOT touch autoTrigger —
          // that decision belongs to the primary method.
          methods.splice(1, 0, 'biometric');
        } else {
          methods.unshift('biometric');
          autoTrigger = await hasConfirmedDeviceCredential(userId);
        }
      }
    } catch {
      // keep fallback methods
    }
  }

  // Eviction recovery: if we still haven't surfaced a device method but
  // The database has PRF records, offer one anyway. This is the ONLY unlock path
  // after the local credential cache is wiped (deploy cache-clear, iOS ITP,
  // Android storage pressure) — without it users are locked out. Both
  // unlockWithBiometric and unlockWithHardware route to the discoverable PRF
  // assertion, which recovers using the authenticator's real credential id and
  // needs no local state.
  //
  // autoTrigger deliberately stays false here: these records may belong to
  // the user's OTHER devices, so the method is offered as a button, never as
  // an unprompted WebAuthn dialog.
  if (!methods.includes('hardware') && !methods.includes('biometric')) {
    try {
      if (await hasBiometricSetup(userId)) {
        // Decide platform (fingerprint/Face/PIN) vs cross-platform (security
        // key) from the REGISTERED KEY TYPES in the database — not local state,
        // which is what got evicted. type === 'internal' means a platform
        // authenticator. Surfacing the right method matters: the UI renders
        // 'hardware' for a platform key as a generic "security key" prompt and
        // hides the fingerprint framing, so a fingerprint user would otherwise
        // see their device-unlock option disappear.
        const registeredKeys = await getRegisteredHardwareKeys(userId);
        const hasPlatformKey = registeredKeys.some(k => k.type === 'internal');
        const hasCrossPlatformKey = registeredKeys.some(k => k.type !== 'internal');

        // Only trust a type:'internal' record as "platform" when this device
        // can actually do platform auth. Records written before
        // registerHardwareKey pinned the type may say 'internal' for a USB key
        // that mis-reported its transports; on a desktop with no platform
        // authenticator (e.g. Linux), routing that record to the fingerprint
        // panel dead-ends and the security-key option silently disappears.
        // Surfacing 'hardware' is safe in both readings of the record: the
        // discoverable PRF recovery inside unlockWithHardware works for a
        // roaming key and for a passkey synced from another device (hybrid).
        const platformAuthUsable =
          hasPlatformKey && (isMobile || await isBiometricAvailable());

        if (hasPlatformKey && platformAuthUsable) {
          // On mobile, platform biometric is the natural option; surface it as
          // 'biometric' so the UI shows the fingerprint/device-unlock panel.
          methods.unshift('biometric');
          registeredKeyIsPlatform = true;
          // A roaming key may be registered alongside the platform key — keep
          // it reachable as an alternative on desktop.
          if (hasCrossPlatformKey && !isMobile) {
            methods.splice(1, 0, 'hardware');
          }
        } else if ((hasCrossPlatformKey || hasPlatformKey) && !isMobile && !isEmbeddedShell) {
          // Cross-platform security key — only meaningful on desktop. Also the
          // landing spot for 'internal'-typed records on devices without a
          // platform authenticator (see comment above).
          methods.unshift('hardware');
        } else if (registeredKeys.length === 0) {
          // PRF records exist but no hardwareKeys doc (e.g. platform passkey
          // registered via the biometric flow). Offer biometric.
          methods.unshift('biometric');
          registeredKeyIsPlatform = true;
        }
      }
    } catch {
      // keep fallback methods
    }
  }

  methods.push('keyfile');

  return {
    methods,
    primaryMethod: methods[0],
    registeredKeyIsPlatform,
    autoTrigger,
    unusableHardwareKeys,
    shellBlocksHardwareKeys,
  };
}

export async function unlockWithPassphrase(userId: string, passphrase: string): Promise<string> {
  const result = await unlockPrivateKey(userId, passphrase);
  return result.privateKey;
}

export async function unlockWithBiometric(
  userId: string,
  options?: { interactive?: boolean; preferDiscoverable?: boolean; credentialId?: string }
): Promise<string> {
  const key = await unlockPrivateKeyWithDevice(userId, {
    interactive: options?.interactive,
    preferDiscoverable: options?.preferDiscoverable,
    credentialId: options?.credentialId,
  });
  // A DELIBERATE successful device unlock (the user clicked the button and
  // completed the prompt) is the signal to re-enable the load-time attempt.
  if (options?.interactive) clearAutoUnlockOptOut(userId);
  return key;
}

export async function unlockWithHardware(userId: string): Promise<string> {
  const localHardware = await findLocalHardwareCredential(userId);
  if (localHardware) {
    try {
      return await retrievePrivateKeyFromHardware(localHardware.credentialId, userId);
    } catch (err) {
      // Record why the LOCAL path failed before falling through. Previously a
      // failure here surfaced as a bare error with nothing in the diagnostics
      // report, so "my key stopped working" was undiagnosable.
      const { logUnlockFailure } = await import('../utils/biometricAuth');
      logUnlockFailure('hardware/local', err);
      throw err;
    }
  }

  // No local credential material — this happens after localStorage/IndexedDB
  // eviction (deploy cache-clear, iOS ITP, Android storage pressure). A
  // hardware/passkey-ONLY user would otherwise be permanently locked out.
  //
  // Recover via the discoverable PRF assertion: it asks the authenticator for
  // its real credential (rawId) and brute-force-decrypts against every PRF
  // record stored in the database — no local state required. Only reachable when
  // Database actually has PRF records for this user, so we don't prompt users
  // who never set up a hardware key.
  if (await hasBiometricSetup(userId)) {
    const { unlockPrivateKeyWithDevice, listBiometricCredentials } = await import('../utils/biometricAuth');
    // Allowlist every credential the SERVER knows about — hardwareKeys ids and
    // biometricKeys credential ids are readable pre-unlock and are not secrets.
    // A bare discoverable request needs the browser's account-picker UI, which
    // Electron on Linux does not implement: the request never dispatched and
    // unlock hung on "Waiting for key…". An allowlisted assertion drives the
    // authenticator directly in every engine; the resolver still brute-matches
    // whichever credential answered against the stored records.
    const allowCredentialIds: string[] = [];
    try {
      const hwKeys = await getRegisteredHardwareKeys(userId);
      for (const k of hwKeys) if (k.id) allowCredentialIds.push(k.id);
      for (const c of await listBiometricCredentials(userId)) {
        if (c.credentialId) allowCredentialIds.push(c.credentialId);
      }
    } catch { /* fall through to discoverable */ }
    return unlockPrivateKeyWithDevice(userId, {
      interactive: true,
      preferDiscoverable: true,
      allowCredentialIds,
    });
  }

  throw new Error('Private key not stored for this hardware key. Please re-register it in Profile → Security → Ways to Unlock.');
}

/** localStorage key: how this user last unlocked the vault in this browser. */
const LAST_METHOD_KEY = (userId: string) => `sv_last_unlock_method_${userId}`;

export function rememberUnlockMethod(userId: string, method: UnlockMethod): void {
  try { localStorage.setItem(LAST_METHOD_KEY(userId), method); } catch { /* storage policy */ }
}

/**
 * The method to show first: the one last used here if it is still offered.
 * 'biometric' and 'hardware' are two routes to a registered passkey and only
 * one of them is ever offered, so either stands in for the other.
 */
export function preferredUnlockMethod(userId: string, methods: UnlockMethod[], fallback: UnlockMethod): UnlockMethod {
  let last: string | null = null;
  try { last = localStorage.getItem(LAST_METHOD_KEY(userId)); } catch { /* storage policy */ }
  if (last === 'biometric' || last === 'hardware') {
    return methods.find((m) => m === last) ?? methods.find((m) => m === 'biometric' || m === 'hardware') ?? fallback;
  }
  return methods.find((m) => m === last) ?? fallback;
}

/** localStorage key: set when the user cancels the load-time unlock prompt. */
const AUTO_UNLOCK_OPTOUT_KEY = (userId: string) => `sv_auto_unlock_optout_${userId}`;

/** Re-enable the load-time prompt once a deliberate device unlock succeeds. */
export function clearAutoUnlockOptOut(userId: string): void {
  try { localStorage.removeItem(AUTO_UNLOCK_OPTOUT_KEY(userId)); } catch { /* storage policy */ }
}

export async function trySilentDeviceUnlock(userId: string): Promise<string | null> {
  // "Silent" is aspirational: platforms like Touch ID resolve this without UI,
  // but a browser-store passkey (Google Password Manager on Linux, for one)
  // ALWAYS shows a modal PIN dialog — an unprompted popup at every app load.
  // If the user cancelled it once, stop auto-firing; the dialog's own button
  // still works, and a successful deliberate unlock re-enables this.
  try {
    if (localStorage.getItem(AUTO_UNLOCK_OPTOUT_KEY(userId)) === 'true') return null;
  } catch { /* storage policy */ }

  const localCreds = await syncLocalCredentialsFromDatabase(userId);
  if (localCreds.length === 0) return null;

  // "Silent" unlock only makes sense with a platform authenticator. Without
  // one, every credential here would need a roaming-key or hybrid-phone prompt
  // — and a mis-typed 'internal' USB-key record would otherwise pop a surprise
  // security-key dialog at app load.
  if (!(await isBiometricAvailable())) return null;

  const hwKeys = await getRegisteredHardwareKeys(userId);
  for (const key of hwKeys) {
    if (key.type !== 'internal') {
      if (hasLocalPrfCredential(userId, key.id) || await hasStoredPrivateKey(key.id, userId)) {
        return null;
      }
    }
  }

  // An unprompted WebAuthn dialog at app load is only acceptable for a
  // credential CONFIRMED on this device (stamped for this deviceId). Legacy
  // unstamped cache entries wait for the dialog instead — one successful
  // manual unlock stamps them and silent unlock starts working from then on.
  let confirmedId: string | null = null;
  for (const id of localCreds) {
    if (await isCredentialConfirmedForDevice(userId, id)) {
      confirmedId = id;
      break;
    }
  }
  if (!confirmedId) return null;

  // Pin the assertion to the confirmed credential so the browser can never
  // route the load-time prompt to some other credential.
  try {
    return await unlockWithBiometric(userId, { interactive: false, credentialId: confirmedId });
  } catch (err) {
    // A cancel/timeout means the user did not want this prompt. Remember that,
    // or it fires again on every load — the exact complaint this addresses.
    if ((err as { name?: string })?.name === 'NotAllowedError') {
      try { localStorage.setItem(AUTO_UNLOCK_OPTOUT_KEY(userId), 'true'); } catch { /* storage policy */ }
    }
    throw err;
  }
}