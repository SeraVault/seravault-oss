/**
 * listBiometricCredentials — the per-credential handles the management UI needs.
 *
 * hasBiometricSetup() only answers "any?". Accounts accumulate records from
 * other devices and old browser profiles, and until this existed the only
 * removal control was all-or-nothing, so a user could not clear two stale
 * entries without discarding all five.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  getOwnProfileWithKeys: vi.fn(),
  updateUserProfile: vi.fn(),
  clearUserProfileCache: vi.fn(),
  getDeviceId: vi.fn(),
}));

vi.mock('../../src/database', () => ({
  getOwnProfileWithKeys: mocks.getOwnProfileWithKeys,
  updateUserProfile: mocks.updateUserProfile,
  clearUserProfileCache: mocks.clearUserProfileCache,
}));

vi.mock('../../src/utils/deviceId', () => ({
  getDeviceId: mocks.getDeviceId,
}));

import { listBiometricCredentials } from '../../src/utils/biometricAuth';

const UID = 'user-1';
const THIS_DEVICE = 'device-here';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getDeviceId.mockReturnValue(THIS_DEVICE);
});

describe('listBiometricCredentials', () => {
  it('marks which credentials belong to this device', async () => {
    mocks.getOwnProfileWithKeys.mockResolvedValue({
      biometricKeys: {
        mine: { credentialId: 'mine', deviceIds: [THIS_DEVICE] },
        theirs: { credentialId: 'theirs', deviceIds: ['some-other-device'] },
      },
    });

    const list = await listBiometricCredentials(UID);
    expect(list).toHaveLength(2);
    expect(list.find((c) => c.credentialId === 'mine')).toMatchObject({
      onThisDevice: true, unattributed: false,
    });
    expect(list.find((c) => c.credentialId === 'theirs')).toMatchObject({
      onThisDevice: false, unattributed: false,
    });
  });

  it('treats records with no deviceIds as unattributed, not as another device', async () => {
    // Legacy records predate device attribution; their provenance is unknowable,
    // so they must not be labelled as belonging elsewhere.
    mocks.getOwnProfileWithKeys.mockResolvedValue({
      biometricKeys: { old: { credentialId: 'old' } },
    });

    const [rec] = await listBiometricCredentials(UID);
    expect(rec).toMatchObject({ onThisDevice: false, unattributed: true });
  });

  it('falls back to the map key when no raw credentialId was stored', async () => {
    // Records written before the raw id was persisted only have the sanitized
    // map key — still a usable removal handle.
    mocks.getOwnProfileWithKeys.mockResolvedValue({
      biometricKeys: { 'sanitized-key': { deviceIds: [THIS_DEVICE] } },
    });

    const [rec] = await listBiometricCredentials(UID);
    expect(rec.credentialId).toBe('sanitized-key');
    expect(rec.mapKey).toBe('sanitized-key');
  });

  it('surfaces the stored aaguid so the UI can name the provider', async () => {
    mocks.getOwnProfileWithKeys.mockResolvedValue({
      biometricKeys: {
        k: { credentialId: 'k', aaguid: 'ea9b8d664d011d213ce4b6b48cb575d4', deviceIds: [THIS_DEVICE] },
      },
    });

    const [rec] = await listBiometricCredentials(UID);
    expect(rec.aaguid).toBe('ea9b8d664d011d213ce4b6b48cb575d4');
  });

  it('returns an empty list rather than throwing when the profile cannot be read', async () => {
    mocks.getOwnProfileWithKeys.mockRejectedValue(new Error('offline'));
    await expect(listBiometricCredentials(UID)).resolves.toEqual([]);
  });

  it('returns an empty list for an account with no records', async () => {
    mocks.getOwnProfileWithKeys.mockResolvedValue({});
    await expect(listBiometricCredentials(UID)).resolves.toEqual([]);
  });
});

describe('getAuthenticatorName labelling', () => {
  it('distinguishes "never recorded" from "declined to disclose"', async () => {
    // Imported unmocked here — credentialDiagnostics.test.ts mocks this module,
    // so the real mapping can only be exercised from a file that does not.
    const { getAuthenticatorName } = await vi.importActual<
      typeof import('../../src/utils/hardwareKeyAuth')
    >('../../src/utils/hardwareKeyAuth');

    // No aaguid stored: the record predates AAGUID persistence. Every
    // credential on a pre-existing account looks like this, so "Unknown Device"
    // made normal entries read as failed lookups.
    expect(getAuthenticatorName(undefined)).toMatch(/registered before/i);
    expect(getAuthenticatorName(undefined)).not.toMatch(/unknown device/i);

    // All-zero aaguid: a deliberate non-disclosure by the authenticator.
    expect(getAuthenticatorName('0'.repeat(32))).toMatch(/not disclosed/i);

    // A known one still resolves.
    expect(getAuthenticatorName('ea9b8d664d011d213ce4b6b48cb575d4'))
      .toBe('Google Password Manager');
  });
});
