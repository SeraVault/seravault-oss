/**
 * listUnlockMethods — one entry per credential, across two collections.
 *
 * Every credential has a biometricKeys record; only hardware-flow registrations
 * also have a hardwareKeys record. The old two-card UI read the collections
 * separately, so those credentials were listed twice — and the two rows
 * disagreed about scope, because the biometric list assumed 'this-device'.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  listBiometricCredentials: vi.fn(),
  getRegisteredHardwareKeys: vi.fn(),
  removeHardwareKey: vi.fn(),
  removeBiometricKeyForCredential: vi.fn(),
  getAssertionWithOptionalPrf: vi.fn(),
  storeBiometricEncryptedKey: vi.fn(),
}));

vi.mock('../../src/utils/biometricAuth', () => ({
  listBiometricCredentials: mocks.listBiometricCredentials,
  removeBiometricKeyForCredential: mocks.removeBiometricKeyForCredential,
  getAssertionWithOptionalPrf: mocks.getAssertionWithOptionalPrf,
  storeBiometricEncryptedKey: mocks.storeBiometricEncryptedKey,
}));

vi.mock('../../src/utils/hardwareKeyAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/hardwareKeyAuth')>();
  return {
    describeAuthenticator: actual.describeAuthenticator,
    getRegisteredHardwareKeys: mocks.getRegisteredHardwareKeys,
    removeHardwareKey: mocks.removeHardwareKey,
  };
});

import { listUnlockMethods, removeUnlockMethod, repairUnlockMethod } from '../../src/utils/unlockMethods';

const UID = 'user-1';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listBiometricCredentials.mockResolvedValue([]);
  mocks.getRegisteredHardwareKeys.mockResolvedValue([]);
});

describe('listUnlockMethods', () => {
  it('lists a hardware-registered credential once, not twice', async () => {
    // The same credential in both collections — the duplicate the user saw.
    mocks.listBiometricCredentials.mockResolvedValue([
      { credentialId: 'abc', mapKey: 'abc', onThisDevice: true, unattributed: false },
    ]);
    mocks.getRegisteredHardwareKeys.mockResolvedValue([
      { id: 'abc', nickname: 'My YubiKey', type: 'usb' },
    ]);

    const list = await listUnlockMethods(UID);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      name: 'My YubiKey',
      scope: 'portable',
      hasHardwareRecord: true,
    });
  });

  it('matches the two records across differing id encodings', async () => {
    // biometricKeys holds the sanitized map key; hardwareKeys the raw base64.
    mocks.listBiometricCredentials.mockResolvedValue([
      { credentialId: 'R8WwZERvg_HT', mapKey: 'R8WwZERvg_HT', onThisDevice: true, unattributed: false },
    ]);
    mocks.getRegisteredHardwareKeys.mockResolvedValue([
      { id: 'R8WwZERvg/HT', nickname: 'Key', type: 'usb' },
    ]);

    const list = await listUnlockMethods(UID);
    expect(list).toHaveLength(1);
    expect(list[0].hasHardwareRecord).toBe(true);
  });

  it('does not guess scope for a credential with no hardware record', async () => {
    // A bare biometricKeys entry could have come from either flow. Claiming
    // 'this-device' is what made one credential show contradictory scopes.
    mocks.listBiometricCredentials.mockResolvedValue([
      { credentialId: 'solo', mapKey: 'solo', onThisDevice: true, unattributed: false },
    ]);

    const [entry] = await listUnlockMethods(UID);
    expect(entry.scope).toBe('unknown');
    expect(entry.hasHardwareRecord).toBe(false);
  });

  it('marks a platform hardware record as this-device', async () => {
    mocks.listBiometricCredentials.mockResolvedValue([
      { credentialId: 'fp', mapKey: 'fp', onThisDevice: true, unattributed: false },
    ]);
    mocks.getRegisteredHardwareKeys.mockResolvedValue([
      { id: 'fp', nickname: 'Pixel fingerprint', type: 'internal' },
    ]);

    const [entry] = await listUnlockMethods(UID);
    expect(entry.scope).toBe('this-device');
  });

  it('surfaces an orphaned hardware record so it can be cleared', async () => {
    // No PRF wrap: it cannot unlock anything, but hiding it would leave the
    // user unable to clean it up.
    mocks.getRegisteredHardwareKeys.mockResolvedValue([
      { id: 'orphan', nickname: 'Old key', type: 'usb' },
    ]);

    const list = await listUnlockMethods(UID);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: 'Old key', hasHardwareRecord: true, orphaned: true });
  });

  it('names an account-bound store and flags the dependency', async () => {
    mocks.listBiometricCredentials.mockResolvedValue([
      {
        credentialId: 'g', mapKey: 'g', onThisDevice: true, unattributed: false,
        aaguid: 'ea9b8d664d011d213ce4b6b48cb575d4',
      },
    ]);

    const [entry] = await listUnlockMethods(UID);
    expect(entry.provider).toBe('Google Password Manager');
    expect(entry.accountBound).toBe(true);
  });
});

describe('removeUnlockMethod', () => {
  it('routes through removeHardwareKey when a hardware record exists', async () => {
    // Calling removeBiometricKeyForCredential directly would leave an orphaned
    // hardwareKeys row pointing at a credential that can no longer unlock.
    mocks.removeHardwareKey.mockResolvedValue({ rotated: true, unreachable: [] });

    await removeUnlockMethod(UID, {
      credentialId: 'abc', mapKey: 'abc', name: 'k', scope: 'portable',
      provider: 'p', accountBound: false, onThisDevice: true,
      unattributed: false, hasHardwareRecord: true,
    });

    expect(mocks.removeHardwareKey).toHaveBeenCalledWith(UID, 'abc', undefined);
    expect(mocks.removeBiometricKeyForCredential).not.toHaveBeenCalled();
  });

  it('removes the PRF record directly when there is no hardware record', async () => {
    mocks.removeBiometricKeyForCredential.mockResolvedValue({ rotated: false, unreachable: [] });

    await removeUnlockMethod(UID, {
      credentialId: 'solo', mapKey: 'solo', name: 'k', scope: 'unknown',
      provider: 'p', accountBound: false, onThisDevice: true,
      unattributed: false, hasHardwareRecord: false,
    });

    expect(mocks.removeBiometricKeyForCredential).toHaveBeenCalledWith(UID, 'solo', undefined);
    expect(mocks.removeHardwareKey).not.toHaveBeenCalled();
  });

  it('passes the rotation payload through', async () => {
    mocks.removeHardwareKey.mockResolvedValue({ rotated: true, unreachable: [] });
    const rotation = {
      privateKeyHex: 'aa',
      opener: { kind: 'passphrase' as const, passphrase: 'pw' },
      passphrase: 'pw',
    };

    await removeUnlockMethod(UID, {
      credentialId: 'abc', mapKey: 'abc', name: 'k', scope: 'portable',
      provider: 'p', accountBound: false, onThisDevice: true,
      unattributed: false, hasHardwareRecord: true,
    }, rotation);

    expect(mocks.removeHardwareKey).toHaveBeenCalledWith(UID, 'abc', rotation);
  });
});

describe('multiple unlock methods', () => {
  it('lists many keys of mixed kinds without collapsing or capping them', async () => {
    // Two YubiKeys, a phone, and this laptop — nothing should merge or drop.
    mocks.listBiometricCredentials.mockResolvedValue([
      { credentialId: 'yubi-a', mapKey: 'yubi-a', onThisDevice: false, unattributed: false },
      { credentialId: 'yubi-b', mapKey: 'yubi-b', onThisDevice: false, unattributed: false },
      { credentialId: 'phone',  mapKey: 'phone',  onThisDevice: false, unattributed: false },
      { credentialId: 'laptop', mapKey: 'laptop', onThisDevice: true,  unattributed: false },
    ]);
    mocks.getRegisteredHardwareKeys.mockResolvedValue([
      { id: 'yubi-a', nickname: 'YubiKey 5C',      type: 'usb' },
      { id: 'yubi-b', nickname: 'YubiKey backup',  type: 'usb' },
      { id: 'phone',  nickname: 'My phone',        type: 'nfc' },
      { id: 'laptop', nickname: 'This laptop',     type: 'internal' },
    ]);

    const list = await listUnlockMethods(UID);
    expect(list).toHaveLength(4);
    expect(list.map((m) => m.name)).toEqual([
      'YubiKey 5C', 'YubiKey backup', 'My phone', 'This laptop',
    ]);
    // Roaming keys stay portable; only the platform one is device-bound.
    expect(list.filter((m) => m.scope === 'portable')).toHaveLength(3);
    expect(list.filter((m) => m.scope === 'this-device')).toHaveLength(1);
  });

  it('removes one key without disturbing the others', async () => {
    mocks.removeHardwareKey.mockResolvedValue({ rotated: false, unreachable: ['yubi-b'] });

    const result = await removeUnlockMethod(UID, {
      credentialId: 'yubi-a', mapKey: 'yubi-a', name: 'YubiKey 5C', scope: 'portable',
      provider: 'YubiKey 5 Series', accountBound: false, onThisDevice: false,
      unattributed: false, hasHardwareRecord: true,
    });

    expect(mocks.removeHardwareKey).toHaveBeenCalledWith(UID, 'yubi-a', undefined);
    // Other keys that could not be re-wrapped are reported, not silently dropped.
    expect(result.unreachable).toEqual(['yubi-b']);
  });
});

describe('orphaned hardware keys', () => {
  it('flags a registered key that has no PRF wrap', async () => {
    // The real case: hardwareKeys has the key, biometricKeys does not, so
    // findLocalHardwareCredential skips it and the unlock screen never offers
    // it — the key looks registered but can never be used.
    mocks.listBiometricCredentials.mockResolvedValue([
      { credentialId: 'gpm', mapKey: 'gpm', onThisDevice: true, unattributed: false },
    ]);
    mocks.getRegisteredHardwareKeys.mockResolvedValue([
      { id: 'yubi-1', nickname: 'YubiKey', type: 'usb' },
      { id: 'yubi-2', nickname: 'YubiKey 2', type: 'usb' },
    ]);

    const list = await listUnlockMethods(UID);
    const orphans = list.filter((m) => m.orphaned);
    expect(orphans.map((m) => m.name)).toEqual(['YubiKey', 'YubiKey 2']);
    // The one WITH a wrap is not flagged.
    expect(list.find((m) => m.credentialId === 'gpm')?.orphaned).toBe(false);
  });

  it('does not flag a key that has both records', async () => {
    mocks.listBiometricCredentials.mockResolvedValue([
      { credentialId: 'ok', mapKey: 'ok', onThisDevice: true, unattributed: false },
    ]);
    mocks.getRegisteredHardwareKeys.mockResolvedValue([
      { id: 'ok', nickname: 'Working key', type: 'usb' },
    ]);

    const [entry] = await listUnlockMethods(UID);
    expect(entry.orphaned).toBe(false);
  });
});

describe('repairUnlockMethod', () => {
  const orphan = {
    credentialId: 'yubi-1', mapKey: 'yubi-1', name: 'YubiKey', scope: 'portable' as const,
    provider: 'p', accountBound: false, onThisDevice: false,
    unattributed: true, hasHardwareRecord: true, orphaned: true,
  };

  it('re-links an orphan by writing the missing wrap from a fresh PRF assertion', async () => {
    mocks.getAssertionWithOptionalPrf.mockResolvedValue({ prfOutput: new ArrayBuffer(32) });

    await repairUnlockMethod(UID, orphan, 'private-key-hex');

    expect(mocks.getAssertionWithOptionalPrf).toHaveBeenCalledWith('yubi-1');
    expect(mocks.storeBiometricEncryptedKey).toHaveBeenCalledWith(
      'private-key-hex', 'yubi-1', UID, expect.any(ArrayBuffer)
    );
  });

  it('refuses to repair when the key cannot produce PRF output', async () => {
    // A wrap from anything weaker would be decryptable without the key.
    mocks.getAssertionWithOptionalPrf.mockResolvedValue({ prfOutput: undefined });

    await expect(repairUnlockMethod(UID, orphan, 'private-key-hex'))
      .rejects.toThrow(/cannot produce the secret/i);
    expect(mocks.storeBiometricEncryptedKey).not.toHaveBeenCalled();
  });
});
