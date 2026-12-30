import React, { useState } from 'react';
import { Box, Typography, Button, Alert, Snackbar, Divider } from '@mui/material';
import { Download, Warning, Key } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import { type UserProfile } from '../database';
import ChangePassphraseDialog from './ChangePassphraseDialog';

interface KeyManagementSectionProps {
  userProfile: UserProfile | null;
  privateKey: string | null;
  onDownloadKey: () => void;
  onDownloadDecryptedKey: () => void;
}

const KeyManagementSection: React.FC<KeyManagementSectionProps> = ({
  userProfile,
  privateKey,
  onDownloadKey,
  onDownloadDecryptedKey,
}) => {
  const { t } = useTranslation();
  const [changePassphraseOpen, setChangePassphraseOpen] = useState(false);
  const [successMessage, setSuccessMessage] = useState(false);

  const hasEncryptedKey = Boolean(
    userProfile?.encryptedPrivateKey &&
    typeof userProfile.encryptedPrivateKey === 'object' &&
    'ciphertext' in userProfile.encryptedPrivateKey
  );

  return (
    <>
      {!privateKey && (
        <Alert severity="info" sx={{ mb: 2 }}>
          {t('keyMgmt.unlockFirst', 'Enter your passphrase to unlock the app first, then you can download your backup.')}
        </Alert>
      )}

      {/* Change Password */}
      <Box sx={{ py: 2 }}>
        <Typography variant="subtitle2" fontWeight="600" gutterBottom>{t('keyMgmt.changePassword', 'Change your passphrase')}</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
          {t('keyMgmt.changePasswordDesc', 'Pick a new passphrase for unlocking the app.')}
        </Typography>
        <Button
          variant="outlined"
          startIcon={<Key />}
          onClick={() => setChangePassphraseOpen(true)}
          disabled={!hasEncryptedKey}
        >
          {t('keyMgmt.changePassword', 'Change your passphrase')}
        </Button>
        {!hasEncryptedKey && (
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
            {t('keyMgmt.noPasswordKey', "Not available — you don't have a passphrase set up.")}
          </Typography>
        )}
      </Box>

      <Divider />

      {/* Download safe backup */}
      <Box sx={{ py: 2 }}>
        <Typography variant="subtitle2" fontWeight="600" gutterBottom>{t('keyMgmt.downloadBackup', 'Download your backup file')}</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
          {t('keyMgmt.downloadBackupDesc', "A file that lets you get back into your account if you're locked out. It's safe to store anywhere — it only works with your passphrase.")}
        </Typography>
        <Button
          variant="outlined"
          startIcon={<Download />}
          onClick={onDownloadKey}
          disabled={!hasEncryptedKey}
        >
          {t('keyMgmt.downloadBackupBtn', 'Download backup file')}
        </Button>
        {!hasEncryptedKey && (
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
            {t('keyMgmt.noPasswordKey', "Not available — you don't have a passphrase set up.")}
          </Typography>
        )}
      </Box>

      <Divider />

      {/* Download unprotected key */}
      <Box sx={{ py: 2 }}>
        <Typography variant="subtitle2" fontWeight="600" gutterBottom>
          {t('keyMgmt.downloadUnprotected', 'Download an unprotected copy')} <Warning sx={{ fontSize: 16, color: 'warning.main', verticalAlign: 'middle', ml: 0.5 }} />
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
          {t('keyMgmt.downloadUnprotectedDesc', "This file is NOT protected by your passphrase — anyone who gets it can open your files. Only use it for emergencies or moving to a new device, keep it somewhere very safe, and never share it.")}
        </Typography>
        <Button
          variant="outlined"
          color="warning"
          startIcon={<Download />}
          onClick={onDownloadDecryptedKey}
          disabled={!privateKey}
        >
          {t('keyMgmt.downloadUnprotectedBtn', 'Download unprotected copy')}
        </Button>
        {!privateKey && (
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
            {t('keyMgmt.unlockAboveFirst', 'Unlock the app above first.')}
          </Typography>
        )}
      </Box>

      <ChangePassphraseDialog
        open={changePassphraseOpen}
        onClose={() => setChangePassphraseOpen(false)}
        onSuccess={() => setSuccessMessage(true)}
      />

      <Snackbar
        open={successMessage}
        autoHideDuration={6000}
        onClose={() => setSuccessMessage(false)}
        message="Passphrase changed successfully! Use your new passphrase next time you unlock."
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      />
    </>
  );
};

export default KeyManagementSection;
