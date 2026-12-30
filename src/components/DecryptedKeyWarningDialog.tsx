import React from 'react';
import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Button,
  Typography,
  Box,
  Alert,
  List,
  ListItem,
  ListItemIcon,
  ListItemText,
} from '@mui/material';
import { Warning, Security, Share, Storage } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';

interface DecryptedKeyWarningDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

const DecryptedKeyWarningDialog: React.FC<DecryptedKeyWarningDialogProps> = ({
  open,
  onClose,
  onConfirm,
}) => {
  const { t } = useTranslation();
  return (
    <Dialog 
      open={open} 
      onClose={onClose} 
      maxWidth="md" 
      fullWidth
      PaperProps={{
        sx: {
          borderTop: '4px solid #f44336',
        }
      }}
    >
      <DialogTitle>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, color: '#f44336' }}>
          <Warning sx={{ fontSize: 32 }} />
          <Typography variant="h6" component="div">
            {t('decryptedKey.title', 'Security Warning: Unprotected Key')}
          </Typography>
        </Box>
      </DialogTitle>
      
      <DialogContent>
        <Alert severity="error" sx={{ mb: 3 }}>
          <Typography variant="body1" sx={{ fontWeight: 'bold' }}>
            {t('decryptedKey.alert', 'You are about to download your private key without any protection.')}
          </Typography>
        </Alert>

        <Typography variant="body1" sx={{ mb: 2 }}>
          {t('decryptedKey.intro', 'This creates a file containing your unencrypted private key. Before you continue:')}
        </Typography>

        <List dense>
          <ListItem>
            <ListItemIcon>
              <Security sx={{ color: '#f44336' }} />
            </ListItemIcon>
            <ListItemText 
              primary={t('decryptedKey.access', 'Complete access')}
              secondary={t('decryptedKey.accessDesc', 'Anyone with this file can read all your data without your passphrase')}
            />
          </ListItem>
          
          <ListItem>
            <ListItemIcon>
              <Share sx={{ color: '#f44336' }} />
            </ListItemIcon>
            <ListItemText 
              primary={t('decryptedKey.noProtection', 'No protection')}
              secondary={t('decryptedKey.noProtectionDesc', 'The file is not encrypted or password-protected')}
            />
          </ListItem>
          
          <ListItem>
            <ListItemIcon>
              <Storage sx={{ color: '#f44336' }} />
            </ListItemIcon>
            <ListItemText 
              primary={t('decryptedKey.storage', 'Keep it safe')}
              secondary={t('decryptedKey.storageDesc', 'Store this file somewhere secure and never share it')}
            />
          </ListItem>
        </List>

        <Box sx={{ mt: 3, p: 2, bgcolor: 'info.light', borderRadius: 1 }}>
          <Typography variant="body2" sx={{ fontWeight: 'bold', color: 'info.contrastText', mb: 1 }}>
            {t('decryptedKey.alternative', 'A safer option:')}
          </Typography>
          <Typography variant="body2" sx={{ color: 'info.contrastText' }}>
            {t('decryptedKey.alternativeDesc', 'Download the regular key backup instead. It stays encrypted with your passphrase.')}
          </Typography>
        </Box>
      </DialogContent>
      
      <DialogActions sx={{ p: 3, gap: 1 }}>
        <Button 
          onClick={onClose} 
          variant="outlined"
          size="large"
        >
          {t('common.cancel', 'Cancel')}
        </Button>
        <Button 
          onClick={onConfirm} 
          variant="contained"
          color="error"
          size="large"
          startIcon={<Warning />}
        >
          {t('decryptedKey.confirm', 'I Understand, Download Anyway')}
        </Button>
      </DialogActions>
    </Dialog>
  );
};

export default DecryptedKeyWarningDialog;
