import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Migration behaviour for the dek-v4 envelope.
 *
 * The invariants under test are the ones whose violation loses a vault:
 *  - v1 fields are NEVER written or removed by migration
 *  - a failed write never leaves a partial envelope
 *  - re-sealing never orphans other credentials' wraps
 *  - migration failure never propagates into the unlock path
 */

const mocks = vi.hoisted(() => ({
  getUserProfile: vi.fn(),
  updateUserProfile: vi.fn(),
  clearUserProfileCache: vi.fn(),
}));

vi.mock('../database', () => ({
  getUserProfile: mocks.getUserProfile,
  getOwnProfileWithKeys: mocks.getUserProfile,
  updateUserProfile: mocks.updateUserProfile,
  clearUserProfileCache: mocks.clearUserProfileCache,
}));

import {
  backfillWrapForKek,
  hasV4Envelope,
  hasWrapFor,
  migrateToDekEnvelope,
  rotateDekAfterRevocation,
  rotateDekToPassphraseOnly,
  tryUnlockViaDekEnvelope,
} from './dekMigration';
import {
  credentialWrapKey,
  encryptPrivateKeyWithDek,
  generateDek,
  wrapDekWithPrf,
} from '../crypto/dekEnvelope';
import type { UserProfile } from '../backend/BackendInterface';

const PRIVATE_KEY_HEX = 'ab'.repeat(2400);
const OTHER_KEY_HEX = 'cd'.repeat(2400);

function prf(seed: number): ArrayBuffer {
  return new Uint8Array(32).fill(seed).buffer;
}

/** A profile already sealed under `dek`, with a wrap for `credentialId`. */
async function sealedProfile(dek: Uint8Array, credentialId: string, seed: number) {
  const sealed = await encryptPrivateKeyWithDek(PRIVATE_KEY_HEX, dek);
  const wrap = await wrapDekWithPrf(dek, prf(seed), credentialId);
  // Widen to the profile's map type: tests add passphrase wraps to this map too,
  // and inferring from a single PRF wrap would pin it to PrfWrappedDek.
  const wrappedDeks: NonNullable<UserProfile['wrappedDeks']> = {
    [credentialWrapKey(credentialId)]: wrap,
  };
  return {
    encryptedPrivateKeyV4: sealed,
    wrappedDeks,
    // v1 material still present — migration must leave it alone.
    encryptedPrivateKey: { ciphertext: 'v1ct', salt: 'v1salt', nonce: 'v1nonce' },
    biometricKeys: { credA: { encryptedKey: 'v1', iv: 'v1', version: 'prf-v3' } },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.updateUserProfile.mockResolvedValue(undefined);
});

describe('first migration', () => {
  it('seals the key and writes a wrap for the unlocking KEK', async () => {
    mocks.getUserProfile.mockResolvedValue({
      encryptedPrivateKey: { ciphertext: 'v1', salt: 's', nonce: 'n' },
    });

    const wrote = await migrateToDekEnvelope('u1', PRIVATE_KEY_HEX, {
      kind: 'prf', prfOutput: prf(1), credentialId: 'credA',
    });

    expect(wrote).toBe(true);
    const payload = mocks.updateUserProfile.mock.calls[0][1];
    expect(payload.encryptedPrivateKeyV4.version).toBe('dek-v4');
    expect(payload.wrappedDeks[credentialWrapKey('credA')]).toBeDefined();
  });

  it('never writes or removes v1 fields', async () => {
    mocks.getUserProfile.mockResolvedValue({
      encryptedPrivateKey: { ciphertext: 'v1', salt: 's', nonce: 'n' },
      biometricKeys: { credA: { encryptedKey: 'x', iv: 'y', version: 'prf-v3' } },
      biometricKey: { encryptedKey: 'z', iv: 'w', version: 'prf-v2', credentialId: 'credA' },
    });

    await migrateToDekEnvelope('u1', PRIVATE_KEY_HEX, {
      kind: 'prf', prfOutput: prf(1), credentialId: 'credA',
    });

    const payload = mocks.updateUserProfile.mock.calls[0][1];
    expect(payload).not.toHaveProperty('encryptedPrivateKey');
    expect(payload).not.toHaveProperty('biometricKeys');
    expect(payload).not.toHaveProperty('biometricKey');
  });

  it('produces an envelope the same KEK can immediately unlock', async () => {
    mocks.getUserProfile.mockResolvedValue({});
    await migrateToDekEnvelope('u1', PRIVATE_KEY_HEX, {
      kind: 'prf', prfOutput: prf(4), credentialId: 'credA',
    });

    const payload = mocks.updateUserProfile.mock.calls[0][1];
    const recovered = await tryUnlockViaDekEnvelope(payload, {
      kind: 'prf', prfOutput: prf(4), credentialId: 'credA',
    });
    expect(recovered).toBe(PRIVATE_KEY_HEX);
  });
});

describe('idempotence', () => {
  it('does nothing when the KEK already has a wrap', async () => {
    const dek = generateDek();
    mocks.getUserProfile.mockResolvedValue(await sealedProfile(dek, 'credA', 1));

    const wrote = await migrateToDekEnvelope('u1', PRIVATE_KEY_HEX, {
      kind: 'prf', prfOutput: prf(1), credentialId: 'credA',
    });

    expect(wrote).toBe(false);
    expect(mocks.updateUserProfile).not.toHaveBeenCalled();
  });
});

describe('re-sealing never orphans other credentials', () => {
  it('reuses the existing DEK when adding a second credential', async () => {
    const dek = generateDek();
    const profile = await sealedProfile(dek, 'credA', 1);
    // credB unlocks via credA's DEK being reachable — simulate by giving credB
    // its own wrap of the SAME dek, which is what a real second registration does.
    profile.wrappedDeks[credentialWrapKey('credB')] = await wrapDekWithPrf(dek, prf(2), 'credB');
    mocks.getUserProfile.mockResolvedValue(profile);

    // A third credential unlocking with credB's PRF must not re-seal.
    const wrote = await migrateToDekEnvelope('u1', PRIVATE_KEY_HEX, {
      kind: 'prf', prfOutput: prf(2), credentialId: 'credB',
    });
    expect(wrote).toBe(false);

    // And credA's wrap still opens the original envelope.
    const viaA = await tryUnlockViaDekEnvelope(profile, {
      kind: 'prf', prfOutput: prf(1), credentialId: 'credA',
    });
    expect(viaA).toBe(PRIVATE_KEY_HEX);
  });

  it('refuses to touch the envelope when the sealed key is not the unlocked key', async () => {
    const dek = generateDek();
    mocks.getUserProfile.mockResolvedValue(await sealedProfile(dek, 'credA', 1));

    // Unlocked a DIFFERENT key than what is sealed — a corrupt/mismatched state.
    const wrote = await migrateToDekEnvelope('u1', OTHER_KEY_HEX, {
      kind: 'prf', prfOutput: prf(1), credentialId: 'credA',
    });

    expect(wrote).toBe(false);
    expect(mocks.updateUserProfile).not.toHaveBeenCalled();
  });
});

describe('mixed v1/v4 state', () => {
  it('leaves the envelope alone when the KEK cannot reach the DEK', async () => {
    // Sealed via PRF; a passphrase unlock arrives with no passphrase wrap.
    const dek = generateDek();
    mocks.getUserProfile.mockResolvedValue(await sealedProfile(dek, 'credA', 1));

    const wrote = await migrateToDekEnvelope('u1', PRIVATE_KEY_HEX, {
      kind: 'passphrase', passphrase: 'pw',
    });

    // Must NOT re-seal — that would orphan credA.
    expect(wrote).toBe(false);
    expect(mocks.updateUserProfile).not.toHaveBeenCalled();
  });

  it('tryUnlockViaDekEnvelope returns null (not an error) for an unwrapped KEK', async () => {
    const dek = generateDek();
    const profile = await sealedProfile(dek, 'credA', 1);
    expect(await tryUnlockViaDekEnvelope(profile, { kind: 'passphrase', passphrase: 'pw' })).toBeNull();
  });

  it('returns null for a wrong PRF output rather than throwing', async () => {
    const dek = generateDek();
    const profile = await sealedProfile(dek, 'credA', 1);
    expect(
      await tryUnlockViaDekEnvelope(profile, { kind: 'prf', prfOutput: prf(99), credentialId: 'credA' })
    ).toBeNull();
  });
});

describe('backfillWrapForKek', () => {
  it('adds a wrap for a KEK using one that can already reach the DEK', async () => {
    const dek = generateDek();
    mocks.getUserProfile.mockResolvedValue(await sealedProfile(dek, 'credA', 1));

    const wrote = await backfillWrapForKek(
      'u1',
      { kind: 'prf', prfOutput: prf(1), credentialId: 'credA' },
      { kind: 'prf', prfOutput: prf(5), credentialId: 'credB' }
    );

    expect(wrote).toBe(true);
    const payload = mocks.updateUserProfile.mock.calls[0][1];
    expect(payload.wrappedDeks[credentialWrapKey('credB')]).toBeDefined();
    // The opener's wrap survives.
    expect(payload.wrappedDeks[credentialWrapKey('credA')]).toBeDefined();
    expect(payload).not.toHaveProperty('encryptedPrivateKeyV4');
  });

  it('skips when the target already has a wrap', async () => {
    const dek = generateDek();
    mocks.getUserProfile.mockResolvedValue(await sealedProfile(dek, 'credA', 1));

    const wrote = await backfillWrapForKek(
      'u1',
      { kind: 'prf', prfOutput: prf(1), credentialId: 'credA' },
      { kind: 'prf', prfOutput: prf(1), credentialId: 'credA' }
    );
    expect(wrote).toBe(false);
  });

  it('replaces an existing wrap when told to (passphrase change)', async () => {
    // The passphrase change case: same map key, different KEK. Without
    // replaceExisting the new passphrase would silently never get a wrap.
    const dek = generateDek();
    const profile = await sealedProfile(dek, 'credA', 1);
    const { wrapDekWithPassphrase } = await import('../crypto/dekEnvelope');
    profile.wrappedDeks['passphrase'] = wrapDekWithPassphrase(dek, 'old-pw');
    mocks.getUserProfile.mockResolvedValue(profile);

    const wrote = await backfillWrapForKek(
      'u1',
      { kind: 'passphrase', passphrase: 'old-pw' },
      { kind: 'passphrase', passphrase: 'new-pw' },
      { replaceExisting: true }
    );

    expect(wrote).toBe(true);
    const payload = mocks.updateUserProfile.mock.calls[0][1];
    const recovered = await tryUnlockViaDekEnvelope(
      { ...profile, wrappedDeks: payload.wrappedDeks },
      { kind: 'passphrase', passphrase: 'new-pw' }
    );
    expect(recovered).toBe(PRIVATE_KEY_HEX);
  }, 60_000);
});

describe('rotateDekAfterRevocation', () => {
  it('rotates when the only survivor is the opener, making the revoked wrap inert', async () => {
    const dek = generateDek();
    const profile = await sealedProfile(dek, 'credA', 1);
    const revokedWrap = await wrapDekWithPrf(dek, prf(9), 'credRevoked');
    profile.wrappedDeks[credentialWrapKey('credRevoked')] = revokedWrap;
    mocks.getUserProfile.mockResolvedValue(profile);

    const result = await rotateDekAfterRevocation(
      'u1',
      PRIVATE_KEY_HEX,
      { kind: 'prf', prfOutput: prf(1), credentialId: 'credA' },
      'credRevoked'
    );

    expect(result).toEqual({ rotated: true, removed: true, unreachable: [] });

    const payload = mocks.updateUserProfile.mock.calls[0][1];
    // Revoked wrap is gone, survivor is present.
    expect(payload.wrappedDeks[credentialWrapKey('credRevoked')]).toBeUndefined();
    expect(payload.wrappedDeks[credentialWrapKey('credA')]).toBeDefined();

    // The survivor opens the NEW envelope...
    const rotatedProfile = {
      encryptedPrivateKeyV4: payload.encryptedPrivateKeyV4,
      wrappedDeks: payload.wrappedDeks,
    };
    expect(
      await tryUnlockViaDekEnvelope(rotatedProfile, { kind: 'prf', prfOutput: prf(1), credentialId: 'credA' })
    ).toBe(PRIVATE_KEY_HEX);

    // ...and the revoked credential's RETAINED wrap now opens nothing. This is
    // the property the whole envelope exists for.
    const stillHeld = {
      encryptedPrivateKeyV4: payload.encryptedPrivateKeyV4,
      wrappedDeks: { [credentialWrapKey('credRevoked')]: revokedWrap },
    };
    expect(
      await tryUnlockViaDekEnvelope(stillHeld, { kind: 'prf', prfOutput: prf(9), credentialId: 'credRevoked' })
    ).toBeNull();
  });

  it('refuses to rotate when another credential could not be re-wrapped', async () => {
    // credB survives but its authenticator is not present, so re-sealing would
    // lock it out. Removal proceeds; rotation does not.
    const dek = generateDek();
    const profile = await sealedProfile(dek, 'credA', 1);
    profile.wrappedDeks[credentialWrapKey('credB')] = await wrapDekWithPrf(dek, prf(2), 'credB');
    profile.wrappedDeks[credentialWrapKey('credRevoked')] = await wrapDekWithPrf(dek, prf(9), 'credRevoked');
    mocks.getUserProfile.mockResolvedValue(profile);

    const result = await rotateDekAfterRevocation(
      'u1',
      PRIVATE_KEY_HEX,
      { kind: 'prf', prfOutput: prf(1), credentialId: 'credA' },
      'credRevoked'
    );

    expect(result.rotated).toBe(false);
    expect(result.removed).toBe(true);
    expect(result.unreachable).toEqual([credentialWrapKey('credB')]);

    const payload = mocks.updateUserProfile.mock.calls[0][1];
    // Only the wrap map was touched — the sealed key is untouched, so credB
    // still works.
    expect(payload).not.toHaveProperty('encryptedPrivateKeyV4');
    expect(payload.wrappedDeks[credentialWrapKey('credB')]).toBeDefined();
    expect(payload.wrappedDeks[credentialWrapKey('credRevoked')]).toBeUndefined();
  });

  it('rotates with a surviving passphrase wrap when the passphrase is supplied', async () => {
    const dek = generateDek();
    const profile = await sealedProfile(dek, 'credA', 1);
    const { wrapDekWithPassphrase } = await import('../crypto/dekEnvelope');
    profile.wrappedDeks['passphrase'] = wrapDekWithPassphrase(dek, 'pw');
    profile.wrappedDeks[credentialWrapKey('credRevoked')] = await wrapDekWithPrf(dek, prf(9), 'credRevoked');
    mocks.getUserProfile.mockResolvedValue(profile);

    const result = await rotateDekAfterRevocation(
      'u1',
      PRIVATE_KEY_HEX,
      { kind: 'prf', prfOutput: prf(1), credentialId: 'credA' },
      'credRevoked',
      { passphrase: 'pw' }
    );

    expect(result.rotated).toBe(true);
    const payload = mocks.updateUserProfile.mock.calls[0][1];
    const rotated = {
      encryptedPrivateKeyV4: payload.encryptedPrivateKeyV4,
      wrappedDeks: payload.wrappedDeks,
    };
    // Both survivors open the rotated envelope.
    expect(await tryUnlockViaDekEnvelope(rotated, { kind: 'passphrase', passphrase: 'pw' })).toBe(PRIVATE_KEY_HEX);
    expect(
      await tryUnlockViaDekEnvelope(rotated, { kind: 'prf', prfOutput: prf(1), credentialId: 'credA' })
    ).toBe(PRIVATE_KEY_HEX);
  }, 120_000);

  it('refuses to rotate when the sealed key is not the unlocked key', async () => {
    const dek = generateDek();
    mocks.getUserProfile.mockResolvedValue(await sealedProfile(dek, 'credA', 1));

    const result = await rotateDekAfterRevocation(
      'u1',
      OTHER_KEY_HEX,
      { kind: 'prf', prfOutput: prf(1), credentialId: 'credA' },
      'credRevoked'
    );

    expect(result.rotated).toBe(false);
    expect(mocks.updateUserProfile).not.toHaveBeenCalled();
  });

  it('does not throw when the write fails', async () => {
    const dek = generateDek();
    mocks.getUserProfile.mockResolvedValue(await sealedProfile(dek, 'credA', 1));
    mocks.updateUserProfile.mockRejectedValue(new Error('offline'));

    await expect(
      rotateDekAfterRevocation(
        'u1',
        PRIVATE_KEY_HEX,
        { kind: 'prf', prfOutput: prf(1), credentialId: 'credA' },
        'credRevoked'
      )
    ).resolves.toMatchObject({ rotated: false });
  });
});

describe('rotateDekToPassphraseOnly', () => {
  it('re-seals so discarded PRF wraps are inert while the passphrase still works', async () => {
    const dek = generateDek();
    const profile = await sealedProfile(dek, 'credA', 1);
    const { wrapDekWithPassphrase } = await import('../crypto/dekEnvelope');
    profile.wrappedDeks['passphrase'] = wrapDekWithPassphrase(dek, 'pw');
    const retainedPrfWrap = profile.wrappedDeks[credentialWrapKey('credA')];
    mocks.getUserProfile.mockResolvedValue(profile);

    const rotated = await rotateDekToPassphraseOnly('u1', PRIVATE_KEY_HEX, 'pw');
    expect(rotated).toBe(true);

    const payload = mocks.updateUserProfile.mock.calls[0][1];
    // Only the passphrase wrap remains.
    expect(Object.keys(payload.wrappedDeks)).toEqual(['passphrase']);

    const after = {
      encryptedPrivateKeyV4: payload.encryptedPrivateKeyV4,
      wrappedDeks: payload.wrappedDeks,
    };
    // Passphrase still opens the vault.
    expect(await tryUnlockViaDekEnvelope(after, { kind: 'passphrase', passphrase: 'pw' })).toBe(PRIVATE_KEY_HEX);

    // A retained copy of the discarded PRF wrap opens nothing.
    const withRetained = {
      encryptedPrivateKeyV4: payload.encryptedPrivateKeyV4,
      wrappedDeks: { [credentialWrapKey('credA')]: retainedPrfWrap },
    };
    expect(
      await tryUnlockViaDekEnvelope(withRetained, { kind: 'prf', prfOutput: prf(1), credentialId: 'credA' })
    ).toBeNull();
  }, 120_000);

  it('refuses when the passphrase cannot open the existing envelope', async () => {
    const dek = generateDek();
    mocks.getUserProfile.mockResolvedValue(await sealedProfile(dek, 'credA', 1));
    // No passphrase wrap exists at all.
    expect(await rotateDekToPassphraseOnly('u1', PRIVATE_KEY_HEX, 'pw')).toBe(false);
    expect(mocks.updateUserProfile).not.toHaveBeenCalled();
  });

  it('refuses when the sealed key is not the unlocked key', async () => {
    const dek = generateDek();
    const profile = await sealedProfile(dek, 'credA', 1);
    const { wrapDekWithPassphrase } = await import('../crypto/dekEnvelope');
    profile.wrappedDeks['passphrase'] = wrapDekWithPassphrase(dek, 'pw');
    mocks.getUserProfile.mockResolvedValue(profile);

    expect(await rotateDekToPassphraseOnly('u1', OTHER_KEY_HEX, 'pw')).toBe(false);
    expect(mocks.updateUserProfile).not.toHaveBeenCalled();
  }, 120_000);
});

describe('failure handling', () => {
  it('returns false instead of throwing when the write fails', async () => {
    mocks.getUserProfile.mockResolvedValue({});
    mocks.updateUserProfile.mockRejectedValue(new Error('offline'));

    await expect(
      migrateToDekEnvelope('u1', PRIVATE_KEY_HEX, {
        kind: 'prf', prfOutput: prf(1), credentialId: 'credA',
      })
    ).resolves.toBe(false);
  });

  it('returns false instead of throwing when the profile read fails', async () => {
    mocks.getUserProfile.mockRejectedValue(new Error('unavailable'));
    await expect(
      migrateToDekEnvelope('u1', PRIVATE_KEY_HEX, {
        kind: 'prf', prfOutput: prf(1), credentialId: 'credA',
      })
    ).resolves.toBe(false);
  });
});

describe('helpers', () => {
  it('hasV4Envelope reflects the sealed copy', async () => {
    expect(hasV4Envelope(null)).toBe(false);
    expect(hasV4Envelope({})).toBe(false);
    expect(hasV4Envelope(await sealedProfile(generateDek(), 'credA', 1))).toBe(true);
  });

  it('hasWrapFor distinguishes credentials', async () => {
    const profile = await sealedProfile(generateDek(), 'credA', 1);
    expect(hasWrapFor(profile, { kind: 'prf', prfOutput: prf(1), credentialId: 'credA' })).toBe(true);
    expect(hasWrapFor(profile, { kind: 'prf', prfOutput: prf(2), credentialId: 'credB' })).toBe(false);
    expect(hasWrapFor(profile, { kind: 'passphrase', passphrase: 'pw' })).toBe(false);
  });
});
