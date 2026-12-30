/**
 * DEK envelope encryption for the vault private key.
 *
 * ── What this is ────────────────────────────────────────────────────────────
 * Historically each unlock method encrypted the ML-KEM-768 private key
 * directly, producing one full wrapped copy per method:
 *
 *     private key --ChaCha20 under Argon2id(passphrase)--> encryptedPrivateKey
 *     private key --AES-GCM  under PRF(credential)------> biometricKeys[id]
 *
 * This module adds one indirection. A random 32-byte Data Encryption Key (DEK)
 * encrypts the private key exactly once; every unlock method then wraps only
 * the DEK:
 *
 *     private key --AES-GCM under DEK--> encryptedPrivateKeyV4   (ONE copy)
 *     DEK --wrapped by Argon2id(passphrase)--> wrappedDeks.passphrase
 *     DEK --wrapped by PRF(credential A)-----> wrappedDeks.cred:<id>
 *
 * ── Why ─────────────────────────────────────────────────────────────────────
 * Revocation. Removing a credential's record does NOT stop that credential's
 * KEK from decrypting any retained copy of the ciphertext it once opened. With
 * a DEK, rotating the DEK and re-wrapping for the remaining KEKs renders every
 * previously-issued wrap inert, including copies an attacker kept. It also makes
 * adding an authenticator cost 32 bytes instead of another full key copy.
 *
 * ── What this does NOT change ───────────────────────────────────────────────
 * Nothing below the private key. File content is encrypted with per-file AES
 * keys that are encapsulated to the ML-KEM PUBLIC key; the private key only
 * decapsulates them. Migration re-wraps one 2400-byte secret in one document —
 * no file, file key, or share is ever touched or re-encrypted.
 *
 * ── Naming caution ──────────────────────────────────────────────────────────
 * The ML-KEM private key is itself a key-encrypting key for per-file content.
 * The "DEK" here is the key that protects THAT key. It is unrelated to, and must
 * not be confused with, the per-file AES keys in quantumSafeCrypto.ts.
 */

import { argon2id } from '@noble/hashes/argon2';
import { chacha20poly1305 } from '@noble/ciphers/chacha';
import { bytesToHex, hexToBytes } from './quantumSafeCrypto';

/** Current envelope version. Stored on every record we write. */
export const DEK_ENVELOPE_VERSION = 'dek-v4' as const;

/** Length of the DEK in bytes. 256-bit, matching the AES-GCM/ChaCha20 key size. */
const DEK_LENGTH = 32;

/**
 * Argon2id parameters for passphrase-derived KEKs.
 *
 * These MUST match the parameters used by encryptString/decryptString in
 * quantumSafeCrypto.ts (t=3, m=64 MiB, p=4, dkLen=32). They are duplicated here
 * rather than imported because that module exposes only the combined
 * encrypt-a-string helper, and the DEK path needs the raw derived key. Changing
 * either copy without the other silently breaks passphrase unlock for migrated
 * users, so they are asserted equal in dekEnvelope.test.ts.
 */
const ARGON2ID_PARAMS = { t: 3, m: 65536, p: 4, dkLen: 32 } as const;

/**
 * Derive the passphrase KEK. Synchronous and CPU-heavy (64 MiB of pure-JS
 * Argon2id, seconds on a phone) — interactive paths must not call this on the
 * UI thread; use derivePassphraseKekOffThread in argon2OffThread.ts instead.
 */
export function derivePassphraseKek(passphrase: string, salt: Uint8Array): Uint8Array {
  return argon2id(new TextEncoder().encode(passphrase), salt, ARGON2ID_PARAMS);
}

/** The private key sealed under the DEK. Stored once per user. */
export interface EncryptedPrivateKeyV4 {
  ciphertext: string; // hex, AES-256-GCM
  iv: string;         // hex, 12 bytes
  version: typeof DEK_ENVELOPE_VERSION;
}

/** A DEK wrapped under a passphrase-derived KEK (Argon2id + ChaCha20-Poly1305). */
export interface PassphraseWrappedDek {
  kind: 'passphrase';
  ciphertext: string; // hex, ChaCha20-Poly1305
  salt: string;       // hex, 32 bytes — Argon2id salt
  nonce: string;      // hex, 12 bytes
  version: typeof DEK_ENVELOPE_VERSION;
}

/** A DEK wrapped under a WebAuthn PRF-derived KEK (AES-256-GCM). */
export interface PrfWrappedDek {
  kind: 'prf';
  ciphertext: string;   // hex, AES-256-GCM
  iv: string;           // hex, 12 bytes
  credentialId: string; // original, unsanitized WebAuthn credential ID
  deviceIds?: string[]; // devices this credential is attributed to
  version: typeof DEK_ENVELOPE_VERSION;
}

export type WrappedDek = PassphraseWrappedDek | PrfWrappedDek;

/** Database map key for the single passphrase wrap. */
export const PASSPHRASE_WRAP_KEY = 'passphrase';

/**
 * Database map key for a credential's wrap.
 *
 * Unlike the legacy credentialKey() in biometricAuth.ts — which stripped '+',
 * '/' and '=' and was therefore NOT injective (two distinct credential IDs
 * could collide onto one key and silently overwrite each other's record) — this
 * is a total, reversible base64url encoding of the raw ID bytes. Database map
 * keys may not contain '/', which base64url never produces.
 */
export function credentialWrapKey(credentialId: string): string {
  const bytes = new TextEncoder().encode(credentialId);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  const b64 = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  return `cred:${b64}`;
}

/** Generate a fresh random DEK. */
export function generateDek(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(DEK_LENGTH));
}

/**
 * Seal the private key under a DEK. Called once per DEK generation/rotation.
 */
export async function encryptPrivateKeyWithDek(
  privateKeyHex: string,
  dek: Uint8Array
): Promise<EncryptedPrivateKeyV4> {
  const key = await crypto.subtle.importKey('raw', dek as BufferSource, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(privateKeyHex)
  );
  return {
    ciphertext: bytesToHex(new Uint8Array(ciphertext)),
    iv: bytesToHex(iv),
    version: DEK_ENVELOPE_VERSION,
  };
}

/**
 * Recover the private key hex from its DEK-sealed form.
 *
 * Throws on a wrong DEK: AES-GCM is an AEAD, so the tag check fails before any
 * plaintext is returned. Callers still validate the recovered key's shape.
 */
export async function decryptPrivateKeyWithDek(
  encrypted: { ciphertext: string; iv: string },
  dek: Uint8Array
): Promise<string> {
  const key = await crypto.subtle.importKey('raw', dek as BufferSource, { name: 'AES-GCM' }, false, ['decrypt']);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: hexToBytes(encrypted.iv) as BufferSource },
    key,
    hexToBytes(encrypted.ciphertext) as BufferSource
  );
  return new TextDecoder().decode(plaintext);
}

/**
 * Wrap the DEK under a passphrase.
 *
 * Runs Argon2id on the calling thread, blocking it for the duration. Kept for
 * tests and non-interactive callers; interactive paths derive the KEK with
 * derivePassphraseKekOffThread and call wrapDekWithPassphraseKek.
 */
export function wrapDekWithPassphrase(dek: Uint8Array, passphrase: string): PassphraseWrappedDek {
  const salt = crypto.getRandomValues(new Uint8Array(32));
  return wrapDekWithPassphraseKek(dek, derivePassphraseKek(passphrase, salt), salt);
}

/**
 * Wrap the DEK under an already-derived passphrase KEK.
 *
 * `salt` MUST be the salt `kek` was derived with — it is stored alongside the
 * wrap and is the only way to re-derive the KEK later. Split out from
 * wrapDekWithPassphrase so the Argon2id step can run in a worker.
 */
export function wrapDekWithPassphraseKek(
  dek: Uint8Array,
  kek: Uint8Array,
  salt: Uint8Array
): PassphraseWrappedDek {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = chacha20poly1305(kek, nonce).encrypt(dek);
  return {
    kind: 'passphrase',
    ciphertext: bytesToHex(ciphertext),
    salt: bytesToHex(salt),
    nonce: bytesToHex(nonce),
    version: DEK_ENVELOPE_VERSION,
  };
}

/**
 * Unwrap a passphrase-wrapped DEK. Throws on a wrong passphrase (Poly1305 tag
 * failure) before returning anything.
 */
export function unwrapDekWithPassphrase(
  wrapped: { ciphertext: string; salt: string; nonce: string },
  passphrase: string
): Uint8Array {
  return unwrapDekWithPassphraseKek(wrapped, derivePassphraseKek(passphrase, hexToBytes(wrapped.salt)));
}

/**
 * Unwrap a passphrase-wrapped DEK with an already-derived KEK. Throws on a
 * wrong KEK (Poly1305 tag failure) before returning anything.
 */
export function unwrapDekWithPassphraseKek(
  wrapped: { ciphertext: string; nonce: string },
  kek: Uint8Array
): Uint8Array {
  const dek = chacha20poly1305(kek, hexToBytes(wrapped.nonce)).decrypt(hexToBytes(wrapped.ciphertext));
  if (dek.length !== DEK_LENGTH) {
    throw new Error('Unwrapped DEK has an unexpected length');
  }
  return dek;
}

/**
 * Wrap the DEK under a WebAuthn PRF output.
 *
 * The PRF output is used as raw AES-256-GCM key material, matching the existing
 * biometric path — it is a high-entropy authenticator secret, so no additional
 * KDF is applied.
 */
export async function wrapDekWithPrf(
  dek: Uint8Array,
  prfOutput: ArrayBuffer,
  credentialId: string,
  deviceIds?: string[]
): Promise<PrfWrappedDek> {
  const key = await crypto.subtle.importKey('raw', prfOutput, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, dek as BufferSource);
  return {
    kind: 'prf',
    ciphertext: bytesToHex(new Uint8Array(ciphertext)),
    iv: bytesToHex(iv),
    credentialId,
    ...(deviceIds ? { deviceIds } : {}),
    version: DEK_ENVELOPE_VERSION,
  };
}

/** Unwrap a PRF-wrapped DEK. Throws on a wrong PRF output (GCM tag failure). */
export async function unwrapDekWithPrf(
  wrapped: { ciphertext: string; iv: string },
  prfOutput: ArrayBuffer
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', prfOutput, { name: 'AES-GCM' }, false, ['decrypt']);
  const dek = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: hexToBytes(wrapped.iv) as BufferSource },
    key,
    hexToBytes(wrapped.ciphertext) as BufferSource
  );
  const bytes = new Uint8Array(dek);
  if (bytes.length !== DEK_LENGTH) {
    throw new Error('Unwrapped DEK has an unexpected length');
  }
  return bytes;
}

/**
 * Best-effort zeroing of a DEK held in a Uint8Array.
 *
 * This is hygiene, not a guarantee: JS engines may have copied the buffer during
 * GC or JIT, and nothing here can reach those copies. Worth doing anyway to
 * shorten the window in the buffer we do control.
 */
export function zeroDek(dek: Uint8Array): void {
  dek.fill(0);
}
