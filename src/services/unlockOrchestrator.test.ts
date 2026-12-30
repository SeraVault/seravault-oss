import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  mockUnlockPrivateKey: vi.fn(),
  mockHasBiometricSetup: vi.fn(),
  mockHasConfirmedDeviceCredential: vi.fn(),
  mockIsCredentialConfirmedForDevice: vi.fn(),
  mockGetLocalCredentialIds: vi.fn(),
  mockHasLocalPrfCredential: vi.fn(),
  mockIsBiometricAvailable: vi.fn(),
  mockSyncLocalCredentialsFromDatabase: vi.fn(),
  mockUnlockPrivateKeyWithDevice: vi.fn(),
  mockGetHardwareKeyCapabilities: vi.fn(),
  mockGetRegisteredHardwareKeys: vi.fn(),
  mockHasStoredPrivateKey: vi.fn(),
  mockRetrievePrivateKeyFromHardware: vi.fn(),
  mockListBiometricCredentials: vi.fn(),
}));

vi.mock('./keyManagement', () => ({
  unlockPrivateKey: mocks.mockUnlockPrivateKey,
}));

vi.mock('../utils/biometricAuth', () => ({
  hasBiometricSetup: mocks.mockHasBiometricSetup,
  hasConfirmedDeviceCredential: mocks.mockHasConfirmedDeviceCredential,
  isCredentialConfirmedForDevice: mocks.mockIsCredentialConfirmedForDevice,
  getLocalCredentialIds: mocks.mockGetLocalCredentialIds,
  hasLocalPrfCredential: mocks.mockHasLocalPrfCredential,
  isBiometricAvailable: mocks.mockIsBiometricAvailable,
  syncLocalCredentialsFromDatabase: mocks.mockSyncLocalCredentialsFromDatabase,
  unlockPrivateKeyWithDevice: mocks.mockUnlockPrivateKeyWithDevice,
  logUnlockFailure: vi.fn(),
  listBiometricCredentials: mocks.mockListBiometricCredentials,
}));

vi.mock('../utils/hardwareKeyAuth', () => ({
  getHardwareKeyCapabilities: mocks.mockGetHardwareKeyCapabilities,
  getRegisteredHardwareKeys: mocks.mockGetRegisteredHardwareKeys,
  hasStoredPrivateKey: mocks.mockHasStoredPrivateKey,
  retrievePrivateKeyFromHardware: mocks.mockRetrievePrivateKeyFromHardware,
}));

import {
  getAvailableUnlockMethods,
  unlockWithPassphrase,
  unlockWithBiometric,
  unlockWithHardware,
  trySilentDeviceUnlock,
} from './unlockOrchestrator';

beforeEach(() => {
  vi.clearAllMocks();

  mocks.mockGetHardwareKeyCapabilities.mockResolvedValue({ supported: true });
  mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([]);
  mocks.mockSyncLocalCredentialsFromDatabase.mockResolvedValue([]);
  mocks.mockGetLocalCredentialIds.mockReturnValue([]);
  mocks.mockHasLocalPrfCredential.mockReturnValue(false);
  mocks.mockHasStoredPrivateKey.mockResolvedValue(false);
  mocks.mockListBiometricCredentials.mockResolvedValue([]);
  mocks.mockHasBiometricSetup.mockResolvedValue(false);
  mocks.mockHasConfirmedDeviceCredential.mockResolvedValue(false);
  mocks.mockIsCredentialConfirmedForDevice.mockResolvedValue(false);
  mocks.mockIsBiometricAvailable.mockResolvedValue(true);
  mocks.mockUnlockPrivateKeyWithDevice.mockResolvedValue('device-private-key');
});

describe('unlockOrchestrator', () => {
  it('returns hardware as primary when a local hardware credential exists', async () => {
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([{ id: 'cred-1', type: 'internal' }]);
    mocks.mockHasLocalPrfCredential.mockImplementation((_uid: string, id: string) => id === 'cred-1');

    const result = await getAvailableUnlockMethods('u1', { isMobile: false });

    expect(result.primaryMethod).toBe('hardware');
    expect(result.methods).toEqual(['hardware', 'passphrase', 'keyfile']);
    expect(result.registeredKeyIsPlatform).toBe(true);
  });

  it('falls back to biometric on mobile when only cross-platform key is local', async () => {
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([{ id: 'yubi-1', type: 'usb' }]);
    mocks.mockHasLocalPrfCredential.mockImplementation((_uid: string, id: string) => id === 'yubi-1');
    mocks.mockGetLocalCredentialIds.mockReturnValue(['aabbccdd']);
    mocks.mockHasBiometricSetup.mockResolvedValue(true);

    const result = await getAvailableUnlockMethods('u1', { isMobile: true });

    expect(result.primaryMethod).toBe('biometric');
    expect(result.methods).toEqual(['biometric', 'passphrase', 'keyfile']);
    expect(result.registeredKeyIsPlatform).toBe(false);
  });

  it('does not surface a cross-platform (usb) key on mobile even in the eviction path', async () => {
    // yubi-1 is a cross-platform (usb) key with no local PRF hint. On MOBILE a
    // security key is not a useful option, so neither the normal nor the
    // eviction-recovery path should surface it — fall back to passphrase.
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([{ id: 'yubi-1', type: 'usb' }]);
    mocks.mockHasLocalPrfCredential.mockReturnValue(false);
    mocks.mockGetLocalCredentialIds.mockReturnValue(['AQIDBA==']);
    mocks.mockHasBiometricSetup.mockResolvedValue(true);

    const result = await getAvailableUnlockMethods('u1', { isMobile: true });

    expect(result.methods).toEqual(['passphrase', 'keyfile']);
  });

  it('RECOVERS the platform fingerprint option after eviction (regression: fingerprint went missing on Android)', async () => {
    // Platform key (type internal) registered, but local caches evicted so the
    // normal biometric block does not fire. The eviction path must offer
    // 'biometric' (not raw 'hardware') AND set registeredKeyIsPlatform so the
    // UI renders the fingerprint/device-unlock panel rather than a generic
    // "insert your security key" prompt.
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([{ id: 'plat-1', type: 'internal' }]);
    mocks.mockHasLocalPrfCredential.mockReturnValue(false);
    mocks.mockHasStoredPrivateKey.mockResolvedValue(false);
  mocks.mockListBiometricCredentials.mockResolvedValue([]);
    mocks.mockGetLocalCredentialIds.mockReturnValue([]);
    mocks.mockHasBiometricSetup.mockResolvedValue(true);

    const result = await getAvailableUnlockMethods('u1', { isMobile: true });

    expect(result.primaryMethod).toBe('biometric');
    expect(result.methods).toContain('biometric');
    expect(result.registeredKeyIsPlatform).toBe(true);
  });

  it('offers biometric recovery when PRF records exist but no hardwareKeys doc (platform passkey)', async () => {
    // A platform passkey registered via the biometric flow leaves PRF records
    // but no hardwareKeys credentials doc. Eviction path should still offer
    // biometric as a platform method.
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([]);
    mocks.mockGetLocalCredentialIds.mockReturnValue([]);
    mocks.mockHasLocalPrfCredential.mockReturnValue(false);
    mocks.mockHasBiometricSetup.mockResolvedValue(true);

    const result = await getAvailableUnlockMethods('u1', { isMobile: true });

    expect(result.primaryMethod).toBe('biometric');
    expect(result.registeredKeyIsPlatform).toBe(true);
  });

  it('offers cross-platform hardware recovery on desktop after eviction', async () => {
    // usb security key, desktop, caches evicted — eviction path offers hardware.
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([{ id: 'yubi-1', type: 'usb' }]);
    mocks.mockHasLocalPrfCredential.mockReturnValue(false);
    mocks.mockHasStoredPrivateKey.mockResolvedValue(false);
  mocks.mockListBiometricCredentials.mockResolvedValue([]);
    mocks.mockGetLocalCredentialIds.mockReturnValue([]);
    mocks.mockHasBiometricSetup.mockResolvedValue(true);

    const result = await getAvailableUnlockMethods('u1', { isMobile: false });

    expect(result.methods).toContain('hardware');
  });

  it('surfaces HARDWARE (not biometric) for an internal-typed key on desktop with no platform authenticator (mis-registered USB key)', async () => {
    // Regression: a roaming USB key mis-registered as type 'internal' (some
    // FIDO2 keys mis-report transports). After local eviction, the recovery
    // path used to surface a fingerprint panel on a Linux desktop with no
    // fingerprint hardware — hiding the security-key option entirely.
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([{ id: 'usb-as-internal', type: 'internal' }]);
    mocks.mockHasLocalPrfCredential.mockReturnValue(false);
    mocks.mockHasStoredPrivateKey.mockResolvedValue(false);
  mocks.mockListBiometricCredentials.mockResolvedValue([]);
    mocks.mockGetLocalCredentialIds.mockReturnValue([]);
    mocks.mockHasBiometricSetup.mockResolvedValue(true);
    mocks.mockIsBiometricAvailable.mockResolvedValue(false);

    const result = await getAvailableUnlockMethods('u1', { isMobile: false });

    expect(result.primaryMethod).toBe('hardware');
    expect(result.methods).toContain('hardware');
    expect(result.methods).not.toContain('biometric');
    expect(result.registeredKeyIsPlatform).toBe(false);
  });

  it('keeps biometric primary but exposes hardware alternative when both key types exist on desktop', async () => {
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([
      { id: 'plat-1', type: 'internal' },
      { id: 'yubi-1', type: 'usb' },
    ]);
    mocks.mockHasLocalPrfCredential.mockReturnValue(false);
    mocks.mockHasStoredPrivateKey.mockResolvedValue(false);
  mocks.mockListBiometricCredentials.mockResolvedValue([]);
    mocks.mockGetLocalCredentialIds.mockReturnValue([]);
    mocks.mockHasBiometricSetup.mockResolvedValue(true);
    mocks.mockIsBiometricAvailable.mockResolvedValue(true);

    const result = await getAvailableUnlockMethods('u1', { isMobile: false });

    expect(result.primaryMethod).toBe('biometric');
    expect(result.methods).toContain('hardware');
  });

  it('does not claim platform framing for a local internal-typed key when no platform authenticator exists', async () => {
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([{ id: 'usb-as-internal', type: 'internal' }]);
    mocks.mockHasLocalPrfCredential.mockImplementation((_uid: string, id: string) => id === 'usb-as-internal');
    mocks.mockIsBiometricAvailable.mockResolvedValue(false);

    const result = await getAvailableUnlockMethods('u1', { isMobile: false });

    expect(result.primaryMethod).toBe('hardware');
    expect(result.registeredKeyIsPlatform).toBe(false);
  });

  it('does NOT offer hardware when neither local caches nor database have records', async () => {
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([]);
    mocks.mockGetLocalCredentialIds.mockReturnValue([]);
    mocks.mockHasBiometricSetup.mockResolvedValue(false);

    const result = await getAvailableUnlockMethods('u1', { isMobile: false });

    expect(result.methods).toEqual(['passphrase', 'keyfile']);
  });

  it('unlockWithPassphrase returns keyManagement private key', async () => {
    mocks.mockUnlockPrivateKey.mockResolvedValue({ privateKey: 'passphrase-key' });

    const key = await unlockWithPassphrase('u1', 'secret');

    expect(key).toBe('passphrase-key');
    expect(mocks.mockUnlockPrivateKey).toHaveBeenCalledWith('u1', 'secret');
  });

  it('unlockWithBiometric forwards options to device unlock utility', async () => {
    mocks.mockUnlockPrivateKeyWithDevice.mockResolvedValue('bio-key');

    const key = await unlockWithBiometric('u1', { interactive: true, preferDiscoverable: true });

    expect(key).toBe('bio-key');
    expect(mocks.mockUnlockPrivateKeyWithDevice).toHaveBeenCalledWith('u1', {
      interactive: true,
      preferDiscoverable: true,
    });
  });

  it('unlockWithHardware picks the first local key and retrieves key material', async () => {
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([
      { id: 'cred-a', type: 'usb' },
      { id: 'cred-b', type: 'internal' },
    ]);
    mocks.mockHasLocalPrfCredential.mockImplementation((_uid: string, id: string) => id === 'cred-b');
    mocks.mockRetrievePrivateKeyFromHardware.mockResolvedValue('hardware-key');

    const key = await unlockWithHardware('u1');

    expect(key).toBe('hardware-key');
    expect(mocks.mockRetrievePrivateKeyFromHardware).toHaveBeenCalledWith('cred-b', 'u1');
  });

  it('unlockWithHardware throws if no local key material AND no database PRF records', async () => {
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([{ id: 'cred-a', type: 'usb' }]);
    mocks.mockHasLocalPrfCredential.mockReturnValue(false);
    mocks.mockHasStoredPrivateKey.mockResolvedValue(false);
  mocks.mockListBiometricCredentials.mockResolvedValue([]);
    mocks.mockHasBiometricSetup.mockResolvedValue(false);

    await expect(unlockWithHardware('u1')).rejects.toThrow(
      'Private key not stored for this hardware key. Please re-register it in Profile → Security → Ways to Unlock.'
    );
  });

  it('unlockWithHardware recovers via discoverable assertion when local caches are empty but database has PRF records', async () => {
    // Eviction case: no local credential resolves, but database has the PRF
    // record. Must route to the discoverable device unlock rather than throw —
    // this is what prevents permanent lockout for hardware/passkey-only users.
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([]);
    mocks.mockHasLocalPrfCredential.mockReturnValue(false);
    mocks.mockHasStoredPrivateKey.mockResolvedValue(false);
  mocks.mockListBiometricCredentials.mockResolvedValue([]);
    mocks.mockHasBiometricSetup.mockResolvedValue(true);
    mocks.mockUnlockPrivateKeyWithDevice.mockResolvedValue('recovered-key');

    const key = await unlockWithHardware('u1');

    expect(key).toBe('recovered-key');
    expect(mocks.mockUnlockPrivateKeyWithDevice).toHaveBeenCalledWith('u1', {
      interactive: true,
      preferDiscoverable: true,
      // Recovery now allowlists server-known ids; empty here because this
      // account's reads returned none — the discoverable fallback.
      allowCredentialIds: [],
    });
  });

  it('trySilentDeviceUnlock returns null when no platform authenticator is available', async () => {
    // A mis-typed 'internal' record must not trigger a surprise security-key
    // prompt at app load on a device with no platform authenticator.
    mocks.mockSyncLocalCredentialsFromDatabase.mockResolvedValue(['cred-a']);
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([{ id: 'usb-as-internal', type: 'internal' }]);
    mocks.mockIsBiometricAvailable.mockResolvedValue(false);

    await expect(trySilentDeviceUnlock('u1')).resolves.toBeNull();
    expect(mocks.mockUnlockPrivateKeyWithDevice).not.toHaveBeenCalled();
  });

  it('trySilentDeviceUnlock returns null when no local PRF credentials exist', async () => {
    mocks.mockSyncLocalCredentialsFromDatabase.mockResolvedValue([]);

    await expect(trySilentDeviceUnlock('u1')).resolves.toBeNull();
  });

  it('trySilentDeviceUnlock returns null when a local roaming key exists', async () => {
    mocks.mockSyncLocalCredentialsFromDatabase.mockResolvedValue(['cred-a']);
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([{ id: 'yubi-1', type: 'usb' }]);
    mocks.mockHasLocalPrfCredential.mockImplementation((_uid: string, id: string) => id === 'yubi-1');

    await expect(trySilentDeviceUnlock('u1')).resolves.toBeNull();
    expect(mocks.mockUnlockPrivateKeyWithDevice).not.toHaveBeenCalled();
  });

  it('trySilentDeviceUnlock unlocks with a device-confirmed credential, pinned to that credential', async () => {
    mocks.mockSyncLocalCredentialsFromDatabase.mockResolvedValue(['cred-a']);
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([{ id: 'platform-1', type: 'internal' }]);
    mocks.mockHasLocalPrfCredential.mockReturnValue(false);
    mocks.mockHasStoredPrivateKey.mockResolvedValue(false);
  mocks.mockListBiometricCredentials.mockResolvedValue([]);
    mocks.mockIsCredentialConfirmedForDevice.mockImplementation(
      async (_uid: string, id: string) => id === 'cred-a'
    );
    mocks.mockUnlockPrivateKeyWithDevice.mockResolvedValue('silent-key');

    await expect(trySilentDeviceUnlock('u1')).resolves.toBe('silent-key');
    expect(mocks.mockUnlockPrivateKeyWithDevice).toHaveBeenCalledWith('u1', {
      interactive: false,
      preferDiscoverable: undefined,
      credentialId: 'cred-a',
    });
  });

  it('trySilentDeviceUnlock returns null when no local credential is confirmed for this device (legacy/flooded cache)', async () => {
    // Regression: the old account-wide sync put OTHER devices' credential ids
    // in the local cache, so app load popped a WebAuthn prompt for passkeys
    // that live elsewhere. Unconfirmed entries must never fire silently.
    mocks.mockSyncLocalCredentialsFromDatabase.mockResolvedValue(['cred-a', 'cred-b']);
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([{ id: 'platform-1', type: 'internal' }]);
    mocks.mockIsCredentialConfirmedForDevice.mockResolvedValue(false);

    await expect(trySilentDeviceUnlock('u1')).resolves.toBeNull();
    expect(mocks.mockUnlockPrivateKeyWithDevice).not.toHaveBeenCalled();
  });

  it('autoTrigger is true for a device-confirmed local hardware credential', async () => {
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([{ id: 'cred-1', type: 'internal' }]);
    mocks.mockHasLocalPrfCredential.mockImplementation((_uid: string, id: string) => id === 'cred-1');
    mocks.mockIsCredentialConfirmedForDevice.mockImplementation(
      async (_uid: string, id: string) => id === 'cred-1'
    );

    const result = await getAvailableUnlockMethods('u1', { isMobile: false });

    expect(result.primaryMethod).toBe('hardware');
    expect(result.autoTrigger).toBe(true);
  });

  it('autoTrigger is true for a hardware key backed by a local IndexedDB blob (legacy)', async () => {
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([{ id: 'cred-1', type: 'usb' }]);
    mocks.mockHasLocalPrfCredential.mockReturnValue(false);
    // hasStoredPrivateKey(id, userId) inside findLocalHardwareCredential AND
    // hasStoredPrivateKey(id) (IndexedDB-only) both report the blob.
    mocks.mockHasStoredPrivateKey.mockResolvedValue(true);

    const result = await getAvailableUnlockMethods('u1', { isMobile: false });

    expect(result.primaryMethod).toBe('hardware');
    expect(result.autoTrigger).toBe(true);
  });

  it('autoTrigger is false for an unconfirmed (legacy-cache) hardware credential', async () => {
    // The credential id is in the local cache but nothing proves it belongs to
    // THIS device — offer the button, do not auto-launch WebAuthn.
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([{ id: 'cred-1', type: 'internal' }]);
    mocks.mockHasLocalPrfCredential.mockImplementation((_uid: string, id: string) => id === 'cred-1');
    mocks.mockIsCredentialConfirmedForDevice.mockResolvedValue(false);

    const result = await getAvailableUnlockMethods('u1', { isMobile: false });

    expect(result.primaryMethod).toBe('hardware');
    expect(result.autoTrigger).toBe(false);
  });

  it('autoTrigger follows device confirmation for the biometric method', async () => {
    mocks.mockGetLocalCredentialIds.mockReturnValue(['aabbccdd']);
    mocks.mockHasBiometricSetup.mockResolvedValue(true);
    mocks.mockHasConfirmedDeviceCredential.mockResolvedValue(true);

    const result = await getAvailableUnlockMethods('u1', { isMobile: true });

    expect(result.primaryMethod).toBe('biometric');
    expect(result.autoTrigger).toBe(true);
  });

  it('autoTrigger stays false in the eviction-recovery path (records may belong to other devices)', async () => {
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([{ id: 'plat-1', type: 'internal' }]);
    mocks.mockHasLocalPrfCredential.mockReturnValue(false);
    mocks.mockGetLocalCredentialIds.mockReturnValue([]);
    mocks.mockHasBiometricSetup.mockResolvedValue(true);

    const result = await getAvailableUnlockMethods('u1', { isMobile: true });

    expect(result.primaryMethod).toBe('biometric');
    expect(result.autoTrigger).toBe(false);
  });
});

describe('offering hardware AND biometric together', () => {
  it('lists both when the user has a security key and a device passkey', async () => {
    // Previously the biometric branch was skipped whenever a hardware
    // credential was found, so only one of the two was ever offered and the
    // other was unreachable from the unlock dialog.
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([
      { id: 'yubi', nickname: 'YubiKey', type: 'usb', storesPrivateKey: true },
    ]);
    mocks.mockHasLocalPrfCredential.mockReturnValue(true);
    mocks.mockGetLocalCredentialIds.mockReturnValue(['yubi', 'abcdef0123456789']);
    mocks.mockHasBiometricSetup.mockResolvedValue(true);

    const { methods } = await getAvailableUnlockMethods('u1', { isMobile: false });
    expect(methods).toContain('hardware');
    expect(methods).toContain('biometric');
    // Hardware was found first and stays the primary choice.
    expect(methods[0]).toBe('hardware');
  });

  it('does not add biometric twice', async () => {
    mocks.mockHasLocalPrfCredential.mockReturnValue(true);
    mocks.mockGetLocalCredentialIds.mockReturnValue(['abcdef0123456789']);
    mocks.mockHasBiometricSetup.mockResolvedValue(true);

    const { methods } = await getAvailableUnlockMethods('u1', { isMobile: false });
    expect(methods.filter((m) => m === 'biometric')).toHaveLength(1);
  });
});

describe('registered keys that cannot unlock', () => {
  it('reports a hardware key with no PRF wrap instead of silently omitting it', async () => {
    // The reported case: hardwareKeys has the key, biometricKeys does not, so
    // it is never offered — and the dialog previously said nothing about it.
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([
      { id: 'yubi-1', nickname: 'My YubiKey', type: 'usb' },
    ]);
    mocks.mockListBiometricCredentials.mockResolvedValue([
      { credentialId: 'other', mapKey: 'other' },
    ]);

    const res = await getAvailableUnlockMethods('u1', { isMobile: false });
    expect(res.unusableHardwareKeys).toEqual(['My YubiKey']);
    expect(res.methods).not.toContain('hardware');
  });

  it('does not report a key that has a matching wrap', async () => {
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([
      { id: 'yubi-1', nickname: 'My YubiKey', type: 'usb' },
    ]);
    mocks.mockListBiometricCredentials.mockResolvedValue([
      { credentialId: 'yubi-1', mapKey: 'yubi-1' },
    ]);

    const res = await getAvailableUnlockMethods('u1', { isMobile: false });
    expect(res.unusableHardwareKeys).toEqual([]);
  });
});

describe('load-time unlock prompt opt-out', () => {
  const UID2 = 'optout-user';
  const KEY = `sv_auto_unlock_optout_${UID2}`;

  const armSilentUnlock = () => {
    // Everything trySilentDeviceUnlock needs to reach the WebAuthn call.
    mocks.mockSyncLocalCredentialsFromDatabase.mockResolvedValue(['cred-1']);
    mocks.mockIsBiometricAvailable.mockResolvedValue(true);
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([]);
    mocks.mockIsCredentialConfirmedForDevice.mockResolvedValue(true);
  };

  beforeEach(() => localStorage.removeItem(KEY));

  it('remembers a cancelled prompt and stops auto-firing', async () => {
    armSilentUnlock();
    const cancel = new Error('cancelled');
    (cancel as { name?: string }).name = 'NotAllowedError';
    mocks.mockUnlockPrivateKeyWithDevice.mockRejectedValue(cancel);

    // First load: fires, user cancels — the flag is recorded.
    await expect(trySilentDeviceUnlock(UID2)).rejects.toThrow();
    expect(localStorage.getItem(KEY)).toBe('true');

    // Next load: no prompt at all.
    mocks.mockUnlockPrivateKeyWithDevice.mockClear();
    await expect(trySilentDeviceUnlock(UID2)).resolves.toBeNull();
    expect(mocks.mockUnlockPrivateKeyWithDevice).not.toHaveBeenCalled();
  });

  it('a deliberate successful unlock re-enables the load-time prompt', async () => {
    localStorage.setItem(KEY, 'true');
    mocks.mockUnlockPrivateKeyWithDevice.mockResolvedValue('key-hex');

    await unlockWithBiometric(UID2, { interactive: true });
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('a non-interactive success does not touch the flag', async () => {
    localStorage.setItem(KEY, 'true');
    mocks.mockUnlockPrivateKeyWithDevice.mockResolvedValue('key-hex');

    await unlockWithBiometric(UID2, { interactive: false });
    expect(localStorage.getItem(KEY)).toBe('true');
  });
});

describe('hardware recovery allowlists server-known credentials', () => {
  it('passes every server id so embedded engines need no account picker', async () => {
    // Fresh profile (new install, Electron shell): no local credential state.
    // A bare discoverable assertion requires browser picker UI that embedded
    // engines may lack — the request never dispatches and unlock hangs.
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([
      { id: 'yubi-1', nickname: 'YubiKey', type: 'usb', storesPrivateKey: true },
    ]);
    mocks.mockListBiometricCredentials.mockResolvedValue([
      { credentialId: 'gpm-1', mapKey: 'gpm-1' },
    ]);
    mocks.mockHasBiometricSetup.mockResolvedValue(true);
    mocks.mockUnlockPrivateKeyWithDevice.mockResolvedValue('key-hex');

    await unlockWithHardware('u1');

    expect(mocks.mockUnlockPrivateKeyWithDevice).toHaveBeenCalledWith('u1', {
      interactive: true,
      preferDiscoverable: true,
      allowCredentialIds: ['yubi-1', 'gpm-1'],
    });
  });

  it('still falls back to a bare discoverable request when server reads fail', async () => {
    mocks.mockGetRegisteredHardwareKeys
      .mockResolvedValueOnce([])          // findLocalHardwareCredential's read
      .mockRejectedValueOnce(new Error('offline')); // recovery's read
    mocks.mockHasBiometricSetup.mockResolvedValue(true);
    mocks.mockUnlockPrivateKeyWithDevice.mockResolvedValue('key-hex');

    await unlockWithHardware('u1');

    const call = mocks.mockUnlockPrivateKeyWithDevice.mock.calls[0][1];
    expect(call.allowCredentialIds).toEqual([]);
  });
});

describe('embedded shell (Electron) gating', () => {
  it('does not offer hardware in the shell and says why', async () => {
    // Electron/Linux has no CTAP PIN dialog: an assertion with
    // userVerification required pends forever. Offering the method IS the bug.
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([
      { id: 'yubi', nickname: 'YubiKey', type: 'usb', storesPrivateKey: true },
    ]);
    mocks.mockHasLocalPrfCredential.mockReturnValue(true);
    mocks.mockGetLocalCredentialIds.mockReturnValue(['yubi']);

    const res = await getAvailableUnlockMethods('u1', { isMobile: false, isEmbeddedShell: true });
    expect(res.methods).not.toContain('hardware');
    expect(res.shellBlocksHardwareKeys).toBe(true);
  });

  it('offers hardware normally outside the shell', async () => {
    mocks.mockGetRegisteredHardwareKeys.mockResolvedValue([
      { id: 'yubi', nickname: 'YubiKey', type: 'usb', storesPrivateKey: true },
    ]);
    mocks.mockHasLocalPrfCredential.mockReturnValue(true);
    mocks.mockGetLocalCredentialIds.mockReturnValue(['yubi']);

    const res = await getAvailableUnlockMethods('u1', { isMobile: false, isEmbeddedShell: false });
    expect(res.methods).toContain('hardware');
    expect(res.shellBlocksHardwareKeys).toBe(false);
  });
});
