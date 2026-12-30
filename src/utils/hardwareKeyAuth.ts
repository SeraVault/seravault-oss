/**
 * Hardware Security Key Authentication (FIDO2/WebAuthn)
 * 
 * This module provides support for physical security keys like YubiKey, Titan, etc.
 * These keys provide phishing-resistant two-factor authentication.
 */

import { backendService } from '../backend/BackendService';
import { argon2id } from '@noble/hashes/argon2';

export interface HardwareKeyCredential {
  id: string; // Credential ID
  publicKey: string; // Base64-encoded public key
  counter: number; // Signature counter for replay protection
  nickname: string; // User-friendly name (e.g., "YubiKey 5C")
  createdAt: Date;
  lastUsed: Date;
  type: 'usb' | 'nfc' | 'bluetooth' | 'internal';
  aaguid?: string; // Authenticator AAGUID for identifying device model
  storesPrivateKey?: boolean; // Whether this key stores the user's encryption private key
}

/**
 * Check if hardware security keys are supported
 */
export async function isHardwareKeySupported(): Promise<boolean> {
  if (!window.PublicKeyCredential) {
    return false;
  }

  try {
    // Check if cross-platform authenticators (USB keys) are available
    // Note: This doesn't check for specific key presence, just browser support
    return true;
  } catch (error) {
    console.error('Error checking hardware key support:', error);
    return false;
  }
}

/**
 * Get details about supported authenticators
 */
export async function getHardwareKeyCapabilities(): Promise<{
  supported: boolean;
  platformAuthenticator: boolean; // Built-in (Touch ID, Windows Hello)
  crossPlatformAuthenticator: boolean; // USB keys (YubiKey, Titan)
  conditionalMediation: boolean; // Autofill support
}> {
  if (!window.PublicKeyCredential) {
    return {
      supported: false,
      platformAuthenticator: false,
      crossPlatformAuthenticator: false,
      conditionalMediation: false,
    };
  }

  try {
    const [platformAuth, conditionalMediation] = await Promise.all([
      PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(),
      // @ts-ignore - conditionalMediation is a newer API
      PublicKeyCredential.isConditionalMediationAvailable?.() ?? Promise.resolve(false),
    ]);

    return {
      supported: true,
      platformAuthenticator: platformAuth,
      crossPlatformAuthenticator: true, // Always true if WebAuthn is supported
      conditionalMediation,
    };
  } catch (error) {
    console.error('Error checking capabilities:', error);
    return {
      supported: true,
      platformAuthenticator: false,
      crossPlatformAuthenticator: true,
      conditionalMediation: false,
    };
  }
}

/**
 * Get the Relying Party (RP) ID for WebAuthn
 * This must be the current hostname or a registrable domain suffix
 */
function getRelyingPartyId(): string {
  const hostname = window.location.hostname;
  
  // For localhost, use 'localhost'
  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    return 'localhost';
  }
  
  // Everywhere else, the full hostname
  return hostname;
}

/**
 * Get a user-friendly description of the current RP ID environment
 */
export function getEnvironmentDescription(): string {
  const hostname = window.location.hostname;
  
  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    return 'Local Development';
  }
  
  return hostname;
}

/**
 * Register a new hardware security key or passkey
 */
export async function registerHardwareKey(
  userId: string,
  userEmail: string,
  nickname?: string,
  authenticatorType: 'cross-platform' | 'platform' | 'any' = 'cross-platform'
): Promise<{ keyData: HardwareKeyCredential; signature?: Uint8Array; prfOutput?: ArrayBuffer }> {
  if (!await isHardwareKeySupported()) {
    throw new Error('Hardware security keys are not supported on this browser');
  }

  const rpId = getRelyingPartyId();
  console.log('[HardwareKey] Registering key with RP ID:', rpId, 'Environment:', getEnvironmentDescription());

  // Tell the authenticator what is already enrolled. Users are expected to
  // register SEVERAL keys (two YubiKeys, a phone, this laptop), and without
  // this list a device the user already registered happily creates a SECOND
  // credential on itself — burning a PIN entry, leaving a stray credential on
  // the key, and only then failing the "already registered" check below.
  // With it, the browser greys that device out and says so up front.
  let excludeCredentials: PublicKeyCredentialDescriptor[] = [];
  try {
    const [existingHw, bio] = await Promise.all([
      getRegisteredHardwareKeys(userId),
      import('./biometricAuth'),
    ]);
    const { listBiometricCredentials, credentialIdToBytes } = bio;
    const ids = new Set<string>();
    for (const k of existingHw) if (k.id) ids.add(k.id);
    for (const c of await listBiometricCredentials(userId)) {
      if (c.credentialId) ids.add(c.credentialId);
    }
    excludeCredentials = [...ids].flatMap((id) => {
      try {
        return [{ id: credentialIdToBytes(id), type: 'public-key' as const }];
      } catch {
        // An id we cannot decode simply is not excluded; never block
        // registration over it.
        return [];
      }
    });
  } catch (err) {
    console.warn('[HardwareKey] Could not build excludeCredentials:', err);
  }

  // Generate challenge
  const challenge = new Uint8Array(32);
  crypto.getRandomValues(challenge);

  try {
    // Create credential
    const credential = await navigator.credentials.create({
      publicKey: {
        challenge,
        rp: {
          name: 'SeraVault',
          id: rpId,
        },
        user: {
          id: new TextEncoder().encode(userId),
          name: userEmail,
          displayName: userEmail,
        },
        pubKeyCredParams: [
          { alg: -7, type: 'public-key' },   // ES256 (ECDSA w/ SHA-256)
          { alg: -257, type: 'public-key' }, // RS256 (RSASSA-PKCS1-v1_5 w/ SHA-256)
          { alg: -8, type: 'public-key' },   // EdDSA
        ],
        ...(excludeCredentials.length > 0 ? { excludeCredentials } : {}),
        authenticatorSelection: {
          // OMITTING authenticatorAttachment is what makes the browser offer the
          // full picker — this device, a phone via QR, and a security key.
          // Setting it to 'cross-platform' restricts the dialog to roaming
          // authenticators, which is why a USB key's PIN prompt appeared
          // immediately with no choices offered.
          ...(authenticatorType === 'any'
            ? {}
            : { authenticatorAttachment: authenticatorType }),
          // 'required' must match the PRF assertion, which always requests
          // userVerification: 'required' (see runPrfAssertion in biometricAuth).
          // With 'preferred' a USB key that has no PIN configured registers
          // successfully and then fails EVERY unlock, because UV cannot be
          // satisfied at assertion time. Failing at registration instead tells
          // the user to set a PIN while they can still act on it.
          userVerification: 'required',
          // Cross-platform (roaming) keys MUST be discoverable: every
          // eviction-recovery path (unlockWithHardware, and the
          // preferDiscoverable branch of retrieveBiometricEncryptedKey) runs a
          // WebAuthn assertion with NO allowCredentials list. A
          // non-discoverable credential is invisible to that call, so a
          // 'discouraged' roaming key is unrecoverable once the local
          // credential cache is evicted — exactly the lockout that path exists
          // to prevent. See [[project_biometric_prf_fallback_lockout]].
          //
          // Platform passkeys stay 'discouraged': a discoverable request makes
          // browsers route the credential into their synced passkey store
          // (Google Password Manager on Chrome/Android, iCloud Keychain on
          // Safari), which can trigger an account password prompt for users who
          // have no local password. Platform credentials registered here are
          // always supplied by explicit credentialId, so discoverability buys
          // nothing. Not browser-specific: it is how the spec's residentKey
          // hint is interpreted generally.
          residentKey: authenticatorType === 'platform' ? 'discouraged' : 'preferred',
          requireResidentKey: false,
        },
        timeout: 60000, // 60 seconds
        // 'none' avoids the extra identity-confirmation step that 'direct'
        // attestation triggers in several browsers (an account password prompt
        // for users signed in with a federated identity).
        // SeraVault does not verify authenticator attestation server-side.
        attestation: 'none',
        // Request PRF extension at creation time so Chrome enables PRF support
        // on the credential. Including the eval input here lets Chrome (132+) and
        // other supporting authenticators return the PRF output immediately, so
        // SeraVault can skip the second credentials.get() that would otherwise
        // open Chrome's "Passkeys & Security Keys" dialog a second time.
        extensions: {
          prf: { eval: { first: new TextEncoder().encode('seravault-vault-key-v1') } },
        } as unknown as AuthenticationExtensionsClientInputs,
      },
    }) as PublicKeyCredential;

    if (!credential || !credential.response) {
      throw new Error('Failed to create credential');
    }

    const response = credential.response as AuthenticatorAttestationResponse;
    
    // Extract credential data
    const credentialId = arrayBufferToBase64(credential.rawId);
    const publicKeyBytes = extractPublicKey(response);
    const publicKey = arrayBufferToBase64(publicKeyBytes);

    // Get authenticator data for additional info
    const authData = parseAuthenticatorData(response.getAuthenticatorData());
    
    // Determine authenticator type from transport.
    //
    // IMPORTANT: when the caller explicitly requested a cross-platform
    // (roaming) security key, never classify it as 'internal' (platform) — some
    // FIDO2 keys mis-report their transports (e.g. certain USB keys advertise
    // 'internal'), which would otherwise route unlock down the platform/
    // biometric path. That path filters candidate credential IDs to hex-only,
    // but cross-platform keys store a base64 credential ID, so the key would
    // never match and unlock would fail with "no private key stored". Pinning
    // the type to a roaming transport here keeps such keys on the hardware
    // unlock path, which handles their base64 IDs correctly.
    const transports = response.getTransports?.() ?? [];
    let type: HardwareKeyCredential['type'] = 'usb';
    if (authenticatorType === 'cross-platform') {
      // Roaming key: pick the best-matching roaming transport, never 'internal'.
      if (transports.includes('nfc')) type = 'nfc';
      else if (transports.includes('ble')) type = 'bluetooth';
      else type = 'usb';
    } else if (transports.includes('nfc')) {
      type = 'nfc';
    } else if (transports.includes('ble')) {
      type = 'bluetooth';
    } else if (transports.includes('internal')) {
      type = 'internal';
    }

    const keyData: HardwareKeyCredential = {
      id: credentialId,
      publicKey,
      counter: authData.counter,
      nickname: nickname || `Security Key (${new Date().toLocaleDateString()})`,
      createdAt: new Date(),
      lastUsed: new Date(),
      type,
      aaguid: authData.aaguid,
    };

    // Store in the database
    await saveHardwareKey(userId, keyData);

    // Check if the authenticator returned PRF output during creation (Chrome 132+,
    // some Android FIDO2 authenticators). If available, the caller can pass this
    // directly to storePrivateKeyInHardware → storeBiometricEncryptedKey, which
    // skips the second credentials.get() and avoids the extra Chrome dialog.
    type PrfCreateExt = AuthenticationExtensionsClientOutputs & { prf?: { results?: { first?: ArrayBuffer } } };
    const prfFromCreate = (credential.getClientExtensionResults() as PrfCreateExt)?.prf?.results?.first;
    if (prfFromCreate) {
      console.log('[HardwareKey] PRF output available from creation — second credentials.get() not needed');
    }

    return { keyData, signature: undefined, prfOutput: prfFromCreate ?? undefined };
  } catch (error) {
    if (error instanceof Error) {
      if (error.name === 'NotAllowedError') {
        throw new Error('User cancelled the operation or timeout occurred');
      } else if (error.name === 'InvalidStateError') {
        throw new Error(
          'This security key is already registered as an unlock method. ' +
          'To add another, use a different key — you can register as many as you like.'
        );
      }
    }
    console.error('Hardware key registration failed:', error);
    throw new Error(`Failed to register hardware key: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Authenticate using a registered hardware key
 */
export async function authenticateWithHardwareKey(
  userId: string
): Promise<{
  success: boolean;
  credentialId: string;
  counter: number;
}> {
  if (!await isHardwareKeySupported()) {
    throw new Error('Hardware security keys are not supported');
  }

  // Get user's registered keys
  const registeredKeys = await getRegisteredHardwareKeys(userId);
  
  if (registeredKeys.length === 0) {
    throw new Error('No hardware keys registered for this account');
  }

  const rpId = getRelyingPartyId();
  const environment = getEnvironmentDescription();
  console.log('[HardwareKey] Authenticating with RP ID:', rpId, 'Environment:', environment);
  console.log('[HardwareKey] Registered keys:', registeredKeys.length, 'keys available');

  // Generate challenge
  const challenge = new Uint8Array(32);
  crypto.getRandomValues(challenge);

  try {
    // Request authentication
    const credential = await navigator.credentials.get({
      publicKey: {
        challenge,
        rpId: rpId,  // Explicitly set RP ID to match registration
        allowCredentials: registeredKeys.map(key => ({
          id: base64ToArrayBuffer(key.id),
          type: 'public-key',
          transports: ['usb', 'nfc', 'ble', 'internal'] as AuthenticatorTransport[],
        })),
        userVerification: 'preferred',
        timeout: 60000,
      },
    }) as PublicKeyCredential;

    if (!credential || !credential.response) {
      throw new Error('Authentication failed');
    }

    const response = credential.response as AuthenticatorAssertionResponse;
    const authData = parseAuthenticatorData(response.authenticatorData);
    const credentialId = arrayBufferToBase64(credential.rawId);

    // Verify signature (in production, this should be done server-side)
    // For now, we trust the browser's verification
    
    // Update last used timestamp and counter
    await updateHardwareKeyUsage(userId, credentialId, authData.counter);

    return {
      success: true,
      credentialId,
      counter: authData.counter,
    };
  } catch (error) {
    if (error instanceof Error) {
      if (error.name === 'NotAllowedError') {
        throw new Error('Authentication cancelled or timeout occurred');
      }
    }
    console.error('Hardware key authentication failed:', error);
    throw new Error(`Authentication failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Get all registered hardware keys for a user
 */
export async function getRegisteredHardwareKeys(userId: string): Promise<HardwareKeyCredential[]> {
  try {
    const data = await backendService.documents.get(`users/${userId}/hardwareKeys`, 'credentials');
    
    if (!data) {
      return [];
    }
    
    return (data.keys || []).map((key: any) => ({
      ...key,
      createdAt: key.createdAt?.toDate ? key.createdAt.toDate() : new Date(key.createdAt),
      lastUsed: key.lastUsed?.toDate ? key.lastUsed.toDate() : new Date(key.lastUsed),
    }));
  } catch (error) {
    console.error('Failed to get registered keys:', error);
    return [];
  }
}

/**
 * Save hardware key to the database
 */
async function saveHardwareKey(userId: string, keyData: HardwareKeyCredential): Promise<void> {
  const data = await backendService.documents.get(`users/${userId}/hardwareKeys`, 'credentials');
  
  const existingKeys = data ? (data.keys || []) : [];
  
  // Check if key already exists
  if (existingKeys.some((k: HardwareKeyCredential) => k.id === keyData.id)) {
    throw new Error(
      'This device or key is already registered as an unlock method. ' +
      'To add another, use a different key — you can register as many as you like.'
    );
  }
  
  await backendService.documents.set(`users/${userId}/hardwareKeys`, 'credentials', {
    keys: [...existingKeys, keyData],
    updatedAt: backendService.utils.serverTimestamp(),
  });
}

/**
 * Update hardware key usage (last used timestamp and counter)
 */
async function updateHardwareKeyUsage(
  userId: string,
  credentialId: string,
  counter: number
): Promise<void> {
  const data = await backendService.documents.get(`users/${userId}/hardwareKeys`, 'credentials');
  
  if (!data) {
    return;
  }
  
  const keys = data.keys || [];
  const updatedKeys = keys.map((key: HardwareKeyCredential) => {
    if (key.id === credentialId) {
      return {
        ...key,
        lastUsed: backendService.utils.serverTimestamp(),
        counter,
      };
    }
    return key;
  });
  
  await backendService.documents.set(`users/${userId}/hardwareKeys`, 'credentials', {
    keys: updatedKeys,
    updatedAt: backendService.utils.serverTimestamp(),
  });
}

/**
 * Remove a hardware key
 */
export async function removeHardwareKey(
  userId: string,
  credentialId: string,
  rotation?: {
    privateKeyHex: string;
    opener: import('../services/dekMigration').UnlockedKek;
    passphrase?: string;
  }
): Promise<{ rotated: boolean; unreachable: string[] }> {
  const data = await backendService.documents.get(`users/${userId}/hardwareKeys`, 'credentials');

  if (!data) {
    return { rotated: false, unreachable: [] };
  }

  const keys = data.keys || [];
  const updatedKeys = keys.filter((key: HardwareKeyCredential) => key.id !== credentialId);
  
  await backendService.documents.set(`users/${userId}/hardwareKeys`, 'credentials', {
    keys: updatedKeys,
    updatedAt: backendService.utils.serverTimestamp(),
  });
  
  // Remove stored private key from IndexedDB (cross-platform keys)
  try {
    await removeStoredPrivateKey(credentialId);
    console.log('[HW Key] Removed stored private key from IndexedDB for credential:', credentialId.substring(0, 20) + '...');
  } catch (error) {
    console.warn('[HW Key] Failed to remove stored private key (may not exist):', error);
  }

  // Remove the PRF/database record for this credential (all key types), and
  // rotate the dek-v4 DEK when the caller supplied an unlocked KEK.
  try {
    const { removeBiometricKeyForCredential } = await import('./biometricAuth');
    return await removeBiometricKeyForCredential(userId, credentialId, rotation);
  } catch (err) {
    console.warn('[HW Key] Failed to remove PRF record (may not exist):', err);
    return { rotated: false, unreachable: [] };
  }
}

/**
 * Reconcile a hardware key's stored `type` with the authenticator attachment
 * the browser reported during a successful assertion.
 *
 * Registration-time transport data is unreliable: some roaming USB keys
 * advertise 'internal', and records written before registerHardwareKey pinned
 * the type for cross-platform registrations are stored as 'internal' in
 * database. That mis-typing routes unlock-method selection down the platform/
 * biometric path, which hides the security-key option on devices without a
 * platform authenticator. The assertion's `authenticatorAttachment` is ground
 * truth, so use it to repair the record once the user actually unlocks.
 *
 * Best-effort: called fire-and-forget after unlock; errors are swallowed.
 */
export async function reconcileHardwareKeyType(
  userId: string,
  credentialId: string,
  attachment: 'platform' | 'cross-platform'
): Promise<void> {
  try {
    const data = await backendService.documents.get(`users/${userId}/hardwareKeys`, 'credentials');
    if (!data) return;

    // Credential IDs appear in hex, base64, and base64url depending on which
    // path stored them — normalize to hex bytes before comparing.
    const { credentialIdToBytes } = await import('./biometricAuth');
    const toHex = (id: string): string | null => {
      try {
        return Array.from(credentialIdToBytes(id)).map(b => b.toString(16).padStart(2, '0')).join('');
      } catch {
        return null;
      }
    };
    const targetHex = toHex(credentialId);
    if (!targetHex) return;

    let changed = false;
    const keys = (data.keys || []).map((key: HardwareKeyCredential) => {
      if (toHex(key.id) !== targetHex) return key;
      if (attachment === 'cross-platform' && key.type === 'internal') {
        changed = true;
        return { ...key, type: 'usb' as const };
      }
      if (attachment === 'platform' && key.type !== 'internal') {
        changed = true;
        return { ...key, type: 'internal' as const };
      }
      return key;
    });

    if (!changed) return;
    await backendService.documents.set(`users/${userId}/hardwareKeys`, 'credentials', {
      keys,
      updatedAt: backendService.utils.serverTimestamp(),
    });
    console.log('[HW Key] Reconciled stored key type with reported attachment:', attachment);
  } catch (error) {
    console.warn('[HW Key] Type reconcile skipped:', error instanceof Error ? error.message : error);
  }
}

/**
 * Update hardware key nickname
 */
export async function updateHardwareKeyNickname(
  userId: string,
  credentialId: string,
  nickname: string
): Promise<void> {
  const data = await backendService.documents.get(`users/${userId}/hardwareKeys`, 'credentials');
  
  if (!data) {
    throw new Error('No hardware keys found');
  }
  
  const keys = data.keys || [];
  const updatedKeys = keys.map((key: HardwareKeyCredential) => {
    if (key.id === credentialId) {
      return { ...key, nickname };
    }
    return key;
  });
  
  await backendService.documents.set(`users/${userId}/hardwareKeys`, 'credentials', {
    keys: updatedKeys,
    updatedAt: backendService.utils.serverTimestamp(),
  });
}

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

/**
 * Convert ArrayBuffer to Base64
 */
function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Convert Base64 to ArrayBuffer
 */
function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

/**
 * Extract public key from attestation response
 */
function extractPublicKey(response: AuthenticatorAttestationResponse): ArrayBuffer {
  // The public key is embedded in the attestation object
  // For simplicity, we'll return the entire public key bytes
  return response.getPublicKey() || new ArrayBuffer(0);
}

/**
 * Parse authenticator data
 */
function parseAuthenticatorData(authData: ArrayBuffer): {
  counter: number;
  aaguid?: string;
} {
  const dataView = new DataView(authData);
  
  // Counter is at bytes 33-36 (big-endian uint32)
  const counter = dataView.getUint32(33, false);
  
  // AAGUID is at bytes 37-52 (if present)
  let aaguid: string | undefined;
  if (authData.byteLength >= 53) {
    const aaguidBytes = new Uint8Array(authData.slice(37, 53));
    aaguid = Array.from(aaguidBytes)
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  }
  
  return { counter, aaguid };
}

/**
 * AAGUIDs for SOFTWARE passkey providers — password managers and OS/browser
 * keystores, as opposed to physical keys.
 *
 * Worth distinguishing because they behave differently in ways that matter for
 * a vault: a physical key travels between machines, while a software store is
 * tied to the account or profile that holds it. Without this, every one of
 * these fell through to the generic "Security Key" label, so a passkey Chrome
 * had quietly kept in its own profile looked identical to a YubiKey.
 *
 * `synced: false` means losing that browser profile or OS user loses the
 * credential; the vault's passphrase remains the real recovery path either way.
 */
const SOFTWARE_AUTHENTICATORS: Record<
  string,
  { name: string; synced: boolean; accountBound: boolean }
> = {
  // ONLY entries corroborated against the FIDO MDS / the community AAGUID list
  // belong here. An earlier revision carried several values written from
  // memory; six were wrong or fabricated, including one that shadowed Google
  // Password Manager's real AAGUID. A confidently mislabelled provider is worse
  // than no label — the UI uses these to tell users where their key lives and
  // whether it depends on a signed-in account.
  //
  // Google Password Manager: the common store on Android and on desktop Chrome
  // when no platform authenticator is present. Synced and account-bound.
  'ea9b8d664d011d213ce4b6b48cb575d4': {
    name: 'Google Password Manager', synced: true, accountBound: true,
  },
  // Apple: iCloud Keychain / Apple Passwords.
  'dd4ec289e01d41c9bb8970fa845d4bf2': {
    name: 'iCloud Keychain', synced: true, accountBound: true,
  },
  'fbfc3007154e4ecc8c0b6e020557d7bd': {
    name: 'Apple Passwords', synced: true, accountBound: true,
  },
  // Windows Hello: device-bound to the TPM, never synced.
  '08987058cadc4b81b6e130de50dcbe96': {
    name: 'Windows Hello', synced: false, accountBound: false,
  },
  '9ddd1817af5a4672a2b93e3dd95000a9': {
    name: 'Windows Hello', synced: false, accountBound: false,
  },
  '6028b017b1d44c02b4b3afcdafc96bb2': {
    name: 'Windows Hello', synced: false, accountBound: false,
  },
  // Password managers: synced within that vendor's account.
  'bada5566a7aa401fbd9645619a55120d': {
    name: '1Password', synced: true, accountBound: true,
  },
  'd548826e79b4db40a3d811116f7e8349': {
    name: 'Bitwarden', synced: true, accountBound: true,
  },
};

const HARDWARE_AUTHENTICATORS: Record<string, string> = {
  // Yubico. Note 'f8a011f3…' is "Security Key by Yubico", NOT the Bio series,
  // and 'cb69481e…' is a plain YubiKey 5 (fw 5.1) with no FIPS claim — both
  // were mislabelled here previously.
  'ee882879721c491397753dfcce97072a': 'YubiKey 5 Series',
  '2fc0579f811347eab116bb5a8db9202a': 'YubiKey 5 NFC',
  'cb69481e8ff7403993ec0a2729a154a8': 'YubiKey 5 Series',
  'f8a011f38c0a4d15800617111f9edc7d': 'Security Key by Yubico',
};

/**
 * Get human-readable authenticator name from AAGUID.
 *
 * An all-zero AAGUID is common and deliberate: many platform authenticators
 * report it to avoid being fingerprinted, so it means "not disclosed" rather
 * than "unknown device".
 */
export function getAuthenticatorName(aaguid?: string): string {
  // No AAGUID stored at all — this record predates AAGUID persistence. That is
  // NOT the same as an authenticator that declined to disclose one, and
  // "Unknown Device" reads like a failed lookup or a suspicious entry when the
  // credential is in fact perfectly normal.
  if (!aaguid) return 'Device unlock (registered before providers were recorded)';
  if (/^0+$/.test(aaguid)) return 'Passkey (provider not disclosed)';
  return (
    SOFTWARE_AUTHENTICATORS[aaguid]?.name ??
    HARDWARE_AUTHENTICATORS[aaguid] ??
    'Security Key'
  );
}

/**
 * Classify an authenticator for UI that needs to explain WHERE a credential
 * lives. `synced` is null when we cannot tell (unknown or undisclosed AAGUID) —
 * callers must not present a guess as fact.
 */
export function describeAuthenticator(aaguid?: string): {
  name: string;
  kind: 'software' | 'hardware' | 'unknown';
  synced: boolean | null;
  /**
   * True when the credential lives inside a *signed-in account's* store
   * (Google Password Manager, iCloud Keychain, a password manager) rather than
   * on the device or a physical key.
   *
   * This matters beyond syncing: such a credential is only available while the
   * browser stays signed into that account — and it need not be the same
   * account the user signs in to SeraVault with. WebAuthn never reports WHICH
   * account stored the credential, so the app can flag the dependency but
   * cannot name the account; only the user sees that, in the OS/browser dialog.
   */
  accountBound: boolean;
} {
  const name = getAuthenticatorName(aaguid);
  if (!aaguid || /^0+$/.test(aaguid)) {
    return { name, kind: 'unknown', synced: null, accountBound: false };
  }
  const soft = SOFTWARE_AUTHENTICATORS[aaguid];
  if (soft) {
    return { name: soft.name, kind: 'software', synced: soft.synced, accountBound: soft.accountBound };
  }
  if (HARDWARE_AUTHENTICATORS[aaguid]) {
    return { name, kind: 'hardware', synced: false, accountBound: false };
  }
  return { name, kind: 'unknown', synced: null, accountBound: false };
}

// ============================================================================
// PRIVATE KEY STORAGE IN HARDWARE
// ============================================================================

/**
 * Store the user's encryption private key locked to a hardware credential.
 *
 * Always tries the WebAuthn PRF path first — PRF output is the AES-256-GCM key,
 * ciphertext stored in the database per credential ID.  Works on any device where
 * the passkey syncs (iCloud Keychain, Google Password Manager, YubiKey roaming).
 *
 * Falls back to Argon2id + IndexedDB only if the authenticator doesn't support
 * PRF (older security keys or browsers).  IndexedDB blobs are device-local.
 *
 * @param credentialId         base64-encoded credential ID
 * @param privateKeyHex        private key in hex format
 * @param userId               User ID
 * @param precomputedSignature unused; kept for API compatibility
 * @param isPlatform           informational only; no longer affects storage path
 */
export async function storePrivateKeyInHardware(
  credentialId: string,
  privateKeyHex: string,
  userId: string,
  precomputedSignature?: Uint8Array,
  isPlatform?: boolean,
  prfOutput?: ArrayBuffer
): Promise<void> {
  if (!await isHardwareKeySupported()) {
    throw new Error('Hardware security keys are not supported');
  }

  // ── Fast path: PRF output already available from credentials.create() ────
  // Chrome 132+ / Safari 17.4+ return the PRF output at registration time.
  // Use it directly — zero extra prompts needed.
  if (prfOutput) {
    // The authenticator DID return a PRF output, so PRF is supported. Any
    // failure here is a storage/network failure, not a capability failure —
    // surface it as such instead of falling through to the "does not support
    // secure key storage" path below, which would both prompt again and
    // mis-blame the hardware. Registration must not report success when no
    // unlock record was written.
    try {
      const { storeBiometricEncryptedKey } = await import('./biometricAuth');
      await storeBiometricEncryptedKey(privateKeyHex, credentialId, userId, prfOutput);
      console.log('[HW Key] Private key stored via PRF/database (from create, 0 extra prompts)');
      return;
    } catch (err) {
      console.error('[HW Key] PRF store failed with a valid PRF output:', err);
      throw new Error(
        'Your security key was registered, but saving the encrypted key failed. ' +
        `Please check your connection and try again. (${err instanceof Error ? err.message : 'Unknown error'})`
      );
    }
  }

  // ── Single credentials.get(): prove key presence + request PRF ────────────
  // One assertion confirms the authenticator is present and probes for a PRF
  // output. At most one extra prompt beyond credentials.create(), never two.
  let assertionPrfOutput: ArrayBuffer | undefined;

  try {
    const { getAssertionWithOptionalPrf } = await import('./biometricAuth');
    const result = await getAssertionWithOptionalPrf(credentialId);
    assertionPrfOutput = result.prfOutput;
  } catch (err) {
    throw new Error(`Authentication failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
  }

  // ── PRF path (preferred — database-backed, roaming) ─────────────────────
  if (assertionPrfOutput) {
    try {
      const { storeBiometricEncryptedKey } = await import('./biometricAuth');
      await storeBiometricEncryptedKey(privateKeyHex, credentialId, userId, assertionPrfOutput);
      console.log('[HW Key] Private key stored via PRF/database (from get, 1 extra prompt)');
      return;
    } catch (prfErr) {
      // As above: PRF worked, storage did not. Report the real cause rather
      // than the capability error below.
      console.error('[HW Key] PRF store failed with a valid PRF output:', prfErr);
      throw new Error(
        'Your security key was registered, but saving the encrypted key failed. ' +
        `Please check your connection and try again. (${prfErr instanceof Error ? prfErr.message : 'Unknown error'})`
      );
    }
  } else {
    console.warn('[HW Key] PRF extension not supported by this authenticator — falling back to IndexedDB');
  }

  // ── No PRF: refuse to store a weakly-wrapped key ─────────────────────────
  // The legacy IndexedDB fallback wrapped the private key with a key derived
  // ONLY from public values (credentialId + userId), so the blob was
  // decryptable offline by anyone who could read IndexedDB — the authenticator
  // was never cryptographically required. We no longer create such blobs.
  // This mirrors the biometric setup path, which likewise refuses non-PRF
  // authenticators and directs the user to passphrase unlock.
  //
  // NOTE: retrievePrivateKeyFromHardware still DECRYPTS pre-existing IndexedDB
  // blobs so already-registered users are not locked out — see the migration
  // note there. Only the creation of new insecure blobs is disabled.
  throw new Error(
    'This hardware key does not support secure key storage (WebAuthn PRF/hmac-secret extension). ' +
    'Please use a PRF-capable authenticator, update your browser, or use your passphrase to unlock SeraVault.'
  );
}

/**
 * Retrieve the user's encryption private key from the hardware key.
 *
 * Tries the PRF/database path first (platform keys registered after the
 * storePrivateKeyInHardware update). Falls back to the IndexedDB path for
 * cross-platform keys and legacy platform keys.
 */
export async function retrievePrivateKeyFromHardware(
  credentialId: string,
  userId: string
): Promise<string> {
  if (!await isHardwareKeySupported()) {
    throw new Error('Hardware security keys are not supported');
  }

  // ── PRF / database path (preferred — roaming) ───────────────────────────
  try {
    const { hasLocalPrfCredential, retrieveBiometricEncryptedKey } = await import('./biometricAuth');
    if (hasLocalPrfCredential(userId, credentialId)) {
      console.log('[HW Key] Found PRF record for credential — using PRF/database path');
      return await retrieveBiometricEncryptedKey(userId, credentialId);
    }
  } catch (prfError) {
    // A cancel must surface as a cancel: falling through to the IndexedDB
    // path (which has no blob for PRF-registered keys) would replace it with
    // a misleading "no private key stored" error.
    if ((prfError as { name?: string })?.name === 'NotAllowedError') {
      throw prfError;
    }
    console.warn('[HW Key] PRF path failed, trying IndexedDB:', prfError instanceof Error ? prfError.message : prfError);
  }

  // ── IndexedDB path (legacy blobs only) ───────────────────────────────────
  // MIGRATION: new registrations no longer create IndexedDB blobs (that path
  // wrapped the key with public-only data and was decryptable offline without
  // the authenticator — see storePrivateKeyInHardware). We STILL decrypt any
  // pre-existing blob here so already-registered users are not locked out; on
  // their next key setup they move to the PRF/database path. Do not add new
  // writers of this format.
  try {
    console.log('[HW Key] Retrieving encrypted data from IndexedDB for credential:', credentialId.substring(0, 20) + '...');

    const encrypted = await retrieveFromIndexedDB(`hw_key_${credentialId}`);
    if (!encrypted) {
      throw new Error(
        'No private key stored for this hardware key. ' +
        'If you are on mobile, please remove this key in Profile → Security → Ways to Unlock and re-register it with your fingerprint or device PIN.'
      );
    }

    console.log('[HW Key] Found encrypted data, attempting decryption...');
    const privateKeyBytes = await decryptWithHardwareKey(credentialId, encrypted, userId);
    console.log('[HW Key] Successfully decrypted private key');

    const { bytesToHex } = await import('../crypto/quantumSafeCrypto');
    const privateKeyHex = bytesToHex(privateKeyBytes);

    // ── Migrate-then-purge ───────────────────────────────────────────────────
    // This blob's wrapping key was derived from public values (credentialId +
    // userId), so it is decryptable offline by anyone who can read IndexedDB —
    // the authenticator is not cryptographically required. Now that we hold the
    // plaintext AND the user has just verified, re-store the key under the PRF
    // path and delete the insecure copy. This is the only point where both are
    // available, so it is the only place the upgrade can happen.
    //
    // Purge ONLY after the PRF write is confirmed: deleting first would destroy
    // the user's sole key material if the write fails. If the upgrade fails we
    // keep the blob and return the key — a still-working unlock beats a lockout,
    // and the next unlock retries the migration.
    try {
      const { storeBiometricEncryptedKey } = await import('./biometricAuth');
      await storeBiometricEncryptedKey(privateKeyHex, credentialId, userId);
      await removeFromIndexedDB(`hw_key_${credentialId}`);
      console.log('[HW Key] Migrated legacy IndexedDB blob to PRF/database and purged the insecure copy');
    } catch (migrateErr) {
      console.warn(
        '[HW Key] Legacy blob migration failed — keeping the blob so the user is not locked out; will retry on next unlock:',
        migrateErr instanceof Error ? migrateErr.message : migrateErr
      );
    }

    return privateKeyHex;

  } catch (error) {
    console.error('[HW Key] Failed to retrieve private key from hardware:', error);
    if (error instanceof Error && error.message.includes('No private key stored')) {
      throw error;
    }

    if (error instanceof Error && (
      error.message.includes('Failed to execute') ||
      error.message.includes('offset') ||
      error.name === 'OperationError'
    )) {
      try { await removeFromIndexedDB(`hw_key_${credentialId}`); } catch { /* best effort */ }
      throw new Error('Your hardware key data uses an old format. Please remove this hardware key from Profile → Security → Ways to Unlock and register it again.');
    }

    throw new Error('Failed to decrypt private key. Try removing and re-registering your hardware key.');
  }
}

/**
 * Check if a private key is stored for this hardware key credential on this device.
 * Checks the local PRF credential cache first, then IndexedDB.
 */
export async function hasStoredPrivateKey(credentialId: string, userId?: string): Promise<boolean> {
  // PRF path: check local credential cache
  if (userId) {
    const { hasLocalPrfCredential } = await import('./biometricAuth');
    if (hasLocalPrfCredential(userId, credentialId)) return true;
  }
  // IndexedDB fallback path
  try {
    const stored = await retrieveFromIndexedDB(`hw_key_${credentialId}`);
    return !!stored;
  } catch {
    return false;
  }
}

/**
 * Remove stored private key from hardware key
 */
export async function removeStoredPrivateKey(credentialId: string): Promise<void> {
  try {
    await removeFromIndexedDB(`hw_key_${credentialId}`);
  } catch (error) {
    console.error('Failed to remove stored private key:', error);
    throw new Error('Failed to remove stored private key');
  }
}

/**
 * @deprecated INSECURE — DO NOT CALL. Retained only so decryptWithHardwareKey's
 * format stays documented. This derived the AES wrapping key from public values
 * (credentialId + userId), so the resulting blob was decryptable offline without
 * the authenticator. New registrations no longer produce these blobs; the only
 * remaining use of this format is READING legacy blobs in decryptWithHardwareKey.
 *
 * Encrypt data using the hardware key's credential
 * This encrypts with a key derived from the credentialId (deterministic)
 *
 * @param precomputedSignature - Optional pre-computed signature (used only for verification)
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
async function encryptWithHardwareKey(
  credentialId: string,
  data: Uint8Array,
  userId: string,
  precomputedSignature?: Uint8Array
): Promise<string> {
  // If we have a precomputed signature, it means the user just authenticated
  // So we can skip the additional authentication prompt during encryption
  if (!precomputedSignature) {
    // Verify the hardware key is present by requiring authentication
    const rpId = getRelyingPartyId();
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    
    console.log('[HW Key] Requesting hardware key authentication for encryption...');
    
    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge,
        rpId,
        allowCredentials: [{
          type: 'public-key',
          id: base64ToArrayBuffer(credentialId),
        }],
        userVerification: 'required',
        timeout: 60000,
      },
    }) as PublicKeyCredential;

    if (!assertion) {
      throw new Error('Hardware key authentication required to store private key');
    }
    
    console.log('[HW Key] Hardware key authentication successful');
  } else {
    console.log('[HW Key] Using precomputed signature (no additional prompt)');
  }
  
  // Derive encryption key deterministically from credentialId + userId using Argon2id
  const keyMaterial = new TextEncoder().encode(credentialId + '::' + userId);
  const salt = crypto.getRandomValues(new Uint8Array(16)); // Use a new random salt
  
  // Use Argon2id for key derivation (memory-hard, side-channel resistant)
  const derivedKeyRaw = argon2id(keyMaterial, salt, {
    t: 3,      // 3 iterations
    m: 65536,  // 64 MiB memory
    p: 4,      // 4 parallelism
    dkLen: 32, // 32 bytes output
  });
  
  // Convert to standard Uint8Array for Web Crypto API
  const derivedKey = new Uint8Array(derivedKeyRaw);
  
  // Import the derived key for AES-GCM encryption
  const encryptionKey = await crypto.subtle.importKey(
    'raw',
    derivedKey,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  );
  
  // Encrypt the data
  const iv = crypto.getRandomValues(new Uint8Array(12));
  // Convert data to standard Uint8Array for Web Crypto API
  const dataToEncrypt = new Uint8Array(data);
  const encryptedData = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv },
    encryptionKey,
    dataToEncrypt
  );
  
  // Combine salt, IV, and encrypted data
  // Format: [16-byte salt][12-byte IV][encrypted data]
  const combined = new Uint8Array(salt.length + iv.length + encryptedData.byteLength);
  combined.set(salt, 0);
  combined.set(iv, salt.length);
  combined.set(new Uint8Array(encryptedData), salt.length + iv.length);
  
  return arrayBufferToBase64(combined.buffer);
}

/**
 * Decrypt data using the hardware key's credential
 * REQUIRES the physical hardware key to be present and user verification
 */
async function decryptWithHardwareKey(
  credentialId: string,
  encryptedData: string,
  userId: string
): Promise<Uint8Array> {
  // CRITICAL SECURITY: Require the physical hardware key to authenticate
  // This ensures decryption can ONLY happen with the physical key present
  const rpId = getRelyingPartyId();
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  
  console.log('[HW Key] Requesting hardware key authentication for decryption...');
  
  // Request authentication with the specific hardware key
  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge,
      rpId,
      allowCredentials: [{
        type: 'public-key',
        id: base64ToArrayBuffer(credentialId),
      }],
      userVerification: 'required',
      timeout: 60000,
    },
  }) as PublicKeyCredential;

  if (!assertion) {
    throw new Error('Hardware key authentication required to decrypt private key');
  }

  console.log('[HW Key] Hardware key authentication successful');

  // Parse encrypted data
  // Format: [16-byte salt][12-byte IV][encrypted data]
  const combined = new Uint8Array(base64ToArrayBuffer(encryptedData));
  const salt = combined.slice(0, 16);
  const iv = combined.slice(16, 28);
  const encrypted = combined.slice(28);
  
  // Derive decryption key deterministically from credentialId + userId
  // This matches the encryption key derivation
  const keyMaterial = new TextEncoder().encode(credentialId + '::' + userId);
  
  // Use Argon2id for key derivation (memory-hard, side-channel resistant)
  const derivedKeyRaw = argon2id(keyMaterial, salt, {
    t: 3,      // 3 iterations
    m: 65536,  // 64 MiB memory
    p: 4,      // 4 parallelism
    dkLen: 32  // 32 bytes output
  });
  
  // Convert to standard Uint8Array for Web Crypto API
  const derivedKey = new Uint8Array(derivedKeyRaw);
  
  const decryptionKey = await crypto.subtle.importKey(
    'raw',
    derivedKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  
  // Decrypt the data
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    decryptionKey,
    encrypted
  );

  return new Uint8Array(decrypted);
}

// ============================================================================
// INDEXEDDB STORAGE (read/remove only)
// ============================================================================
// The writer (storeInIndexedDB) and its hexToBytes helper were removed with the
// insecure IndexedDB fallback — new registrations use the PRF/database path.
// Only reading and removing legacy blobs remains so existing users can still
// unlock and then migrate. Do not reintroduce a writer of this format.

/**
 * Retrieve data from IndexedDB
 */
async function retrieveFromIndexedDB(key: string): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('SeraVaultHardwareKeys', 1);
    
    request.onerror = () => reject(request.error);
    
    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains('keys')) {
        db.createObjectStore('keys');
      }
    };
    
    request.onsuccess = () => {
      const db = request.result;
      
      if (!db.objectStoreNames.contains('keys')) {
        db.close();
        resolve(null);
        return;
      }
      
      const transaction = db.transaction(['keys'], 'readonly');
      const store = transaction.objectStore('keys');
      const getRequest = store.get(key);
      
      getRequest.onsuccess = () => {
        db.close();
        resolve(getRequest.result || null);
      };
      
      getRequest.onerror = () => {
        db.close();
        reject(getRequest.error);
      };
    };
  });
}

/**
 * Remove data from IndexedDB
 */
async function removeFromIndexedDB(key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('SeraVaultHardwareKeys', 1);
    
    request.onerror = () => reject(request.error);
    
    request.onsuccess = () => {
      const db = request.result;
      
      if (!db.objectStoreNames.contains('keys')) {
        db.close();
        resolve();
        return;
      }
      
      const transaction = db.transaction(['keys'], 'readwrite');
      const store = transaction.objectStore('keys');
      const deleteRequest = store.delete(key);
      
      deleteRequest.onsuccess = () => {
        db.close();
        resolve();
      };
      
      deleteRequest.onerror = () => {
        db.close();
        reject(deleteRequest.error);
      };
    };
  });
}

/**
 * DEBUG UTILITY: List all keys in IndexedDB
 * This is useful for debugging orphaned entries
 */
export async function listIndexedDBKeys(): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('SeraVaultHardwareKeys', 1);
    
    request.onerror = () => reject(request.error);
    
    request.onsuccess = () => {
      const db = request.result;
      
      if (!db.objectStoreNames.contains('keys')) {
        db.close();
        resolve([]);
        return;
      }
      
      const transaction = db.transaction(['keys'], 'readonly');
      const store = transaction.objectStore('keys');
      const getAllKeysRequest = store.getAllKeys();
      
      getAllKeysRequest.onsuccess = () => {
        db.close();
        resolve(getAllKeysRequest.result as string[]);
      };
      
      getAllKeysRequest.onerror = () => {
        db.close();
        reject(getAllKeysRequest.error);
      };
    };
  });
}

/**
 * DEBUG UTILITY: Clear all IndexedDB entries for hardware keys
 * WARNING: This will remove ALL stored hardware key data!
 */
export async function clearAllIndexedDBKeys(): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('SeraVaultHardwareKeys', 1);
    
    request.onerror = () => reject(request.error);
    
    request.onsuccess = () => {
      const db = request.result;
      
      if (!db.objectStoreNames.contains('keys')) {
        db.close();
        resolve();
        return;
      }
      
      const transaction = db.transaction(['keys'], 'readwrite');
      const store = transaction.objectStore('keys');
      const clearRequest = store.clear();
      
      clearRequest.onsuccess = () => {
        db.close();
        console.log('[HW Key] Cleared all IndexedDB entries');
        resolve();
      };
      
      clearRequest.onerror = () => {
        db.close();
        reject(clearRequest.error);
      };
    };
  });
}
