import React, { useEffect, useState } from 'react';
import { TextField, InputAdornment, IconButton } from '@mui/material';
import { Visibility, VisibilityOff } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import { AUTH_CONFIG } from '../constants/authConfig';
import { validatePassphraseComplexity } from '../utils/passwordStrength';
import PasswordStrengthIndicator from './PasswordStrengthIndicator';
import PassphraseRequirements from './PassphraseRequirements';

/**
 * Shared "enter a new passphrase" input group: passphrase + confirm fields with
 * show/hide toggles, the length-weighted strength meter, and the live tiered
 * requirements checklist. Centralizes the passphrase-entry UI + validation so
 * the policy and its presentation live in ONE place instead of being duplicated
 * across every flow that sets a passphrase (change-passphrase, hardware-key
 * setup, key generation, …).
 *
 * Controlled on the passphrase value; the confirm field is managed internally.
 * Reports overall validity (meets policy AND both fields match) via
 * onValidityChange so callers can enable/disable their submit button, and
 * exposes the first validation error for inline display if desired.
 */

export interface PassphraseFieldsProps {
  value: string;
  onChange: (value: string) => void;
  /** Called whenever validity changes: true only when policy is met and confirm matches. */
  onValidityChange?: (valid: boolean) => void;
  /** Submit on Enter in either field. */
  onSubmit?: () => void;
  disabled?: boolean;
  /** Show the strength meter (default true). */
  showStrength?: boolean;
  passphraseLabel?: string;
  confirmLabel?: string;
}

const PassphraseFields: React.FC<PassphraseFieldsProps> = ({
  value,
  onChange,
  onValidityChange,
  onSubmit,
  disabled = false,
  showStrength = true,
  passphraseLabel,
  confirmLabel,
}) => {
  const { t } = useTranslation();
  const [confirm, setConfirm] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);

  const complexityErrors = validatePassphraseComplexity(value);
  const meetsPolicy = value.length > 0 && complexityErrors.length === 0;
  const matches = value.length > 0 && value === confirm;
  const valid = meetsPolicy && matches;

  useEffect(() => {
    onValidityChange?.(valid);
  }, [valid, onValidityChange]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && onSubmit) onSubmit();
  };

  const toggle = (setter: React.Dispatch<React.SetStateAction<boolean>>, shown: boolean) => (
    <InputAdornment position="end">
      <IconButton onClick={() => setter((s) => !s)} edge="end" disabled={disabled} tabIndex={-1}>
        {shown ? <VisibilityOff /> : <Visibility />}
      </IconButton>
    </InputAdornment>
  );

  return (
    <>
      <TextField
        fullWidth
        label={passphraseLabel ?? t('passphrase.newPassphrase', 'New Passphrase')}
        type={showPass ? 'text' : 'password'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={handleKeyDown}
        disabled={disabled}
        helperText={t('passphrase.newPassphraseHelper', 'At least {{min}} characters', {
          min: AUTH_CONFIG.passphrase.minLength,
        })}
        sx={{ mb: 2 }}
        InputProps={{ endAdornment: toggle(setShowPass, showPass) }}
      />

      {showStrength && value && (
        <PasswordStrengthIndicator
          password={value}
          mode="passphrase"
          label={t('passphrase.newPassphraseStrength', 'New Passphrase Strength')}
        />
      )}
      {value && <PassphraseRequirements passphrase={value} />}

      <TextField
        fullWidth
        label={confirmLabel ?? t('passphrase.confirmNewPassphrase', 'Confirm New Passphrase')}
        type={showConfirm ? 'text' : 'password'}
        value={confirm}
        onChange={(e) => setConfirm(e.target.value)}
        onKeyDown={handleKeyDown}
        disabled={disabled}
        error={confirm.length > 0 && !matches}
        helperText={
          confirm.length > 0 && !matches
            ? t('passphrase.errorMismatch', 'Passphrases do not match')
            : undefined
        }
        sx={{ mt: 1 }}
        InputProps={{ endAdornment: toggle(setShowConfirm, showConfirm) }}
      />
    </>
  );
};

export default PassphraseFields;
