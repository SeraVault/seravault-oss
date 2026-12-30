/**
 * Credential diagnostics — answers "why can't I unlock with my passkey?"
 *
 * Unlock failures in this area are hard to reason about because the truth is
 * split across three places that can disagree:
 *
 *   1. The BROWSER/authenticator — what it will actually do (platform
 *      authenticator present? PRF/hmac-secret available?).
 *   2. DATABASE — the authoritative record of which credentials exist for the
 *      account (`biometricKeys` / legacy `biometricKey`, plus `hardwareKeys`).
 *   3. localStorage — this device's cache of credential IDs.
 *
 * A credential the OS happily prompts for is useless if the database has no
 * matching record (nothing to unwrap), and a database record is useless if the
 * authenticator can't produce PRF output. Either way the user just sees a PIN or
 * fingerprint prompt that "doesn't work", with no indication which layer failed.
 *
 * This module reads all three and reports the disagreement. It is READ-ONLY: it
 * never creates, deletes, or repairs credentials, and never triggers a WebAuthn
 * prompt — so it is safe to run while locked out.
 */
import {
  getWebAuthnDebugState,
  getLocalCredentialIds,
  isBiometricAvailable,
  probePrfSupport,
  getBiometricCapabilities,
} from './biometricAuth';
import { getEnvironmentDescription } from './hardwareKeyAuth';

export type DiagnosticVerdict =
  | 'ok'
  | 'no-credentials-anywhere'
  | 'database-missing-record'
  | 'local-cache-empty'
  | 'prf-unsupported'
  | 'no-platform-authenticator'
  | 'orphaned-hardware-records'
  | 'legacy-record-present'
  | 'not-stamped-for-this-device'
  | 'unlock-detection-failed'
  | 'profile-read-failed';

export interface CredentialDiagnostics {
  environment: {
    hostname: string;
    isSecureContext: boolean;
    userAgent: string;
    platform: string;
  };
  capabilities: {
    platformAuthenticatorAvailable: boolean;
    prfSupport: 'supported' | 'unsupported' | 'unknown';
    details: Record<string, unknown> | null;
  };
  database: {
    readOk: boolean;
    readError: string | null;
    /** Keys of profile.biometricKeys (sanitized credential ids). */
    biometricKeyIds: string[];
    /** True when the legacy single-credential prf-v2 record is present. */
    hasLegacyBiometricKey: boolean;
    hardwareKeyIds: string[];
    /** hardwareKeys entries with no PRF wrap — registered but unable to unlock. */
    orphanedHardwareIds: string[];
    /**
     * Registered keys labelled by where they can be used. This is the
     * distinction users actually care about and the UI historically buried:
     * a 'this-device-only' (platform) credential cannot unlock anywhere else,
     * while a 'portable' (cross-platform) one — a phone via QR, or a security
     * key — works from any computer.
     */
    keySummary: Array<{
      nickname: string;
      scope: 'this-device-only' | 'portable';
      /** Which passkey store holds it, from the AAGUID (may be undisclosed). */
      provider: string;
      /** 'software' = a browser/OS/password-manager store; 'hardware' = a physical key. */
      providerKind: 'software' | 'hardware' | 'unknown';
      /** Stored inside a signed-in account, so it needs that account to stay signed in. */
      accountBound: boolean;
    }>;
  };
  local: {
    credentialIds: string[];
    /** This device's stable id, as stamped into records' deviceIds. */
    deviceId: string;
    /**
     * Credentials whose database record does NOT list this device.
     * syncLocalCredentialsFromDatabase prunes these from the local cache, and
     * unlock-method detection then finds nothing to offer — so the dialog shows
     * passphrase only and the user concludes their passkey was forgotten.
     */
    notStampedForThisDevice: string[];
  };
  /** Why unlock-method detection failed, if the dialog recorded a failure. */
  unlockDetectError: { name: string; message: string; timestamp: number } | null;
  /** Credential ids known locally but absent from the database, and vice versa. */
  mismatch: {
    localOnly: string[];
    databaseOnly: string[];
  };
  lastWebAuthnError: ReturnType<typeof getWebAuthnDebugState>['lastError'];
  verdict: DiagnosticVerdict;
  explanation: string;
}

/**
 * Credential ids are cached in several encodings (hex from platform passkeys,
 * base64/base64url from hardware keys, sanitized map keys in the database), so a
 * raw string comparison reports false mismatches. Normalize to lowercase
 * alphanumerics before comparing — enough to tell "same credential, different
 * encoding" from "genuinely different credential" for reporting purposes.
 */
function normalizeId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function sameSet(a: string[], b: string[]): { aOnly: string[]; bOnly: string[] } {
  const bNorm = new Set(b.map(normalizeId));
  const aNorm = new Set(a.map(normalizeId));
  return {
    aOnly: a.filter((x) => !bNorm.has(normalizeId(x))),
    bOnly: b.filter((x) => !aNorm.has(normalizeId(x))),
  };
}

export async function collectCredentialDiagnostics(
  userId: string
): Promise<CredentialDiagnostics> {
  const debugState = getWebAuthnDebugState(userId);

  // --- Capabilities (no user-visible prompt) ---
  let platformAuthenticatorAvailable = false;
  let prfSupport: 'supported' | 'unsupported' | 'unknown' = 'unknown';
  let capabilityDetails: Record<string, unknown> | null = null;
  try {
    platformAuthenticatorAvailable = await isBiometricAvailable();
  } catch { /* treated as unavailable */ }
  try {
    prfSupport = await probePrfSupport();
  } catch { /* stays 'unknown' */ }
  try {
    capabilityDetails = (await getBiometricCapabilities()) as unknown as Record<string, unknown>;
  } catch { /* optional */ }

  // --- database (authoritative) ---
  // Deliberately uses getOwnProfileWithKeys, NOT getUserProfile: the latter can
  // return a public-only profile with no key material depending on auth timing,
  // which would make this tool report "no credentials" for an account that has
  // them — the exact false negative it exists to rule out.
  let readOk = false;
  let readError: string | null = null;
  let biometricKeyIds: string[] = [];
  let hasLegacyBiometricKey = false;
  let hardwareKeyIds: string[] = [];
  let keySummary: CredentialDiagnostics['database']['keySummary'] = [];
  const notStampedForThisDevice: string[] = [];
  let thisDeviceId = '';
  try {
    const { getDeviceId } = await import('./deviceId');
    thisDeviceId = getDeviceId();
  } catch { /* id unavailable; the stamp check simply reports nothing */ }

  // Surfaced by BiometricPassphraseDialog when method detection throws — that
  // path silently degrades to passphrase-only, which looks identical to having
  // no passkey at all.
  let unlockDetectError: CredentialDiagnostics['unlockDetectError'] = null;
  try {
    const raw = sessionStorage.getItem('sv_unlock_detect_error');
    if (raw) {
      const parsed = JSON.parse(raw);
      unlockDetectError = {
        name: String(parsed?.name || ''),
        message: String(parsed?.message || ''),
        timestamp: Number(parsed?.timestamp || 0),
      };
    }
  } catch { /* ignore malformed payloads */ }
  try {
    const { getOwnProfileWithKeys } = await import('../database');
    const profile = await getOwnProfileWithKeys(userId);
    readOk = true;
    const p = (profile || {}) as Record<string, unknown>;
    const bioKeys = (p.biometricKeys as Record<string, {
      nickname?: string;
      aaguid?: string;
      credentialId?: string;
      deviceIds?: string[];
    }>) || {};

    // Which records claim THIS device. A record with a non-empty deviceIds that
    // omits us gets pruned from the local cache by
    // syncLocalCredentialsFromDatabase, which is enough to make the unlock
    // dialog stop offering device unlock entirely.
    for (const [mapKey, rec] of Object.entries(bioKeys)) {
      const ids = rec?.deviceIds;
      if (Array.isArray(ids) && ids.length > 0 && !ids.includes(thisDeviceId)) {
        notStampedForThisDevice.push(rec?.credentialId || mapKey);
      }
    }
    biometricKeyIds = Object.keys(bioKeys);
    hasLegacyBiometricKey =
      ((p.biometricKey as { version?: string } | undefined)?.version) === 'prf-v2';

    // Credentials registered through the BIOMETRIC path live here, not in the
    // hardwareKeys subcollection. Summarising only hardwareKeys left the
    // "where each key works" section empty for the most common setup — the one
    // case the section exists to explain.
    const { describeAuthenticator } = await import('./hardwareKeyAuth');
    keySummary = Object.entries(bioKeys).map(([mapKey, rec]) => {
      const provider = describeAuthenticator(rec?.aaguid);
      // Records created before AAGUID persistence have no aaguid at all. That is
      // not the same as an authenticator that declined to disclose one, and
      // reporting it as "Unknown Device" reads like a failed lookup.
      const providerName = rec?.aaguid
        ? provider.name
        : 'not recorded (registered before this was tracked)';
      return {
        nickname: rec?.nickname || `Device unlock (${mapKey.slice(0, 8)}…)`,
        // Scope is left undetermined here on purpose. A biometricKeys entry is
        // NOT necessarily device-bound either: synced providers (Google
        // Password Manager, iCloud) replicate the passkey, and whether its PRF
        // output travels with it is provider-dependent and undocumented — so
        // the report words this as "set up on this device", never "only".
        // A biometricKeys entry is also NOT necessarily a platform credential: registering a PRF-capable
        // security key also writes one (HardwareKeySetup -> storePrivateKeyInHardware
        // -> storeBiometricEncryptedKey). Hard-coding 'this-device-only' made a
        // roaming YubiKey appear twice with contradictory scopes. The
        // hardwareKeys pass below carries the authoritative type, so entries
        // already covered there are skipped.
        scope: 'this-device-only' as const,
        provider: providerName,
        providerKind: provider.kind,
        accountBound: provider.accountBound,
      };
    });
  } catch (err) {
    readError = err instanceof Error ? err.message : String(err);
  }

  // Hardware (security) keys live in their own subcollection —
  // users/{uid}/hardwareKeys/credentials — NOT on the profile document. Read
  // them separately; a failure here must not mask a successful profile read.
  try {
    const { getRegisteredHardwareKeys } = await import('./hardwareKeyAuth');
    const keys = await getRegisteredHardwareKeys(userId);
    // HardwareKeyCredential's id field is `id`, not `credentialId` (see the
    // interface in hardwareKeyAuth.ts). Reading the wrong name made this
    // always-empty, so a security-key user was told their registration never
    // completed. Accept either shape defensively.
    hardwareKeyIds = keys
      .map((k) => {
        const rec = k as { id?: string; credentialId?: string };
        return rec.id || rec.credentialId;
      })
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    // type 'internal' means a platform authenticator (Windows Hello, Touch ID)
    // — bound to the machine it was created on. Anything else is roaming and
    // can be used from another computer (phone-over-QR included).
    const { describeAuthenticator } = await import('./hardwareKeyAuth');
    const hardwareEntries = keys.map((k) => {
      const rec = k as { id?: string; credentialId?: string; nickname?: string; type?: string; aaguid?: string };
      const provider = describeAuthenticator(rec.aaguid);
      return {
        id: rec.id || rec.credentialId || '',
        nickname: rec.nickname || '(unnamed)',
        // hardwareKeys records carry the authoritative attachment type.
        scope:
          rec.type === 'internal'
            ? ('this-device-only' as const)
            : ('portable' as const),
        provider: provider.name,
        providerKind: provider.kind,
        accountBound: provider.accountBound,
      };
    });

    // A PRF security key has BOTH a hardwareKeys record and a biometricKeys
    // wrap, so it would otherwise be listed twice with conflicting scopes.
    // The hardwareKeys entry wins — it knows the real attachment type.
    const hardwareNorm = new Set(hardwareEntries.map((h) => normalizeId(h.id)).filter(Boolean));
    const bioOnly = keySummary.filter((_, i) => {
      const id = biometricKeyIds[i];
      return !id || !hardwareNorm.has(normalizeId(id));
    });
    keySummary = bioOnly.concat(
      hardwareEntries.map((h) => ({
        nickname: h.nickname,
        scope: h.scope,
        provider: h.provider,
        providerKind: h.providerKind,
        accountBound: h.accountBound,
      }))
    );
  } catch {
    // Leave empty; the biometric path is the one under investigation here.
  }

  // --- Local cache ---
  const localIds = getLocalCredentialIds(userId);

  // A hardwareKeys record whose credential has no biometricKeys (PRF) wrap is
  // inert: findLocalHardwareCredential skips it, so the key is registered yet
  // never offered — indistinguishable, from the user's side, from the key
  // simply not working.
  const bioNorm = new Set(biometricKeyIds.map(normalizeId));
  const orphanedHardware = hardwareKeyIds.filter((id) => !bioNorm.has(normalizeId(id)));

  const allDatabaseIds = [...biometricKeyIds, ...hardwareKeyIds];
  const { aOnly: localOnly, bOnly: databaseOnly } = sameSet(localIds, allDatabaseIds);

  // --- Verdict, most actionable first ---
  let verdict: DiagnosticVerdict = 'ok';
  let explanation = 'Credential records look consistent.';

  const hasAnyDatabaseRecord =
    biometricKeyIds.length > 0 || hasLegacyBiometricKey || hardwareKeyIds.length > 0;

  if (!readOk) {
    verdict = 'profile-read-failed';
    explanation =
      'Could not read your profile, so credential records could not be checked. ' +
      'This is usually a connectivity or permissions problem, not a passkey problem.';
  } else if (!hasAnyDatabaseRecord && localIds.length === 0) {
    verdict = 'no-credentials-anywhere';
    explanation =
      'No passkey or security-key records exist for this account, on this device or on the server. ' +
      'Any passkey your browser still offers cannot unlock the vault — registration never completed. ' +
      'Unlock with your passphrase, then add device unlock again.';
  } else if (!hasAnyDatabaseRecord && localIds.length > 0) {
    verdict = 'database-missing-record';
    explanation =
      'This device has cached credential ids but the server has no matching record, so there is nothing ' +
      'to unwrap your key with. This is the signature of a registration that appeared to succeed but did ' +
      'not finish saving. Unlock with your passphrase and re-add device unlock.';
  } else if (hasAnyDatabaseRecord && localIds.length === 0 && notStampedForThisDevice.length > 0) {
    // More specific than 'local-cache-empty': we know WHY the cache is empty —
    // the records belong to other devices, so nothing was there to keep.
    verdict = 'not-stamped-for-this-device';
    explanation =
      'Your passkey records exist, but none of them lists this device, so the unlock screen does not ' +
      'offer device unlock here. This happens when the credential was registered on another device, or ' +
      'when this device\'s id changed (browser storage cleared, or a different browser profile). ' +
      'Unlock with your passphrase, then add device unlock again on this device.';
  } else if (hasAnyDatabaseRecord && localIds.length === 0) {
    verdict = 'local-cache-empty';
    explanation =
      'The server has credential records but this device has no local cache of them (often cleared by ' +
      'the browser). Discoverable-passkey unlock should still work; if it does not, use your passphrase.';
  } else if (unlockDetectError) {
    verdict = 'unlock-detection-failed';
    explanation =
      'The unlock screen could not work out which methods you have, so it fell back to offering only ' +
      `your passphrase. The underlying error was: ${unlockDetectError.message}. Your credential records ` +
      'are still intact — this is a lookup failure, not a lost passkey.';
  } else if (orphanedHardware.length > 0) {
    verdict = 'orphaned-hardware-records';
    explanation =
      `${orphanedHardware.length} security key(s) are registered but have no encrypted copy of your ` +
      'key attached, so they cannot unlock anything and are never offered on the unlock screen. ' +
      'This happens when registration was interrupted after the key was saved but before the ' +
      'encrypted copy was written. Remove them under Ways to Unlock and add them again.';
  } else if (hasLegacyBiometricKey) {
    verdict = 'legacy-record-present';
    explanation =
      'Everything works, but your account still holds an old-format (prf-v2) copy of your encrypted ' +
      'key alongside the current ones. It is a second wrapped copy that an older credential can still ' +
      'open. Nothing is broken and you are not at immediate risk — but if you no longer use whichever ' +
      'authenticator created it, remove that unlock method under Security so the old copy is cleared.';
  } else if (prfSupport === 'unsupported') {
    verdict = 'prf-unsupported';
    explanation =
      'This browser or device cannot produce the PRF/hmac-secret output SeraVault derives its key from, ' +
      'so device unlock cannot work here even though a passkey exists. Use your passphrase.';
  } else if (!platformAuthenticatorAvailable && biometricKeyIds.length > 0) {
    verdict = 'no-platform-authenticator';
    explanation =
      'Device-unlock records exist for this account, but this device reports no platform authenticator ' +
      '(fingerprint / face / Windows Hello). The records likely belong to a different device.';
  }

  return {
    environment: {
      hostname: debugState.hostname,
      isSecureContext: debugState.isSecureContext,
      userAgent: debugState.userAgent,
      platform: getEnvironmentDescription(),
    },
    capabilities: {
      platformAuthenticatorAvailable,
      prfSupport,
      details: capabilityDetails,
    },
    database: {
      readOk,
      readError,
      biometricKeyIds,
      hasLegacyBiometricKey,
      hardwareKeyIds,
      orphanedHardwareIds: orphanedHardware,
      keySummary,
    },
    local: { credentialIds: localIds, deviceId: thisDeviceId, notStampedForThisDevice },
    unlockDetectError,
    mismatch: { localOnly, databaseOnly },
    lastWebAuthnError: debugState.lastError,
    verdict,
    explanation,
  };
}

/**
 * Plain-language gloss for a WebAuthn error name.
 *
 * NotAllowedError matters most: the browser uses it for "user cancelled", "the
 * prompt timed out", AND several refusals it declines to distinguish for
 * privacy reasons. Users read a dismissed or expired prompt as "my PIN was
 * wrong", which sends them looking in entirely the wrong place.
 */
export function explainWebAuthnError(name: string): string {
  switch (name) {
    case 'NotAllowedError':
      return 'Meaning: the unlock prompt was dismissed, timed out, or was refused by the browser. ' +
        'It does NOT mean your PIN or fingerprint was wrong — the browser does not tell us which happened. ' +
        'Try again and complete the prompt within a minute.';
    case 'InvalidStateError':
      return 'Meaning: this authenticator is already registered for your account.';
    case 'NotSupportedError':
      return 'Meaning: this browser or authenticator cannot do what SeraVault needs. Use your passphrase.';
    case 'SecurityError':
      return 'Meaning: the page origin was not valid for this credential (check the site address).';
    case 'AbortError':
      return 'Meaning: the request was cancelled before it finished.';
    default:
      return 'Meaning: an unexpected authenticator error. Your passphrase always works as a fallback.';
  }
}

/**
 * Plain-language gloss for WHERE an unlock failed.
 *
 * The stage distinguishes failures that look identical to the user: the
 * authenticator refusing to sign, versus signing fine and the key still not
 * decrypting. They have completely different fixes.
 */
export function explainUnlockStage(stage: string): string {
  if (stage.startsWith('deviceUnlock/discoverable')) {
    return 'Stage: the browser was asked to pick any registered key for this account. ' +
      'Reaching here usually means no saved record matched the key that answered.';
  }
  if (stage.startsWith('deviceUnlock/direct')) {
    return 'Stage: a specific saved credential was requested. If the key answered but ' +
      'unlocking still failed, the saved record does not match this key — remove that ' +
      'entry and add it again.';
  }
  if (stage.startsWith('hardware/local')) {
    return 'Stage: unlocking with the copy stored for this device. If the key answered ' +
      'but the vault did not open, that stored copy is stale — remove the entry and add it again.';
  }
  if (stage.startsWith('runPrfAssertion')) {
    return 'Stage: the authenticator was asked to sign and produce its secret.';
  }
  return `Stage: ${stage}`;
}

/**
 * Human-readable report suitable for pasting into a bug report.
 * Credential ids are truncated — they are not secrets, but full ids add noise.
 */
export function formatCredentialDiagnostics(d: CredentialDiagnostics): string {
  const short = (ids: string[]) =>
    ids.length ? ids.map((i) => `${i.slice(0, 12)}…`).join(', ') : '(none)';

  return [
    '=== SeraVault credential diagnostics ===',
    `verdict: ${d.verdict}`,
    `-> ${d.explanation}`,
    '',
    '[environment]',
    `  host:           ${d.environment.hostname}`,
    `  secure context: ${d.environment.isSecureContext}`,
    `  platform:       ${d.environment.platform}`,
    `  userAgent:      ${d.environment.userAgent}`,
    '',
    '[capabilities]',
    `  platform authenticator: ${d.capabilities.platformAuthenticatorAvailable}`,
    `  PRF support:            ${d.capabilities.prfSupport}`,
    '',
    '[server records]',
    `  read ok:        ${d.database.readOk}${d.database.readError ? ` (${d.database.readError})` : ''}`,
    `  biometricKeys:  ${short(d.database.biometricKeyIds)}`,
    `  legacy prf-v2:  ${d.database.hasLegacyBiometricKey}`,
    `  hardwareKeys:   ${short(d.database.hardwareKeyIds)}`,
    `  orphaned:       ${short(d.database.orphanedHardwareIds)}${
      d.database.orphanedHardwareIds.length ? '  <- registered but cannot unlock' : ''
    }`,
    '',
    '[where each key works]',
    ...(d.database.keySummary.length
      ? d.database.keySummary.map(
          (k) =>
            `  ${k.nickname}: ${
              k.scope === 'portable'
                ? 'any computer (phone via QR, or security key)'
                : 'set up on this device (may follow a synced passkey — provider-dependent)'
            } — held by ${k.provider}${
              k.accountBound ? ' (needs that account signed in)' : ''
            }`
        )
      : ['  (no registered keys)']),
    '',
    '[this device]',
    `  device id:      ${d.local.deviceId || '(unavailable)'}`,
    `  cached ids:     ${short(d.local.credentialIds)}`,
    `  not stamped for this device: ${short(d.local.notStampedForThisDevice)}`,
    '',
    '[mismatch]',
    `  local only:     ${short(d.mismatch.localOnly)}`,
    `  server only:    ${short(d.mismatch.databaseOnly)}`,
    '',
    '[unlock method detection]',
    d.unlockDetectError
      ? `  FAILED: ${d.unlockDetectError.name} — ${d.unlockDetectError.message}\n` +
        '  This is why the unlock dialog offered only your passphrase.'
      : '  (no failure recorded this session)',
    '',
    '[last WebAuthn error]',
    d.lastWebAuthnError
      ? `  ${d.lastWebAuthnError.stage}: ${d.lastWebAuthnError.name} — ${d.lastWebAuthnError.message}`
      : '  (none recorded this session)',
    ...(d.lastWebAuthnError
      ? [
          '  ' + explainWebAuthnError(d.lastWebAuthnError.name),
          '  ' + explainUnlockStage(d.lastWebAuthnError.stage),
        ]
      : []),
  ].join('\n');
}
