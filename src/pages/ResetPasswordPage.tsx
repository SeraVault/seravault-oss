import React, { useState } from 'react';
import { Link as RouterLink, useNavigate, useSearchParams } from 'react-router-dom';
import { Alert, Button, Container, Paper, Stack, TextField, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import { backendService } from '../backend/BackendService';
import { validatePasswordComplexity } from '../utils/passwordStrength';

/** Where the link in a password reset mail leads (Supabase only). */
const ResetPasswordPage: React.FC = () => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token_hash');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const linkInvalid = t('auth.resetLinkInvalid', 'This link has expired or was already used. Request a new one from the sign-in page.');

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    const problems = validatePasswordComplexity(password);
    if (problems.length) return setError(problems.join(' '));
    if (password !== confirm) return setError(t('profile.newPasswordsDoNotMatch', 'New passwords do not match'));
    setSaving(true);
    setError(null);
    try {
      await backendService.auth.completePasswordReset(token!, password);
      navigate('/', { replace: true });
    } catch (err) {
      const { code, message } = err as { code?: string; message?: string };
      setError(code === 'auth/invalid-verification-code' ? linkInvalid : message ?? linkInvalid);
      setSaving(false);
    }
  };

  return (
    <Container maxWidth="xs" sx={{ mt: 8 }}>
      <Paper elevation={3} sx={{ p: 4 }}>
        <Stack component="form" spacing={2} onSubmit={save}>
          <Typography variant="h5" component="h1">{t('auth.newPasswordTitle', 'Choose a new password')}</Typography>
          {(error || !token) && <Alert severity="error">{error ?? linkInvalid}</Alert>}
          {token && (
            <>
              <Typography variant="body2" color="text.secondary">
                {t('auth.resetKeepsPassphrase', 'This changes how you sign in. Your vault passphrase stays the same.')}
              </Typography>
              <TextField type="password" autoComplete="new-password" required label={t('auth.newPassword', 'New Password')}
                value={password} onChange={e => setPassword(e.target.value)} />
              <TextField type="password" autoComplete="new-password" required label={t('auth.confirmPassword', 'Confirm Password')}
                value={confirm} onChange={e => setConfirm(e.target.value)} />
              <Button type="submit" variant="contained" disabled={saving}>{t('auth.saveNewPassword', 'Save new password')}</Button>
            </>
          )}
          <Button component={RouterLink} to="/login">{t('auth.backToSignIn', 'Back to sign in')}</Button>
        </Stack>
      </Paper>
    </Container>
  );
};

export default ResetPasswordPage;
