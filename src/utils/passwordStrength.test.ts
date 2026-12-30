import { describe, it, expect } from 'vitest';
import {
  validatePassphraseComplexity,
  calculatePassphraseStrength,
} from './passwordStrength';

const accepts = (p: string) => validatePassphraseComplexity(p).length === 0;

describe('validatePassphraseComplexity — length-tiered policy', () => {
  it('rejects anything below the 12-char floor regardless of complexity', () => {
    expect(accepts('Ab1!')).toBe(false);
    expect(accepts('Ab1!Ab1!Ab')).toBe(false); // 10 chars
  });

  describe('12–15 chars: requires a number AND a special character', () => {
    it('rejects letters only', () => {
      expect(accepts('abcdefghijkl')).toBe(false); // 12
    });
    it('rejects number without special', () => {
      expect(accepts('abcdefghij12')).toBe(false);
    });
    it('rejects special without number', () => {
      expect(accepts('abcdefghij!@')).toBe(false);
    });
    it('accepts number + special', () => {
      expect(accepts('abcdefghij1!')).toBe(true); // 12
      expect(accepts('abcdefghijklm1!')).toBe(true); // 15
    });
  });

  describe('16–19 chars: requires a number OR a special character', () => {
    it('rejects letters only', () => {
      expect(accepts('abcdefghijklmnop')).toBe(false); // 16
    });
    it('accepts with just a number', () => {
      expect(accepts('abcdefghijklmno1')).toBe(true); // 16
    });
    it('accepts with just a special char', () => {
      expect(accepts('abcdefghijklmno!')).toBe(true);
    });
  });

  describe('20+ chars: length alone is sufficient', () => {
    it('accepts letters only at 20', () => {
      expect(accepts('abcdefghijklmnopqrst')).toBe(true);
    });
    it('accepts a multi-word passphrase with spaces', () => {
      expect(accepts('my family summer trip')).toBe(true); // 21
    });
  });
});

describe('calculatePassphraseStrength — length-weighted', () => {
  it('is 0 for empty', () => {
    expect(calculatePassphraseStrength('')).toBe(0);
  });
  it('scores a long letters-only passphrase as strong (>=75)', () => {
    expect(calculatePassphraseStrength('abcdefghijklmnopqrst')).toBeGreaterThanOrEqual(75);
  });
  it('scores a short complex passphrase below a long one', () => {
    const short = calculatePassphraseStrength('abcdefghij1!'); // 12, complex
    const long = calculatePassphraseStrength('correct horse battery staple'); // long
    expect(long).toBeGreaterThan(short);
  });
});
