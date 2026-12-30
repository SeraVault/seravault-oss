/**
 * writePrivateKeyMaterial — map-entry deletion.
 *
 * The private-keys doc is written with `merge: true`, which DEEP-merges: a key
 * omitted from the payload is left in place, not deleted. Credential removal
 * builds the surviving map and writes it, so the removed entry silently
 * survived and "Remove" appeared to do nothing.
 *
 * Writing without merge is not an option — the same doc holds
 * encryptedPrivateKey / encryptedPrivateKeyV4, and a partial overwrite would
 * destroy key material. So removed entries must be tombstoned explicitly.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const DELETE_SENTINEL = { __delete__: true };

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  deleteField: vi.fn(),
}));

vi.mock('../../src/backend/BackendService', () => ({
  backendService: {
    documents: { get: mocks.get, set: mocks.set },
    utils: { deleteField: mocks.deleteField },
    users: { update: vi.fn(), get: vi.fn() },
    auth: { getCurrentUser: () => null },
    functions: { call: vi.fn() },
  },
}));

import { writePrivateKeyMaterial } from '../../src/database';

const UID = 'user-1';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.deleteField.mockReturnValue(DELETE_SENTINEL);
  mocks.set.mockResolvedValue(undefined);
});

describe('writePrivateKeyMaterial', () => {
  it('tombstones a biometricKeys entry the caller dropped', async () => {
    mocks.get.mockResolvedValue({
      biometricKeys: { keep: { v: 1 }, removeMe: { v: 1 } },
    });

    await writePrivateKeyMaterial(UID, {
      biometricKeys: { keep: { v: 1 } },
    } as never);

    const written = mocks.set.mock.calls[0][2] as Record<string, never>;
    expect(written.biometricKeys).toHaveProperty('keep');
    // Without this the merge write silently retains removeMe.
    expect(written.biometricKeys.removeMe).toBe(DELETE_SENTINEL);
  });

  it('tombstones dropped wrappedDeks entries too', async () => {
    mocks.get.mockResolvedValue({
      wrappedDeks: { passphrase: { v: 1 }, cred_a: { v: 1 } },
    });

    await writePrivateKeyMaterial(UID, {
      wrappedDeks: { passphrase: { v: 1 } },
    } as never);

    const written = mocks.set.mock.calls[0][2] as Record<string, never>;
    expect(written.wrappedDeks.cred_a).toBe(DELETE_SENTINEL);
  });

  it('leaves entries alone when nothing was dropped', async () => {
    mocks.get.mockResolvedValue({ biometricKeys: { a: { v: 1 } } });

    await writePrivateKeyMaterial(UID, {
      biometricKeys: { a: { v: 2 }, b: { v: 1 } },
    } as never);

    const written = mocks.set.mock.calls[0][2] as Record<string, never>;
    expect(written.biometricKeys.a).toEqual({ v: 2 });
    expect(written.biometricKeys.b).toEqual({ v: 1 });
    expect(mocks.deleteField).not.toHaveBeenCalled();
  });

  it('does not tombstone non-map fields', async () => {
    // encryptedPrivateKey is a scalar; it must be overwritten, never diffed.
    mocks.get.mockResolvedValue({ encryptedPrivateKey: 'old' });

    await writePrivateKeyMaterial(UID, { encryptedPrivateKey: 'new' } as never);

    const written = mocks.set.mock.calls[0][2] as Record<string, unknown>;
    expect(written.encryptedPrivateKey).toBe('new');
    expect(mocks.deleteField).not.toHaveBeenCalled();
  });

  it('still writes with merge, so untouched fields survive', async () => {
    mocks.get.mockResolvedValue({
      encryptedPrivateKey: 'keep-me',
      biometricKeys: { a: {} },
    });

    await writePrivateKeyMaterial(UID, { biometricKeys: {} } as never);

    const [, , , options] = mocks.set.mock.calls[0];
    expect(options).toEqual({ merge: true });
    // The payload must not mention encryptedPrivateKey at all — merge preserves it.
    const written = mocks.set.mock.calls[0][2] as Record<string, unknown>;
    expect(written).not.toHaveProperty('encryptedPrivateKey');
  });

  it('writes nothing when there is no private material in the update', async () => {
    await writePrivateKeyMaterial(UID, { displayName: 'x' } as never);
    expect(mocks.set).not.toHaveBeenCalled();
  });
});
