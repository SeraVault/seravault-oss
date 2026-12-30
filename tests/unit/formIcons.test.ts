/**
 * Form icon resolution.
 *
 * The load-bearing detail: saved form files are named `${title}.${category}.form`
 * (see generateDocumentName in utils/formFiles.ts), so the segment available to
 * file lists is the template's CATEGORY ('Finance'), not its templateId
 * ('credit_card'). These tests drive resolution through filenames built the same
 * way the app builds them, so a future change to the naming scheme fails here
 * instead of silently reverting every form to the generic icon.
 */
import { describe, it, expect } from 'vitest';
import { getBuiltInFormTemplates } from '../../src/utils/embeddedTemplates';
import { getFormTypeFromFilename } from '../../src/utils/formFiles';
import {
  getIconForFormType,
  getIconForFormFile,
  getIconForTemplateIcon,
  DEFAULT_FORM_FILE_ICON,
  DEFAULT_FORM_ICON,
} from '../../src/utils/formIcons';

/** Mirrors generateDocumentName() in utils/formFiles.ts. */
const realFilename = (template: { category?: string }) =>
  `My Item.${template.category}.form`;

const builtIns = () =>
  Object.values(getBuiltInFormTemplates()) as Array<{
    templateId?: string;
    category?: string;
    icon?: string;
  }>;

describe('getIconForFormFile (real app-generated filenames)', () => {
  it('resolves a non-generic icon for every built-in template', () => {
    const fallbacks = builtIns()
      .filter((t) => getIconForFormFile(realFilename(t)) === DEFAULT_FORM_FILE_ICON)
      .map((t) => t.templateId);
    expect(fallbacks).toEqual([]);
  });

  it('gives each category its own distinct icon', () => {
    const categories = [...new Set(builtIns().map((t) => t.category))];
    const icons = categories.map((c) => getIconForFormType(c));
    expect(new Set(icons).size).toBe(categories.length);
  });

  it('falls back to the generic form icon for legacy and unknown names', () => {
    // Legacy files saved without a category segment.
    expect(getFormTypeFromFilename('Legacy.form')).toBeNull();
    expect(getIconForFormFile('Legacy.form')).toBe(DEFAULT_FORM_FILE_ICON);
    // 'custom' is generateDocumentName's fallback category for template-less forms.
    expect(getIconForFormType('custom')).toBe(DEFAULT_FORM_FILE_ICON);
    expect(getIconForFormType(null)).toBe(DEFAULT_FORM_FILE_ICON);
  });
});

describe('getIconForFormType', () => {
  it('prefers a templateId match over the coarser category match', () => {
    // Both are category 'Finance' but must keep their own per-template glyphs.
    expect(getIconForFormType('credit_card')).not.toBe(getIconForFormType('bank_account'));
    expect(getIconForFormType('credit_card')).not.toBe(getIconForFormType('Finance'));
  });

  it('matches categories case-insensitively', () => {
    expect(getIconForFormType('finance')).toBe(getIconForFormType('Finance'));
    expect(getIconForFormType('TRAVEL')).toBe(getIconForFormType('Travel'));
  });
});

describe('getIconForTemplateIcon (form picker path)', () => {
  it('resolves every icon string used by the built-in templates', () => {
    const unresolved = builtIns()
      .filter((t) => t.icon && getIconForTemplateIcon(t.icon) === DEFAULT_FORM_ICON)
      .map((t) => `${t.templateId}:${t.icon}`);
    expect(unresolved).toEqual([]);
  });

  it('falls back for unknown or missing icon names', () => {
    expect(getIconForTemplateIcon('NoSuchIcon')).toBe(DEFAULT_FORM_ICON);
    expect(getIconForTemplateIcon(undefined)).toBe(DEFAULT_FORM_ICON);
  });
});
