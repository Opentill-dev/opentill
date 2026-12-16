// The static pages must work under the strict CSP the worker sends: no inline script, no inline style,
// no event-handler attributes, nothing from another origin except Turnstile (loaded by code, not markup).
import { describe, expect, it } from 'vitest';
import { PAGE_CSP, PAGE_HEADERS, pageConfig } from '../../worker/src/pages';
import { page } from './helpers';

const pages = ['checkout.html', 'dashboard.html', 'shop.html', 'pay.html'] as const;

describe.each(pages)('%s', (name) => {
  const doc = page(name, { network: 'mainnet', turnstileSiteKey: 'k' }).window.document;
  it('has no inline script, style element, style attribute or event handler', () => {
    for (const s of doc.querySelectorAll('script')) expect(s.getAttribute('src'), 'inline script').toMatch(/^\/static\/[\w.-]+\.js$/);
    expect(doc.querySelectorAll('style')).toHaveLength(0);
    for (const e of doc.querySelectorAll('*')) {
      for (const a of e.getAttributeNames()) {
        expect(a, `${e.tagName} ${a}`).not.toMatch(/^on/i);
        expect(a, `${e.tagName} style attribute`).not.toBe('style');
      }
      expect(e.getAttribute('href') ?? '').not.toMatch(/^\s*javascript:/i);
    }
  });
  it('loads only same-origin static files', () => {
    for (const l of doc.querySelectorAll('link[href], script[src], img[src]')) {
      expect(l.getAttribute('href') ?? l.getAttribute('src')).toMatch(/^\/static\//);
    }
    expect(doc.querySelectorAll('form[action], iframe, object, embed, base')).toHaveLength(0);
  });
  it('is declared English, responsive, no-referrer, noindex, with the config placeholder', () => {
    expect(doc.documentElement.lang).toBe('en');
    expect(doc.querySelector('meta[name="viewport"]')!.getAttribute('content')).toMatch(/width=device-width/);
    expect(doc.querySelector('meta[name="referrer"]')!.getAttribute('content')).toBe('no-referrer');
    expect(doc.querySelector('meta[name="robots"]')!.getAttribute('content')).toMatch(/noindex/);
    expect(doc.querySelector('meta[name="color-scheme"]')!.getAttribute('content')).toBe('light dark');
    expect(doc.querySelector('meta[name="opentill-config"]')).not.toBeNull();
    expect(doc.querySelector('main')).not.toBeNull();
    expect(doc.querySelectorAll('h1')).toHaveLength(1);
  });
  it('every control has an accessible name', () => {
    for (const c of doc.querySelectorAll('input:not([type=checkbox]):not([type=radio]), select, textarea')) {
      const id = c.getAttribute('id');
      expect(id && doc.querySelector(`label[for="${id}"]`), `label for ${id}`).toBeTruthy();
    }
  });
});

describe('page security headers (worker/src/pages.ts)', () => {
  it('CSP forbids inline code and unknown origins', () => {
    const directives = Object.fromEntries(PAGE_CSP.split('; ').map((d) => [d.split(' ')[0]!, d.split(' ').slice(1)]));
    expect(directives['default-src']).toEqual(["'none'"]);
    expect(directives['script-src']).toEqual(["'self'", 'https://challenges.cloudflare.com']);
    expect(directives['style-src']).toEqual(["'self'"]);
    expect(directives['frame-src']).toEqual(['https://challenges.cloudflare.com']);
    expect(directives['frame-ancestors']).toEqual(["'none'"]);
    expect(directives['base-uri']).toEqual(["'none'"]);
    expect(PAGE_CSP).not.toMatch(/unsafe-inline|unsafe-eval|\*|http:/);
  });
  it('sends the capability-protecting headers', () => {
    expect(PAGE_HEADERS['Referrer-Policy']).toBe('no-referrer');
    expect(PAGE_HEADERS['Cache-Control']).toBe('no-store');
    expect(PAGE_HEADERS['X-Content-Type-Options']).toBe('nosniff');
    expect(PAGE_HEADERS['X-Frame-Options']).toBe('DENY');
    expect(PAGE_HEADERS['Strict-Transport-Security']).toMatch(/^max-age=\d{8,}/);
    expect(PAGE_HEADERS['Cross-Origin-Opener-Policy']).toBe('same-origin');
  });
  it('hands the page only the network and the public site key', () => {
    expect(Object.keys(pageConfig({ NETWORK: 'testnet', TURNSTILE_SITE_KEY: 'k' })).sort()).toEqual(['network', 'turnstileSiteKey']);
    expect(pageConfig({ NETWORK: 'mainnet', TURNSTILE_SITE_KEY: 'k' }).network).toBe('mainnet');
  });
});
