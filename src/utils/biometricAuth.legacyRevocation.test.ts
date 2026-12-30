import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Covers the retirement of the legacy `biometricKey` (prf-v2) dual-write and
 * the revocation bug it caused.
 *
 * The legacy field was a rollout shim mirroring one credential's wrapped
 * private key. Because removeBiometricKeyForCredential only cleared it when the
 * LAST credential was removed, revoking one of several credentials left a
 * working wrapped copy behind — and lookupStoredRecord still accepts prf-v2
 * records, so the revoked authenticator could still unlock the vault.
 */

const mocks = vi.hoisted(() => ({
  getUserProfile: vi.fn(),
  updateUserProfile: vi.fn(),
  clearUserProfileCache: vi.fn(),
  importKey: vi.fn(),
  encrypt: vi.fn(),
}));

vi.mock('../database', () => ({
  getUserProfile: mocks.getUserProfile,
  getOwnProfileWithKeys: mocks.getUserProfile,
  updateUserProfile: mocks.updateUserProfile,
  clearUserProfileCache: mocks.clearUserProfileCache,
}));

vi.mock('./deviceId', () => ({
  getDeviceId: () => 'device-A',
}));

import {
  storeBiometricEncryptedKey,
  removeBiometricKeyForCredential,
  removeBiometricSetup,
} from './biometricAuth';
import { PASSPHRASE_WRAP_KEY, credentialWrapKey } from '../crypto/dekEnvelope';

function record(credentialId: string) {
  return {
    encryptedKey: 'abcd',
    iv: '00112233445566778899aabb',
    version: 'prf-v3',
    credentialId,
  };
}

function legacyRecord(credentialId: string) {
  return {
    encryptedKey: 'dead',
    iv: '00112233445566778899aabb',
    version: 'prf-v2' as const,
    credentialId,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();

  mocks.updateUserProfile.mockResolvedValue(undefined);

  vi.spyOn(global.crypto.subtle, 'importKey').mockImplementation(mocks.importKey);
  vi.spyOn(global.crypto.subtle, 'encrypt').mockImplementation(mocks.encrypt);
  mocks.importKey.mockResolvedValue({} as CryptoKey);
  mocks.encrypt.mockResolvedValue(new Uint8Array([1, 2, 3, 4]).buffer);
});

describe('legacy prf-v2 dual-write is retired', () => {
  it('does not write the legacy biometricKey field on new registrations', async () => {
    mocks.getUserProfile.mockResolvedValue({ biometricKeys: {} });

    await storeBiometricEncryptedKey(
      'ab'.repeat(2400),
      'credA',
      'u1',
      new Uint8Array(32).buffer
    );

    expect(mocks.updateUserProfile).toHaveBeenCalledTimes(1);
    const payload = mocks.updateUserProfile.mock.calls[0][1];

    expect(payload).not.toHaveProperty('biometricKey');
    expect(payload.biometricKeys).toBeDefined();
  });

  it('preserves existing entries when adding a credential', async () => {
    mocks.getUserProfile.mockResolvedValue({
      biometricKeys: { credA: record('credA') },
    });

    await storeBiometricEncryptedKey(
      'ab'.repeat(2400),
      'credB',
      'u1',
      new Uint8Array(32).buffer
    );

    const payload = mocks.updateUserProfile.mock.calls[0][1];
    expect(Object.keys(payload.biometricKeys).sort()).toEqual(['credA', 'credB']);
  });
});

describe('revocation clears every wrapping reachable by the credential', () => {
  it('clears the legacy field when it mirrors the revoked credential, even with others remaining', async () => {
    mocks.getUserProfile.mockResolvedValue({
      biometricKeys: { credA: record('credA'), credB: record('credB') },
      biometricKey: legacyRecord('credA'),
    });

    await removeBiometricKeyForCredential('u1', 'credA');

    const payload = mocks.updateUserProfile.mock.calls[0][1];
    // credB survives...
    expect(Object.keys(payload.biometricKeys)).toEqual(['credB']);
    // ...but the legacy copy of credA's wrapped key must be gone.
    expect(payload.biometricKey).toBeNull();
  });

  it('leaves the legacy field alone when it mirrors a DIFFERENT surviving credential', async () => {
    mocks.getUserProfile.mockResolvedValue({
      biometricKeys: { credA: record('credA'), credB: record('credB') },
      biometricKey: legacyRecord('credB'),
    });

    await removeBiometricKeyForCredential('u1', 'credA');

    const payload = mocks.updateUserProfile.mock.calls[0][1];
    expect(Object.keys(payload.biometricKeys)).toEqual(['credB']);
    // credB is still a valid credential, so its legacy record must survive —
    // clearing it would lock out a user who has not re-registered.
    expect(payload).not.toHaveProperty('biometricKey');
  });

  it('removeBiometricSetup discards every PRF wrap but keeps the passphrase wrap', async () => {
    // Previously this cleared only the v1 fields, leaving the entire v4 envelope
    // intact — so every removed credential's wrap stayed live and usable.
    mocks.getUserProfile.mockResolvedValue({
      biometricKeys: { credA: record('credA'), credB: record('credB') },
      biometricKey: legacyRecord('credA'),
      wrappedDeks: {
        [credentialWrapKey('credA')]: { kind: 'prf', ciphertext: 'a', iv: 'i', version: 'dek-v4' },
        [credentialWrapKey('credB')]: { kind: 'prf', ciphertext: 'b', iv: 'i', version: 'dek-v4' },
        [PASSPHRASE_WRAP_KEY]: { kind: 'passphrase', ciphertext: 'p', salt: 's', nonce: 'n', version: 'dek-v4' },
      },
    });

    const result = await removeBiometricSetup('u1');

    const payload = mocks.updateUserProfile.mock.calls[0][1];
    expect(payload.biometricKeys).toEqual({});
    expect(payload.biometricKey).toBeNull();
    // Every PRF wrap is gone...
    expect(payload.wrappedDeks[credentialWrapKey('credA')]).toBeUndefined();
    expect(payload.wrappedDeks[credentialWrapKey('credB')]).toBeUndefined();
    // ...but the passphrase wrap survives, or a passphrase-only user would be
    // locked out of their own vault by removing biometric unlock.
    expect(payload.wrappedDeks[PASSPHRASE_WRAP_KEY]).toBeDefined();
    // No passphrase supplied, so no rotation.
    expect(result.rotated).toBe(false);
  });

  it('clears the legacy field when the last credential is removed', async () => {
    mocks.getUserProfile.mockResolvedValue({
      biometricKeys: { credA: record('credA') },
      biometricKey: legacyRecord('credA'),
    });

    await removeBiometricKeyForCredential('u1', 'credA');

    const payload = mocks.updateUserProfile.mock.calls[0][1];
    expect(payload.biometricKeys).toEqual({});
    expect(payload.biometricKey).toBeNull();
  });

  it('deletes the credential dek-v4 wrap, not just the v1 record', async () => {
    // Rotation is the strong guarantee, but it is not always possible. Removal
    // must at minimum delist the wrap — leaving it would let the removed
    // credential keep unlocking the vault through the live document.
    mocks.getUserProfile.mockResolvedValue({
      biometricKeys: { credA: record('credA'), credB: record('credB') },
      wrappedDeks: {
        [credentialWrapKey('credA')]: { kind: 'prf', ciphertext: 'a', iv: 'i', version: 'dek-v4' },
        [credentialWrapKey('credB')]: { kind: 'prf', ciphertext: 'b', iv: 'i', version: 'dek-v4' },
        [PASSPHRASE_WRAP_KEY]: { kind: 'passphrase', ciphertext: 'p', salt: 's', nonce: 'n', version: 'dek-v4' },
      },
    });

    await removeBiometricKeyForCredential('u1', 'credA');

    const payload = mocks.updateUserProfile.mock.calls[0][1];
    expect(payload.wrappedDeks[credentialWrapKey('credA')]).toBeUndefined();
    // Other credentials and the passphrase wrap survive.
    expect(payload.wrappedDeks[credentialWrapKey('credB')]).toBeDefined();
    expect(payload.wrappedDeks[PASSPHRASE_WRAP_KEY]).toBeDefined();
  });

  it('does not write wrappedDeks when the credential had no wrap', async () => {
    mocks.getUserProfile.mockResolvedValue({
      biometricKeys: { credA: record('credA') },
    });

    await removeBiometricKeyForCredential('u1', 'credA');

    const payload = mocks.updateUserProfile.mock.calls[0][1];
    expect(payload).not.toHaveProperty('wrappedDeks');
  });

  it('matches the legacy credential across encoding differences', async () => {
    // The map key is sanitized by credentialKey() (+,/,= stripped) while the
    // legacy record stores the raw id. Comparison must normalize both sides or
    // a base64 credential's legacy copy survives its own revocation.
    mocks.getUserProfile.mockResolvedValue({
      biometricKeys: { 'ab-cd_ef': record('ab+cd/ef=') },
      biometricKey: legacyRecord('ab+cd/ef='),
    });

    await removeBiometricKeyForCredential('u1', 'ab+cd/ef=');

    const payload = mocks.updateUserProfile.mock.calls[0][1];
    expect(payload.biometricKey).toBeNull();
  });
});
