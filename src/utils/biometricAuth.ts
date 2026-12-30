/**
 * Biometric Authentication utilities for mobile devices
 * 
 * This module provides fingerprint/face ID authentication on supported devices
 * using the Web Authentication API (WebAuthn) which works on modern mobile browsers
 */

import { getDeviceId } from './deviceId';
import { PASSPHRASE_WRAP_KEY, credentialWrapKey } from '../crypto/dekEnvelope';
import type { UserProfile } from '../backend/BackendInterface';

// PRF input label — changing this would invalidate all existing biometric keys
const PRF_EVAL_INPUT = new TextEncoder().encode('seravault-vault-key-v1');
const WEBAUTHN_DEBUG_KEY = 'sv_webauthn_last_error';

// Lazily-imported database helpers to avoid circular dependencies at module load time.
// NOTE: reads use getOwnProfileWithKeys (aliased as getUserProfile) — it always
// overlays biometricKeys/biometricKey from the owner-only subcollection and does
// NOT depend on isOwnUid()/auth timing. Using the plain getUserProfile here would
// return a public-only profile (no biometric records) whenever getCurrentUser()
// hasn't settled, breaking device unlock with "no passkeys available".
async function getDatabaseFns() {
  const { updateUserProfile, getOwnProfileWithKeys, clearUserProfileCache } = await import('../database');
  return { updateUserProfile, getUserProfile: getOwnProfileWithKeys, clearUserProfileCache };
}

/**
 * Trigger a WebAuthn assertion with the PRF extension and return the PRF output.
 * The PRF output is a deterministic secret that is only released by the authenticator
 * after the user successfully verifies (biometric/PIN). It is NOT derivable from
 * the credential ID or any other public value.
 */
export function credentialIdToBytes(credentialId: string): Uint8Array {
  // Credential IDs may be hex-encoded (legacy registerBiometric() path, always lowercase)
  // or base64-encoded (registerHardwareKey() path). Use lowercase-only hex detection to
  // avoid misidentifying base64url IDs that happen to contain only [0-9A-F] chars.
  if (/^[0-9a-f]+$/.test(credentialId) && credentialId.length % 2 === 0) {
    return new Uint8Array(credentialId.match(/.{1,2}/g)!.map(byte => parseInt(byte, 16)));
  }
  // Accept standard base64 and base64url encodings.
  const normalized = credentialId
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

type AssertionResult = {
  prfOutput: ArrayBuffer | undefined;
  signature: Uint8Array;
  credentialId: string;
  rawId: Uint8Array;
  // Authenticator attachment reported by the browser for this assertion
  // ('platform' | 'cross-platform' | null). Ground truth used to self-heal
  // hardwareKeys records whose stored type was mis-registered.
  attachment: string | null;
};

/**
 * Record an unlock failure for the diagnostics report. Exported so the
 * orchestrator can record non-WebAuthn failures (decryption, missing records)
 * through the same channel — those were previously invisible.
 */
export function logUnlockFailure(stage: string, error: unknown): void {
  logWebAuthnError(stage, error);
}

function logWebAuthnError(stage: string, error: unknown): void {
  const err = error as { name?: string; message?: string };
  const payload = {
    stage,
    name: err?.name || 'UnknownError',
    message: err?.message || String(error),
    hostname: window.location.hostname,
    isSecureContext: window.isSecureContext === true,
    timestamp: Date.now(),
  };
  console.warn('[WebAuthn]', stage, {
    name: payload.name,
    message: payload.message,
    hostname: payload.hostname,
    isSecureContext: payload.isSecureContext,
  });
  try {
    sessionStorage.setItem(WEBAUTHN_DEBUG_KEY, JSON.stringify(payload));
  } catch {
    // ignore quota or storage policy issues
  }
}

export function getWebAuthnDebugState(userId?: string): {
  hostname: string;
  isSecureContext: boolean;
  userAgent: string;
  localCredentialIds: string[];
  lastError: {
    stage: string;
    name: string;
    message: string;
    hostname: string;
    isSecureContext: boolean;
    timestamp: number;
  } | null;
} {
  let lastError: {
    stage: string;
    name: string;
    message: string;
    hostname: string;
    isSecureContext: boolean;
    timestamp: number;
  } | null = null;

  try {
    const raw = sessionStorage.getItem(WEBAUTHN_DEBUG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        lastError = {
          stage: String((parsed as Record<string, unknown>).stage || ''),
          name: String((parsed as Record<string, unknown>).name || ''),
          message: String((parsed as Record<string, unknown>).message || ''),
          hostname: String((parsed as Record<string, unknown>).hostname || ''),
          isSecureContext: Boolean((parsed as Record<string, unknown>).isSecureContext),
          timestamp: Number((parsed as Record<string, unknown>).timestamp || 0),
        };
      }
    }
  } catch {
    // Ignore malformed session storage payloads.
  }

  return {
    hostname: window.location.hostname,
    isSecureContext: window.isSecureContext === true,
    userAgent: navigator.userAgent,
    localCredentialIds: userId ? getLocalCredentialIds(userId) : [],
    lastError,
  };
}

async function runPrfAssertion(
  opts: { allowCredentials?: PublicKeyCredentialDescriptor[]; rpId?: string }
): Promise<AssertionResult> {
  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      ...(opts.rpId ? { rpId: opts.rpId } : {}),
      ...(opts.allowCredentials ? { allowCredentials: opts.allowCredentials } : {}),
      userVerification: 'required',
      timeout: 60000,
      extensions: { prf: { eval: { first: PRF_EVAL_INPUT } } } as unknown as AuthenticationExtensionsClientInputs,
    },
  }) as PublicKeyCredential;

  type PrfExt = AuthenticationExtensionsClientOutputs & { prf?: { results?: { first?: ArrayBuffer } } };
  const prfOutput = (assertion.getClientExtensionResults() as PrfExt)?.prf?.results?.first;
  const signature = new Uint8Array((assertion.response as AuthenticatorAssertionResponse).signature);
  const rawId = new Uint8Array(assertion.rawId);
  const credentialId = bytesToHex(rawId);
  const attachment =
    (assertion as PublicKeyCredential & { authenticatorAttachment?: string | null })
      .authenticatorAttachment ?? null;

  return { prfOutput, signature, credentialId, rawId, attachment };
}

/** Minimal shape of a stored PRF record for device-attribution purposes. */
type StoredBiometricRecordMeta = { credentialId?: string; deviceIds?: string[] };

/**
 * Compare two credential IDs across encodings (hex / base64 / base64url /
 * sanitized map key). Returns false if either fails to decode.
 */
function sameCredentialId(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return bytesToHex(credentialIdToBytes(a)) === bytesToHex(credentialIdToBytes(b));
  } catch {
    return false;
  }
}

/**
 * Stamp the current device onto a credential's database record
 * (`deviceIds`). A credential is "attributed" to every device it was
 * registered or successfully used on — that attribution is what lets
 * unlock-method detection offer (and auto-trigger) only credentials that are
 * actually present on the current device, while synced passkeys naturally
 * accumulate every device they work on. Legacy records (no deviceIds field)
 * are healed the first time they successfully unlock.
 *
 * `credentialOrMapKey` may be any encoding, or the sanitized biometricKeys
 * map key (the drift-fallback path only knows the map key of the record that
 * decrypted). Best-effort: never throws.
 */
async function stampCredentialDeviceUse(userId: string, credentialOrMapKey: string): Promise<void> {
  try {
    const deviceId = getDeviceId();
    const { getUserProfile, updateUserProfile, clearUserProfileCache } = await getDatabaseFns();
    const profile = await getUserProfile(userId);
    const keysMap = { ...(profile?.biometricKeys || {}) } as Record<string, StoredBiometricRecordMeta>;

    let matchedKey: string | null = null;
    for (const [mapKey, record] of Object.entries(keysMap)) {
      if (mapKey === credentialOrMapKey || mapKey === credentialKey(credentialOrMapKey)) {
        matchedKey = mapKey;
        break;
      }
      if (record?.credentialId && sameCredentialId(record.credentialId, credentialOrMapKey)) {
        matchedKey = mapKey;
        break;
      }
    }
    if (!matchedKey) return;

    const record = keysMap[matchedKey];
    const existing = Array.isArray(record.deviceIds) ? record.deviceIds : [];
    if (existing.includes(deviceId)) return;

    keysMap[matchedKey] = { ...record, deviceIds: [...existing, deviceId] };
    // StoredBiometricRecordMeta is a partial view (credentialId/deviceIds) used
    // for attribution updates; the spread above preserves every other field of
    // the stored record, so the merged map still matches the profile's shape.
    await updateUserProfile(userId, {
      biometricKeys: keysMap as NonNullable<UserProfile['biometricKeys']>,
    });
    clearUserProfileCache();
  } catch {
    // best effort — never block or fail an unlock over attribution metadata
  }
}

/**
 * Fire-and-forget self-heal after a successful unlock assertion:
 *  1. Stamp this device onto the credential's record (device attribution).
 *  2. Reconcile the hardwareKeys record's stored type with the attachment the
 *     browser actually reported (corrects records mis-registered as
 *     'internal' for roaming USB keys with mis-reported transports).
 * Never throws, never blocks the unlock.
 */
function scheduleUnlockSelfHeal(
  userId: string,
  credentialId: string,
  attachment: string | null
): void {
  void stampCredentialDeviceUse(userId, credentialId);
  if (attachment !== 'platform' && attachment !== 'cross-platform') return;
  const verified = attachment as 'platform' | 'cross-platform';
  void import('./hardwareKeyAuth')
    .then(m => m.reconcileHardwareKeyType(userId, credentialId, verified))
    .catch(() => { /* best effort */ });
}

/**
 * Perform a single WebAuthn assertion that simultaneously requests the PRF
 * extension and captures the assertion signature. Returns both so callers can
 * route to the PRF path (database) or the IndexedDB path without a second
 * biometric prompt.
 *
 * `prfOutput` is undefined when the authenticator completed verification
 * successfully but doesn't support the PRF extension. In that case the caller
 * should fall through to the IndexedDB path using `signature`.
 */
/**
 * Run a PRF assertion with the explicit-rpId → inferred-rpId compatibility
 * retry. A NotAllowedError is rethrown immediately WITHOUT retrying: it means
 * the user cancelled (or user-activation constraints fired on mobile), and a
 * chained second prompt is exactly the "asked over and over" behavior we must
 * never produce.
 */
async function runPrfAssertionWithRetry(
  opts: { allowCredentials?: PublicKeyCredentialDescriptor[] }
): Promise<AssertionResult> {
  try {
    return await runPrfAssertion({ rpId: window.location.hostname, ...opts });
  } catch (firstError) {
    logWebAuthnError('runPrfAssertionWithRetry/rpId', firstError);
    if ((firstError as { name?: string })?.name === 'NotAllowedError') {
      throw firstError;
    }
    // Compatibility fallback: some user agents incorrectly reject assertions
    // when rpId is explicitly provided, even though the current origin matches.
    // Retrying without rpId lets the browser infer it from origin.
    try {
      return await runPrfAssertion(opts);
    } catch (fallbackError) {
      logWebAuthnError('runPrfAssertionWithRetry/no-rpId', fallbackError);
      throw firstError;
    }
  }
}

export async function getAssertionWithOptionalPrf(credentialId: string): Promise<{
  prfOutput: ArrayBuffer | undefined;
  signature: Uint8Array;
  attachment: string | null;
}> {
  const allowCredentials = [{ id: credentialIdToBytes(credentialId), type: 'public-key' as const }];
  const result = await runPrfAssertionWithRetry({ allowCredentials });
  return { prfOutput: result.prfOutput, signature: result.signature, attachment: result.attachment };
}

async function getPrfOutput(credentialId: string): Promise<{
  prfOutput: ArrayBuffer;
  attachment: string | null;
}> {
  const { prfOutput, attachment } = await getAssertionWithOptionalPrf(credentialId);

  if (!prfOutput) {
    throw new Error(
      'Your browser or authenticator does not support secure biometric key storage (PRF extension). ' +
      'Please use Chrome 116+, Edge 116+, or Safari 17.4+ with a compatible authenticator, ' +
      'then remove and re-set up biometrics in Profile settings.'
    );
  }

  return { prfOutput, attachment };
}

/**
 * Probe whether the current browser/authenticator combo can perform PRF —
 * SeraVault's only secure mode for binding the private key to a fingerprint.
 *
 * Uses `PublicKeyCredential.getClientCapabilities()` (Chrome 133+, Safari 18+,
 * Firefox 135+) which reports extension support WITHOUT prompting the user.
 *
 * Returns:
 *   'supported'   — capability API confirms PRF is available
 *   'unsupported' — capability API explicitly says no
 *   'unknown'     — capability API not present (older browser); registration
 *                   will surface the real answer when the user tries.
 */
export async function probePrfSupport(): Promise<'supported' | 'unsupported' | 'unknown'> {
  try {
    if (!window.PublicKeyCredential) return 'unsupported';
    type CapsFn = () => Promise<Record<string, boolean>>;
    const getCaps = (PublicKeyCredential as unknown as { getClientCapabilities?: CapsFn }).getClientCapabilities;
    if (typeof getCaps !== 'function') return 'unknown';
    const caps = await getCaps.call(PublicKeyCredential);
    // The spec key is "extension:prf" (boolean).
    const prf = caps?.['extension:prf'];
    if (prf === true) return 'supported';
    if (prf === false) return 'unsupported';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Check if biometric authentication is available
 */
export async function isBiometricAvailable(): Promise<boolean> {
  // Check if WebAuthn is supported
  if (!window.PublicKeyCredential) {
    return false;
  }

  try {
    // Prefer the modern getClientCapabilities() signal. Unlike the legacy
    // isUserVerifyingPlatformAuthenticatorAvailable() (UVPAA) — which on
    // desktop Chromium (notably Linux) reports `true` when only a system
    // password/PIN or a *software* platform authenticator exists, even with no
    // fingerprint/face hardware — getClientCapabilities().userVerifyingPlatformAuthenticator
    // reflects a genuinely-usable platform authenticator. Using it prevents us
    // from offering "biometric" unlock on machines that have no such hardware.
    const PKC = PublicKeyCredential as unknown as {
      getClientCapabilities?: () => Promise<Record<string, boolean>>;
    };
    if (typeof PKC.getClientCapabilities === 'function') {
      try {
        const caps = await PKC.getClientCapabilities();
        // Only trust an explicit boolean. If the key is absent (older engine
        // that has the method but not this capability), fall through to UVPAA.
        if (typeof caps?.userVerifyingPlatformAuthenticator === 'boolean') {
          return caps.userVerifyingPlatformAuthenticator;
        }
      } catch {
        // getClientCapabilities threw — fall back to the legacy check below.
      }
    }

    // Legacy fallback for engines without getClientCapabilities (older Safari,
    // etc.). More liberal, but it's the best signal available there.
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch (error) {
    console.error('Error checking biometric availability:', error);
    return false;
  }
}

/**
 * Get device capabilities for biometric authentication
 */
export async function getBiometricCapabilities(): Promise<{
  available: boolean;
  type: string;
  supportsResidentKeys: boolean;
}> {
  const available = await isBiometricAvailable();
  
  if (!available) {
    return {
      available: false,
      type: 'none',
      supportsResidentKeys: false,
    };
  }

  // Label by platform, honestly. We only reach here when a genuine platform
  // authenticator is available (see isBiometricAvailable), but the *modality*
  // isn't knowable from the web API — it may be a fingerprint, face, or a
  // device PIN. On mobile we can name the common sensor; on desktop we must not
  // promise a fingerprint/face sensor that may not exist, so we describe it as
  // device unlock (Windows Hello, Touch ID, or device PIN).
  const userAgent = navigator.userAgent.toLowerCase();
  let type: string;

  if (userAgent.includes('iphone') || userAgent.includes('ipad')) {
    type = 'Face ID / Touch ID';
  } else if (userAgent.includes('android')) {
    type = 'Fingerprint / Face Unlock';
  } else {
    // Desktop (Windows / macOS / Linux): could be Windows Hello, Touch ID, or a
    // device PIN. Don't claim a specific biometric sensor.
    type = 'Device unlock (fingerprint, Face ID, or PIN)';
  }

  return {
    available: true,
    type,
    supportsResidentKeys: true,
  };
}

/**
 * Register biometric authentication for a user.
 *
 * Requests the PRF extension during create() so that — on browsers that
 * support PRF-at-registration (Chrome 132+, Safari 18+, Firefox 135+) — the
 * caller can encrypt the private key without triggering a second biometric
 * prompt. Older browsers will return `prfOutput: undefined`, in which case
 * the caller should fall back to a separate get() call.
 */
export async function registerBiometric(
  userId: string,
  accountName: string,
  displayName?: string
): Promise<{
  credentialId: string;
  publicKey: ArrayBuffer;
  prfOutput?: ArrayBuffer;
  /** Which passkey store accepted this, when the authenticator discloses it. */
  aaguid?: string;
}> {
  if (!await isBiometricAvailable()) {
    throw new Error('Biometric authentication not available on this device');
  }

  try {
    const credential = await navigator.credentials.create({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rp: {
          name: 'SeraVault',
          id: window.location.hostname,
        },
        user: {
          id: new TextEncoder().encode(userId),
          // `name` is the canonical account identifier per the WebAuthn spec
          // (typically the user's email). Google Password Manager uses this as
          // the default label in its "Save passkey for …?" prompt and as the
          // duplicate-detection key, so it MUST identify the SeraVault account
          // — not the device.
          name: accountName,
          // `displayName` is the human-friendly label shown in account pickers.
          displayName: displayName || accountName,
        },
        pubKeyCredParams: [
          { alg: -7, type: 'public-key' }, // ES256
          { alg: -257, type: 'public-key' }, // RS256
        ],
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          userVerification: 'required',
          // 'preferred' is required on Android: Google's Credential Manager only
          // reliably plumbs the CTAP `hmac-secret` extension (which backs WebAuthn
          // PRF) through credentials created via the passkey path. With
          // 'discouraged', Android often routes to a legacy non-discoverable
          // keystore credential where hmac-secret is dropped, causing
          // registration to fail with "PRF extension not supported" even on
          // modern devices. SeraVault still stores and supplies credentialId
          // explicitly, so allowing a discoverable credential is harmless.
          residentKey: 'preferred',
        },
        timeout: 60000,
        // 'none' avoids the extra identity-confirmation step Chrome requires for
        // 'direct' or 'indirect' attestation (which can prompt for a password on
        // accounts that have no local password, e.g. Google sign-in users).
        attestation: 'none',
        // PRF at create() — when supported, the authenticator returns the PRF
        // output immediately, so we can encrypt the private key without a
        // second biometric prompt.
        extensions: { prf: { eval: { first: PRF_EVAL_INPUT } } } as unknown as AuthenticationExtensionsClientInputs,
      },
    }) as PublicKeyCredential;

    if (!credential || !credential.response) {
      throw new Error('Failed to create biometric credential');
    }

    const response = credential.response as AuthenticatorAttestationResponse;

    type PrfExt = AuthenticationExtensionsClientOutputs & {
      prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } };
    };
    const prfExt = (credential.getClientExtensionResults() as PrfExt)?.prf;
    const prfOutput = prfExt?.results?.first;

    // PRF is mandatory for SeraVault: the AES key that wraps the user's
    // private key is derived from the PRF output. If the authenticator
    // doesn't expose PRF, we MUST refuse setup — otherwise we'd write a
    // half-broken record to the database and surface the failure later, after
    // a confusing second biometric prompt.
    //
    // On Android, PRF support depends on:
    //   • Chrome 132+ (Jan 2025) for the platform authenticator
    //   • The device exposing the hmac-secret CTAP extension
    //     (most modern phones do; some lower-end / older devices don't)
    // If support is missing, the user can fall back to passphrase unlock.
    if (!prfOutput) {
      const supported = prfExt?.enabled === true;
      throw new Error(
        supported
          ? 'Your authenticator accepted the fingerprint but did not return a secure key (PRF extension). ' +
            'Please update your browser to the latest version and try again, or use your passphrase to unlock.'
          : 'This device or browser does not support secure biometric key storage (PRF extension). ' +
            'On Android, please use Chrome 132+ (or Edge 132+) on a device with secure biometric hardware. ' +
            'You can continue using your passphrase to unlock SeraVault.'
      );
    }

    // Capture the AAGUID so the caller can tell the user WHICH passkey store
    // accepted the registration. The browser decides that — on a machine with
    // no fingerprint reader (common on Linux) Chrome may quietly use its own
    // profile store — and it is not knowable before create() returns. Without
    // this the user has no way to learn where their credential actually went.
    let aaguid: string | undefined;
    try {
      const authData = response.getAuthenticatorData?.();
      if (authData && authData.byteLength >= 53) {
        aaguid = Array.from(new Uint8Array(authData.slice(37, 53)))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
      }
    } catch {
      // getAuthenticatorData is unavailable on older engines; the provider is
      // simply reported as undisclosed.
    }

    return {
      credentialId: Array.from(new Uint8Array(credential.rawId))
        .map(byte => byte.toString(16).padStart(2, '0'))
        .join(''),
      publicKey: response.getPublicKey()!,
      prfOutput,
      aaguid,
    };
  } catch (error) {
    console.error('Biometric registration failed:', error);
    throw new Error(`Biometric registration failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Authenticate using biometrics
 */
export async function authenticateWithBiometric(credentialId: string): Promise<{
  success: boolean;
  signature: ArrayBuffer;
  authenticatorData: ArrayBuffer;
}> {
  if (!await isBiometricAvailable()) {
    throw new Error('Biometric authentication not available');
  }

  try {
    // Credential IDs are hex-encoded — decode correctly.
    const credentialIdBytes = new Uint8Array(
      credentialId.match(/.{1,2}/g)!.map(byte => parseInt(byte, 16))
    );

    const credential = await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        allowCredentials: [{
          id: credentialIdBytes,
          type: 'public-key',
        }],
        userVerification: 'required',
        timeout: 60000,
      },
    }) as PublicKeyCredential;

    if (!credential || !credential.response) {
      throw new Error('Biometric authentication failed');
    }

    const response = credential.response as AuthenticatorAssertionResponse;

    return {
      success: true,
      signature: response.signature,
      authenticatorData: response.authenticatorData,
    };
  } catch (error) {
    console.error('Biometric authentication failed:', error);
    throw new Error(`Biometric authentication failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

// ─── Per-credential PRF storage (prf-v3) ─────────────────────────────────────
//
// Database schema (on the user profile document):
//   biometricKeys: {
//     [credentialId]: { encryptedKey, iv, version: 'prf-v3' }
//   }
//   biometricKey: { ... }   ← legacy single-credential field (prf-v2).
//                              READ-ONLY: no longer written (the rollout shim
//                              is retired). Cleared on revocation of the
//                              credential it mirrors, and on full reset.
//
// Each hardware key (fingerprint, YubiKey, etc.) gets its own entry keyed by
// credential ID.  Multiple keys coexist without overwriting each other.
// LocalStorage caches which credential IDs are registered on this device.

const PRF_KEY_VERSION = 'prf-v3';

/** Encode a credential ID for use as a database map key (base64 → safe string). */
function credentialKey(credentialId: string): string {
  // Replace characters that database field names cannot contain
  return credentialId.replace(/[+/=]/g, c => ({ '+': '-', '/': '_', '=': '' }[c]!));
}

/**
 * Encrypt the private key with the PRF output for a specific credential and
 * store the ciphertext in the database under `biometricKeys[credentialId]`.
 *
 * Works for any PRF-capable authenticator: platform (fingerprint/Face ID/PIN)
 * or cross-platform (YubiKey 5+, Titan, etc. on Chrome 116+).
 * The ciphertext is accessible on any device where the passkey syncs.
 */
export async function storeBiometricEncryptedKey(
  privateKey: string,
  credentialId: string,
  userId: string,
  precomputedPrfOutput?: ArrayBuffer,
  /**
   * Authenticator AAGUID from registration, when disclosed. Persisted purely so
   * the UI can later tell the user WHICH passkey store holds this credential —
   * it is public, non-secret metadata and plays no part in key derivation.
   * Without it the diagnostics report "Unknown Device" for every credential.
   */
  aaguid?: string
): Promise<void> {
  // If the caller already obtained the PRF output during credential creation
  // (e.g. from the credentials.create() response on Chrome 132+), use it
  // directly to skip the second credentials.get() dialog.
  const prfOutput = precomputedPrfOutput ?? (await getPrfOutput(credentialId)).prfOutput;

  const encryptionKey = await crypto.subtle.importKey(
    'raw', prfOutput, { name: 'AES-GCM' }, false, ['encrypt']
  );

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encryptedData = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    encryptionKey,
    new TextEncoder().encode(privateKey)
  );

  const { getUserProfile, updateUserProfile, clearUserProfileCache } = await getDatabaseFns();

  // Merge into the per-credential map, preserving existing entries
  const profile = await getUserProfile(userId);
  const existing = (profile?.biometricKeys || {}) as Record<string, { encryptedKey: string; iv: string; version: string; deviceIds?: string[]; aaguid?: string }>;

  // Device attribution: keep any devices already stamped on a re-registered
  // credential (synced passkeys legitimately live on several devices) and add
  // the current one.
  const priorDeviceIds = existing[credentialKey(credentialId)]?.deviceIds || [];
  const priorAaguid = existing[credentialKey(credentialId)]?.aaguid;
  const deviceId = getDeviceId();
  const deviceIds = priorDeviceIds.includes(deviceId) ? priorDeviceIds : [...priorDeviceIds, deviceId];

  const record = {
    encryptedKey: Array.from(new Uint8Array(encryptedData)).map(b => b.toString(16).padStart(2, '0')).join(''),
    iv: Array.from(iv).map(b => b.toString(16).padStart(2, '0')).join(''),
    version: PRF_KEY_VERSION,
    // Store the ORIGINAL, unsanitized credentialId inside the record value.
    // The map KEY is sanitized (credentialKey strips +,/,=) and cannot be
    // reliably reversed, so base64url hardware-key IDs used to be unrecoverable
    // after local eviction. Persisting the raw id here lets
    // syncLocalCredentialsFromDatabase restore ANY credential — not just the
    // hex platform-passkey ones — preventing lockout for hardware/passkey-only
    // users. See [[project_biometric_prf_fallback_lockout]].
    credentialId,
    // Devices this credential is attributed to (registered or successfully
    // used on). Unlock-method detection only surfaces/auto-triggers a
    // credential on devices listed here; other devices reach it through the
    // explicit discoverable-recovery path instead.
    deviceIds,
    // Public authenticator-model identifier, for UI attribution only. Omitted
    // when the authenticator does not disclose one (many zero it deliberately).
    // Falls back to any value already stored: this record REPLACES the previous
    // one, so a re-store from a path that has no AAGUID to hand (e.g. the
    // legacy-blob migration) would otherwise silently erase it.
    ...(aaguid || priorAaguid ? { aaguid: aaguid || priorAaguid } : {}),
  };
  // NOTE: the legacy single-credential `biometricKey` field (prf-v2) is no
  // longer written. It was a rollout compatibility shim for app versions that
  // predate the per-credential `biometricKeys` map, and that rollout is long
  // finished. Continuing to write it kept a second, permanently-current wrapped
  // copy of the private key under a schema whose revocation semantics are
  // wrong: removeBiometricKeyForCredential only clears the legacy field when
  // the LAST credential is removed, so revoking one of several credentials left
  // a working copy behind that the revoked authenticator could still decrypt.
  // Existing legacy records are still READ (see lookupStoredRecord) so users
  // who have not re-registered are not locked out.
  await updateUserProfile(userId, {
    biometricKeys: { ...existing, [credentialKey(credentialId)]: record },
  });
  clearUserProfileCache();

  // Cache this credential ID on the device
  const cached = getLocalCredentialIds(userId);
  if (!cached.includes(credentialId)) {
    setLocalCredentialIds(userId, [...cached, credentialId]);
  }
}

/**
 * Decrypt the private key using the PRF output for a specific credential.
 * `credentialId` must be a key that was previously stored via storeBiometricEncryptedKey.
 */
export async function retrieveBiometricEncryptedKey(
  userId: string,
  credentialId?: string,
  options?: { preferDiscoverable?: boolean; allowCredentialIds?: string[] }
): Promise<string> {
  const { getUserProfile } = await getDatabaseFns();
  const profile = await getUserProfile(userId);
  const { tryUnlockViaDekEnvelope } = await import('../services/dekMigration');

  const fromMap = Object.keys(profile?.biometricKeys || {});
  const fromLegacy = profile?.biometricKey?.credentialId ? [profile.biometricKey.credentialId] : [];
  const local = getLocalCredentialIds(userId);
  const isHexCredentialId = (id: string) => /^[0-9a-f]+$/.test(id) && id.length % 2 === 0;

  // Candidate order: local cache first (device-scoped — these are the
  // credentials attributed to THIS device), then legacy hints, then database
  // map keys. Hex platform-passkey ids lead each group to preserve historical
  // matching order; base64 hardware-key ids follow (lookupStoredRecord applies
  // credentialKey() so a base64 id resolves to its base64url map key). All
  // candidates go into ONE allowCredentials list — they are never prompted for
  // individually — and every candidate must still pass a PRF assertion +
  // decrypt to be used, so a wrong entry can never unlock anything.
  const candidates = credentialId
    ? [credentialId]
    : [...new Set([
        ...local.filter(isHexCredentialId),
        ...fromLegacy.filter(isHexCredentialId),
        ...local.filter(id => !isHexCredentialId(id)),
        ...fromLegacy.filter(id => !isHexCredentialId(id)),
        ...fromMap,
      ])];
  const preferDiscoverable = options?.preferDiscoverable === true;

  let lastError: unknown = null;
  const userCancelled = (e: unknown) => (e as { name?: string })?.name === 'NotAllowedError';

  const NO_MATCHING_RECORD_MSG =
    'This passkey verified successfully, but no unlock record exists for it — it may have been removed. ' +
    'Try again with a different passkey, or unlock with your passphrase and re-register device unlock in Profile → Security → Ways to Unlock.';

  const decryptStored = async (
    stored: { encryptedKey: string; iv: string; version: string },
    prfOutput: ArrayBuffer
  ): Promise<string> => {
    const decryptionKey = await crypto.subtle.importKey(
      'raw', prfOutput, { name: 'AES-GCM' }, false, ['decrypt']
    );

    const ivBytes = new Uint8Array(stored.iv.match(/.{1,2}/g)!.map((b: string) => parseInt(b, 16)));
    const encryptedBytes = new Uint8Array(stored.encryptedKey.match(/.{1,2}/g)!.map((b: string) => parseInt(b, 16)));

    const decryptedData = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: ivBytes },
      decryptionKey,
      encryptedBytes
    );

    return new TextDecoder().decode(decryptedData);
  };

  const lookupStoredRecord = (id: string) => {
    const mapRecord = profile?.biometricKeys?.[credentialKey(id)];
    const legacyRecord = profile?.biometricKey?.credentialId === id ? profile.biometricKey : null;
    const stored = mapRecord || legacyRecord;
    if (!stored || !['prf-v2', PRF_KEY_VERSION].includes(stored.version)) return null;
    return stored;
  };

  // Seal/extend the dek-v4 envelope after a successful v1 PRF decrypt. Additive,
  // never throws, never blocks the unlock — see services/dekMigration.ts.
  const migrateAfterUnlock = (
    privateKeyHex: string,
    prfOutput: ArrayBuffer,
    resolvedCredentialId: string
  ): void => {
    void (async () => {
      try {
        const { migrateToDekEnvelope } = await import('../services/dekMigration');
        await migrateToDekEnvelope(userId, privateKeyHex, {
          kind: 'prf',
          prfOutput,
          credentialId: resolvedCredentialId,
          deviceIds: [getDeviceId()],
        });
      } catch {
        // Migration is best-effort; the next unlock retries.
      }
    })();
  };

  // Resolve a completed assertion to a stored record and decrypt it. Matches
  // the authenticator's rawId against records in all encodings; if that fails
  // (credential-ID drift across browser/passkey-manager encodings), attempts
  // to decrypt every stored PRF record with the assertion's PRF output — only
  // the matching credential's record can decrypt. Returns null when the
  // assertion verified but no stored record corresponds to it.
  const resolveAssertion = async (discovered: AssertionResult): Promise<string | null> => {
    if (!discovered.prfOutput) {
      throw new Error(
        'Your browser or authenticator does not support secure biometric key storage (PRF extension). ' +
        'Please update your browser and re-set up biometrics in Profile settings.'
      );
    }

    const discoveredBase64 = bytesToBase64(discovered.rawId);
    const discoveredBase64Url = discoveredBase64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    const discoveredCandidates = [...new Set([
      discovered.credentialId,
      discoveredBase64,
      discoveredBase64Url,
    ])];

    // dek-v4 fast path: if this credential already has a DEK wrap, use it. The
    // v1 records remain in place and authoritative until the account is fully
    // migrated, so this is purely a preference, not a requirement.
    for (const id of discoveredCandidates) {
      const viaEnvelope = await tryUnlockViaDekEnvelope(profile, {
        kind: 'prf',
        prfOutput: discovered.prfOutput,
        credentialId: id,
      });
      if (viaEnvelope) {
        const reordered = [id, ...local.filter(existingId => existingId !== id)];
        setLocalCredentialIds(userId, reordered);
        scheduleUnlockSelfHeal(userId, id, discovered.attachment);
        return viaEnvelope;
      }
    }

    for (const id of discoveredCandidates) {
      const stored = lookupStoredRecord(id);
      if (!stored) continue;

      const decrypted = await decryptStored(stored, discovered.prfOutput);
      const reordered = [id, ...local.filter(existingId => existingId !== id)];
      setLocalCredentialIds(userId, reordered);
      scheduleUnlockSelfHeal(userId, id, discovered.attachment);
      migrateAfterUnlock(decrypted, discovered.prfOutput, id);
      return decrypted;
    }

    // Fallback for credential ID drift across browser/passkey manager encodings.
    // If ID matching fails, attempt to decrypt against every stored PRF record
    // using the discovered PRF output; only the matching credential will decrypt.
    const allStoredRecords: Array<{ id: string; record: { encryptedKey: string; iv: string; version: string } }> = [];
    for (const id of Object.keys(profile?.biometricKeys || {})) {
      const record = profile?.biometricKeys?.[id];
      if (record && ['prf-v2', PRF_KEY_VERSION].includes(record.version)) {
        allStoredRecords.push({ id, record });
      }
    }
    if (profile?.biometricKey && ['prf-v2', PRF_KEY_VERSION].includes(profile.biometricKey.version)) {
      allStoredRecords.push({ id: profile.biometricKey.credentialId || 'legacy', record: profile.biometricKey });
    }

    for (const { id, record } of allStoredRecords) {
      try {
        const decrypted = await decryptStored(record, discovered.prfOutput);
        // Promote the credential returned by the authenticator for future calls.
        const preferredId = discoveredCandidates[0] || id;
        const reordered = [preferredId, ...local.filter(existingId => existingId !== preferredId)];
        setLocalCredentialIds(userId, reordered);
        // Stamp/reconcile the record that actually decrypted (its map key is
        // the only identity we know for certain here).
        scheduleUnlockSelfHeal(userId, id, discovered.attachment);
        // Wrap under the credential the authenticator actually returned, not
        // the drifted map key — that ID is what future assertions will present.
        migrateAfterUnlock(decrypted, discovered.prfOutput, preferredId);
        return decrypted;
      } catch {
        // Continue trying other stored records.
      }
    }

    return null;
  };

  // ── 1. Explicit credential (hardware-key path): one pinned prompt ────────
  if (credentialId) {
    const stored = lookupStoredRecord(credentialId);
    const hasEnvelopeWrap = !!profile?.wrappedDeks?.[credentialWrapKey(credentialId)];
    if (stored || hasEnvelopeWrap) {
      try {
        const { prfOutput, attachment } = await getPrfOutput(credentialId);

        // dek-v4 first when this credential has a wrap.
        const viaEnvelope = await tryUnlockViaDekEnvelope(profile, {
          kind: 'prf',
          prfOutput,
          credentialId,
        });
        if (viaEnvelope) {
          scheduleUnlockSelfHeal(userId, credentialId, attachment);
          return viaEnvelope;
        }

        if (stored) {
          const decrypted = await decryptStored(stored, prfOutput);
          scheduleUnlockSelfHeal(userId, credentialId, attachment);
          migrateAfterUnlock(decrypted, prfOutput, credentialId);
          return decrypted;
        }
      } catch (error) {
        lastError = error;
      }
    }
  } else {
    // ── 2. Discoverable assertion (passkey chooser): one prompt ────────────
    // Run when requested explicitly or when no credential hints exist. The
    // authenticator lists what it actually has; the user picks.
    if (preferDiscoverable || candidates.length === 0) {
      let verifiedButNoRecord = false;
      try {
        // Allowlist the assertion whenever the caller knows the candidate
        // credential ids (recovery reads them from the database). A truly
        // discoverable request (no allowCredentials) requires the browser's
        // account-picker UI, which embedded engines may not implement —
        // Electron on Linux has none, so the request never dispatches and the
        // UI sits on "Waiting for key…" forever. An allowlisted request drives
        // the authenticator directly and needs no picker. Ids that fail to
        // decode are skipped rather than aborting recovery.
        const allowIds = options?.allowCredentialIds ?? [];
        const allowCredentials = allowIds.flatMap((id) => {
          try {
            return [{ id: credentialIdToBytes(id), type: 'public-key' as const }];
          } catch { return []; }
        });
        const discovered = await runPrfAssertionWithRetry(
          allowCredentials.length > 0 ? { allowCredentials } : {}
        );
        const decrypted = await resolveAssertion(discovered);
        if (decrypted) return decrypted;
        verifiedButNoRecord = true;
      } catch (error) {
        lastError = error;
      }
      // The user verified a passkey that has no stored record (likely removed
      // in Profile → Security → Ways to Unlock, or they picked one for another account). More
      // prompts cannot help — surface a clear error instead.
      if (verifiedButNoRecord) throw new Error(NO_MATCHING_RECORD_MSG);
    }

    // ── 3. Pinned allow-list: ONE prompt containing every candidate ────────
    // All candidates with a stored record go into a single allowCredentials
    // list so the browser/authenticator picks whichever credential is
    // actually present. Never one-prompt-per-candidate: that cascade is what
    // used to ask users to try passkeys that live on their other devices.
    // Skipped entirely after a user cancel — cancelling means stop asking.
    if (!userCancelled(lastError)) {
      const seenCredentialBytes = new Set<string>();
      const allowCredentials: PublicKeyCredentialDescriptor[] = [];
      for (const id of candidates) {
        if (!lookupStoredRecord(id)) continue;
        try {
          const bytes = credentialIdToBytes(id);
          const hex = bytesToHex(bytes);
          if (seenCredentialBytes.has(hex)) continue; // same credential, another encoding
          seenCredentialBytes.add(hex);
          allowCredentials.push({ id: bytes, type: 'public-key' });
        } catch {
          // Undecodable id (e.g. sanitized legacy map key) — reachable only
          // via the discoverable path; skip here.
        }
      }

      if (allowCredentials.length > 0) {
        let verifiedButNoRecord = false;
        try {
          const discovered = await runPrfAssertionWithRetry({ allowCredentials });
          const decrypted = await resolveAssertion(discovered);
          if (decrypted) return decrypted;
          verifiedButNoRecord = true;
        } catch (error) {
          lastError = error;
        }
        if (verifiedButNoRecord) throw new Error(NO_MATCHING_RECORD_MSG);
      }
    }
  }

  if (userCancelled(lastError)) {
    // Keep the NotAllowedError name so callers (hardware path, unlock dialog)
    // can tell a cancel apart from a missing-credential state.
    const cancelled = new Error(
      'Passkey authentication was cancelled or no matching passkey is available on this device. ' +
      'Try again, or unlock with your passphrase.'
    );
    cancelled.name = 'NotAllowedError';
    throw cancelled;
  }

  if (lastError instanceof Error && /NotAllowed|passkey|credential/i.test(lastError.message)) {
    throw new Error(
      'No passkey for this account is available on this device. ' +
      'Please unlock with your passphrase, then set up device unlock on this phone in Profile → Security → Ways to Unlock.'
    );
  }

  if (lastError) {
    throw lastError;
  }

  if (candidates.length === 0) {
    throw new Error('No PRF credential found on this device. Please set up device unlock in Profile → Security → Ways to Unlock.');
  }

  throw new Error('No device unlock record found. Please set it up in Profile → Security → Ways to Unlock.');
}

/**
 * Centralized device-unlock orchestrator.
 *
 * - `interactive=true` (default): user-initiated unlock from the modal.
 *   On Android, defaults to discoverable-first to use the native passkey chooser.
 * - `interactive=false`: background/silent unlock attempts.
 *   Avoids discoverable-first to reduce unexpected prompts.
 */
export async function unlockPrivateKeyWithDevice(
  userId: string,
  options?: {
    interactive?: boolean;
    preferDiscoverable?: boolean;
    credentialId?: string;
    /** Server-known ids to allowlist a recovery assertion (see above). */
    allowCredentialIds?: string[];
  }
): Promise<string> {
  const interactive = options?.interactive ?? true;
  const androidDefault = /android/i.test(navigator.userAgent) && interactive;
  const preferDiscoverable = options?.preferDiscoverable ?? androidDefault;

  try {
    return await retrieveBiometricEncryptedKey(
      userId,
      options?.credentialId,
      { preferDiscoverable, allowCredentialIds: options?.allowCredentialIds }
    );
  } catch (err) {
    // Only WebAuthn ASSERTION errors were being recorded, so the far more
    // common "the authenticator worked but the key would not decrypt" failures
    // left no trace at all — the user saw a generic error and the diagnostics
    // report said nothing. Record every unlock failure, whatever its stage.
    logWebAuthnError(
      `deviceUnlock/${preferDiscoverable ? 'discoverable' : 'direct'}`,
      err
    );
    throw err;
  }
}

/**
 * Returns true if this user has at least one PRF credential stored in the database.
 */
/** One registered device-unlock credential, for management UI. */
export interface BiometricCredentialSummary {
  /** Raw credential id (what removeBiometricKeyForCredential expects). */
  credentialId: string;
  /** Database map key — the only handle for records with no stored credentialId. */
  mapKey: string;
  /** Authenticator model id, when it was recorded. */
  aaguid?: string;
  /** True when this device is listed in the record's deviceIds. */
  onThisDevice: boolean;
  /** True for records predating device attribution (deviceIds absent/empty). */
  unattributed: boolean;
}

/**
 * List every registered device-unlock credential.
 *
 * hasBiometricSetup() only answers "any?", which is enough to decide whether to
 * offer setup but not to MANAGE credentials: an account can accumulate records
 * from other devices or old browser profiles, and removeBiometricSetup() is
 * all-or-nothing. This gives the UI the per-credential handles it needs to
 * remove just one.
 */
export async function listBiometricCredentials(
  userId: string
): Promise<BiometricCredentialSummary[]> {
  try {
    const { getUserProfile } = await getDatabaseFns();
    const profile = await getUserProfile(userId);
    const myDeviceId = getDeviceId();
    const map = (profile?.biometricKeys || {}) as Record<
      string,
      { credentialId?: string; deviceIds?: string[]; aaguid?: string }
    >;
    return Object.entries(map).map(([mapKey, rec]) => {
      const ids = rec?.deviceIds;
      const unattributed = !Array.isArray(ids) || ids.length === 0;
      return {
        // Records written before the raw id was persisted only have the
        // sanitized map key; it is still a usable handle for removal because
        // removeBiometricKeyForCredential re-sanitizes before deleting.
        credentialId: rec?.credentialId || mapKey,
        mapKey,
        aaguid: rec?.aaguid,
        onThisDevice: !unattributed && ids!.includes(myDeviceId),
        unattributed,
      };
    });
  } catch {
    return [];
  }
}

export async function hasBiometricSetup(userId: string): Promise<boolean> {
  try {
    const { getUserProfile } = await getDatabaseFns();
    const profile = await getUserProfile(userId);
    const hasMap = Object.keys(profile?.biometricKeys || {}).length > 0;
    const hasLegacy = profile?.biometricKey?.version === 'prf-v2';
    return hasMap || hasLegacy;
  } catch {
    return getLocalCredentialIds(userId).length > 0;
  }
}

/**
 * Returns true if this device has a PRF credential for the given credentialId.
 * Checks localStorage cache only — no database read.
 *
 * Comparison is encoding-insensitive. The same credential is cached in
 * different encodings depending on which path last wrote it:
 *   • storeBiometricEncryptedKey caches the raw id it was given (base64 for
 *     hardware keys, hex for platform passkeys),
 *   • syncLocalCredentialsFromDatabase restores record.credentialId,
 *   • resolveAssertion writes back the hex/base64url form the authenticator
 *     actually reported.
 * An exact string match therefore returned false for a hardware key after its
 * first successful assertion-based unlock, which made
 * findLocalHardwareCredential report "no local credential" and dropped unlock
 * into the discoverable path. Match on decoded bytes instead.
 */
export function hasLocalPrfCredential(userId: string, credentialId: string): boolean {
  return getLocalCredentialIds(userId).some(id => sameCredentialId(id, credentialId));
}

/**
 * Self-heal the local credential ID cache from the database — DEVICE-SCOPED.
 *
 * Mobile browsers (especially iOS Safari, PWAs, and Android in low-storage
 * conditions) can evict localStorage between sessions. When that happens,
 * the unlock dialog won't surface the biometric option even though database
 * still has the encrypted key, because detection requires a local credential
 * ID to feed into the WebAuthn allowCredentials list.
 *
 * Restores ONLY credentials attributed to this device (record.deviceIds
 * contains this deviceId). It must NOT import the account's other
 * credentials: doing so once made every device "have" every passkey, so
 * users were prompted for passkeys that live on other devices. Recovery for
 * anything not restorable here (legacy records, wiped deviceId) is the
 * discoverable PRF assertion, which needs no local state — never gate that
 * on local state (see [[project_biometric_prf_fallback_lockout]]).
 *
 * Also prunes local entries the old account-wide sync imported: an entry is
 * dropped when its record is attributed exclusively to OTHER devices, or no
 * record for it exists at all. Legacy entries (record without deviceIds) are
 * kept — their presence in the local cache is the only evidence of where
 * they belong, and a successful unlock stamps them (see
 * stampCredentialDeviceUse) so they graduate out of the legacy state.
 *
 * Returns the credential IDs now cached locally.
 */
export async function syncLocalCredentialsFromDatabase(userId: string): Promise<string[]> {
  try {
    // ── Step 1: Restore from IndexedDB if localStorage was evicted ────────
    // IndexedDB survives iOS ITP eviction and Android storage-pressure clears
    // that wipe localStorage. If localStorage is empty but IndexedDB has data,
    // repopulate localStorage immediately (no network needed).
    const lsIds  = getLocalCredentialIds(userId);
    const idbIds = lsIds.length === 0 ? await idbGetCredentialIds(userId) : [];
    if (idbIds.length > 0 && lsIds.length === 0) {
      // Restore localStorage from IndexedDB (fast, no database round-trip)
      localStorage.setItem(LOCAL_CREDS_KEY(userId), JSON.stringify(idbIds));
      if (idbIds.length > 0) {
        localStorage.setItem(`biometric_credential_${userId}`, idbIds[0]);
      }
    }

    // ── Step 2: Reconcile with database, scoped to THIS device ───────────
    const { getUserProfile } = await getDatabaseFns();
    const profile = await getUserProfile(userId);

    const biometricKeys = (profile?.biometricKeys || {}) as Record<string, StoredBiometricRecordMeta>;
    const legacyFieldId = profile?.biometricKey?.credentialId || null;
    const myDeviceId = getDeviceId();

    const findRecord = (id: string): StoredBiometricRecordMeta | null => {
      const direct = biometricKeys[credentialKey(id)];
      if (direct) return direct;
      for (const [mapKey, record] of Object.entries(biometricKeys)) {
        if (mapKey === id) return record;
        if (record?.credentialId && sameCredentialId(record.credentialId, id)) return record;
      }
      return null;
    };

    // Import: only credentials stamped for this device (restores the cache
    // after eviction — the deviceId itself survives via IndexedDB/persist).
    const mine: string[] = [];
    for (const record of Object.values(biometricKeys)) {
      if (record?.credentialId && Array.isArray(record.deviceIds) && record.deviceIds.includes(myDeviceId)) {
        mine.push(record.credentialId);
      }
    }

    // Prune: keep an existing entry only if its record is stamped for this
    // device, is legacy (no deviceIds — provenance unknowable), or matches
    // the legacy single-credential field.
    const existing = getLocalCredentialIds(userId);
    const kept = existing.filter(id => {
      if (legacyFieldId && sameCredentialId(legacyFieldId, id)) return true;
      const record = findRecord(id);
      if (!record) return false; // no record → can never unlock via PRF
      if (!Array.isArray(record.deviceIds) || record.deviceIds.length === 0) return true;
      return record.deviceIds.includes(myDeviceId);
    });

    const merged = [...new Set([...kept, ...mine])];
    const changed = merged.length !== existing.length || merged.some((id, i) => existing[i] !== id);
    if (changed) {
      setLocalCredentialIds(userId, merged); // also writes to IndexedDB
    }
    return merged;
  } catch {
    return getLocalCredentialIds(userId);
  }
}

/**
 * True when `credentialId` is attributed to THIS device — i.e. its database
 * record's deviceIds contains the current device's id (stamped at
 * registration or by a successful unlock here). This is the strong signal
 * unlock-method detection uses to decide it may AUTO-launch a WebAuthn prompt;
 * unattributed (legacy) credentials still get buttons, never surprise prompts.
 */
export async function isCredentialConfirmedForDevice(userId: string, credentialId: string): Promise<boolean> {
  try {
    const myDeviceId = getDeviceId();
    const { getUserProfile } = await getDatabaseFns();
    const profile = await getUserProfile(userId);
    const entries = Object.entries(profile?.biometricKeys || {}) as Array<[string, StoredBiometricRecordMeta]>;
    return entries.some(([mapKey, record]) => {
      if (!Array.isArray(record?.deviceIds) || !record.deviceIds.includes(myDeviceId)) return false;
      if (mapKey === credentialId || mapKey === credentialKey(credentialId)) return true;
      return record.credentialId ? sameCredentialId(record.credentialId, credentialId) : false;
    });
  } catch {
    return false;
  }
}

/**
 * True when ANY locally-cached credential is confirmed for this device.
 */
export async function hasConfirmedDeviceCredential(userId: string): Promise<boolean> {
  for (const id of getLocalCredentialIds(userId)) {
    if (await isCredentialConfirmedForDevice(userId, id)) return true;
  }
  return false;
}

/**
 * Remove the PRF record for a specific credential from the database and local cache.
 *
 * Pass `rotation` when the caller is unlocked and can supply a KEK: the dek-v4
 * DEK is then rotated so the revoked credential's previously-issued wrap becomes
 * inert even if someone retained a copy of it. Without it, the wrap is deleted
 * from the live document but remains openable by anyone holding both the
 * authenticator and an old copy — see rotateDekAfterRevocation.
 *
 * @returns what the v4 rotation actually did, so callers can report accurately.
 *          `{ rotated: false }` when no rotation was attempted or possible.
 */
export async function removeBiometricKeyForCredential(
  userId: string,
  credentialId: string,
  rotation?: {
    privateKeyHex: string;
    opener: import('../services/dekMigration').UnlockedKek;
    passphrase?: string;
  }
): Promise<{ rotated: boolean; unreachable: string[] }> {
  const { getUserProfile, updateUserProfile, clearUserProfileCache } = await getDatabaseFns();
  const profile = await getUserProfile(userId);
  const existing = { ...(profile?.biometricKeys || {}) };
  delete existing[credentialKey(credentialId)];

  // Clear the legacy `biometricKey` field when it mirrors the credential being
  // revoked, OR when no credentials remain at all.
  //
  // Previously this only fired on the last removal, which left a working
  // wrapped copy of the private key in the legacy field whenever a user revoked
  // one of several credentials — and lookupStoredRecord still accepts prf-v2
  // records, so the revoked authenticator could continue to unlock the vault.
  // Revocation has to remove every wrapping reachable by that credential.
  const legacyId = profile?.biometricKey?.credentialId;
  const legacyMirrorsThisCredential =
    !!legacyId && credentialKey(legacyId) === credentialKey(credentialId);
  const remainingCount = Object.keys(existing).length;
  const clearLegacy = legacyMirrorsThisCredential || remainingCount === 0;

  // Also drop this credential's dek-v4 wrap. Rotation below is the strong
  // guarantee (it makes retained copies inert), but rotation is not always
  // possible — and leaving the wrap in the live document would let the removed
  // credential keep unlocking the vault outright. Removal must always at least
  // delist it, exactly as it does for the v1 record.
  const wraps = { ...(profile?.wrappedDeks || {}) };
  const wrapKey = credentialWrapKey(credentialId);
  const hadWrap = !!wraps[wrapKey];
  if (hadWrap) delete wraps[wrapKey];

  await updateUserProfile(userId, {
    biometricKeys: existing,
    ...(clearLegacy ? { biometricKey: null } : {}),
    ...(hadWrap ? { wrappedDeks: wraps } : {}),
  });
  clearUserProfileCache();

  // Remove from local cache (localStorage + IndexedDB)
  const cached = getLocalCredentialIds(userId).filter(id => id !== credentialId);
  setLocalCredentialIds(userId, cached); // setLocalCredentialIds also updates IndexedDB
  localStorage.removeItem(`biometric_key_${userId}`); // legacy cleanup

  // ── dek-v4: rotate so the revoked wrap is cryptographically dead ──────────
  // The v1 removal above has already succeeded and is durable; rotation is an
  // additional guarantee and never reports the removal as failed.
  if (!rotation) return { rotated: false, unreachable: [] };
  const { rotateDekAfterRevocation } = await import('../services/dekMigration');
  const result = await rotateDekAfterRevocation(
    userId,
    rotation.privateKeyHex,
    rotation.opener,
    credentialId,
    rotation.passphrase ? { passphrase: rotation.passphrase } : undefined
  );
  return { rotated: result.rotated, unreachable: result.unreachable };
}

/**
 * Remove ALL PRF records for this user (used when deleting account or full reset).
 *
 * Pass `rotation` to also rotate the dek-v4 DEK, which makes every removed
 * credential's previously-issued wrap inert rather than merely delisted. Without
 * it, all PRF wraps are still DELETED — leaving them would let a removed
 * authenticator keep unlocking the vault outright — but a retained copy of a
 * wrap could still open the un-rotated envelope.
 *
 * The passphrase wrap is deliberately preserved: this function removes biometric
 * and hardware-key unlock, not passphrase unlock, and dropping it would lock out
 * any user whose only other way in is their passphrase.
 */
export async function removeBiometricSetup(
  userId: string,
  rotation?: { privateKeyHex: string; passphrase: string }
): Promise<{ rotated: boolean }> {
  const { getUserProfile, updateUserProfile, clearUserProfileCache } = await getDatabaseFns();
  const profile = await getUserProfile(userId);

  // Drop every PRF wrap; keep the passphrase wrap so passphrase unlock survives.
  const wraps = { ...(profile?.wrappedDeks || {}) };
  for (const [key, wrap] of Object.entries(wraps)) {
    if (key !== PASSPHRASE_WRAP_KEY && wrap?.kind !== 'passphrase') delete wraps[key];
  }

  await updateUserProfile(userId, {
    biometricKey: null,
    biometricKeys: {},
    wrappedDeks: wraps,
  });
  clearUserProfileCache();
  setLocalCredentialIds(userId, []); // also clears IndexedDB entry
  localStorage.removeItem(`biometric_credential_${userId}`); // legacy key
  localStorage.removeItem(`biometric_key_${userId}`);

  if (!rotation) return { rotated: false };

  // Rotate so the removed credentials' retained wraps become inert. The only
  // survivor is the passphrase wrap, which we can rebuild from the supplied
  // passphrase — so rotation is always safe here, unlike per-credential removal.
  const { rotateDekToPassphraseOnly } = await import('../services/dekMigration');
  const rotated = await rotateDekToPassphraseOnly(
    userId,
    rotation.privateKeyHex,
    rotation.passphrase
  );
  return { rotated };
}

// ─── Local credential ID cache helpers ───────────────────────────────────────
//
// Storage strategy for PWA resilience:
//
//  • localStorage  — synchronous, fast; used for all hot-path reads.
//  • IndexedDB     — async, durable; written alongside localStorage as a
//                    background backup. Installed PWAs keep IndexedDB in the
//                    persistent storage bucket (navigator.storage.persist()),
//                    while localStorage is subject to ITP 7-day eviction on
//                    iOS and storage-pressure eviction on Android.
//
// The credential IDs are NOT secret (they're public WebAuthn identifiers).
// The actual key material lives in the database; the IDs are only needed to build
// the allowCredentials list for the WebAuthn challenge. Losing them is
// recoverable via syncLocalCredentialsFromDatabase(), but reading IndexedDB
// first avoids the network round-trip on every unlock after an iOS eviction.

const LOCAL_CREDS_KEY = (uid: string) => `prf_credentials_${uid}`;
const IDB_CREDS_KEY   = (uid: string) => `prf_credentials_${uid}`;
const IDB_NAME = 'SeraVaultHardwareKeys'; // shared with hardwareKeyAuth.ts
const IDB_STORE = 'keys';

/** Fire-and-forget IndexedDB write — never blocks the caller. */
function idbSetCredentialIds(userId: string, ids: string[]): void {
  try {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = (e) => {
      const db = (e.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
    };
    req.onsuccess = () => {
      const db = req.result;
      try {
        const tx = db.transaction([IDB_STORE], 'readwrite');
        tx.objectStore(IDB_STORE).put(JSON.stringify(ids), IDB_CREDS_KEY(userId));
        tx.oncomplete = () => db.close();
        tx.onerror = () => db.close();
      } catch { db.close(); }
    };
  } catch { /* IDB not available */ }
}

/** Read credential IDs from IndexedDB. Returns [] on any error. */
async function idbGetCredentialIds(userId: string): Promise<string[]> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = (e) => {
        const db = (e.target as IDBOpenDBRequest).result;
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
      };
      req.onerror = () => resolve([]);
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction([IDB_STORE], 'readonly');
          const getReq = tx.objectStore(IDB_STORE).get(IDB_CREDS_KEY(userId));
          getReq.onsuccess = () => {
            db.close();
            try { resolve(getReq.result ? JSON.parse(getReq.result) : []); }
            catch { resolve([]); }
          };
          getReq.onerror = () => { db.close(); resolve([]); };
        } catch { db.close(); resolve([]); }
      };
    } catch { resolve([]); }
  });
}

export function getLocalCredentialIds(userId: string): string[] {
  try {
    const raw = localStorage.getItem(LOCAL_CREDS_KEY(userId));
    if (raw) return JSON.parse(raw);
    // Migrate legacy single-credential key
    const legacy = localStorage.getItem(`biometric_credential_${userId}`);
    return legacy ? [legacy] : [];
  } catch {
    return [];
  }
}

function setLocalCredentialIds(userId: string, ids: string[]): void {
  // Write to localStorage synchronously (hot path)
  localStorage.setItem(LOCAL_CREDS_KEY(userId), JSON.stringify(ids));
  // Keep legacy key in sync for backward compat
  if (ids.length > 0) {
    localStorage.setItem(`biometric_credential_${userId}`, ids[0]);
  } else {
    localStorage.removeItem(`biometric_credential_${userId}`);
  }
  // Persist to IndexedDB as a durable PWA backup (fire-and-forget)
  idbSetCredentialIds(userId, ids);
}

/**
 * Store biometric credential ID for a user (called after registration).
 */
export function storeBiometricCredential(userId: string, credentialId: string): void {
  const existing = getLocalCredentialIds(userId);
  if (!existing.includes(credentialId)) {
    setLocalCredentialIds(userId, [...existing, credentialId]);
  }
  // Legacy compatibility
  localStorage.setItem(`biometric_credential_${userId}`, credentialId);
}