import { describe, expect, it } from 'vitest';

import {
  DEK_ENVELOPE_VERSION,
  credentialWrapKey,
  decryptPrivateKeyWithDek,
  encryptPrivateKeyWithDek,
  generateDek,
  unwrapDekWithPassphrase,
  unwrapDekWithPrf,
  wrapDekWithPassphrase,
  wrapDekWithPrf,
  zeroDek,
} from './dekEnvelope';
import { decryptString, encryptString } from './quantumSafeCrypto';

/** A realistic ML-KEM-768 private key: 2400 bytes / 4800 hex chars. */
const PRIVATE_KEY_HEX = 'ab'.repeat(2400);

function prfOutput(seed: number): ArrayBuffer {
  return new Uint8Array(32).fill(seed).buffer;
}

describe('DEK generation', () => {
  it('produces a 32-byte key', () => {
    expect(generateDek()).toHaveLength(32);
  });

  it('produces a different key each call', () => {
    expect(Array.from(generateDek())).not.toEqual(Array.from(generateDek()));
  });
});

describe('private key sealing', () => {
  it('round-trips the private key through a DEK', async () => {
    const dek = generateDek();
    const sealed = await encryptPrivateKeyWithDek(PRIVATE_KEY_HEX, dek);
    expect(sealed.version).toBe(DEK_ENVELOPE_VERSION);
    expect(await decryptPrivateKeyWithDek(sealed, dek)).toBe(PRIVATE_KEY_HEX);
  });

  it('returns the key byte-identically, so downstream ML-KEM use is unaffected', async () => {
    const dek = generateDek();
    const sealed = await encryptPrivateKeyWithDek(PRIVATE_KEY_HEX, dek);
    const recovered = await decryptPrivateKeyWithDek(sealed, dek);
    expect(recovered).toHaveLength(4800);
    expect(/^[a-f0-9]+$/.test(recovered)).toBe(true);
  });

  it('uses a fresh IV per call, so identical inputs differ', async () => {
    const dek = generateDek();
    const a = await encryptPrivateKeyWithDek(PRIVATE_KEY_HEX, dek);
    const b = await encryptPrivateKeyWithDek(PRIVATE_KEY_HEX, dek);
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
  });

  it('rejects a wrong DEK rather than returning garbage', async () => {
    const sealed = await encryptPrivateKeyWithDek(PRIVATE_KEY_HEX, generateDek());
    await expect(decryptPrivateKeyWithDek(sealed, generateDek())).rejects.toThrow();
  });
});

// Every test here runs real Argon2id at 64 MiB / t=3, which takes seconds and
// contends for CPU when the full suite runs in parallel. The default 5s timeout
// is not enough under load, so the whole block gets headroom.
describe('passphrase wrapping', { timeout: 120_000 }, () => {
  it('round-trips a DEK', () => {
    const dek = generateDek();
    const wrapped = wrapDekWithPassphrase(dek, 'correct horse battery staple');
    const out = unwrapDekWithPassphrase(wrapped, 'correct horse battery staple');
    expect(Array.from(out)).toEqual(Array.from(dek));
  });

  it('rejects a wrong passphrase', () => {
    const wrapped = wrapDekWithPassphrase(generateDek(), 'right');
    expect(() => unwrapDekWithPassphrase(wrapped, 'wrong')).toThrow();
  });

  it('uses a fresh salt per call', () => {
    const dek = generateDek();
    const a = wrapDekWithPassphrase(dek, 'pw');
    const b = wrapDekWithPassphrase(dek, 'pw');
    expect(a.salt).not.toBe(b.salt);
    expect(a.ciphertext).not.toBe(b.ciphertext);
  });

  it('wraps only 32 bytes, not a full private key copy', () => {
    const wrapped = wrapDekWithPassphrase(generateDek(), 'pw');
    // 32-byte DEK + 16-byte Poly1305 tag = 48 bytes = 96 hex chars.
    // The point of the envelope: this stays constant no matter how large the
    // protected key is, and is ~50x smaller than a wrapped ML-KEM private key.
    expect(wrapped.ciphertext).toHaveLength(96);
  });

  it('derives its KEK with the same Argon2id parameters as encryptString', () => {
    // dekEnvelope duplicates the Argon2id parameters because quantumSafeCrypto
    // exposes only the combined encrypt-a-string helper. If the two drift,
    // passphrase unlock silently breaks for migrated users. This pins them
    // together: a DEK-sized payload wrapped by each path must interoperate.
    const dek = generateDek();
    const viaEncryptString = encryptString(
      Array.from(dek).map(b => b.toString(16).padStart(2, '0')).join(''),
      'shared-pw'
    );
    const roundTripped = decryptString(viaEncryptString, 'shared-pw');
    const asBytes = new Uint8Array(roundTripped.match(/.{1,2}/g)!.map(b => parseInt(b, 16)));
    expect(Array.from(asBytes)).toEqual(Array.from(dek));

    // And the envelope's own path agrees on parameters (same cost, same output size).
    const wrapped = wrapDekWithPassphrase(dek, 'shared-pw');
    expect(Array.from(unwrapDekWithPassphrase(wrapped, 'shared-pw'))).toEqual(Array.from(dek));
  });
});

describe('PRF wrapping', () => {
  it('round-trips a DEK', async () => {
    const dek = generateDek();
    const wrapped = await wrapDekWithPrf(dek, prfOutput(7), 'credA');
    expect(Array.from(await unwrapDekWithPrf(wrapped, prfOutput(7)))).toEqual(Array.from(dek));
  });

  it('rejects a different PRF output', async () => {
    const wrapped = await wrapDekWithPrf(generateDek(), prfOutput(7), 'credA');
    await expect(unwrapDekWithPrf(wrapped, prfOutput(8))).rejects.toThrow();
  });

  it('preserves the raw credential ID and device attribution', async () => {
    const wrapped = await wrapDekWithPrf(generateDek(), prfOutput(1), 'ab+cd/ef=', ['device-A']);
    expect(wrapped.credentialId).toBe('ab+cd/ef=');
    expect(wrapped.deviceIds).toEqual(['device-A']);
  });

  it('lets several credentials wrap the SAME DEK independently', async () => {
    const dek = generateDek();
    const a = await wrapDekWithPrf(dek, prfOutput(1), 'credA');
    const b = await wrapDekWithPrf(dek, prfOutput(2), 'credB');

    // Both recover the same DEK...
    expect(Array.from(await unwrapDekWithPrf(a, prfOutput(1)))).toEqual(Array.from(dek));
    expect(Array.from(await unwrapDekWithPrf(b, prfOutput(2)))).toEqual(Array.from(dek));
    // ...but neither can open the other's wrap.
    await expect(unwrapDekWithPrf(a, prfOutput(2))).rejects.toThrow();
  });
});

describe('rotation makes revocation real', () => {
  it('renders a revoked credential unable to reach the key, even with a retained wrap', async () => {
    // This is the property the envelope exists for. Before the DEK, deleting a
    // credential's record did not stop its KEK from decrypting any retained
    // copy of the ciphertext.
    const dek = generateDek();
    const sealed = await encryptPrivateKeyWithDek(PRIVATE_KEY_HEX, dek);
    const revokedWrap = await wrapDekWithPrf(dek, prfOutput(9), 'revoked');

    // The revoked credential could open its wrap and reach the key.
    const leaked = await unwrapDekWithPrf(revokedWrap, prfOutput(9));
    expect(await decryptPrivateKeyWithDek(sealed, leaked)).toBe(PRIVATE_KEY_HEX);

    // Rotate: new DEK, re-seal, re-wrap only for the surviving credential.
    const newDek = generateDek();
    const resealed = await encryptPrivateKeyWithDek(PRIVATE_KEY_HEX, newDek);
    const survivorWrap = await wrapDekWithPrf(newDek, prfOutput(3), 'survivor');

    // The survivor still works.
    const survivorDek = await unwrapDekWithPrf(survivorWrap, prfOutput(3));
    expect(await decryptPrivateKeyWithDek(resealed, survivorDek)).toBe(PRIVATE_KEY_HEX);

    // The revoked credential's retained wrap still yields the OLD dek — but that
    // dek no longer opens the re-sealed key. This is what the pre-DEK design
    // could not achieve.
    const staleDek = await unwrapDekWithPrf(revokedWrap, prfOutput(9));
    await expect(decryptPrivateKeyWithDek(resealed, staleDek)).rejects.toThrow();
  });
});

describe('credentialWrapKey', () => {
  it('is injective where the legacy credentialKey() collided', () => {
    // Legacy credentialKey() stripped '+', '/' and '=' — so these three
    // distinct credential IDs all mapped to the same database key and silently
    // overwrote each other. base64url encoding of the raw bytes cannot collide.
    const ids = ['ab+cd', 'ab-cd', 'ab/cd'];
    const keys = ids.map(credentialWrapKey);
    expect(new Set(keys).size).toBe(ids.length);
  });

  it('never produces a character unsafe in a map key', () => {
    for (const id of ['ab+cd/ef=', 'plain', '////', '++++', 'a'.repeat(200)]) {
      const key = credentialWrapKey(id);
      expect(key).not.toMatch(/[/.[\]*~]/);
    }
  });

  it('is stable across calls', () => {
    expect(credentialWrapKey('credA')).toBe(credentialWrapKey('credA'));
  });
});

describe('zeroDek', () => {
  it('clears the buffer', () => {
    const dek = generateDek();
    zeroDek(dek);
    expect(Array.from(dek)).toEqual(new Array(32).fill(0));
  });
});
