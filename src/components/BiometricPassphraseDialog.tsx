import React, { useState, useEffect, useRef } from 'react';
import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  TextField,
  Button,
  FormControlLabel,
  Checkbox,
  Alert,
  Typography,
  Box,
  CircularProgress,
  Divider,
  Collapse,
  IconButton,
  useTheme,
  useMediaQuery,
} from '@mui/material';
import {
  Lock,
  Timer,
  Fingerprint,
  VpnKey,
  Logout,
  Upload,
  Key,
  ExpandMore,
  ExpandLess,
  ContentCopy,
  PhoneAndroid,
} from '@mui/icons-material';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../auth/AuthContext';
import {
  getAvailableUnlockMethods,
  preferredUnlockMethod,
  unlockWithBiometric,
  unlockWithHardware,
  type UnlockMethod,
} from '../services/unlockOrchestrator';

interface BiometricPassphraseDialogProps {
  open: boolean;
  onClose: () => void;
  onSubmit: (privateKey: string, rememberChoice: boolean, method: 'passphrase' | 'biometric' | 'keyfile' | 'hardware') => Promise<void>;
}

// ─── Primary method panels ────────────────────────────────────────────────────

const HardwareKeyPanel: React.FC<{ loading: boolean; onAuth: () => void; isPlatform?: boolean }> = ({ loading, onAuth, isPlatform }) => {
  const { t } = useTranslation();
  return (
  <Box sx={{ textAlign: 'center', py: 2 }}>
    {isPlatform
      ? <Fingerprint sx={{ fontSize: 56, color: 'primary.main', mb: 1.5 }} />
      : <Key sx={{ fontSize: 56, color: 'primary.main', mb: 1.5 }} />
    }
    <Typography variant="h6" gutterBottom>
      {isPlatform ? t('unlock.unlockWithYourDevice', 'Unlock with your device') : t('unlock.insertSecurityKey', 'Insert your security key')}
    </Typography>
    <Typography variant="body2" color="text.secondary" sx={{ mb: 3 }}>
      {isPlatform
        ? t('unlock.deviceUnlockHint', 'Use your fingerprint, face scan, or device PIN to unlock your encrypted files.')
        : t('unlock.hardwareKeyHint', 'Insert your hardware key (YubiKey, etc.) and touch it when prompted.')}
    </Typography>
    <Button
      variant="contained"
      size="large"
      startIcon={loading ? <CircularProgress size={16} color="inherit" /> : isPlatform ? <Fingerprint /> : <Key />}
      onClick={onAuth}
      disabled={loading}
      sx={{ minWidth: 180 }}
    >
      {loading
        ? (isPlatform ? t('unlock.verifying', 'Verifying…') : t('unlock.waitingForKey', 'Waiting for key…'))
        : isPlatform ? t('unlock.unlockWithDevice', 'Unlock with Device') : t('unlock.useHardwareKey', 'Use Hardware Key')}
    </Button>
  </Box>
  );
};

const BiometricPanel: React.FC<{ loading: boolean; onAuth: () => void }> = ({ loading, onAuth }) => {
  const { t } = useTranslation();
  return (
  <Box sx={{ textAlign: 'center', py: 2 }}>
    <Fingerprint sx={{ fontSize: 56, color: 'primary.main', mb: 1.5 }} />
    <Typography variant="h6" gutterBottom>{t('unlock.verifyWithBiometrics', 'Verify with biometrics')}</Typography>
    <Typography variant="body2" color="text.secondary" sx={{ mb: 3 }}>
      {t('unlock.useBiometricsToUnlock', 'Use Face ID, fingerprint, or your device PIN to unlock.')}
    </Typography>
    <Button
      variant="contained"
      size="large"
      startIcon={loading ? <CircularProgress size={16} color="inherit" /> : <Fingerprint />}
      onClick={onAuth}
      disabled={loading}
      sx={{ minWidth: 180 }}
    >
      {loading ? t('unlock.authenticating', 'Authenticating…') : t('unlock.unlockWithBiometrics', 'Unlock with Biometrics')}
    </Button>
  </Box>
  );
};

const PassphrasePanel: React.FC<{
  passphrase: string;
  rememberChoice: boolean;
  loading: boolean;
  showBiometricHint?: boolean;
  onChange: (v: string) => void;
  onRememberChange: (v: boolean) => void;
  onSubmit: () => void;
}> = ({ passphrase, rememberChoice, loading, showBiometricHint, onChange, onRememberChange, onSubmit }) => {
  const { t } = useTranslation();
  return (
  <Box>
    <Box sx={{ textAlign: 'center', mb: 2 }}>
      <VpnKey sx={{ fontSize: 48, color: 'primary.main' }} />
    </Box>
    <TextField
      autoFocus
      margin="dense"
      label={t('passphrase.yourPassword', 'Your passphrase')}
      type="password"
      fullWidth
      variant="outlined"
      value={passphrase}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => e.key === 'Enter' && !loading && passphrase.trim() && onSubmit()}
      disabled={loading}
      helperText={t('passphrase.passphraseHelper', 'This is the passphrase you chose when you set up your vault. It is not your sign-in password.')}
      sx={{ mb: 2 }}
    />
    {showBiometricHint && (
      <Alert severity="info" icon={<Fingerprint />} sx={{ mb: 2 }}>
        Tip: After unlocking, you can enable fingerprint, Face ID, or device PIN
        so you don't have to type this every time.
      </Alert>
    )}
    <FormControlLabel
      control={
        <Checkbox
          checked={rememberChoice}
          onChange={(e) => onRememberChange(e.target.checked)}
          disabled={loading}
        />
      }
      label={
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
          <Timer fontSize="small" />
          <Typography variant="body2">{t('unlock.keepUnlockedLonger', 'Keep unlocked longer (1 hour vs 15 minutes)')}</Typography>
        </Box>
      }
    />
  </Box>
  );
};

const KeyFilePanel: React.FC<{
  selectedFile: File | null;
  filePassphrase: string;
  rememberChoice: boolean;
  loading: boolean;
  onFileChange: (f: File | null) => void;
  onPassphraseChange: (v: string) => void;
  onRememberChange: (v: boolean) => void;
}> = ({ selectedFile, filePassphrase, rememberChoice, loading, onFileChange, onPassphraseChange, onRememberChange }) => {
  const { t } = useTranslation();
  return (
  <Box>
    <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
      Upload an encrypted or decrypted key backup file (.json) or a plain-text private key (64 hex chars).
    </Typography>
    <input
      accept=".json,.txt,.key,application/json,text/plain"
      style={{ display: 'none' }}
      id="key-file-input"
      type="file"
      onChange={(e) => onFileChange(e.target.files?.[0] || null)}
    />
    <label htmlFor="key-file-input">
      <Button variant="outlined" component="span" startIcon={<Upload />} disabled={loading} sx={{ mb: 2 }}>
        {selectedFile ? `Selected: ${selectedFile.name}` : 'Choose Key File'}
      </Button>
    </label>
    {selectedFile && (
      <>
        <TextField
          margin="dense"
          label={t('passphrase.passphraseIfEncrypted', 'Passphrase (if encrypted)')}
          type="password"
          fullWidth
          variant="outlined"
          value={filePassphrase}
          onChange={(e) => onPassphraseChange(e.target.value)}
          disabled={loading}
          sx={{ mb: 2 }}
          helperText={t('passphrase.onlyForEncryptedKeys', 'Only required for encrypted key files.')}
        />
        <FormControlLabel
          control={
            <Checkbox checked={rememberChoice} onChange={(e) => onRememberChange(e.target.checked)} disabled={loading} />
          }
          label={
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
              <Timer fontSize="small" />
              <Typography variant="body2">{t('unlock.keepUnlockedLonger', 'Keep unlocked longer (1 hour vs 15 minutes)')}</Typography>
            </Box>
          }
        />
      </>
    )}
  </Box>
  );
};

// ─── Main dialog ──────────────────────────────────────────────────────────────

const BiometricPassphraseDialog: React.FC<BiometricPassphraseDialogProps> = ({
  open,
  onClose,
  onSubmit,
}) => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { user, logout } = useAuth();
  const theme = useTheme();
  // Viewport width — layout only (fullScreen dialog on small screens).
  const isMobile = useMediaQuery(theme.breakpoints.down('sm'));
  // Device type — unlock-method gating. Must NOT use viewport width: a
  // resized/narrow desktop window would silently drop the USB security-key
  // option (getAvailableUnlockMethods excludes roaming keys on "mobile").
  // The maxTouchPoints check catches iPadOS, which reports a Macintosh UA.
  const isMobileDevice =
    /android|iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.maxTouchPoints > 1 && /macintosh/i.test(navigator.userAgent));
  const webauthnDebugEnabled = typeof window !== 'undefined' &&
    ['1', 'true', 'yes'].includes((new URLSearchParams(window.location.search).get('webauthnDebug') || '').toLowerCase());

  // Detected capabilities
  const [primaryMethod, setPrimaryMethod] = useState<UnlockMethod>('passphrase');
  const [availableMethods, setAvailableMethods] = useState<UnlockMethod[]>(['passphrase']);
  const [registeredKeyIsPlatform, setRegisteredKeyIsPlatform] = useState(false);

  // Form state
  const [passphrase, setPassphrase] = useState('');
  const [rememberChoice, setRememberChoice] = useState(false);
  const [selectedKeyFile, setSelectedKeyFile] = useState<File | null>(null);
  const [keyFilePassphrase, setKeyFilePassphrase] = useState('');

  // UI state
  const [activeMethod, setActiveMethod] = useState<UnlockMethod>('passphrase');
  const [showAlternatives, setShowAlternatives] = useState(false);
  // Registered security keys that cannot unlock (no encrypted copy attached).
  const [unusableKeys, setUnusableKeys] = useState<string[]>([]);
  const [shellBlocksKeys, setShellBlocksKeys] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [canTryPasskeyChooser, setCanTryPasskeyChooser] = useState(false);
  const [copiedDebug, setCopiedDebug] = useState(false);
  const [webauthnDebug, setWebauthnDebug] = useState<{
    hostname: string;
    isSecureContext: boolean;
    userAgent: string;
    localCredentialIds: string[];
    lastError: {
      stage: string;
      name: string;
      message: string;
      hostname: string;
      isSecureContext: boolean;
      timestamp: number;
    } | null;
    syncError?: string;
    activeMethod?: string;
    availableMethods?: string[];
  } | null>(null);

  // Tracks whether the dialog is still open when an async unlock operation
  // completes — prevents stale callbacks from submitting after the user cancels.
  const openRef = useRef(open);
  useEffect(() => { openRef.current = open; }, [open]);

  // Detect available methods on open
  useEffect(() => {
    if (!open || !user) return;

    setError(null);
    setPassphrase('');
    setRememberChoice(false);
    setSelectedKeyFile(null);
    setKeyFilePassphrase('');
    setShowAlternatives(false);
    setCanTryPasskeyChooser(false);

    const detect = async () => {
      try {
        const availability = await getAvailableUnlockMethods(user.uid, { isMobile: isMobileDevice });
        setRegisteredKeyIsPlatform(availability.registeredKeyIsPlatform);
        setUnusableKeys(availability.unusableHardwareKeys || []);
        setShellBlocksKeys(availability.shellBlocksHardwareKeys === true);
        setAvailableMethods(availability.methods);
        const first = preferredUnlockMethod(user.uid, availability.methods, availability.primaryMethod);
        setPrimaryMethod(first);
        setActiveMethod(first);
        // This dialog never auto-launches WebAuthn. The load-time silent
        // unlock (trySilentDeviceUnlock, with its cancel-memory) owns that
        // convenience; a second auto-prompt from here was the "PIN dialog with
        // no choices" complaint. When several ways in exist, show them all
        // immediately instead of hiding them behind a collapsed toggle.
        if (availability.methods.filter((m) => m !== 'keyfile').length > 1) {
          setShowAlternatives(true);
        }
      } catch (err) {
        // A silent catch here is indistinguishable, to the user, from "you have
        // no passkey": the dialog simply offers passphrase only. Record the
        // cause so Unlock Troubleshooting can report it instead of leaving the
        // user to conclude their credential vanished.
        console.error('[Unlock] Failed to detect unlock methods:', err);
        try {
          sessionStorage.setItem(
            'sv_unlock_detect_error',
            JSON.stringify({
              name: (err as { name?: string })?.name || 'UnknownError',
              message: err instanceof Error ? err.message : String(err),
              timestamp: Date.now(),
            })
          );
        } catch { /* storage policy — best effort */ }
        const fallback: UnlockMethod[] = ['passphrase', 'keyfile'];
        setRegisteredKeyIsPlatform(false);
        setUnusableKeys([]);
        setShellBlocksKeys(false);
        setAvailableMethods(fallback);
        setPrimaryMethod('passphrase');
        setActiveMethod('passphrase');
      }
    };

    detect();
  }, [open, user, isMobileDevice]);

  // ── Auth handlers ────────────────────────────────────────────────────────

  const handlePassphraseSubmit = async () => {
    if (!passphrase.trim()) { setError('Please enter your passphrase'); return; }
    try {
      setLoading(true); setError(null);
      await onSubmit(passphrase, rememberChoice, 'passphrase');
      setPassphrase(''); setRememberChoice(false);
    } catch {
      setError('Incorrect passphrase. Please try again.');
    } finally { setLoading(false); }
  };

  const handleBiometricAuth = async () => {
    if (!user) return;
    try {
      setLoading(true); setError(null);
      setCanTryPasskeyChooser(false);
      const privateKey = await unlockWithBiometric(user.uid, { interactive: true });
      if (!openRef.current) return; // user cancelled while WebAuthn was in flight
      await onSubmit(privateKey, true, 'biometric');
    } catch (err) {
      if (!openRef.current) return;
      const msg = err instanceof Error ? err.message : 'Biometric authentication failed';
      if (/NotAllowed|passkey|credential/i.test(msg)) {
        setCanTryPasskeyChooser(true);
      }
      setError(msg.includes('set up') || msg.includes('re-done') || msg.includes('Profile')
        ? msg
        : 'Biometric authentication failed. Try again or use a different method.');
    } finally { if (openRef.current) setLoading(false); }
  };

  const handlePasskeyChooserAuth = async () => {
    if (!user) return;
    try {
      setLoading(true); setError(null);
      const privateKey = await unlockWithBiometric(user.uid, {
        interactive: true,
        preferDiscoverable: true,
      });
      if (!openRef.current) return;
      await onSubmit(privateKey, true, 'biometric');
    } catch (err) {
      if (!openRef.current) return;
      const msg = err instanceof Error ? err.message : 'Passkey authentication failed';
      setError(msg);
    } finally {
      if (openRef.current) setLoading(false);
    }
  };

  const handleHardwareKeyAuth = async () => {
    if (!user) return;
    try {
      setLoading(true); setError(null);
      const privateKey = await unlockWithHardware(user.uid);
      if (!openRef.current) return; // user cancelled while waiting for hardware key touch
      await onSubmit(privateKey, true, 'hardware');
    } catch (err) {
      if (!openRef.current) return;
      const msg = err instanceof Error ? err.message : 'Hardware key authentication failed';
      // Old-format IndexedDB data can't be decrypted — automatically fall back to
      // passphrase so the user isn't stuck. They can re-register the hardware key
      // from Profile > Privacy after unlocking.
      if (msg.includes('old format')) {
        setActiveMethod('passphrase');
        setError('Your device unlock data needs to be re-registered. Unlock with your passphrase, then use Repair on this key under Profile → Security → Ways to Unlock.');
      } else {
        setError(msg);
      }
    } finally { if (openRef.current) setLoading(false); }
  };

  const handleKeyFileUpload = async () => {
    if (!selectedKeyFile) { setError('Please select a key file'); return; }
    try {
      setLoading(true); setError(null);
      const fileContent = await selectedKeyFile.text();
      let privateKeyHex: string;

      // Decide the file's shape FIRST. Only a JSON.parse failure may fall back
      // to the raw-hex reading — previously a single catch wrapped the whole
      // block, so a wrong key-file passphrase (decryptString throwing) was
      // reported as "Unrecognised file format", and a structurally invalid
      // backup was silently re-read as hex.
      let keyData: any = null;
      try {
        keyData = JSON.parse(fileContent);
      } catch {
        keyData = null; // not JSON — treat as a raw hex key below
      }

      if (keyData && typeof keyData === 'object') {
        if (keyData.encryptedPrivateKey && keyData.keyType) {
          if (!String(keyData.keyType).includes('ML-KEM-768')) {
            throw new Error('Unsupported key file format.');
          }
          if (!keyFilePassphrase.trim()) {
            setError('This file is encrypted — enter its passphrase.');
            setLoading(false);
            return;
          }
          const { decryptString } = await import('../crypto/quantumSafeCrypto');
          try {
            privateKeyHex = await decryptString(keyData.encryptedPrivateKey, keyFilePassphrase);
          } catch {
            // ChaCha20-Poly1305 auth failure — the passphrase is wrong. Say so.
            throw new Error('Wrong passphrase for this key file.');
          }
        } else if (keyData.privateKeyHex) {
          privateKeyHex = String(keyData.privateKeyHex);
        } else {
          throw new Error('Invalid key file structure.');
        }
      } else {
        const trimmed = fileContent.trim();
        if (!/^[a-fA-F0-9]+$/.test(trimmed) || trimmed.length % 2 !== 0) {
          throw new Error('Unrecognised file format. Expected a .json key backup or a hex-encoded key.');
        }
        privateKeyHex = trimmed;
      }

      // Validate on ONE path, whatever the source. A key file is an unlock
      // method like any other: submitting an unvalidated string would poison
      // the session with a key that fails on first use, far from this dialog.
      if (!/^[a-fA-F0-9]+$/.test(privateKeyHex) || privateKeyHex.length % 2 !== 0) {
        throw new Error('Invalid private key format.');
      }
      if (user) {
        const { validateUserKeys } = await import('../utils/keyValidation');
        const validation = await validateUserKeys(user.uid, privateKeyHex);
        // Only reject on a definitive mismatch. If the public key could not be
        // read (offline, missing profile), fall through and let the key be
        // used — refusing there would lock out a user whose file is fine.
        if (!validation.isValid && validation.storedPublicKey) {
          throw new Error(
            'This key file does not match your account. It may belong to a different account or be out of date.'
          );
        }
      }

      await onSubmit(privateKeyHex, rememberChoice, 'keyfile');
      setSelectedKeyFile(null); setKeyFilePassphrase(''); setRememberChoice(false);
    } catch (err) {
      // Every throw above already carries a user-facing message.
      setError(err instanceof Error ? err.message : 'Key file error');
    } finally { setLoading(false); }
  };

  const handleLogout = async () => {
    try { setLoading(true); onClose(); await logout(); }
    catch { setError('Failed to log out.'); }
    finally { setLoading(false); }
  };

  const getDebugJson = () => JSON.stringify({
    hostname: webauthnDebug?.hostname || window.location.hostname,
    isSecureContext: webauthnDebug?.isSecureContext ?? isSecureContext,
    activeMethod: webauthnDebug?.activeMethod || activeMethod,
    availableMethods: webauthnDebug?.availableMethods || availableMethods,
    localCredentialIdsCount: webauthnDebug?.localCredentialIds?.length || 0,
    localCredentialIds: webauthnDebug?.localCredentialIds || [],
    lastError: webauthnDebug?.lastError || null,
    syncError: webauthnDebug?.syncError || null,
    userAgent: webauthnDebug?.userAgent || navigator.userAgent,
  }, null, 2);

  const copyDebugJson = async () => {
    const json = getDebugJson();
    try {
      await navigator.clipboard.writeText(json);
      setCopiedDebug(true);
      setTimeout(() => setCopiedDebug(false), 1500);
      return;
    } catch {
      // Fallback for environments where Clipboard API is unavailable/blocked.
      try {
        const ta = document.createElement('textarea');
        ta.value = json;
        ta.setAttribute('readonly', 'true');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        setCopiedDebug(true);
        setTimeout(() => setCopiedDebug(false), 1500);
      } catch {
        // no-op: user can manually long-press select from the text field
      }
    }
  };

  const refreshWebauthnDebug = async () => {
    if (!webauthnDebugEnabled || !user) return;
    try {
      const { getWebAuthnDebugState, syncLocalCredentialsFromDatabase } = await import('../utils/biometricAuth');
      let syncError: string | undefined;
      try {
        await syncLocalCredentialsFromDatabase(user.uid);
      } catch (err) {
        syncError = err instanceof Error ? err.message : 'syncLocalCredentialsFromDatabase failed';
      }
      const snapshot = getWebAuthnDebugState(user.uid);
      setWebauthnDebug({
        ...snapshot,
        syncError,
        activeMethod,
        availableMethods,
      });
    } catch (err) {
      setWebauthnDebug({
        hostname: window.location.hostname,
        isSecureContext,
        userAgent: navigator.userAgent,
        localCredentialIds: [],
        lastError: null,
        syncError: err instanceof Error ? err.message : 'Failed to load debug snapshot',
        activeMethod,
        availableMethods,
      });
    }
  };

  useEffect(() => {
    if (!open || !webauthnDebugEnabled || !user) return;
    refreshWebauthnDebug();
    // Refresh on state changes relevant for debugging this dialog.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, webauthnDebugEnabled, user, error, activeMethod, availableMethods.length]);

  // ── Labels ───────────────────────────────────────────────────────────────

  const methodLabel: Record<UnlockMethod, string> = {
    hardware: registeredKeyIsPlatform
      ? t('unlockDialog.methodDeviceUnlock', 'This device')
      : t('unlockDialog.methodSecurityKey', 'Security key or phone'),
    // Deliberately not "Fingerprint / Face": the platform authenticator may be
    // a browser or password-manager passkey with no biometric hardware behind
    // it at all, which is the common case on desktop Linux. Name the outcome,
    // not a sensor we cannot confirm exists.
    biometric: t('unlockDialog.methodDeviceUnlock', 'This device'),
    passphrase: t('auth.passphrase', 'Passphrase'),
    keyfile: 'Backup file',
  };

  const methodIcon: Record<UnlockMethod, React.ReactNode> = {
    hardware: <Key fontSize="small" />,
    biometric: <Fingerprint fontSize="small" />,
    passphrase: <VpnKey fontSize="small" />,
    keyfile: <Upload fontSize="small" />,
  };

  const alternativeMethods = availableMethods.filter(m => m !== primaryMethod);

  // ── Primary action button (footer) ──────────────────────────────────────

  const primaryActionButton = () => {
    if (activeMethod === 'passphrase') {
      return (
        <Button onClick={handlePassphraseSubmit} variant="contained" disabled={loading || !passphrase.trim()}>
          {loading ? 'Decrypting…' : 'Unlock'}
        </Button>
      );
    }
    if (activeMethod === 'keyfile') {
      return (
        <Button onClick={handleKeyFileUpload} variant="contained" disabled={loading || !selectedKeyFile}>
          {loading ? 'Processing…' : 'Unlock with Key File'}
        </Button>
      );
    }
    return null; // biometric/hardware have inline buttons
  };

  const subtitle: Record<UnlockMethod, string> = {
    hardware: registeredKeyIsPlatform
      ? t('unlockDialog.subtitleDevice', "Unlock with whatever this device uses to verify it's you.")
      : t('unlockDialog.subtitleKey', 'Insert your security key and touch it when prompted, or use your phone.'),
    // Not "Face ID / fingerprint": the credential may live in a browser or
    // password-manager store with no biometric hardware behind it at all.
    biometric: t('unlockDialog.subtitleDevice', "Unlock with whatever this device uses to verify it's you."),
    passphrase: t('unlockDialog.subtitlePassphrase', 'Enter the passphrase you set up for your account. It never leaves this device.'),
    keyfile: t('unlockDialog.subtitleKeyfile', 'Use a backup key file to regain access to your encrypted files.'),
  };

  return (
    <Dialog
      open={open}
      onClose={(_e, reason) => { if (reason === 'backdropClick' || reason === 'escapeKeyDown') return; onClose(); }}
      maxWidth="sm"
      fullWidth
      fullScreen={isMobile}
    >
      <DialogTitle>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Lock />
          Access your files
        </Box>
      </DialogTitle>

      <DialogContent>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 3 }}>
          {subtitle[activeMethod]}
        </Typography>

        {error && (
          <Alert
            severity="error"
            sx={{ mb: 2 }}
            action={
              <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
                {canTryPasskeyChooser && (
                  <Button color="inherit" size="small" onClick={handlePasskeyChooserAuth} disabled={loading}>
                    Try Passkey Chooser
                  </Button>
                )}
                {error.includes('Profile') && (
                  <Button color="inherit" size="small" onClick={() => { onClose(); navigate('/profile'); }}>
                    Go to Profile
                  </Button>
                )}
              </Box>
            }
          >
            {error}
          </Alert>
        )}

        {webauthnDebugEnabled && (
          <Alert severity="warning" sx={{ mb: 2 }}>
            <Typography variant="subtitle2" sx={{ mb: 1 }}>
              WebAuthn Debug (temporary)
            </Typography>
            <TextField
              fullWidth
              multiline
              minRows={8}
              maxRows={16}
              value={getDebugJson()}
              InputProps={{ readOnly: true }}
              onFocus={(e) => e.target.select()}
              sx={{ mb: 1, '& .MuiInputBase-input': { fontFamily: 'monospace', fontSize: 12 } }}
            />
            <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
              <Button
                size="small"
                variant="contained"
                startIcon={<ContentCopy fontSize="small" />}
                onClick={copyDebugJson}
                disabled={loading}
              >
                {copiedDebug ? 'Copied' : 'Copy Debug JSON'}
              </Button>
              <Button size="small" variant="outlined" onClick={refreshWebauthnDebug} disabled={loading}>
                Refresh Debug Snapshot
              </Button>
            </Box>
          </Alert>
        )}

        {/* Primary method panel */}
        {activeMethod === 'hardware' && <HardwareKeyPanel loading={loading} onAuth={handleHardwareKeyAuth} isPlatform={registeredKeyIsPlatform} />}
        {activeMethod === 'biometric' && <BiometricPanel loading={loading} onAuth={handleBiometricAuth} />}
        {activeMethod === 'passphrase' && (
          <PassphrasePanel
            passphrase={passphrase}
            rememberChoice={rememberChoice}
            loading={loading}
            showBiometricHint={availableMethods.length === 1 /* only passphrase — biometrics not yet set up */}
            onChange={setPassphrase}
            onRememberChange={setRememberChoice}
            onSubmit={handlePassphraseSubmit}
          />
        )}
        {activeMethod === 'keyfile' && (
          <KeyFilePanel
            selectedFile={selectedKeyFile}
            filePassphrase={keyFilePassphrase}
            rememberChoice={rememberChoice}
            loading={loading}
            onFileChange={setSelectedKeyFile}
            onPassphraseChange={setKeyFilePassphrase}
            onRememberChange={setRememberChoice}
          />
        )}

        {/* The desktop shell cannot show a security key's PIN prompt (browser
            UI Electron lacks on Linux), so the key is deliberately not offered
            there — without this note, a key that works fine in the browser
            just silently vanishes in the app. */}
        {shellBlocksKeys && (
          <Alert severity="info" sx={{ mt: 2 }}>
            <Typography variant="body2">
              {t('unlockDialog.shellNoSecurityKey',
                'Security keys are not yet supported in the desktop app — it cannot show the PIN prompt your key needs. Unlock with your passphrase here; your key still works at app.seravault.com in your browser.')}
            </Typography>
          </Alert>
        )}

        {/* A registered key that cannot unlock is otherwise invisible here:
            the user sees it in Profile, then no option for it, and concludes
            the app lost it. Say what happened and how to fix it. */}
        {unusableKeys.length > 0 && (
          <Alert severity="warning" sx={{ mt: 2 }}>
            <Typography variant="body2">
              {t('unlockDialog.unusableKeys', {
                defaultValue:
                  '{{names}} cannot be used to unlock: registered, but with no encrypted copy of your key attached. Unlock another way, then click Repair on it under Profile → Security → Ways to Unlock.',
                names: unusableKeys.join(', '),
              })}
            </Typography>
          </Alert>
        )}

        {/* Alternative methods */}
        {alternativeMethods.length > 0 && (
          <Box sx={{ mt: 3 }}>
            <Divider />
            <Box
              sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', mt: 1, cursor: 'pointer', userSelect: 'none' }}
              onClick={() => setShowAlternatives(v => !v)}
            >
              <Typography variant="body2" color="text.secondary">
                {showAlternatives
                  ? t('unlockDialog.hideOtherWays', 'Hide other ways to unlock')
                  : t('unlockDialog.showOtherWays', {
                      defaultValue: 'Use a different method ({{count}} available)',
                      count: alternativeMethods.length,
                    })}
              </Typography>
              <IconButton size="small">
                {showAlternatives ? <ExpandLess fontSize="small" /> : <ExpandMore fontSize="small" />}
              </IconButton>
            </Box>
            <Collapse in={showAlternatives}>
              <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', justifyContent: 'center', mt: 1.5 }}>
                {/* The browser's own passkey chooser — the dialog that offers
                    "use a phone or tablet" with a QR code, plus any plugged-in
                    key. Runs a discoverable assertion, so it works even when no
                    local credential record survived (eviction recovery), and
                    the phone route needs no local state at all. Only offered
                    when server-side unlock records exist to decrypt against. */}
                {(availableMethods.includes('biometric') || availableMethods.includes('hardware'))
                  /* The chooser this button summons is browser UI Electron does
                     not implement on Linux — inside the shell it would hang
                     exactly like the discoverable recovery did. The security
                     key still works there via the allowlisted path, and the
                     phone flow needs a real browser. */
                  && !navigator.userAgent.includes('Electron') && (
                  <Box sx={{ width: '100%', textAlign: 'center' }}>
                    <Button
                      size="small"
                      variant="outlined"
                      startIcon={<PhoneAndroid fontSize="small" />}
                      onClick={handlePasskeyChooserAuth}
                      disabled={loading}
                    >
                      {t('unlockDialog.phoneOrKey', 'Phone (QR) or security key')}
                    </Button>
                    {/* "Phone" in the browser's chooser is a TRANSPORT, not a
                        credential: the phone can only answer if it already
                        holds a SeraVault passkey (registered via QR, or synced
                        into its passkey store). Without one, scanning the code
                        dead-ends at the phone — say so before, not after. */}
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
                      {t('unlockDialog.phoneOrKeyHint',
                        'Opens your browser\u2019s chooser. The phone option works only if your phone already holds a passkey for SeraVault.')}
                    </Typography>
                  </Box>
                )}
                {alternativeMethods.map(method => (
                  <Button
                    key={method}
                    size="small"
                    variant={activeMethod === method ? 'contained' : 'outlined'}
                    startIcon={methodIcon[method]}
                    onClick={() => { setActiveMethod(method); setError(null); }}
                    disabled={loading}
                  >
                    {methodLabel[method]}
                    {method === 'keyfile' && (
                      <Typography component="span" variant="caption" sx={{ ml: 0.5, opacity: 0.7 }}>
                        (recovery)
                      </Typography>
                    )}
                  </Button>
                ))}
              </Box>
            </Collapse>
          </Box>
        )}

        <Alert severity="info" sx={{ mt: 2 }}>
          <Typography variant="body2">
            {availableMethods.includes('biometric')
              ? t('unlock.keyInMemoryBiometric', 'Your key is held only in memory while the app is open — never saved to this device. Next time, you can unlock with a quick device-unlock prompt (fingerprint, Face ID, or PIN) instead of typing your passphrase.')
              : t('unlock.keyInMemoryPassphrase', "Your key is held only in memory while the app is open — never saved to this device. You'll enter your passphrase again next time. Set up device unlock (fingerprint, Face ID, or PIN) in Profile to unlock with a quick tap instead.")}
          </Typography>
        </Alert>
      </DialogContent>

      <DialogActions sx={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 1 }}>
        <Button onClick={handleLogout} disabled={loading} startIcon={<Logout />} color="error" variant="outlined">
          {t('common.logout', 'Log out')}
        </Button>
        <Box sx={{ display: 'flex', gap: 1 }}>
          <Button onClick={onClose}>{t('common.cancel', 'Cancel')}</Button>
          {primaryActionButton()}
        </Box>
      </DialogActions>
    </Dialog>
  );
};

export default BiometricPassphraseDialog;
