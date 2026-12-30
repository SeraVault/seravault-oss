import { describe, it, expect } from 'vitest';
import { sanitizeEditorHtml } from './sanitizeEditorHtml';

describe('sanitizeEditorHtml', () => {
  it('strips inline event handlers', () => {
    const out = sanitizeEditorHtml('<p>hi</p><img src="x" onerror="alert(1)">');
    expect(out).not.toMatch(/onerror/i);
    expect(out).toContain('<p>hi</p>');
  });

  it('strips script elements and javascript: links', () => {
    const out = sanitizeEditorHtml('<script>alert(1)</script><a href="javascript:alert(1)">x</a>');
    expect(out).not.toMatch(/<script/i);
    expect(out).not.toMatch(/javascript:/i);
  });

  it('keeps the formatting Quill produces', () => {
    const html =
      '<h1>Title</h1><p class="ql-align-center"><strong style="color: rgb(230, 0, 0);">bold</strong></p>' +
      '<ul><li>one</li></ul><a href="https://example.com" target="_blank">link</a>';
    const out = sanitizeEditorHtml(html);
    expect(out).toContain('class="ql-align-center"');
    expect(out).toContain('style="color: rgb(230, 0, 0);"');
    expect(out).toContain('href="https://example.com"');
    expect(out).toContain('<li>one</li>');
  });

  it('keeps embedded base64 images', () => {
    const src = 'data:image/png;base64,iVBORw0KGgo=';
    expect(sanitizeEditorHtml(`<img src="${src}">`)).toContain(src);
  });

  it('keeps legacy attachment:// image references', () => {
    const out = sanitizeEditorHtml('<img src="attachment://abc123">');
    expect(out).toContain('attachment://abc123');
  });
});
