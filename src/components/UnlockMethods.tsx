/**
 * One card for every way the vault can be unlocked.
 *
 * Replaces the split Biometric / Hardware Keys cards. Those read two different
 * collections independently, so a credential registered through the hardware
 * flow — which writes to BOTH — appeared twice, with the two rows disagreeing
 * about where it works. Users could not tell they were looking at one key.
 *
 * Registration goes through registerHardwareKey for every method, so each
 * credential gets a hardwareKeys record alongside its PRF wrap. That record is
 * the only place the real attachment type is stored; without it the UI has to
 * report scope as "unknown" (see listUnlockMethods).
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
  Box,
  Button,
  Alert,
  AlertTitle,
  Typography,
  List,
  ListItem,
  ListItemText,
  Chip,
  CircularProgress,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  TextField,
} from '@mui/material';
import { Add, Fingerprint, Warning } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../auth/AuthContext';
import { usePassphrase } from '../auth/PassphraseContext';
import {
  listUnlockMethods,
  removeUnlockMethod,
  repairUnlockMethod,
  type UnlockMethodEntry,
} from '../utils/unlockMethods';
import { rememberUnlockMethod } from '../services/unlockOrchestrator';
import { registerHardwareKey, storePrivateKeyInHardware } from '../utils/hardwareKeyAuth';
import { probePrfSupport } from '../utils/biometricAuth';
import { unlockWithBiometric } from '../services/unlockOrchestrator';
import RevokeCredentialDialog from './RevokeCredentialDialog';

const UnlockMethods: React.FC = () => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { privateKey } = usePassphrase();

  const [methods, setMethods] = useState<UnlockMethodEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [prfSupport, setPrfSupport] = useState<'supported' | 'unsupported' | 'unknown'>('unknown');

  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [nickname, setNickname] = useState('');
  // Which kind of authenticator to request. This is plain WebAuthn and works in
  // any browser that implements it; what varies is the DEFAULT. Several
  // browsers answer an unconstrained request with their own passkey store
  // (Chrome/Android -> Google Password Manager, Safari -> iCloud Keychain), so
  // reaching a plugged-in USB key needs an explicit cross-platform request
  // rather than relying on the browser's picker to offer it.
  const [addKind, setAddKind] = useState<'any' | 'cross-platform' | 'platform'>('any');
  const [revoking, setRevoking] = useState<UnlockMethodEntry | null>(null);

  const refresh = useCallback(async () => {
    if (!user) return;
    setMethods(await listUnlockMethods(user.uid));
  }, [user]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const support = await probePrfSupport();
        if (!cancelled) setPrfSupport(support);
        await refresh();
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [user, refresh]);

  const handleAdd = async () => {
    if (!user || !privateKey) return;
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      // 'any' omits authenticatorAttachment entirely, which is what makes the
      // browser show its full picker (this device / phone via QR / security
      // key). Passing 'cross-platform' here restricted it to roaming
      // authenticators, so a USB key's PIN prompt fired immediately with no
      // choice offered — the opposite of the single-button design.
      const { keyData, signature, prfOutput } = await registerHardwareKey(
        user.uid,
        user.email || user.uid,
        nickname.trim() || undefined,
        addKind
      );
      await storePrivateKeyInHardware(
        keyData.id, privateKey, user.uid, signature,
        keyData.type === 'internal', prfOutput
      );
      rememberUnlockMethod(user.uid, 'hardware'); // offer the new method first next time
      setAddDialogOpen(false);
      setNickname('');
      setAddKind('any');
      await refresh();
      setSuccess(t('unlock.addedOk', 'Unlock method added.'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRepair = async (entry: UnlockMethodEntry) => {
    if (!user || !privateKey) return;
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      await repairUnlockMethod(user.uid, entry, privateKey);
      await refresh();
      setSuccess(t('unlock.repairedOk',
        'Fixed — this key can now unlock your vault again.'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleTest = async () => {
    if (!user) return;
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      const unlocked = await unlockWithBiometric(user.uid, { interactive: true });
      if (privateKey && unlocked !== privateKey) {
        throw new Error(
          t('unlock.testMismatch',
            'It unlocked, but returned a different key than the one in use. Remove this method and add it again.')
        );
      }
      setSuccess(t('unlock.testOk', 'Unlock works on this device.'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmRemove = async (passphrase?: string) => {
    if (!user || !revoking) return { rotated: false, unreachable: [] };
    const result = await removeUnlockMethod(
      user.uid,
      revoking,
      privateKey && passphrase
        ? { privateKeyHex: privateKey, opener: { kind: 'passphrase' as const, passphrase }, passphrase }
        : undefined
    );
    setRevoking(null);
    await refresh();
    setSuccess(
      result.rotated
        ? t('profile.revokeSuccessRotated',
            'Key removed and your vault re-secured — the removed key can no longer unlock it.')
        : result.unreachable.length > 0
          ? t('profile.revokeSuccessNotRotated',
              'Key removed. Your vault was not re-secured because your other registered devices were not present to be updated — remove or re-register them for full revocation.')
          : t('profile.revokeSuccess', 'Key removed successfully')
    );
    return result;
  };

  const scopeLabel = (m: UnlockMethodEntry) => {
    if (m.scope === 'this-device') return t('unlock.scopeThisDevice', 'Set up on this device');
    if (m.scope === 'portable') return t('unlock.scopePortable', 'Any computer');
    return t('unlock.scopeUnknown', 'Scope not recorded');
  };

  return (
    <Box>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        {t('unlock.intro',
          'Every way you can unlock this vault, besides your passphrase. Your passphrase always works and cannot be removed here.')}
      </Typography>

      {error && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError(null)}>{error}</Alert>}
      {success && <Alert severity="success" sx={{ mb: 2 }} onClose={() => setSuccess(null)}>{success}</Alert>}

      {!privateKey && (
        <Alert severity="warning" icon={<Warning />} sx={{ mb: 2 }}>
          {t('unlock.lockedHint',
            'Unlock with your passphrase first to add or re-secure an unlock method.')}
        </Alert>
      )}

      {prfSupport === 'unsupported' && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          <AlertTitle>{t('unlock.prfUnsupportedTitle', "This browser can't do device unlock")}</AlertTitle>
          {t('unlock.prfUnsupportedBody',
            'It cannot produce the secret SeraVault needs to protect your key. Your passphrase still works, and a security key may work on another browser.')}
        </Alert>
      )}

      {loading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}>
          <CircularProgress size={24} />
        </Box>
      ) : methods.length === 0 ? (
        <Alert severity="info" sx={{ mb: 2 }}>
          {t('unlock.none', 'No unlock methods yet — you unlock with your passphrase.')}
        </Alert>
      ) : (
        <List dense disablePadding sx={{ mb: 2 }}>
          {methods.map((m) => (
            <ListItem
              key={m.mapKey}
              divider
              secondaryAction={
                <Box sx={{ display: 'flex', gap: 1 }}>
                  {m.orphaned && (
                    <Button size="small" variant="contained" disabled={busy || !privateKey}
                            onClick={() => handleRepair(m)}>
                      {t('unlock.repair', 'Repair')}
                    </Button>
                  )}
                  <Button size="small" color="error" disabled={busy}
                          onClick={() => setRevoking(m)}>
                    {t('common.remove', 'Remove')}
                  </Button>
                </Box>
              }
            >
              <ListItemText
                primary={
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                    <span>{m.name}</span>
                    <Chip size="small" label={scopeLabel(m)}
                          color={m.scope === 'portable' ? 'primary' : 'default'} />
                    {m.onThisDevice && !m.orphaned && (
                      <Chip size="small" variant="outlined"
                            label={t('unlock.registeredHere', 'Registered here')} />
                    )}
                    {m.orphaned && (
                      <Chip size="small" color="warning"
                            label={t('unlock.orphaned', "Can't unlock — re-add")} />
                    )}
                  </Box>
                }
                secondary={
                  m.orphaned
                    ? t('unlock.orphanedNote',
                        "This key is registered but has no encrypted copy of your key attached, so it cannot unlock your vault. Click Repair (with your vault unlocked) to fix it in one touch of the key.")
                    : m.accountBound
                    ? t('unlock.accountBoundNote', {
                        defaultValue: 'In {{provider}} — works while you stay signed into that account',
                        provider: m.provider,
                      })
                    : m.provider
                }
              />
            </ListItem>
          ))}
        </List>
      )}

      <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap' }}>
        <Button
          variant="contained"
          startIcon={<Add />}
          disabled={busy || !privateKey || prfSupport === 'unsupported'}
          onClick={() => setAddDialogOpen(true)}
        >
          {t('unlock.add', 'Add unlock method')}
        </Button>
        {methods.some((m) => !m.orphaned) && (
          <Button variant="outlined" startIcon={<Fingerprint />} disabled={busy} onClick={handleTest}>
            {busy ? t('unlock.testing', 'Testing…') : t('unlock.test', 'Test unlock now')}
          </Button>
        )}
      </Box>

      <Dialog open={addDialogOpen} onClose={() => !busy && setAddDialogOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle>{t('unlock.addTitle', 'Add an unlock method')}</DialogTitle>
        <DialogContent>
          <Typography variant="body2" sx={{ mb: 2 }}>
            {t('unlock.addBody',
              'Your browser will ask how you want to unlock: this device (fingerprint, face, or PIN), your phone via a QR code, or a security key. Pick whichever suits you.')}
          </Typography>
          <Alert severity="info" sx={{ mb: 2 }}>
            {t('profile.pinHeadsUpBody',
              "The PIN box that appears next comes from your device or browser, not from SeraVault. If you have never set one up, that box is asking you to CREATE a PIN — not to type an existing one. Write down whatever you enter: you will need that same PIN every time you unlock, and SeraVault cannot look it up or reset it for you.")}
          </Alert>
          <Typography variant="subtitle2" sx={{ mb: 1 }}>
            {t('unlock.kindLabel', 'What do you want to use?')}
          </Typography>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, mb: 2 }}>
            {([
              ['any', t('unlock.kindAny', 'Let my browser ask'),
                t('unlock.kindAnyHint', 'Offers whatever this browser supports. Many browsers go straight to their own saved-passkey store.')],
              ['cross-platform', t('unlock.kindKey', 'A security key or my phone'),
                t('unlock.kindKeyHint', 'A USB/NFC key such as a YubiKey, or your phone via a QR code. Choose this to reach a plugged-in key in any browser.')],
              ['platform', t('unlock.kindDevice', 'This device'),
                t('unlock.kindDeviceHint', "This computer's fingerprint, face, or PIN. Works only here.")],
            ] as const).map(([value, label, hint]) => (
              <Button
                key={value}
                fullWidth
                variant={addKind === value ? 'contained' : 'outlined'}
                onClick={() => setAddKind(value)}
                disabled={busy}
                sx={{ justifyContent: 'flex-start', textAlign: 'left', flexDirection: 'column', alignItems: 'flex-start', py: 1 }}
              >
                <Typography variant="body2" fontWeight="600">{label}</Typography>
                <Typography variant="caption" sx={{ opacity: 0.8, textTransform: 'none' }}>
                  {hint}
                </Typography>
              </Button>
            ))}
          </Box>

          <TextField
            fullWidth autoFocus
            label={t('unlock.nickname', 'Name (optional)')}
            placeholder={t('unlock.nicknamePlaceholder', 'e.g. My phone, Work laptop, YubiKey')}
            value={nickname}
            onChange={(e) => setNickname(e.target.value)}
            disabled={busy}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setAddDialogOpen(false)} disabled={busy}>
            {t('profile.cancel', 'Cancel')}
          </Button>
          <Button variant="contained" onClick={handleAdd} disabled={busy}
                  startIcon={busy ? <CircularProgress size={16} /> : <Add />}>
            {busy ? t('unlock.adding', 'Waiting for your browser — if your key starts blinking, touch it.') : t('unlock.continue', 'Continue')}
          </Button>
        </DialogActions>
      </Dialog>

      <RevokeCredentialDialog
        open={!!revoking}
        onClose={() => setRevoking(null)}
        onConfirm={handleConfirmRemove}
        keyNickname={revoking?.name || ''}
        canRotate={!!privateKey}
        // Rotation cannot re-wrap credentials that are not present, so the
        // dialog must know how many others remain. Orphaned entries are
        // excluded: they hold NO wrap, so there is nothing of theirs to
        // re-wrap and they cannot block a re-secure — counting them hid the
        // passphrase field exactly when rotation would have worked.
        otherCredentialCount={
          revoking
            ? methods.filter((m) => m.mapKey !== revoking.mapKey && !m.orphaned).length
            : 0
        }
      />
    </Box>
  );
};

export default UnlockMethods;
