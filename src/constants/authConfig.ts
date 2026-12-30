/**
 * Authentication & security configuration.
 * Change values here to update requirements across the entire app.
 */

/**
 * OAuth providers to show in the Sign-in Methods section.
 * Each entry must match a provider enabled in Supabase under Authentication.
 *
 * Driven by VITE_OAUTH_PROVIDERS env var (comma-separated provider IDs).
 * Defaults to google.com if the var is not set.
 *
 * Supported values: google.com, github.com, microsoft.com, apple.com,
 *                   facebook.com, twitter.com, yahoo.com
 *
 * Example .env:
 *   VITE_OAUTH_PROVIDERS=google.com,github.com,microsoft.com
 */
export interface OAuthProviderConfig {
  providerId: string;
  label: string;
  icon: string; // key used to render the right icon in the UI
}

const PROVIDER_DEFAULTS: Record<string, Omit<OAuthProviderConfig, 'providerId'>> = {
  'google.com':    { label: 'Google',    icon: 'google' },
  'github.com':    { label: 'GitHub',    icon: 'github' },
  'microsoft.com': { label: 'Microsoft', icon: 'microsoft' },
  'apple.com':     { label: 'Apple',     icon: 'apple' },
  'facebook.com':  { label: 'Facebook',  icon: 'facebook' },
  'twitter.com':   { label: 'Twitter / X', icon: 'twitter' },
  'yahoo.com':     { label: 'Yahoo',     icon: 'yahoo' },
};

function parseEnabledOAuthProviders(): OAuthProviderConfig[] {
  const raw = import.meta.env.VITE_OAUTH_PROVIDERS as string | undefined;
  const ids = raw
    ? raw.split(',').map(s => s.trim()).filter(Boolean)
    : ['google.com'];
  return ids
    .filter(id => PROVIDER_DEFAULTS[id])
    .map(id => ({ providerId: id, ...PROVIDER_DEFAULTS[id] }));
}

export const ENABLED_OAUTH_PROVIDERS: OAuthProviderConfig[] = parseEnabledOAuthProviders();

/**
 * One length tier of the passphrase policy. A passphrase is governed by the
 * first tier whose `maxLength` it fits within (length <= maxLength).
 */
export interface PassphraseTier {
  maxLength: number;
  requireNumber?: boolean;
  requireSpecial?: boolean;
  requireNumberOrSpecial?: boolean;
}

export const AUTH_CONFIG = {
  /**
   * Login password requirements (used at signup / password change).
   * These are for the Supabase Auth password, not the encryption passphrase.
   */
  password: {
    minLength: 8,
    requireUppercase: true,
    requireLowercase: true,
    requireNumber: true,
    requireSpecial: true,
  },

  /**
   * Encryption passphrase requirements — LENGTH-TIERED (NIST SP 800-63B style).
   *
   * Entropy comes mostly from length, so complexity requirements RELAX as the
   * passphrase gets longer: short passphrases must include a number and a
   * special character; long ones can rely on length alone. This makes short
   * passphrases genuinely stronger while letting users pick memorable long
   * passphrases (e.g. a four-word phrase) without forced symbol substitution.
   *
   * Tiers are evaluated top-down; the FIRST tier whose `maxLength` the
   * passphrase fits within (length <= maxLength) applies. The last tier uses
   * maxLength: Infinity as the catch-all. `minLength` is the hard floor below
   * which any passphrase is rejected outright.
   */
  passphrase: {
    minLength: 12, // hard floor — anything shorter is rejected
    tiers: [
      // 12–15 chars: need BOTH a number and a special character.
      { maxLength: 15, requireNumber: true,  requireSpecial: true },
      // 16–19 chars: need a number OR a special character (either one class).
      { maxLength: 19, requireNumberOrSpecial: true },
      // 20+ chars: length alone is sufficient — no complexity required.
      { maxLength: Infinity },
    ] as PassphraseTier[],
  },

  /**
   * Thresholds used by the password strength meter (0–100 score).
   * Each tier adds 25 points when met.
   */
  strengthMeter: {
    tier1Length: 8,   // first length tier
    tier2Length: 12,  // second length tier (adds another 25 pts)
  },
} as const;
