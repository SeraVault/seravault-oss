import React, { useState } from 'react';
import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Button,
  Typography,
  Box,
  Alert,
  TextField,
  CircularProgress,
  Divider,
} from '@mui/material';
import { Warning, Shield, InfoOutlined } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';

export interface RevokeCredentialResult {
  rotated: boolean;
  unreachable: string[];
}

interface RevokeCredentialDialogProps {
  open: boolean;
  onClose: () => void;
  /** Resolve with the outcome so the dialog can report what actually happened. */
  onConfirm: (passphrase?: string) => Promise<RevokeCredentialResult>;
  keyNickname: string;
  /** False when the vault is locked — re-securing needs the unlocked private key. */
  canRotate: boolean;
  /** How many other credentials remain. Rotation cannot re-wrap absent ones. */
  otherCredentialCount: number;
}

/**
 * Confirms removal of a hardware key or passkey, and optionally re-secures the
 * vault so the removed credential is cryptographically revoked rather than
 * merely delisted.
 *
 * Why the passphrase is asked for: revocation only becomes cryptographic when
 * the DEK is rotated, and rotating requires a key-encryption key that can reach
 * the current DEK. The credential being removed obviously cannot serve, so the
 * passphrase is the one the user can supply at this moment. Skipping it is a
 * legitimate choice — the key is still removed — so the field is optional and
 * the dialog says plainly what each path does and does not guarantee.
 */
const RevokeCredentialDialog: React.FC<RevokeCredentialDialogProps> = ({
  open,
  onClose,
  onConfirm,
  keyNickname,
  canRotate,
  otherCredentialCount,
}) => {
  const { t } = useTranslation();
  const [passphrase, setPassphrase] = useState('');
  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Rotation re-wraps only the credentials it can rebuild. When others remain,
  // re-securing would lock them out, so it is skipped even with a passphrase.
  const othersBlockRotation = otherCredentialCount > 0;
  const rotationAvailable = canRotate && !othersBlockRotation;

  const reset = () => {
    setPassphrase('');
    setError(null);
  };

  const handleConfirm = async () => {
    setProcessing(true);
    setError(null);
    try {
      const result = await onConfirm(passphrase.trim() || undefined);
      reset();
      onClose();
      return result;
    } catch (err) {
      setError(err instanceof Error ? err.message : t('profile.revokeFailed', 'Failed to remove this key'));
    } finally {
      setProcessing(false);
    }
  };

  const handleClose = () => {
    if (!processing) {
      reset();
      onClose();
    }
  };

  return (
    <Dialog open={open} onClose={handleClose} maxWidth="sm" fullWidth>
      <DialogTitle>
        <Box display="flex" alignItems="center" gap={1}>
          <Warning color="warning" />
          <span>{t('profile.revokeTitle', 'Remove this key?')}</span>
        </Box>
      </DialogTitle>

      <DialogContent>
        <Typography variant="body2" sx={{ mb: 2 }}>
          {t('profile.revokeIntro', {
            defaultValue:
              '"{{name}}" will no longer be able to unlock your vault. Make sure you have another way in — your passphrase or another registered device.',
            name: keyNickname,
          })}
        </Typography>

        <Divider sx={{ my: 2 }} />

        {rotationAvailable && (
          <>
            <Typography variant="subtitle2" gutterBottom sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <Shield fontSize="small" color="primary" />
              {t('profile.revokeRotateHeading', 'Fully revoke this key (recommended)')}
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
              {t('profile.revokeRotateExplain',
                'Enter your passphrase to re-secure your vault. This guarantees the removed key cannot open your vault even if someone kept a copy of its stored data. Leave it blank to simply remove the key.')}
            </Typography>
            <TextField
              fullWidth
              type="password"
              size="small"
              label={t('profile.revokePassphraseLabel', 'Passphrase (optional)')}
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              disabled={processing}
              autoComplete="current-password"
              sx={{ mb: 2 }}
            />
            {!passphrase.trim() && (
              <Alert severity="info" icon={<InfoOutlined />} sx={{ mb: 1 }}>
                {t('profile.revokeSkipNotice',
                  'Without your passphrase the key is still removed and can no longer be used to sign in — but a retained copy of its stored data could still open your vault. Most people are fine skipping this; enter it if the key was lost or stolen.')}
              </Alert>
            )}
          </>
        )}

        {canRotate && othersBlockRotation && (
          <Alert severity="info" icon={<InfoOutlined />}>
            {t('profile.revokeOthersPresent', {
              defaultValue:
                'This key will be removed. Your vault cannot be fully re-secured right now because your {{count}} other registered device(s) would need to be present to be updated — otherwise they would lose access. To fully revoke, remove or re-register those devices as well.',
              count: otherCredentialCount,
            })}
          </Alert>
        )}

        {!canRotate && (
          <Alert severity="info" icon={<InfoOutlined />}>
            {t('profile.revokeLocked',
              'This key will be removed. Unlock your vault first if you also want to re-secure it so the removed key is permanently revoked.')}
          </Alert>
        )}

        {error && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {error}
          </Alert>
        )}
      </DialogContent>

      <DialogActions sx={{ px: 3, py: 2 }}>
        <Button onClick={handleClose} disabled={processing} variant="outlined">
          {t('common.cancel', 'Cancel')}
        </Button>
        <Box sx={{ flex: 1 }} />
        <Button
          variant="contained"
          color="error"
          onClick={handleConfirm}
          disabled={processing}
          startIcon={processing ? <CircularProgress size={16} /> : <Warning />}
        >
          {processing
            ? t('profile.revokeWorkingLabel', 'Removing…')
            : rotationAvailable && passphrase.trim()
              ? t('profile.revokeAndRotateLabel', 'Remove and re-secure')
              : t('profile.revokeLabel', 'Remove key')}
        </Button>
      </DialogActions>
    </Dialog>
  );
};

export default RevokeCredentialDialog;
