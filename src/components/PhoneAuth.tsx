import React, { useState, useEffect, useRef } from 'react';
import {
  Box,
  TextField,
  Button,
  Typography,
  Alert,
  InputAdornment,
  CircularProgress,
} from '@mui/material';
import { Phone, Sms } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import { backendService } from '../backend/BackendService';

/**
 * To the E.164 form the server expects. A number typed with its country code
 * ("+44…" or "0044…") is kept as is; anything else is taken as US/Canada.
 */
export const formatPhoneNumber = (value: string): string => {
  const digits = value.replace(/\D/g, '');
  if (!digits) return '';
  if (value.trim().startsWith('+')) return `+${digits}`;
  if (digits.startsWith('00')) return `+${digits.slice(2)}`;
  return digits.startsWith('1') ? `+${digits}` : `+1${digits}`;
};

interface PhoneAuthProps {
  onSuccess: (phoneUser?: any) => void;
  onError?: (error: string) => void;
  /** 'link' adds a first phone number, 'update' replaces the existing one. */
  mode?: 'login' | 'signup' | 'link' | 'update';
}

export const PhoneAuth: React.FC<PhoneAuthProps> = ({ onSuccess, onError, mode = 'login' }) => {
  const { t } = useTranslation();
  const [phoneNumber, setPhoneNumber] = useState('');
  const [verificationCode, setVerificationCode] = useState('');
  const [step, setStep] = useState<'phone' | 'code'>('phone');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [confirmationResult, setConfirmationResult] = useState<any>(null);
  const verifierRef = useRef<HTMLDivElement>(null);
  const phoneVerifier = useRef<any>(null);

  useEffect(() => {
    // Initialize security check when component mounts
    if (verifierRef.current && !phoneVerifier.current) {
      phoneVerifier.current = backendService.auth.createPhoneVerifier(verifierRef.current, {
        size: 'invisible',
        callback: () => {
          // security check solved, allow signInWithPhoneNumber
        },
        'expired-callback': () => {
          setError(t('phone.securityCheckExpired', 'The security check expired. Please try again.'));
        }
      });
    }

    // Cleanup
    return () => {
      if (phoneVerifier.current) {
        phoneVerifier.current.clear();
        phoneVerifier.current = null;
      }
    };
  }, []);

  const describeError = (code: string | undefined, fallback: string): string => {
    switch (code) {
      case 'auth/invalid-phone-number':
      case 'auth/missing-phone-number':
        return t('phone.invalidNumber', "That phone number isn't valid. Include the country code, for example +1 234 567 8900.");
      case 'auth/too-many-requests':
        return t('phone.tooMany', 'Too many attempts. Please try again later.');
      case 'auth/credential-already-in-use':
      case 'auth/account-exists-with-different-credential':
        return t('phone.numberInUse', 'This phone number is already used by another account.');
      case 'auth/requires-recent-login':
        return t('profile.signInAgain', 'For security, please sign out and sign in again, then retry.');
      case 'auth/invalid-verification-code':
        return t('phone.invalidCode', "That code isn't right. Check it and try again.");
      case 'auth/code-expired':
        return t('phone.codeExpired', 'That code has expired. Please request a new one.');
      default:
        return fallback;
    }
  };

  const handleSendCode = async () => {
    if (!phoneNumber) {
      setError(t('phone.enterNumber', 'Please enter a phone number'));
      return;
    }

    if (!phoneVerifier.current) {
      setError(t('phone.securityCheckMissing', "The security check didn't load. Please refresh the page."));
      return;
    }

    setLoading(true);
    setError('');

    try {
      const formattedPhone = formatPhoneNumber(phoneNumber);
      let result;
      
      if (mode === 'link') {
        result = await backendService.auth.linkWithPhoneNumber(
          formattedPhone,
          phoneVerifier.current
        );
      } else if (mode === 'update') {
        result = await backendService.auth.updatePhoneNumber(
          formattedPhone,
          phoneVerifier.current
        );
      } else {
        result = await backendService.auth.signInWithPhoneNumber(
          formattedPhone,
          phoneVerifier.current
        );
      }
      
      setConfirmationResult(result);
      setStep('code');
    } catch (err: any) {
      console.error('Error sending verification code:', err);
      const errorMessage = describeError(err.code, t('phone.sendFailed', "Couldn't send the verification code. Please try again."));
      setError(errorMessage);
      if (onError) onError(errorMessage);
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyCode = async () => {
    if (!verificationCode || verificationCode.length !== 6) {
      setError(t('phone.enterCode', 'Please enter the 6-digit verification code'));
      return;
    }

    if (!confirmationResult) {
      setError(t('phone.requestNewCode', 'Please request a new code.'));
      return;
    }

    setLoading(true);
    setError('');

    try {
      const user = await backendService.auth.verifyPhoneCode(confirmationResult, verificationCode);
      console.log('Phone verification successful:', user);
      setLoading(false);
      // For signup mode, pass the confirmation result so parent can link additional auth
      if (mode === 'signup') {
        onSuccess(confirmationResult);
      } else {
        onSuccess();
      }
    } catch (err: any) {
      console.error('Error verifying code:', err);
      const errorMessage = describeError(err.code, t('phone.verifyFailed', "Couldn't verify the code. Please try again."));
      setError(errorMessage);
      if (onError) onError(errorMessage);
    } finally {
      setLoading(false);
    }
  };

  const handleResendCode = () => {
    setStep('phone');
    setVerificationCode('');
    setConfirmationResult(null);
    setError('');
  };

  return (
    <Box>
      {step === 'phone' ? (
        <>
          <TextField
            fullWidth
            label={t('phone.phoneNumber', 'Phone Number')}
            value={phoneNumber}
            onChange={(e) => setPhoneNumber(e.target.value)}
            placeholder="+1234567890"
            disabled={loading}
            InputProps={{
              startAdornment: (
                <InputAdornment position="start">
                  <Phone />
                </InputAdornment>
              ),
            }}
            sx={{ mb: 2 }}
          />
          
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 2 }}>
            {t('phone.formatHelp', 'Include the country code, for example +1 for the US or +44 for the UK')}
          </Typography>

          {error && (
            <Alert severity="error" sx={{ mb: 2 }}>
              {error}
            </Alert>
          )}

          <Button
            fullWidth
            variant="contained"
            size="large"
            onClick={handleSendCode}
            disabled={loading || !phoneNumber}
            sx={{ py: 1.5 }}
          >
            {loading ? (
              <CircularProgress size={24} />
            ) : (
              t('phone.sendCode', 'Send Verification Code')
            )}
          </Button>
        </>
      ) : (
        <>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
            {t('phone.codeSentTo', 'We sent a verification code to {{phone}}', { phone: formatPhoneNumber(phoneNumber) })}
          </Typography>

          <TextField
            fullWidth
            label={t('phone.verificationCode', 'Verification Code')}
            value={verificationCode}
            onChange={(e) => setVerificationCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            placeholder="123456"
            disabled={loading}
            inputProps={{
              maxLength: 6,
              inputMode: 'numeric',
              pattern: '[0-9]*'
            }}
            InputProps={{
              startAdornment: (
                <InputAdornment position="start">
                  <Sms />
                </InputAdornment>
              ),
            }}
            sx={{ mb: 2 }}
          />

          {error && (
            <Alert severity="error" sx={{ mb: 2 }}>
              {error}
            </Alert>
          )}

          <Button
            fullWidth
            variant="contained"
            size="large"
            onClick={handleVerifyCode}
            disabled={loading || verificationCode.length !== 6}
            sx={{ py: 1.5, mb: 1 }}
          >
            {loading ? (
              <CircularProgress size={24} />
            ) : (
              t('phone.verifyCode', 'Verify Code')
            )}
          </Button>

          <Button
            fullWidth
            variant="text"
            onClick={handleResendCode}
            disabled={loading}
          >
            {t('phone.resendCode', 'Resend Code')}
          </Button>
        </>
      )}

      {/* Invisible security check container */}
      <div ref={verifierRef} />
    </Box>
  );
};
