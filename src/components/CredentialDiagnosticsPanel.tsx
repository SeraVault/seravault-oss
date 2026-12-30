/**
 * "Why can't I unlock with my passkey?" — read-only credential diagnostics.
 *
 * Runs no WebAuthn prompt and changes no state, so it is safe to open while
 * locked out or mid-troubleshooting. It reports where the browser, the server
 * record, and this device's cache disagree — the disagreement is normally
 * invisible, surfacing only as an OS prompt that "doesn't work".
 */
import React, { useState } from 'react';
import {
  Box,
  Button,
  Alert,
  AlertTitle,
  CircularProgress,
  Typography,
  Collapse,
} from '@mui/material';
import { BugReport, ContentCopy, ExpandMore, ExpandLess } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../auth/AuthContext';
import {
  collectCredentialDiagnostics,
  formatCredentialDiagnostics,
  explainWebAuthnError,
  type CredentialDiagnostics,
} from '../utils/credentialDiagnostics';

/** Verdicts where the user's key material is fine and only setup needs redoing. */
const SEVERITY_BY_VERDICT: Record<
  CredentialDiagnostics['verdict'],
  'success' | 'warning' | 'error' | 'info'
> = {
  'ok': 'success',
  'local-cache-empty': 'info',
  'no-credentials-anywhere': 'warning',
  'database-missing-record': 'warning',
  'prf-unsupported': 'warning',
  'no-platform-authenticator': 'info',
  'orphaned-hardware-records': 'warning',
  'legacy-record-present': 'info',
  'not-stamped-for-this-device': 'warning',
  'unlock-detection-failed': 'error',
  'profile-read-failed': 'error',
};

const CredentialDiagnosticsPanel: React.FC = () => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<CredentialDiagnostics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  const [copied, setCopied] = useState(false);

  const run = async () => {
    if (!user) return;
    setRunning(true);
    setError(null);
    setResult(null);
    try {
      setResult(await collectCredentialDiagnostics(user.uid));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  const copyReport = async () => {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(formatCredentialDiagnostics(result));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard can be blocked; the raw report is still visible below.
    }
  };

  return (
    <Box>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        {t(
          'profile.credentialDiagnosticsDesc',
          "If unlocking with your fingerprint, face, or security key isn't working, this check compares what your browser offers against what's actually saved for your account. It only reads — nothing is changed or removed."
        )}
      </Typography>

      <Button
        variant="outlined"
        startIcon={running ? <CircularProgress size={16} /> : <BugReport />}
        onClick={run}
        disabled={running || !user}
      >
        {running
          ? t('profile.credentialDiagnosticsRunning', 'Checking…')
          : t('profile.credentialDiagnosticsRun', 'Check unlock methods')}
      </Button>

      {error && (
        <Alert severity="error" sx={{ mt: 2 }}>
          {error}
        </Alert>
      )}

      {result && (
        <Box sx={{ mt: 2 }}>
          <Alert severity={SEVERITY_BY_VERDICT[result.verdict]}>
            <AlertTitle>
              {result.verdict === 'ok'
                ? t('profile.credentialDiagnosticsOk', 'No problems found')
                : t('profile.credentialDiagnosticsIssue', 'Problem found')}
            </AlertTitle>
            {result.explanation}
          </Alert>

          {/* A recorded failure is worth showing even when the records
              themselves are consistent — "ok" plus a NotAllowedError is
              exactly the state of someone whose prompt keeps timing out. */}
          {result.lastWebAuthnError && (
            <Alert severity="warning" sx={{ mt: 1.5 }}>
              <AlertTitle>
                {t('profile.credentialDiagnosticsLastFailure', 'Last unlock attempt failed')}
              </AlertTitle>
              {explainWebAuthnError(result.lastWebAuthnError.name)}
            </Alert>
          )}

          <Box sx={{ mt: 1.5, display: 'flex', gap: 1, flexWrap: 'wrap' }}>
            <Button
              size="small"
              startIcon={<ContentCopy />}
              onClick={copyReport}
            >
              {copied
                ? t('common.copied', 'Copied')
                : t('profile.credentialDiagnosticsCopy', 'Copy report')}
            </Button>
            <Button
              size="small"
              startIcon={showRaw ? <ExpandLess /> : <ExpandMore />}
              onClick={() => setShowRaw((v) => !v)}
            >
              {showRaw
                ? t('profile.credentialDiagnosticsHide', 'Hide details')
                : t('profile.credentialDiagnosticsShow', 'Show details')}
            </Button>
          </Box>

          <Collapse in={showRaw}>
            <Box
              component="pre"
              sx={{
                mt: 1.5,
                p: 1.5,
                borderRadius: 1,
                bgcolor: 'action.hover',
                fontSize: '11px',
                lineHeight: 1.5,
                overflowX: 'auto',
                whiteSpace: 'pre',
              }}
            >
              {formatCredentialDiagnostics(result)}
            </Box>
          </Collapse>
        </Box>
      )}
    </Box>
  );
};

export default CredentialDiagnosticsPanel;
