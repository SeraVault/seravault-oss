/**
 * Web Worker for Argon2id key derivation.
 * Runs the CPU-intensive 64 MiB Argon2id operation off the main thread
 * so the UI stays responsive during passphrase unlock.
 *
 * Two request shapes:
 *  - { encrypted, passphrase }            → v1: derive + ChaCha20 decrypt a string
 *  - { op: 'derive', passphrase, salt }   → dek-v4: return the raw 32-byte KEK
 */
import { decryptString, hexToBytes } from '../crypto/quantumSafeCrypto';
import { derivePassphraseKek } from '../crypto/dekEnvelope';

type DecryptRequest = {
  encrypted: { ciphertext: string; salt: string; nonce: string };
  passphrase: string;
};
type DeriveRequest = { op: 'derive'; passphrase: string; salt: string };

self.onmessage = (e: MessageEvent) => {
  const msg = e.data as DecryptRequest | DeriveRequest;
  try {
    if ('op' in msg) {
      const kek = derivePassphraseKek(msg.passphrase, hexToBytes(msg.salt));
      self.postMessage({ ok: true, result: kek });
      return;
    }
    const result = decryptString(msg.encrypted, msg.passphrase);
    self.postMessage({ ok: true, result });
  } catch (err) {
    self.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
