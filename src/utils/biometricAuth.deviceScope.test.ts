import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getUserProfile: vi.fn(),
  updateUserProfile: vi.fn(),
  clearUserProfileCache: vi.fn(),
  getCredsGet: vi.fn(),
  importKey: vi.fn(),
  decrypt: vi.fn(),
}));

vi.mock('../database', () => ({
  getUserProfile: mocks.getUserProfile,
  getOwnProfileWithKeys: mocks.getUserProfile,
  updateUserProfile: mocks.updateUserProfile,
  clearUserProfileCache: mocks.clearUserProfileCache,
}));

// Pin the device identity so attribution logic is deterministic.
vi.mock('./deviceId', () => ({
  getDeviceId: () => 'device-A',
}));

import {
  retrieveBiometricEncryptedKey,
  syncLocalCredentialsFromDatabase,
  isCredentialConfirmedForDevice,
} from './biometricAuth';

const LOCAL_KEY = 'prf_credentials_u1';

function strToBuffer(s: string): ArrayBuffer {
  return new TextEncoder().encode(s).buffer;
}

function hexToBytes(hex: string): Uint8Array {
  return new Uint8Array(hex.match(/.{1,2}/g)!.map(b => parseInt(b, 16)));
}

function record(credentialId: string, deviceIds?: string[]) {
  return {
    encryptedKey: 'abcd',
    iv: '00112233445566778899aabb',
    version: 'prf-v3',
    credentialId,
    ...(deviceIds ? { deviceIds } : {}),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();

  Object.defineProperty(global.navigator, 'credentials', {
    value: { get: mocks.getCredsGet },
    configurable: true,
  });

  vi.spyOn(global.crypto.subtle, 'importKey').mockImplementation(mocks.importKey);
  vi.spyOn(global.crypto.subtle, 'decrypt').mockImplementation(mocks.decrypt);
  vi.spyOn(global.crypto, 'getRandomValues').mockImplementation((arr: Uint8Array) => arr);

  mocks.importKey.mockResolvedValue({});
  mocks.decrypt.mockResolvedValue(strToBuffer('private-key-hex'));
  mocks.updateUserProfile.mockResolvedValue(undefined);
});

describe('syncLocalCredentialsFromDatabase (device-scoped)', () => {
  it('imports only credentials stamped for this device, prunes foreign/stale entries, keeps legacy ones', async () => {
    mocks.getUserProfile.mockResolvedValue({
      biometricKeys: {
        aabb: record('aabb', ['device-A']),          // mine — import
        ccdd: record('ccdd', ['device-B']),          // other device — prune
        eeff: record('eeff'),                        // legacy (no deviceIds) — keep if cached
      },
    });
    // Local cache as the old account-wide sync left it: a foreign id, a
    // legacy id, and an id whose record no longer exists.
    localStorage.setItem(LOCAL_KEY, JSON.stringify(['ccdd', 'eeff', '99a1']));

    const merged = await syncLocalCredentialsFromDatabase('u1');

    expect(merged).toEqual(['eeff', 'aabb']);
    expect(JSON.parse(localStorage.getItem(LOCAL_KEY)!)).toEqual(['eeff', 'aabb']);
  });

  it('does NOT import other devices’ credentials into an empty cache', async () => {
    mocks.getUserProfile.mockResolvedValue({
      biometricKeys: {
        ccdd: record('ccdd', ['device-B']),
        eeff: record('eeff'), // legacy — provenance unknown, must not be imported
      },
    });

    const merged = await syncLocalCredentialsFromDatabase('u1');

    expect(merged).toEqual([]);
  });
});

describe('isCredentialConfirmedForDevice', () => {
  it('is true only when the record is stamped for this device', async () => {
    mocks.getUserProfile.mockResolvedValue({
      biometricKeys: {
        aabb: record('aabb', ['device-A']),
        ccdd: record('ccdd', ['device-B']),
        eeff: record('eeff'),
      },
    });

    await expect(isCredentialConfirmedForDevice('u1', 'aabb')).resolves.toBe(true);
    await expect(isCredentialConfirmedForDevice('u1', 'ccdd')).resolves.toBe(false);
    await expect(isCredentialConfirmedForDevice('u1', 'eeff')).resolves.toBe(false);
  });
});

describe('retrieveBiometricEncryptedKey single-prompt behavior', () => {
  it('issues ONE assertion containing every candidate instead of one prompt per candidate', async () => {
    mocks.getUserProfile.mockResolvedValue({
      biometricKeys: {
        aabb: record('aabb'),
        ccdd: record('ccdd'),
      },
    });
    localStorage.setItem(LOCAL_KEY, JSON.stringify(['aabb', 'ccdd']));

    // The authenticator answers with the SECOND candidate — under the old
    // per-candidate cascade this required two prompts.
    const fakeAssertion = {
      rawId: hexToBytes('ccdd').buffer,
      response: { signature: new Uint8Array([1, 2, 3]).buffer },
      getClientExtensionResults: () => ({
        prf: { results: { first: new Uint8Array([9, 9, 9, 9]).buffer } },
      }),
    } as unknown as PublicKeyCredential;
    mocks.getCredsGet.mockResolvedValue(fakeAssertion);

    const result = await retrieveBiometricEncryptedKey('u1');

    expect(result).toBe('private-key-hex');
    expect(mocks.getCredsGet).toHaveBeenCalledTimes(1);
    const publicKey = mocks.getCredsGet.mock.calls[0][0].publicKey;
    expect(publicKey.allowCredentials).toHaveLength(2);
  });

  it('stops after a user cancel instead of cascading further prompts', async () => {
    mocks.getUserProfile.mockResolvedValue({
      biometricKeys: {
        aabb: record('aabb'),
        ccdd: record('ccdd'),
      },
    });
    localStorage.setItem(LOCAL_KEY, JSON.stringify(['aabb', 'ccdd']));

    const cancel = new Error('The operation either timed out or was not allowed.');
    cancel.name = 'NotAllowedError';
    mocks.getCredsGet.mockRejectedValue(cancel);

    await expect(retrieveBiometricEncryptedKey('u1')).rejects.toMatchObject({
      name: 'NotAllowedError',
    });
    expect(mocks.getCredsGet).toHaveBeenCalledTimes(1);
  });
});
