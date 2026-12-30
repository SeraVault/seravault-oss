import { AUTH_CONFIG } from '../constants/authConfig';

const { password: pwdCfg, passphrase: ppCfg, strengthMeter } = AUTH_CONFIG;

/**
 * Calculates password/passphrase strength (0–100).
 * Driven by authConfig — change thresholds there, not here.
 */
export const calculatePasswordStrength = (password: string): number => {
  if (!password) return 0;
  let strength = 0;
  if (password.length >= strengthMeter.tier1Length) strength += 25;
  if (password.length >= strengthMeter.tier2Length) strength += 25;
  if (/[a-z]/.test(password) && /[A-Z]/.test(password)) strength += 25;
  if (/\d/.test(password) && /[^a-zA-Z\d]/.test(password)) strength += 25;
  return strength;
};

/**
 * Passphrase strength (0–100), LENGTH-WEIGHTED to match the tiered policy.
 * Length is the dominant factor; a long passphrase reads as Strong even with
 * no digits/symbols, while a short one needs complexity to score well.
 */
export const calculatePassphraseStrength = (passphrase: string): number => {
  if (!passphrase) return 0;
  const len = passphrase.length;
  let strength = 0;

  // Length tiers (aligned with the policy: 12 floor, 16 mid, 20 long).
  if (len >= ppCfg.minLength) strength += 25; // meets the hard floor
  if (len >= 16) strength += 25;              // mid tier — one class or long
  if (len >= 20) strength += 25;              // long — length alone is strong

  // Character-class variety adds the remaining 25, but caps below "Strong" for
  // anything not meeting the 20-char length bar so short passphrases can't fake
  // a full score with symbols alone.
  const hasNumber = /\d/.test(passphrase);
  const hasSpecial = /[^a-zA-Z\d]/.test(passphrase);
  const hasMixedCase = /[a-z]/.test(passphrase) && /[A-Z]/.test(passphrase);
  const classes = [hasNumber, hasSpecial, hasMixedCase].filter(Boolean).length;
  if (classes >= 2) strength += 25;
  else if (classes === 1) strength += 10;

  return Math.min(100, strength);
};

export const getStrengthColor = (strength: number): 'error' | 'warning' | 'info' | 'success' => {
  if (strength <= 25) return 'error';
  if (strength <= 50) return 'warning';
  if (strength <= 75) return 'info';
  return 'success';
};

export const getStrengthLabel = (strength: number): string => {
  if (strength <= 25) return 'Weak';
  if (strength <= 50) return 'Fair';
  if (strength <= 75) return 'Good';
  return 'Strong';
};

/**
 * Validates login password complexity (signup / password change).
 * Rules driven by AUTH_CONFIG.password.
 */
export const validatePasswordComplexity = (password: string): string[] => {
  const errors: string[] = [];
  if (password.length < pwdCfg.minLength)
    errors.push(`Password must be at least ${pwdCfg.minLength} characters long`);
  if (pwdCfg.requireUppercase && !/[A-Z]/.test(password))
    errors.push('Password must contain at least one uppercase letter');
  if (pwdCfg.requireLowercase && !/[a-z]/.test(password))
    errors.push('Password must contain at least one lowercase letter');
  if (pwdCfg.requireNumber && !/\d/.test(password))
    errors.push('Password must contain at least one number');
  if (pwdCfg.requireSpecial && !/[^a-zA-Z\d]/.test(password))
    errors.push('Password must contain at least one special character (!@#$%^&*(),.?":{}|<>)');
  return errors;
};

/** The complexity tier that applies to a passphrase of the given length. */
const passphraseTierFor = (length: number) =>
  ppCfg.tiers.find((tier) => length <= tier.maxLength) ??
  ppCfg.tiers[ppCfg.tiers.length - 1];

/**
 * Validates encryption passphrase complexity using LENGTH-TIERED rules
 * (AUTH_CONFIG.passphrase). Complexity requirements relax as length grows:
 * short passphrases need a number + special char; long ones rely on length.
 */
export const validatePassphraseComplexity = (passphrase: string): string[] => {
  const errors: string[] = [];

  // Hard length floor first — nothing shorter is acceptable regardless of tier.
  if (passphrase.length < ppCfg.minLength) {
    errors.push(`Passphrase must be at least ${ppCfg.minLength} characters long`);
    return errors; // no point reporting tier rules for an already-too-short value
  }

  const tier = passphraseTierFor(passphrase.length);
  const hasNumber = /\d/.test(passphrase);
  const hasSpecial = /[^a-zA-Z\d]/.test(passphrase);

  if (tier.requireNumber && !hasNumber)
    errors.push('Passphrase must contain at least one number');
  if (tier.requireSpecial && !hasSpecial)
    errors.push('Passphrase must contain at least one special character (!@#$%^&*(),.?":{}|<>)');
  if (tier.requireNumberOrSpecial && !(hasNumber || hasSpecial))
    errors.push('Passphrase must contain at least one number or special character — or make it longer');

  return errors;
};
