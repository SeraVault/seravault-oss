import { describe, it, expect } from 'vitest';
import {
  generateKeyPair,
  encryptForMultipleRecipients,
  decryptFileContent,
  bytesToHex,
  hexToBytes,
} from '../crypto/quantumSafeCrypto';

/**
 * Security-critical sharing crypto, tested end to end with REAL ML-KEM-768
 * key pairs and no server. This is the core guarantee behind file sharing:
 * every intended recipient can decrypt, and nobody else can.
 *
 * These assertions are deterministic and fast (pure crypto, crypto.subtle works
 * in jsdom), so they run in the default unit suite and gate CI.
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

async function recipient(id: string) {
  const { publicKey, privateKey } = await generateKeyPair();
  return { id, publicKey, privateKey };
}

describe('file sharing — encrypt-for-recipients round trip', () => {
  it('every intended recipient decrypts identical content', async () => {
    const alice = await recipient('alice');
    const bob = await recipient('bob');
    const carol = await recipient('carol');
    const plaintext = enc.encode('Quarterly numbers: strictly confidential.');

    const { encryptedContent, encryptedKeys } = await encryptForMultipleRecipients(
      plaintext,
      [
        { userId: alice.id, publicKey: alice.publicKey },
        { userId: bob.id, publicKey: bob.publicKey },
        { userId: carol.id, publicKey: carol.publicKey },
      ]
    );

    for (const r of [alice, bob, carol]) {
      const out = await decryptFileContent(
        encryptedContent,
        encryptedKeys[r.id],
        r.privateKey
      );
      expect(dec.decode(out)).toBe('Quarterly numbers: strictly confidential.');
    }
  });

  it('a non-recipient cannot decrypt any recipient\'s key', async () => {
    const alice = await recipient('alice');
    const bob = await recipient('bob');
    const mallory = await recipient('mallory'); // never a recipient
    const plaintext = enc.encode('secret');

    const { encryptedContent, encryptedKeys } = await encryptForMultipleRecipients(
      plaintext,
      [
        { userId: alice.id, publicKey: alice.publicKey },
        { userId: bob.id, publicKey: bob.publicKey },
      ]
    );

    // Mallory has no key entry at all.
    expect(encryptedKeys[mallory.id]).toBeUndefined();

    // Even if Mallory grabs Alice's wrapped key, her private key can't unwrap it.
    await expect(
      decryptFileContent(encryptedContent, encryptedKeys[alice.id], mallory.privateKey)
    ).rejects.toThrow();
  });

  it('one recipient\'s wrapped key never decrypts with another\'s private key', async () => {
    const alice = await recipient('alice');
    const bob = await recipient('bob');
    const plaintext = enc.encode('cross-recipient check');

    const { encryptedContent, encryptedKeys } = await encryptForMultipleRecipients(
      plaintext,
      [
        { userId: alice.id, publicKey: alice.publicKey },
        { userId: bob.id, publicKey: bob.publicKey },
      ]
    );

    // Bob's private key must not unwrap Alice's key entry.
    await expect(
      decryptFileContent(encryptedContent, encryptedKeys[alice.id], bob.privateKey)
    ).rejects.toThrow();
  });

  it('tampered ciphertext is rejected by the AES-GCM auth tag (no silent wrong plaintext)', async () => {
    const alice = await recipient('alice');
    const plaintext = enc.encode('integrity matters');

    const { encryptedContent, encryptedKeys } = await encryptForMultipleRecipients(
      plaintext,
      [{ userId: alice.id, publicKey: alice.publicKey }]
    );

    // Flip a byte in the encrypted content body (after the 12-byte IV).
    const tampered = new Uint8Array(encryptedContent);
    tampered[tampered.length - 1] ^= 0xff;

    await expect(
      decryptFileContent(tampered, encryptedKeys[alice.id], alice.privateKey)
    ).rejects.toThrow();
  });

  it('tampered wrapped key is rejected', async () => {
    const alice = await recipient('alice');
    const plaintext = enc.encode('key integrity');

    const { encryptedContent, encryptedKeys } = await encryptForMultipleRecipients(
      plaintext,
      [{ userId: alice.id, publicKey: alice.publicKey }]
    );

    // Corrupt the last byte of the hex-encoded wrapped key.
    const raw = hexToBytes(encryptedKeys[alice.id]);
    raw[raw.length - 1] ^= 0xff;
    const corrupted = bytesToHex(raw);

    await expect(
      decryptFileContent(encryptedContent, corrupted, alice.privateKey)
    ).rejects.toThrow();
  });

  it('handles a single recipient and empty content', async () => {
    const alice = await recipient('alice');

    const { encryptedContent, encryptedKeys } = await encryptForMultipleRecipients(
      new Uint8Array(0),
      [{ userId: alice.id, publicKey: alice.publicKey }]
    );

    const out = await decryptFileContent(
      encryptedContent,
      encryptedKeys[alice.id],
      alice.privateKey
    );
    expect(out.length).toBe(0);
  });
});
