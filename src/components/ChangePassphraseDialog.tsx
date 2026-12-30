import React, { useState } from 'react';
import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Button,
  TextField,
  Alert,
  Box,
  Typography,
  IconButton,
  InputAdornment,
} from '@mui/material';
import { Visibility, VisibilityOff, Key } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import PassphraseFields from './PassphraseFields';
import { validatePassphraseComplexity } from '../utils/passwordStrength';
import { reencryptPrivateKey } from '../services/keyManagement';
import { usePassphrase } from '../auth/PassphraseContext';
import { backendService } from '../backend/BackendService';

interface ChangePassphraseDialogProps {
  open: boolean;
  onClose: () => void;
  onSuccess?: () => void;
}

const ChangePassphraseDialog: React.FC<ChangePassphraseDialogProps> = ({
  open,
  onClose,
  onSuccess,
}) => {
  const { t } = useTranslation();
  const user = backendService.auth.getCurrentUser();
  const { setPrivateKey } = usePassphrase();

  const [currentPassphrase, setCurrentPassphrase] = useState('');
  const [newPassphrase, setNewPassphrase] = useState('');
  const [newPassphraseValid, setNewPassphraseValid] = useState(false);

  const [showCurrentPassphrase, setShowCurrentPassphrase] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const handleClose = () => {
    if (loading) return;
    setCurrentPassphrase('');
    setNewPassphrase('');
    setNewPassphraseValid(false);
    setError(null);
    setShowCurrentPassphrase(false);
    onClose();
  };

  const handleChangePassphrase = async () => {
    if (!user) {
      setError('No user logged in');
      return;
    }

    if (!currentPassphrase) {
      setError(t('passphrase.errorEnterCurrent', 'Please enter your current passphrase'));
      return;
    }

    // PassphraseFields enforces the length-tiered policy + confirm-match and
    // reports overall validity; guard on it here before proceeding.
    if (!newPassphraseValid) {
      const complexityErrors = validatePassphraseComplexity(newPassphrase);
      setError(complexityErrors[0] ?? t('passphrase.errorMismatch', 'Please enter and confirm a valid new passphrase'));
      return;
    }

    if (currentPassphrase === newPassphrase) {
      setError(t('passphrase.errorSameAsOld', 'New passphrase must be different from current passphrase'));
      return;
    }

    setLoading(true);
    setError(null);

    try {
      // Decrypt with current passphrase (Argon2id off-thread), re-encrypt with new,
      // verify round-trip, then persist — all centralized in reencryptPrivateKey.
      const privateKeyHex = await reencryptPrivateKey(user.uid, currentPassphrase, newPassphrase);

      // Keep the in-memory session valid with the already-decrypted key
      setPrivateKey(privateKeyHex);

      handleClose();
      onSuccess?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('passphrase.errorChangeFailed', 'Failed to change passphrase. Please try again.'));
    } finally {
      setLoading(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !loading) {
      handleChangePassphrase();
    }
  };

  return (
    <Dialog open={open} onClose={handleClose} maxWidth="sm" fullWidth>
      <DialogTitle>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Key />
          <Typography variant="h6">{t('passphrase.changeTitle', 'Change Passphrase')}</Typography>
        </Box>
      </DialogTitle>

      <DialogContent>
        {loading && (
          <Box sx={{ mb: 2 }}>
            <Typography variant="caption" color="text.secondary">
              {t('passphrase.processing', 'Processing — this may take a few seconds...')}
            </Typography>
          </Box>
        )}

        <Typography variant="body2" color="text.secondary" sx={{ mb: 3 }}>
          {t('passphrase.changeDescription', 'Change the passphrase used to encrypt your private key. You will need the new passphrase the next time you unlock your vault.')}
        </Typography>

        {error && (
          <Alert severity="error" sx={{ mb: 2 }}>
            {error}
          </Alert>
        )}

        <TextField
          fullWidth
          label={t('passphrase.currentPassphrase', 'Current Passphrase')}
          type={showCurrentPassphrase ? 'text' : 'password'}
          value={currentPassphrase}
          onChange={(e) => setCurrentPassphrase(e.target.value)}
          onKeyDown={handleKeyDown}
          disabled={loading}
          autoFocus
          sx={{ mb: 2 }}
          InputProps={{
            endAdornment: (
              <InputAdornment position="end">
                <IconButton onClick={() => setShowCurrentPassphrase(!showCurrentPassphrase)} edge="end" disabled={loading}>
                  {showCurrentPassphrase ? <VisibilityOff /> : <Visibility />}
                </IconButton>
              </InputAdornment>
            ),
          }}
        />

        <PassphraseFields
          value={newPassphrase}
          onChange={setNewPassphrase}
          onValidityChange={setNewPassphraseValid}
          onSubmit={handleChangePassphrase}
          disabled={loading}
        />
      </DialogContent>

      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={handleClose} disabled={loading}>
          {t('common.cancel', 'Cancel')}
        </Button>
        <Button
          onClick={handleChangePassphrase}
          variant="contained"
          disabled={loading || !currentPassphrase || !newPassphraseValid}
        >
          {loading
            ? t('passphrase.changing', 'Changing...')
            : t('passphrase.changeAction', 'Change Passphrase')}
        </Button>
      </DialogActions>
    </Dialog>
  );
};

export default ChangePassphraseDialog;
