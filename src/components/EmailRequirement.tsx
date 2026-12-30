import React, { useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Snackbar,
  TextField,
  Typography,
} from '@mui/material';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../auth/AuthContext';
import { usePassphrase } from '../auth/PassphraseContext';
import { backendService } from '../backend/BackendService';
import type { UserProfile } from '../backend/BackendInterface';
import { subscribeToUserProfile, updateUserProfile } from '../database';
import { validatePasswordComplexity } from '../utils/passwordStrength';

const REMINDER_DISMISSED_KEY = 'emailReminderDismissed';

/**
 * Every account needs a sign-in email: people are found, invited and notified by
 * it. Signing in with an unknown phone number creates an account without one.
 *
 * Accounts that have no keys yet must add an email to continue. Accounts that
 * already have a vault are asked once and may skip, so nobody is locked out;
 * after that they get a reminder once per session.
 */
const EmailRequirement: React.FC = () => {
  const { t, i18n } = useTranslation();
  const { user, refreshUser, logout } = useAuth();
  const { privateKey } = usePassphrase();
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [reopened, setReopened] = useState(false);
  const [reminderDismissed, setReminderDismissed] = useState(
    () => sessionStorage.getItem(REMINDER_DISMISSED_KEY) === 'true'
  );
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [added, setAdded] = useState(false);

  const uid = user?.uid;
  // The context's user is a snapshot; the SDK's copy is current right after linking.
  const missingEmail = !!uid && !user?.email && !backendService.auth.getCurrentUser()?.email;

  useEffect(() => {
    setProfile(null);
    if (!uid || !missingEmail) return;
    return subscribeToUserProfile(uid, setProfile);
  }, [uid, missingEmail]);

  const hasVault = !!profile?.publicKey;
  // New accounts: wait for the terms dialog (TermsEnforcement) to go first.
  const required = missingEmail && !!profile && !hasVault && !!profile.termsAcceptedAt;
  // Existing accounts: only once unlocked, so this never covers the unlock dialog.
  const optional = missingEmail && hasVault && !!privateKey && navigator.onLine !== false;
  const skipped = !!profile?.emailPromptSkippedAt;
  const dialogOpen = required || (optional && (!skipped || reopened));
  const reminderOpen = optional && skipped && !reopened && !reminderDismissed;

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      setError(t('profile.validEmailRequired', 'Please enter a valid email address'));
      return;
    }
    if (password !== confirmPassword) {
      setError(t('profile.passwordsDoNotMatch', 'Passwords do not match'));
      return;
    }
    const problems = validatePasswordComplexity(password);
    if (problems.length > 0) {
      setError(problems.join(' '));
      return;
    }

    setSaving(true);
    setError(null);
    try {
      await backendService.auth.linkEmailPassword(trimmed, password);
      setPassword('');
      setConfirmPassword('');
      setAdded(true);
      refreshUser();
      // The email is already linked; a failed message can be resent later.
      backendService.auth.sendEmailVerification(i18n.language).catch((err) => {
        console.warn('Could not send verification email:', err);
      });
    } catch (err: unknown) {
      const code = (err as { code?: string }).code;
      if (code === 'auth/email-already-in-use' || code === 'auth/credential-already-in-use') {
        setError(t('addEmail.inUse', 'This email already belongs to a SeraVault account. Sign out and sign in with that email, or use a different one.'));
      } else if (code === 'auth/requires-recent-login') {
        setError(t('addEmail.recentLogin', 'For security, please sign out, sign in again, and then add your email.'));
      } else {
        setError(t('addEmail.failed', 'Could not add the email. Check your connection and try again.'));
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSkip = async () => {
    setReopened(false);
    setError(null);
    if (!uid || skipped) return;
    // Hide it now even if the write is slow or fails.
    setProfile((current) => current && { ...current, emailPromptSkippedAt: new Date().toISOString() });
    try {
      await updateUserProfile(uid, { emailPromptSkippedAt: new Date().toISOString() });
    } catch (err) {
      console.warn('Could not save the skipped email prompt:', err);
    }
  };

  const dismissReminder = () => {
    sessionStorage.setItem(REMINDER_DISMISSED_KEY, 'true');
    setReminderDismissed(true);
  };

  return (
    <>
      <Dialog open={dialogOpen} maxWidth="xs" fullWidth aria-labelledby="add-email-title">
        <form onSubmit={handleSave} noValidate>
          <DialogTitle id="add-email-title">
            {required
              ? t('addEmail.titleRequired', 'Add an email to finish setting up your account')
              : t('addEmail.titleOptional', 'Add an email to your account')}
          </DialogTitle>
          <DialogContent>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
              {t('addEmail.reason', 'People find and invite each other on SeraVault by email. Without one, nobody can find you, and you will not get important account emails. You can also use it to sign in if you lose your phone number.')}
            </Typography>
            {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
            <TextField fullWidth required autoFocus margin="dense" type="email" autoComplete="email"
              label={t('addEmail.email', 'Email')} value={email}
              onChange={(e) => setEmail(e.target.value)} disabled={saving} />
            <TextField fullWidth required margin="dense" type="password" autoComplete="new-password"
              label={t('addEmail.password', 'Sign-in password')} value={password}
              helperText={t('addEmail.passwordHint', 'This is for signing in. It is separate from your vault passphrase.')}
              onChange={(e) => setPassword(e.target.value)} disabled={saving} />
            <TextField fullWidth required margin="dense" type="password" autoComplete="new-password"
              label={t('addEmail.confirmPassword', 'Confirm password')} value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)} disabled={saving} />
          </DialogContent>
          <DialogActions>
            {required ? (
              <Button onClick={() => logout()} disabled={saving} color="inherit">
                {t('addEmail.signOut', 'Sign out')}
              </Button>
            ) : (
              <Button onClick={handleSkip} disabled={saving} color="inherit">
                {t('addEmail.skip', 'Not now')}
              </Button>
            )}
            <Button type="submit" variant="contained" disabled={saving}>
              {t('addEmail.save', 'Add email')}
            </Button>
          </DialogActions>
        </form>
      </Dialog>

      <Snackbar open={reminderOpen} anchorOrigin={{ vertical: 'top', horizontal: 'center' }}>
        <Alert severity="warning" onClose={dismissReminder}
          action={
            <>
              <Button color="inherit" size="small" onClick={() => setReopened(true)}>
                {t('addEmail.save', 'Add email')}
              </Button>
              <Button color="inherit" size="small" onClick={dismissReminder}>
                {t('addEmail.skip', 'Not now')}
              </Button>
            </>
          }
        >
          {t('addEmail.reminder', 'Your account has no email. People cannot find you, and you will not get important account emails.')}
        </Alert>
      </Snackbar>

      <Snackbar open={added} autoHideDuration={8000} onClose={() => setAdded(false)}
        anchorOrigin={{ vertical: 'top', horizontal: 'center' }}>
        <Alert severity="success" onClose={() => setAdded(false)}>
          {t('addEmail.added', 'Email added. Check your inbox for a link to verify it.')}
        </Alert>
      </Snackbar>
    </>
  );
};

export default EmailRequirement;
