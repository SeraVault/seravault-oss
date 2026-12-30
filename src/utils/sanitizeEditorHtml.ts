import DOMPurify from 'dompurify';

/**
 * DOMPurify's default URI allow-list plus the app's own `attachment:` scheme.
 *
 * Rich-text fields written by older builds reference encrypted images as
 * `attachment://<fileId>`. Those references must survive a load → save round
 * trip through the editor, otherwise opening an old note and saving it would
 * silently drop its images.
 */
const EDITOR_URI_ALLOWLIST =
  /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|attachment):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i;

/**
 * Sanitize rich-text HTML before it is written into the editor's DOM.
 *
 * Rich-text field values are NOT trusted: they come from decrypted form files
 * that another user may have authored and shared, or from an imported file.
 * Assigning such a value to `innerHTML` unsanitized runs any inline event
 * handler it carries (`<img src=x onerror=…>`) in the vault's origin, where the
 * unlocked private key lives. The read-only viewer already sanitizes; the
 * editor must too.
 */
export function sanitizeEditorHtml(html: string): string {
  return DOMPurify.sanitize(html, { ALLOWED_URI_REGEXP: EDITOR_URI_ALLOWLIST });
}

/**
 * Sanitize rich-text HTML for READ-ONLY display (form viewer, print).
 *
 * Beyond script removal this drops elements the editor never produces but
 * which let shared content act on the page around it: `<style>` (restyle or
 * overlay the app's own UI, CSS-selector probing) and form controls (a fake
 * "re-enter your passphrase" box inside a shared note).
 */
export function sanitizeViewerHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'option'],
  });
}
