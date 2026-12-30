import React from 'react';
import { Box, Typography } from '@mui/material';
import { CheckCircle, RadioButtonUnchecked, InfoOutlined } from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import { AUTH_CONFIG } from '../constants/authConfig';

const { passphrase: cfg } = AUTH_CONFIG;

interface PassphraseRequirementsProps {
  passphrase: string;
}

/** The complexity tier that applies to a passphrase of the given length. */
const tierFor = (length: number) =>
  cfg.tiers.find((tier) => length <= tier.maxLength) ?? cfg.tiers[cfg.tiers.length - 1];

/**
 * Live, LENGTH-TIERED passphrase requirements. The complexity rules shown adapt
 * to what the user has typed: short passphrases show number/special-char rules;
 * as the passphrase grows past each tier boundary those rules relax and drop
 * away, with a hint that length can substitute for complexity.
 */
const PassphraseRequirements: React.FC<PassphraseRequirementsProps> = ({ passphrase }) => {
  const { t } = useTranslation();

  if (!passphrase) return null;

  const len = passphrase.length;
  const meetsFloor = len >= cfg.minLength;
  const tier = tierFor(len);
  const hasNumber = /\d/.test(passphrase);
  const hasSpecial = /[^a-zA-Z\d]/.test(passphrase);

  type Req = { label: string; met: boolean };
  const requirements: Req[] = [
    {
      label: t('profile.passphraseRequirementMinLength', 'At least {{min}} characters', { min: cfg.minLength }),
      met: meetsFloor,
    },
  ];

  // Only surface complexity rules once the length floor is met — before that,
  // "make it longer" is the only actionable guidance.
  if (meetsFloor) {
    if (tier.requireNumber) {
      requirements.push({
        label: t('profile.passphraseRequirementNumber', 'One number'),
        met: hasNumber,
      });
    }
    if (tier.requireSpecial) {
      requirements.push({
        label: t('profile.passphraseRequirementSpecial', 'One special character'),
        met: hasSpecial,
      });
    }
    if (tier.requireNumberOrSpecial) {
      requirements.push({
        label: t('profile.passphraseRequirementNumberOrSpecial', 'One number or special character'),
        met: hasNumber || hasSpecial,
      });
    }
  }

  // Hint that length can replace complexity, shown until they reach the
  // no-complexity tier (which has neither requirement flag set).
  const atNoComplexityTier =
    !tier.requireNumber && !tier.requireSpecial && !tier.requireNumberOrSpecial;
  const showLengthHint = meetsFloor && !atNoComplexityTier;

  return (
    <Box sx={{ mb: 2 }}>
      <Typography variant="caption" color="text.secondary" sx={{ mb: 1, display: 'block' }}>
        {t('profile.passphraseRequirements', 'Passphrase Requirements:')}
      </Typography>
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
        {requirements.map((req, index) => (
          <Box key={index} sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
            {req.met
              ? <CheckCircle sx={{ fontSize: 16, color: 'success.main' }} />
              : <RadioButtonUnchecked sx={{ fontSize: 16, color: 'text.disabled' }} />}
            <Typography
              variant="caption"
              sx={{ color: req.met ? 'success.main' : 'text.secondary', fontWeight: req.met ? 600 : 400 }}
            >
              {req.label}
            </Typography>
          </Box>
        ))}
        {showLengthHint && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
            <InfoOutlined sx={{ fontSize: 16, color: 'info.main' }} />
            <Typography variant="caption" sx={{ color: 'text.secondary', fontStyle: 'italic' }}>
              {t('profile.passphraseLengthHint', 'Tip: a longer passphrase needs no numbers or symbols')}
            </Typography>
          </Box>
        )}
      </Box>
    </Box>
  );
};

export default PassphraseRequirements;
