import React, { useEffect, useState } from 'react';
import { Box, Tooltip } from '@mui/material';
import CloudDoneIcon from '@mui/icons-material/CloudDone';
import CloudOffIcon from '@mui/icons-material/CloudOff';
import { useTranslation } from 'react-i18next';

/**
 * Tiny always-present online/offline indicator for the top bar.
 * Subtle (muted) when online; clearly highlighted when offline.
 */
const ConnectionStatusIndicator: React.FC = () => {
  const { t } = useTranslation();
  const [online, setOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  return (
    <Tooltip
      title={
        online
          ? t('connection.online', 'Online')
          : t('connection.offline', "Offline — changes sync when you reconnect")
      }
    >
      <Box
        aria-label={online ? t('connection.online', 'Online') : t('connection.offline', 'Offline')}
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          px: 0.5,
          color: online ? 'text.disabled' : 'warning.main',
        }}
      >
        {online ? <CloudDoneIcon fontSize="small" /> : <CloudOffIcon fontSize="small" />}
      </Box>
    </Tooltip>
  );
};

export default ConnectionStatusIndicator;
