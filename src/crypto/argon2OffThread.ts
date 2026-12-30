/**
 * Off-thread Argon2id for the dek-v4 passphrase KEK.
 *
 * Argon2id here is 64 MiB of pure JavaScript — one to several seconds on a
 * phone. Run on the UI thread it freezes the page for that whole time: no
 * spinner animates, taps are dropped, and the browser may flag the tab as
 * unresponsive. Every interactive unlock/migration path therefore derives the
 * KEK through this module.
 *
 * If a worker cannot be created or crashes (very old engines, a failed chunk
 * load while offline), the derivation falls back to the calling thread: a
 * frozen UI is still better than a vault that will not open.
 */
import { bytesToHex } from './quantumSafeCrypto';
import { derivePassphraseKek } from './dekEnvelope';

const WORKER_TIMEOUT_MS = 60_000;

function deriveInWorker(passphrase: string, salt: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL('../workers/argon2.worker.ts', import.meta.url),
      { type: 'module' }
    );
    const timeout = setTimeout(() => {
      worker.terminate();
      reject(new Error('Argon2 worker timed out'));
    }, WORKER_TIMEOUT_MS);
    worker.onmessage = (e: MessageEvent) => {
      clearTimeout(timeout);
      worker.terminate();
      if (e.data?.ok && e.data.result instanceof Uint8Array) resolve(e.data.result);
      else reject(new Error(e.data?.error ?? 'Argon2 worker error'));
    };
    worker.onerror = (err) => {
      clearTimeout(timeout);
      worker.terminate();
      reject(new Error(err.message ?? 'Argon2 worker crashed'));
    };
    worker.postMessage({ op: 'derive', passphrase, salt: bytesToHex(salt) });
  });
}

/**
 * Derive the passphrase KEK without blocking the UI thread.
 * Same output as derivePassphraseKek for the same inputs.
 */
export async function derivePassphraseKekOffThread(
  passphrase: string,
  salt: Uint8Array
): Promise<Uint8Array> {
  if (typeof Worker === 'undefined') {
    return derivePassphraseKek(passphrase, salt);
  }
  try {
    return await deriveInWorker(passphrase, salt);
  } catch (err) {
    console.warn(
      '[Argon2] Worker derivation failed; falling back to the main thread:',
      err instanceof Error ? err.message : err
    );
    return derivePassphraseKek(passphrase, salt);
  }
}
