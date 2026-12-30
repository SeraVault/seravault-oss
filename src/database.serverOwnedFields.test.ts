import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  usersUpdate: vi.fn(),
  documentsSet: vi.fn(),
  getCurrentUser: vi.fn(() => ({ uid: 'u1' })),
}));

vi.mock('./backend/BackendService', () => ({
  backendService: {
    users: { update: mocks.usersUpdate, get: vi.fn() },
    documents: { set: mocks.documentsSet, get: vi.fn() },
    auth: { getCurrentUser: mocks.getCurrentUser },
    functions: { call: vi.fn() },
    utils: { serverTimestamp: () => 'ts', deleteField: () => 'del' },
  },
}));

import { createUserProfile, updateUserProfile } from './database';

/**
 * emailVerified/emailVerifiedAt and the storage-accounting fields are owned by
 * server functions. Database rules reject them on create and reject changes to
 * them on update, so the client must never send them — several callers spread a
 * previously-fetched profile straight back, which would otherwise re-send a
 * stale value and turn an ordinary profile save into a permission error.
 */
describe('server-owned field stripping', () => {
  beforeEach(() => {
    mocks.usersUpdate.mockReset();
    mocks.documentsSet.mockReset();
  });

  it('createUserProfile drops emailVerified and storage fields', async () => {
    await createUserProfile('u1', {
      displayName: 'A',
      email: 'A@Example.COM',
      theme: 'dark',
      emailVerified: true,
      emailVerifiedAt: 'yesterday',
      storageUsed: 999,
      firestoreUsed: 42,
    } as any);

    expect(mocks.documentsSet).toHaveBeenCalledTimes(1);
    const written = mocks.documentsSet.mock.calls[0][2];
    for (const f of ['emailVerified', 'emailVerifiedAt', 'storageUsed', 'firestoreUsed']) {
      expect(written).not.toHaveProperty(f);
    }
    // Legitimate fields survive, and email is still normalized.
    expect(written.displayName).toBe('A');
    expect(written.email).toBe('a@example.com');
  });

  it('updateUserProfile drops emailVerified but keeps ordinary fields', async () => {
    await updateUserProfile('u1', {
      displayName: 'B',
      emailVerified: true,
      storageUpdatedAt: 'now',
    } as any);

    expect(mocks.usersUpdate).toHaveBeenCalledTimes(1);
    const written = mocks.usersUpdate.mock.calls[0][1];
    expect(written).not.toHaveProperty('emailVerified');
    expect(written).not.toHaveProperty('storageUpdatedAt');
    expect(written.displayName).toBe('B');
  });

  it('updateUserProfile skips the write entirely if only server-owned fields remain', async () => {
    await updateUserProfile('u1', { emailVerified: true } as any);
    expect(mocks.usersUpdate).not.toHaveBeenCalled();
  });

  it('preserves dotted-path writes, which are legitimate client updates', async () => {
    // biometricPromptDismissedDevices.<deviceId> is written by PassphraseContext
    // and must not be mistaken for a server-owned field.
    await updateUserProfile('u1', {
      'biometricPromptDismissedDevices.device-A': { dismissed: true },
    } as any);

    expect(mocks.usersUpdate).toHaveBeenCalledTimes(1);
    const written = mocks.usersUpdate.mock.calls[0][1];
    expect(written).toHaveProperty('biometricPromptDismissedDevices.device-A');
  });
});
