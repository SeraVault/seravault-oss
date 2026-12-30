import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  decryptString: vi.fn(),
}));

// decryptPrivateKey runs Argon2id in a Worker when one exists. jsdom provides a
// Worker constructor that cannot load the real module, so force the synchronous
// fallback by removing it, and stub the crypto module it delegates to.
vi.mock('../crypto/quantumSafeCrypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../crypto/quantumSafeCrypto')>();
  return { ...actual, decryptString: mocks.decryptString };
});

vi.mock('../database', () => ({
  createUserProfile: vi.fn(),
  getUserProfile: vi.fn(),
  getOwnProfileWithKeys: vi.fn(),
  updateUserProfile: vi.fn(),
  clearUserProfileCache: vi.fn(),
}));

import { decryptPrivateKey } from './keyManagement';

const ENCRYPTED = { ciphertext: 'aa', salt: 'bb', nonce: 'cc' };
const VALID_KEY = 'ab'.repeat(2400); // 4800 hex chars == 2400 bytes, ML-KEM-768

describe('decryptPrivateKey plaintext validation', () => {
  beforeEach(() => {
    vi.stubGlobal('Worker', undefined);
    mocks.decryptString.mockReset();
  });

  it('accepts a well-formed 2400-byte ML-KEM-768 private key', async () => {
    mocks.decryptString.mockReturnValue(VALID_KEY);
    await expect(decryptPrivateKey(ENCRYPTED, 'pw')).resolves.toBe(VALID_KEY);
  });

  it('rejects non-hex plaintext', async () => {
    mocks.decryptString.mockReturnValue('not-hex-at-all!!');
    await expect(decryptPrivateKey(ENCRYPTED, 'pw')).rejects.toThrow('Incorrect passphrase');
  });

  // These are the lengths the old permissive 64..8192 branch let through. They
  // are unusable as ML-KEM-768 keys — decryptData rejects any secret key that
  // is not exactly 2400 bytes — so admitting them only moved the failure to
  // the first encrypt/decrypt, well after the unlock dialog had closed.
  it.each([
    ['too short (64 chars)', 'ab'.repeat(32)],
    ['too short (2400 chars)', 'ab'.repeat(1200)],
    ['too long (8192 chars)', 'ab'.repeat(4096)],
    ['off by one byte', 'ab'.repeat(2399)],
  ])('rejects a wrong-length key: %s', async (_label, plaintext) => {
    mocks.decryptString.mockReturnValue(plaintext);
    await expect(decryptPrivateKey(ENCRYPTED, 'pw')).rejects.toThrow('Incorrect passphrase');
  });

  it('rejects odd-length hex', async () => {
    mocks.decryptString.mockReturnValue('a'.repeat(4801));
    await expect(decryptPrivateKey(ENCRYPTED, 'pw')).rejects.toThrow('Incorrect passphrase');
  });

  it('propagates an AEAD failure as an incorrect-passphrase error', async () => {
    // Real behavior for a wrong passphrase: ChaCha20-Poly1305 tag check throws
    // before any shape validation runs.
    mocks.decryptString.mockImplementation(() => { throw new Error('invalid tag'); });
    await expect(decryptPrivateKey(ENCRYPTED, 'pw')).rejects.toThrow();
  });
});
