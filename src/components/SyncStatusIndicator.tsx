import React, { useEffect, useState } from 'react';
import { Box, Chip, CircularProgress, Tooltip } from '@mui/material';
import CloudOffIcon from '@mui/icons-material/CloudOff';
import CloudSyncIcon from '@mui/icons-material/CloudSync';
import { useTranslation } from 'react-i18next';
import {
  offlineUploadManager,
  type SyncStatus,
} from '../services/offlineUploadManager';

/**
 * Small fixed-position indicator showing pending offline uploads and sync state.
 * Hidden entirely when there's nothing pending and no sync in progress.
 */
const SyncStatusIndicator: React.FC = () => {
  const { t } = useTranslation();
  const [status, setStatus] = useState<SyncStatus>(offlineUploadManager.getStatus());
  const [online, setOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  useEffect(() => {
    const unsub = offlineUploadManager.addStatusListener(setStatus);
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      unsub();
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  // Nothing to show.
  if (status.pending === 0 && !status.syncing) return null;

  let icon: React.ReactNode;
  let label: string;
  let color: 'default' | 'warning' | 'info' = 'default';

  if (status.syncing) {
    icon = <CircularProgress size={14} sx={{ color: 'inherit' }} />;
    label = t('sync.syncing', 'Syncing {{count}}…', { count: status.pending });
    color = 'info';
  } else if (!online) {
    icon = <CloudOffIcon fontSize="small" />;
    label = t('sync.pendingOffline', '{{count}} waiting to sync', { count: status.pending });
    color = 'warning';
  } else {
    icon = <CloudSyncIcon fontSize="small" />;
    label = t('sync.pending', '{{count}} to sync', { count: status.pending });
    color = 'info';
  }

  return (
    <Box
      sx={{
        position: 'fixed',
        bottom: 16,
        right: 16,
        zIndex: (theme) => theme.zIndex.snackbar,
      }}
    >
      <Tooltip
        title={
          !online
            ? t('sync.pendingOfflineHelp', "Files you added while offline will upload automatically when you're back online.")
            : t('sync.pendingHelp', 'Uploading files that were added while offline…')
        }
      >
        <Chip icon={icon as any} label={label} color={color} size="small" sx={{ boxShadow: 2 }} />
      </Tooltip>
    </Box>
  );
};

export default SyncStatusIndicator;
