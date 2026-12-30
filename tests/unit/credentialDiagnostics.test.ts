/**
 * Verdict logic for credential diagnostics.
 *
 * The case that motivated this tool: a passkey the browser happily prompts for,
 * but no server record to unwrap the key with — a registration that reported
 * success without finishing. That must report `database-missing-record`, not
 * a generic failure, because the fix (re-add device unlock) is specific.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  getWebAuthnDebugState: vi.fn(),
  getLocalCredentialIds: vi.fn(),
  isBiometricAvailable: vi.fn(),
  probePrfSupport: vi.fn(),
  getBiometricCapabilities: vi.fn(),
  getEnvironmentDescription: vi.fn(),
  getOwnProfileWithKeys: vi.fn(),
  getRegisteredHardwareKeys: vi.fn(),
}));

vi.mock('../../src/utils/biometricAuth', () => ({
  getWebAuthnDebugState: mocks.getWebAuthnDebugState,
  getLocalCredentialIds: mocks.getLocalCredentialIds,
  isBiometricAvailable: mocks.isBiometricAvailable,
  probePrfSupport: mocks.probePrfSupport,
  getBiometricCapabilities: mocks.getBiometricCapabilities,
}));

// describeAuthenticator is NOT mocked: its AAGUID mapping is part of what
// these tests verify (Chrome-profile vs undisclosed must not be conflated).
vi.mock('../../src/utils/hardwareKeyAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/hardwareKeyAuth')>();
  return {
    describeAuthenticator: actual.describeAuthenticator,
    getEnvironmentDescription: mocks.getEnvironmentDescription,
    getRegisteredHardwareKeys: mocks.getRegisteredHardwareKeys,
  };
});

vi.mock('../../src/database', () => ({
  getOwnProfileWithKeys: mocks.getOwnProfileWithKeys,
}));

import {
  collectCredentialDiagnostics,
  formatCredentialDiagnostics,
  explainWebAuthnError,
} from '../../src/utils/credentialDiagnostics';

const UID = 'user-123';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getWebAuthnDebugState.mockReturnValue({
    hostname: 'app.seravault.com',
    isSecureContext: true,
    userAgent: 'test-agent',
    localCredentialIds: [],
    lastError: null,
  });
  mocks.getEnvironmentDescription.mockReturnValue('Production');
  mocks.isBiometricAvailable.mockResolvedValue(true);
  mocks.probePrfSupport.mockResolvedValue('supported');
  mocks.getBiometricCapabilities.mockResolvedValue({
    available: true, type: 'platform', supportsResidentKeys: true,
  });
  mocks.getRegisteredHardwareKeys.mockResolvedValue([]);
  mocks.getLocalCredentialIds.mockReturnValue([]);
  mocks.getOwnProfileWithKeys.mockResolvedValue({});
});

describe('collectCredentialDiagnostics', () => {
  it('reports database-missing-record when the device cached an id the server never stored', async () => {
    mocks.getLocalCredentialIds.mockReturnValue(['abcdef0123456789']);
    mocks.getOwnProfileWithKeys.mockResolvedValue({}); // no biometricKeys

    const d = await collectCredentialDiagnostics(UID);
    expect(d.verdict).toBe('database-missing-record');
    expect(d.mismatch.localOnly).toEqual(['abcdef0123456789']);
    expect(d.explanation).toMatch(/did not finish saving/i);
  });

  it('reports no-credentials-anywhere when neither side has anything', async () => {
    const d = await collectCredentialDiagnostics(UID);
    expect(d.verdict).toBe('no-credentials-anywhere');
    expect(d.explanation).toMatch(/registration never completed/i);
  });

  it('reports local-cache-empty when the server has records but the device does not', async () => {
    mocks.getOwnProfileWithKeys.mockResolvedValue({ biometricKeys: { abc123: {} } });
    const d = await collectCredentialDiagnostics(UID);
    expect(d.verdict).toBe('local-cache-empty');
    expect(d.mismatch.databaseOnly).toEqual(['abc123']);
  });

  it('treats records as consistent when both sides agree', async () => {
    mocks.getOwnProfileWithKeys.mockResolvedValue({ biometricKeys: { abc123: {} } });
    mocks.getLocalCredentialIds.mockReturnValue(['abc123']);
    const d = await collectCredentialDiagnostics(UID);
    expect(d.verdict).toBe('ok');
    expect(d.mismatch).toEqual({ localOnly: [], databaseOnly: [] });
  });

  it('does not report a false mismatch when the same id is cached in a different encoding', async () => {
    // The database sanitizes map keys; the local cache may hold the raw form.
    mocks.getOwnProfileWithKeys.mockResolvedValue({ biometricKeys: { ABC_123: {} } });
    mocks.getLocalCredentialIds.mockReturnValue(['abc-123']);
    const d = await collectCredentialDiagnostics(UID);
    expect(d.mismatch).toEqual({ localOnly: [], databaseOnly: [] });
  });

  it('flags prf-unsupported only once credentials exist on both sides', async () => {
    mocks.probePrfSupport.mockResolvedValue('unsupported');
    mocks.getOwnProfileWithKeys.mockResolvedValue({ biometricKeys: { abc123: {} } });
    mocks.getLocalCredentialIds.mockReturnValue(['abc123']);
    const d = await collectCredentialDiagnostics(UID);
    expect(d.verdict).toBe('prf-unsupported');
  });

  it('counts the legacy prf-v2 record as an existing credential', async () => {
    mocks.getOwnProfileWithKeys.mockResolvedValue({ biometricKey: { version: 'prf-v2' } });
    mocks.getLocalCredentialIds.mockReturnValue(['abc123']);
    const d = await collectCredentialDiagnostics(UID);
    expect(d.database.hasLegacyBiometricKey).toBe(true);
    expect(d.verdict).not.toBe('database-missing-record');
  });

  it('finds hardware keys in their own subcollection, not on the profile', async () => {
    mocks.getRegisteredHardwareKeys.mockResolvedValue([{ id: 'hw-key-1', nickname: 'Key', type: 'usb' }]);
    // A healthy hardware key also has a PRF wrap; without one it is an orphan.
    mocks.getOwnProfileWithKeys.mockResolvedValue({ biometricKeys: { 'hw-key-1': {} } });
    mocks.getLocalCredentialIds.mockReturnValue(['hw-key-1']);
    const d = await collectCredentialDiagnostics(UID);
    expect(d.database.hardwareKeyIds).toEqual(['hw-key-1']);
    expect(d.verdict).toBe('ok');
  });

  it('labels platform keys this-device-only and roaming keys portable', async () => {
    mocks.getRegisteredHardwareKeys.mockResolvedValue([
      // Chrome's own profile store — the case that looked like a hardware key.
      { id: 'hw-1', nickname: 'Work laptop', type: 'internal',
        aaguid: '08987058cadc4b81b6e130de50dcbe96' },
      // All-zero AAGUID: deliberately undisclosed, must not be guessed at.
      { id: 'hw-2', nickname: 'My phone', type: 'usb',
        aaguid: '00000000000000000000000000000000' },
    ]);
    mocks.getLocalCredentialIds.mockReturnValue(['hw-1', 'hw-2']);

    const d = await collectCredentialDiagnostics(UID);
    expect(d.database.keySummary).toEqual([
      {
        nickname: 'Work laptop',
        scope: 'this-device-only',
        provider: 'Windows Hello',
        providerKind: 'software',
        // Chrome's local profile store is not tied to a signed-in account.
        accountBound: false,
      },
      {
        nickname: 'My phone',
        scope: 'portable',
        provider: 'Passkey (provider not disclosed)',
        providerKind: 'unknown',
        accountBound: false,
      },
    ]);

    // The report must spell out which key can unlock from another computer —
    // that is the question the labels historically failed to answer.
    const text = formatCredentialDiagnostics(d);
    expect(text).toContain('Work laptop: set up on this device');
    expect(text).toContain('My phone: any computer');
  });

  it('reports a failed profile read distinctly from having no credentials', async () => {
    mocks.getOwnProfileWithKeys.mockRejectedValue(new Error('permission-denied'));
    const d = await collectCredentialDiagnostics(UID);
    expect(d.verdict).toBe('profile-read-failed');
    expect(d.database.readError).toContain('permission-denied');
  });

  it('never throws when every underlying probe fails', async () => {
    mocks.isBiometricAvailable.mockRejectedValue(new Error('boom'));
    mocks.probePrfSupport.mockRejectedValue(new Error('boom'));
    mocks.getBiometricCapabilities.mockRejectedValue(new Error('boom'));
    mocks.getRegisteredHardwareKeys.mockRejectedValue(new Error('boom'));
    const d = await collectCredentialDiagnostics(UID);
    expect(d.capabilities.platformAuthenticatorAvailable).toBe(false);
    expect(d.capabilities.prfSupport).toBe('unknown');
    expect(d.verdict).toBeTruthy();
  });
});

describe('formatCredentialDiagnostics', () => {
  it('renders a pasteable report including the verdict', async () => {
    mocks.getLocalCredentialIds.mockReturnValue(['abcdef0123456789']);
    const text = formatCredentialDiagnostics(await collectCredentialDiagnostics(UID));
    expect(text).toContain('verdict: database-missing-record');
    expect(text).toContain('[server records]');
    expect(text).toContain('[this device]');
  });
});

describe('biometric credentials appear in the key summary', () => {
  it('summarises biometricKeys, not just the hardwareKeys subcollection', async () => {
    // Regression: a credential registered via the biometric path lives in
    // profile.biometricKeys. Summarising only hardwareKeys left "where each key
    // works" empty for the most common setup, while the record was listed
    // directly above it — a self-contradicting report.
    mocks.getOwnProfileWithKeys.mockResolvedValue({
      biometricKeys: {
        '19bf51500896': { aaguid: '08987058cadc4b81b6e130de50dcbe96' },
      },
    });
    mocks.getLocalCredentialIds.mockReturnValue(['19bf51500896']);

    const d = await collectCredentialDiagnostics(UID);
    expect(d.database.keySummary).toHaveLength(1);
    expect(d.database.keySummary[0]).toMatchObject({
      scope: 'this-device-only',
      provider: 'Windows Hello',
    });
    expect(formatCredentialDiagnostics(d)).not.toContain('(no registered keys)');
  });

  it('lists biometric and hardware credentials together', async () => {
    mocks.getOwnProfileWithKeys.mockResolvedValue({
      biometricKeys: { 'bio-1': {} },
    });
    mocks.getRegisteredHardwareKeys.mockResolvedValue([
      { id: 'hw-1', nickname: 'YubiKey', type: 'usb' },
    ]);
    mocks.getLocalCredentialIds.mockReturnValue(['bio-1', 'hw-1']);

    const d = await collectCredentialDiagnostics(UID);
    expect(d.database.keySummary).toHaveLength(2);
    expect(d.database.keySummary.map((k) => k.scope)).toEqual([
      'this-device-only',
      'portable',
    ]);
  });
});

describe('explainWebAuthnError', () => {
  it('does not let NotAllowedError read as a rejected PIN', () => {
    const msg = explainWebAuthnError('NotAllowedError');
    expect(msg).toMatch(/dismissed, timed out, or was refused/i);
    expect(msg).toMatch(/does NOT mean your PIN or fingerprint was wrong/i);
  });

  it('has a fallback for unrecognised errors', () => {
    expect(explainWebAuthnError('SomethingNew')).toMatch(/passphrase always works/i);
  });
});

describe('account-bound credential stores', () => {
  it('flags a store that needs its account signed in, and says so in the report', async () => {
    // iCloud Keychain stands in for any account-managed store (Google Password
    // Manager, 1Password, ...). The browser picks the account and WebAuthn never
    // reports WHICH — so the app can only flag the dependency, not name it.
    mocks.getOwnProfileWithKeys.mockResolvedValue({
      biometricKeys: {
        'acct-1': { nickname: 'Laptop', aaguid: 'ea9b8d664d011d213ce4b6b48cb575d4' },
      },
    });
    mocks.getLocalCredentialIds.mockReturnValue(['acct-1']);

    const d = await collectCredentialDiagnostics(UID);
    expect(d.database.keySummary[0]).toMatchObject({
      provider: 'Google Password Manager',
      accountBound: true,
    });
    expect(formatCredentialDiagnostics(d)).toContain('needs that account signed in');
  });

  it('does not flag a physical key as account-bound', async () => {
    mocks.getRegisteredHardwareKeys.mockResolvedValue([
      { id: 'hw-1', nickname: 'YubiKey', type: 'usb',
        aaguid: 'ee882879721c491397753dfcce97072a' },
    ]);
    mocks.getLocalCredentialIds.mockReturnValue(['hw-1']);

    const d = await collectCredentialDiagnostics(UID);
    expect(d.database.keySummary[0]).toMatchObject({
      provider: 'YubiKey 5 Series',
      accountBound: false,
    });
  });
});

describe('regressions the previous tests masked', () => {
  it('reads hardware-key ids from `id`, the field the app actually stores', async () => {
    // HardwareKeyCredential.id — earlier code read `.credentialId`, which is
    // never present, so hardwareKeyIds was always empty and a security-key user
    // was told their registration had never completed.
    mocks.getRegisteredHardwareKeys.mockResolvedValue([
      { id: 'real-hw-id', nickname: 'YubiKey', type: 'usb' },
    ]);
    mocks.getOwnProfileWithKeys.mockResolvedValue({ biometricKeys: { 'real-hw-id': {} } });
    mocks.getLocalCredentialIds.mockReturnValue(['real-hw-id']);

    const d = await collectCredentialDiagnostics(UID);
    expect(d.database.hardwareKeyIds).toEqual(['real-hw-id']);
    expect(d.verdict).toBe('ok');
  });

  it('does not list a PRF security key twice with conflicting scopes', async () => {
    // A PRF-capable security key writes BOTH a hardwareKeys record and a
    // biometricKeys wrap; the hardwareKeys entry is authoritative for scope.
    mocks.getOwnProfileWithKeys.mockResolvedValue({
      biometricKeys: { 'dup-key': { aaguid: 'ee882879721c491397753dfcce97072a' } },
    });
    mocks.getRegisteredHardwareKeys.mockResolvedValue([
      { id: 'dup-key', nickname: 'YubiKey', type: 'usb',
        aaguid: 'ee882879721c491397753dfcce97072a' },
    ]);
    mocks.getLocalCredentialIds.mockReturnValue(['dup-key']);

    const d = await collectCredentialDiagnostics(UID);
    expect(d.database.keySummary).toHaveLength(1);
    expect(d.database.keySummary[0]).toMatchObject({
      nickname: 'YubiKey',
      scope: 'portable',
    });
  });

  it('reports a biometric record with no aaguid as undisclosed, not as a known store', async () => {
    // Records written before AAGUID persistence have no aaguid; they must not
    // be attributed to any particular provider.
    mocks.getOwnProfileWithKeys.mockResolvedValue({ biometricKeys: { legacy: {} } });
    mocks.getLocalCredentialIds.mockReturnValue(['legacy']);

    const d = await collectCredentialDiagnostics(UID);
    expect(d.database.keySummary[0]).toMatchObject({
      providerKind: 'unknown',
      accountBound: false,
    });
  });
});

describe('dialog offers passphrase only despite a saved passkey', () => {
  it('names a record that does not list this device, instead of reporting ok', async () => {
    // syncLocalCredentialsFromDatabase prunes records not stamped for this
    // device, so the local cache empties and unlock-method detection finds
    // nothing to offer — the user sees a passphrase-only dialog and concludes
    // their passkey was forgotten.
    mocks.getOwnProfileWithKeys.mockResolvedValue({
      biometricKeys: {
        'other-device-cred': { credentialId: 'other-device-cred', deviceIds: ['some-other-device'] },
      },
    });
    mocks.getLocalCredentialIds.mockReturnValue([]);

    const d = await collectCredentialDiagnostics(UID);
    expect(d.local.notStampedForThisDevice).toEqual(['other-device-cred']);
    expect(d.verdict).toBe('not-stamped-for-this-device');
    expect(d.explanation).toMatch(/none of them lists this device/i);
  });

  it('does not flag a record that does list this device', async () => {
    const { getDeviceId } = await import('../../src/utils/deviceId');
    mocks.getOwnProfileWithKeys.mockResolvedValue({
      biometricKeys: { mine: { credentialId: 'mine', deviceIds: [getDeviceId()] } },
    });
    mocks.getLocalCredentialIds.mockReturnValue(['mine']);

    const d = await collectCredentialDiagnostics(UID);
    expect(d.local.notStampedForThisDevice).toEqual([]);
    expect(d.verdict).toBe('ok');
  });

  it('reports a detection failure rather than leaving it invisible', async () => {
    sessionStorage.setItem('sv_unlock_detect_error', JSON.stringify({
      name: 'BackendError', message: 'permission-denied', timestamp: 1,
    }));
    mocks.getOwnProfileWithKeys.mockResolvedValue({ biometricKeys: { a: {} } });
    mocks.getLocalCredentialIds.mockReturnValue(['a']);

    const d = await collectCredentialDiagnostics(UID);
    expect(d.verdict).toBe('unlock-detection-failed');
    expect(formatCredentialDiagnostics(d)).toContain('permission-denied');
    sessionStorage.removeItem('sv_unlock_detect_error');
  });
});

describe('legacy prf-v2 record', () => {
  it('surfaces the extra wrapped copy instead of reporting a plain ok', async () => {
    mocks.getOwnProfileWithKeys.mockResolvedValue({
      biometricKeys: { cur: { credentialId: 'cur' } },
      biometricKey: { version: 'prf-v2', credentialId: 'old' },
    });
    mocks.getLocalCredentialIds.mockReturnValue(['cur']);

    const d = await collectCredentialDiagnostics(UID);
    expect(d.database.hasLegacyBiometricKey).toBe(true);
    expect(d.verdict).toBe('legacy-record-present');
    expect(d.explanation).toMatch(/second wrapped copy/i);
  });

  it('labels a record with no stored aaguid as unrecorded, not unknown', async () => {
    mocks.getOwnProfileWithKeys.mockResolvedValue({
      biometricKeys: { old: { credentialId: 'old' } },
    });
    mocks.getLocalCredentialIds.mockReturnValue(['old']);

    const d = await collectCredentialDiagnostics(UID);
    expect(d.database.keySummary[0].provider).toMatch(/not recorded/i);
  });
});
