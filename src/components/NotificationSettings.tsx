import React, { useState, useEffect } from 'react';
import {
  Box,
  Typography,
  Switch,
  FormControlLabel,
  Alert,
  Button,
  Card,
  CardContent,
  Chip,
} from '@mui/material';
import { Notifications, NotificationsOff, NotificationsActive } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import { PushService } from '../services/pushService';
import { IS_IOS_APP } from '../utils/platform';
import { useAuth } from '../auth/AuthContext';

export const NotificationSettings: React.FC = () => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const [notificationsEnabled, setNotificationsEnabled] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission>('default');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // Check initial state
  useEffect(() => {
    if (user?.uid) {
      const enabled = localStorage.getItem(`notifications_${user.uid}`) !== 'false';
      setNotificationsEnabled(enabled);
      setPermission(PushService.getPermissionStatus());
    }
  }, [user]);

  const handleToggle = async (event: React.ChangeEvent<HTMLInputElement>) => {
    if (!user?.uid) return;

    setLoading(true);
    setError(null);
    setSuccess(null);

    try {
      const enabled = event.target.checked;

      if (enabled) {
        // Enable notifications
        if (!PushService.isSupported()) {
          setError(t('pushNotifications.unsupported', "This browser doesn't support push notifications"));
          setLoading(false);
          return;
        }

        // Initialize push and request permission
        const token = await PushService.initialize(user.uid);

        if (token) {
          setNotificationsEnabled(true);
          localStorage.setItem(`notifications_${user.uid}`, 'true');
          setPermission('granted');
          setSuccess(t('pushNotifications.enabledSuccess', 'Push notifications are on.'));
        } else {
          setError(t('pushNotifications.enableFailed', "Couldn't turn on notifications. Check your browser permissions."));
        }
      } else {
        // Disable notifications
        await PushService.unregister(user.uid);
        setNotificationsEnabled(false);
        localStorage.setItem(`notifications_${user.uid}`, 'false');
        setSuccess(t('pushNotifications.disabledSuccess', 'Push notifications are off.'));
      }
    } catch (err) {
      console.error('Error toggling notifications:', err);
      setError(t('pushNotifications.updateFailed', "Couldn't change the notification setting. Please try again."));
    } finally {
      setLoading(false);
    }
  };

  const handleRequestPermission = async () => {
    if (!user?.uid) return;

    setLoading(true);
    setError(null);

    try {
      const newPermission = await PushService.requestPermission();
      setPermission(newPermission);

      if (newPermission === 'granted') {
        const token = await PushService.initialize(user.uid);
        if (token) {
          setNotificationsEnabled(true);
          localStorage.setItem(`notifications_${user.uid}`, 'true');
          setSuccess(t('pushNotifications.enabledSuccess', 'Push notifications are on.'));
        }
      } else {
        setError(t('pushNotifications.denied', 'Notifications were not allowed. You can allow them in your browser settings.'));
      }
    } catch (err) {
      console.error('Error requesting permission:', err);
      setError(t('pushNotifications.updateFailed', "Couldn't change the notification setting. Please try again."));
    } finally {
      setLoading(false);
    }
  };

  if (IS_IOS_APP || !PushService.isSupported()) {
    return (
      <Card>
        <CardContent>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
            <NotificationsOff color="disabled" />
            <Box>
              <Typography variant="h6">{t('pushNotifications.unsupportedTitle', 'Push Notifications Not Supported')}</Typography>
              <Typography variant="body2" color="text.secondary">
                {IS_IOS_APP
                  ? t('pushNotifications.iosManaged', 'Push notifications are managed in the iOS app settings')
                  : t('pushNotifications.unsupported', "This browser doesn't support push notifications")
                }
              </Typography>
            </Box>
          </Box>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardContent>
        <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 2 }}>
          {notificationsEnabled ? (
            <NotificationsActive color="primary" />
          ) : (
            <Notifications color="action" />
          )}
          
          <Box sx={{ flex: 1 }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, mb: 1 }}>
              <Typography variant="h6">{t('pushNotifications.title', 'Push Notifications')}</Typography>
              {permission === 'granted' && (
                <Chip label={t('common.enabled', 'Enabled')} color="success" size="small" />
              )}
              {permission === 'denied' && (
                <Chip label={t('common.blocked', 'Blocked')} color="error" size="small" />
              )}
              {permission === 'default' && (
                <Chip label={t('common.notSet', 'Not Set')} size="small" />
              )}
            </Box>

            <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
              {t('pushNotifications.description', 'Get notified about new messages even when the app is closed')}
            </Typography>

            <FormControlLabel
              control={
                <Switch
                  checked={notificationsEnabled}
                  onChange={handleToggle}
                  disabled={loading || permission === 'denied'}
                />
              }
              label={notificationsEnabled ? t('pushNotifications.on', 'Notifications on') : t('pushNotifications.off', 'Notifications off')}
            />

            {permission === 'denied' && (
              <Alert severity="warning" sx={{ mt: 2 }}>
                {t('pushNotifications.blockedHelp', 'Notifications are blocked in your browser. Allow them in your browser settings, then refresh the page.')}
              </Alert>
            )}

            {permission === 'default' && !notificationsEnabled && (
              <Box sx={{ mt: 2 }}>
                <Button
                  variant="outlined"
                  onClick={handleRequestPermission}
                  disabled={loading}
                  startIcon={<Notifications />}
                >
                  {t('pushNotifications.enable', 'Enable Push Notifications')}
                </Button>
              </Box>
            )}

            {error && (
              <Alert severity="error" sx={{ mt: 2 }} onClose={() => setError(null)}>
                {error}
              </Alert>
            )}

            {success && (
              <Alert severity="success" sx={{ mt: 2 }} onClose={() => setSuccess(null)}>
                {success}
              </Alert>
            )}

            <Box sx={{ mt: 2 }}>
              <Typography variant="caption" color="text.secondary">
                <strong>{t('pushNotifications.howTitle', 'How it works:')}</strong> {t('pushNotifications.howDesc', 'You get a browser notification for each new chat message, even if the app is closed or minimized. Click it to open the chat.')}
              </Typography>
            </Box>
          </Box>
        </Box>
      </CardContent>
    </Card>
  );
};
