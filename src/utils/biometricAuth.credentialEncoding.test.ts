import { beforeEach, describe, expect, it, vi } from 'vitest';

// biometricAuth lazily imports ../database inside getDatabaseFns(). Stub it so
// importing the module under test never reaches real database.
vi.mock('../database', () => ({
  getUserProfile: vi.fn(),
  getOwnProfileWithKeys: vi.fn(),
  updateUserProfile: vi.fn(),
  clearUserProfileCache: vi.fn(),
}));

vi.mock('./deviceId', () => ({
  getDeviceId: () => 'device-A',
}));

import { hasLocalPrfCredential } from './biometricAuth';

const LOCAL_KEY = 'prf_credentials_u1';

/**
 * The three encodings the same credential can be cached in, depending on which
 * code path last wrote it:
 *   • hex          — registerBiometric(), and resolveAssertion()'s primary form
 *   • base64       — registerHardwareKey() via arrayBufferToBase64()
 *   • base64url    — resolveAssertion()'s discoveredBase64Url form
 * Bytes chosen so the base64 form contains both '+' and '/', which
 * credentialKey() strips and base64url replaces — the case that broke exact
 * string matching.
 */
const RAW_BYTES = [0xfb, 0xff, 0xbf, 0x00, 0x10, 0x83];
const HEX = 'fbffbf001083';
const BASE64 = '+/+/ABCD';
const BASE64URL = '-_-_ABCD';

describe('hasLocalPrfCredential encoding-insensitivity', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('sanity: the three constants describe the same credential bytes', () => {
    expect(Array.from(hexToBytes(HEX))).toEqual(RAW_BYTES);
    expect(Array.from(base64ToBytes(BASE64))).toEqual(RAW_BYTES);
    expect(BASE64URL).toBe(BASE64.replace(/\+/g, '-').replace(/\//g, '_'));
  });

  for (const [cachedName, cached] of Object.entries({ HEX, BASE64, BASE64URL })) {
    for (const [queriedName, queried] of Object.entries({ HEX, BASE64, BASE64URL })) {
      it(`matches a ${cachedName}-cached credential queried as ${queriedName}`, () => {
        localStorage.setItem(LOCAL_KEY, JSON.stringify([cached]));
        expect(hasLocalPrfCredential('u1', queried)).toBe(true);
      });
    }
  }

  it('does not match a genuinely different credential', () => {
    localStorage.setItem(LOCAL_KEY, JSON.stringify([HEX]));
    expect(hasLocalPrfCredential('u1', 'aabbccddeeff')).toBe(false);
  });

  it('returns false when nothing is cached', () => {
    expect(hasLocalPrfCredential('u1', HEX)).toBe(false);
  });

  it('ignores undecodable cache entries instead of throwing', () => {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(['not*valid*encoding', HEX]));
    expect(hasLocalPrfCredential('u1', BASE64)).toBe(true);
    expect(hasLocalPrfCredential('u1', 'aabbccddeeff')).toBe(false);
  });
});

function hexToBytes(hex: string): Uint8Array {
  return new Uint8Array(hex.match(/.{1,2}/g)!.map(b => parseInt(b, 16)));
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
