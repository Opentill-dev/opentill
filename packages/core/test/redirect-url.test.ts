import { describe, expect, it } from 'vitest';
import { parseInvoiceRequest } from '../src/invoice-request';
import {
  MAX_REDIRECT_ORIGINS,
  MAX_REDIRECT_URL_LENGTH,
  parseRedirectOrigin,
  parseRedirectOrigins,
  parseRedirectUrl,
  redirectOriginAllowed,
} from '../src/redirect-url';

const url = (raw: unknown) => parseRedirectUrl(raw);
const bad = (raw: unknown) => {
  const r = url(raw);
  return r.ok ? undefined : r.message;
};

describe('parseRedirectUrl', () => {
  it('accepts an https URL with a path, query and fragment, normalised, and gives its origin', () => {
    expect(url('https://Shop.Example.com/order/42?key=abc#thanks')).toEqual({
      ok: true,
      value: { url: 'https://shop.example.com/order/42?key=abc#thanks', origin: 'https://shop.example.com' },
    });
    expect(url('https://shop.example.com:8443/x')).toMatchObject({ ok: true, value: { origin: 'https://shop.example.com:8443' } });
    expect(url('https://shop.example.com:443/x')).toMatchObject({ ok: true, value: { origin: 'https://shop.example.com' } });
  });

  it.each([
    ['http', 'http://shop.example.com/'],
    ['javascript', 'javascript:alert(1)'],
    ['data', 'data:text/html,hi'],
    ['protocol relative', '//shop.example.com/'],
    ['no scheme', 'shop.example.com/x'],
    ['credentials', 'https://user:pw@shop.example.com/'],
    ['user only', 'https://user@shop.example.com/'],
    ['IPv4', 'https://203.0.113.5/'],
    ['IPv4 decimal', 'https://3405803781/'],
    ['IPv4 hex', 'https://0xcb007105/'],
    ['IPv6', 'https://[2001:db8::1]/'],
    ['localhost', 'https://localhost/'],
    ['localhost dot', 'https://localhost./'],
    ['internal suffix', 'https://app.internal/'],
    ['single label', 'https://intranet/'],
    ['space', 'https://shop.example.com/a b'],
    ['newline', 'https://shop.example.com/a\nb'],
    ['tab in host', 'https://shop.exa\tmple.com/'],
    ['backslash', 'https://shop.example.com\\@evil.example/'],
    ['empty', ''],
    ['not a string', 42],
    ['null byte', 'https://shop.example.com/\u0000'],
  ])('refuses %s', (_name, raw) => {
    expect(bad(raw)).toBeTypeOf('string');
  });

  it('refuses a URL above the length limit and accepts one at it', () => {
    const base = 'https://shop.example.com/';
    expect(url(base + 'a'.repeat(MAX_REDIRECT_URL_LENGTH - base.length)).ok).toBe(true);
    expect(bad(base + 'a'.repeat(MAX_REDIRECT_URL_LENGTH - base.length + 1))).toMatch(/at most 2000/);
  });
});

describe('allowed origins', () => {
  it('normalises one origin and refuses anything that is more than a site', () => {
    expect(parseRedirectOrigin('https://Shop.Example.com')).toEqual({ ok: true, value: 'https://shop.example.com' });
    expect(parseRedirectOrigin('https://shop.example.com/')).toEqual({ ok: true, value: 'https://shop.example.com' });
    expect(parseRedirectOrigin('https://shop.example.com:8443')).toEqual({ ok: true, value: 'https://shop.example.com:8443' });
    for (const raw of ['https://shop.example.com/x', 'https://shop.example.com/?a=1', 'https://shop.example.com/#a', 'http://shop.example.com', 'https://*.example.com', 'https://shop.example.com.', 'shop.example.com', 'https://203.0.113.5']) {
      expect(parseRedirectOrigin(raw).ok, raw).toBe(false);
    }
  });

  it('takes a list: repeats are dropped, the size is capped, and the empty list is valid', () => {
    expect(parseRedirectOrigins(['https://a.example.com', 'https://A.example.com/', 'https://b.example.com'])).toEqual({
      ok: true,
      value: ['https://a.example.com', 'https://b.example.com'],
    });
    expect(parseRedirectOrigins([])).toEqual({ ok: true, value: [] });
    expect(parseRedirectOrigins('https://a.example.com').ok).toBe(false);
    expect(parseRedirectOrigins(['https://a.example.com', 'nope']).ok).toBe(false);
    const many = Array.from({ length: MAX_REDIRECT_ORIGINS + 1 }, (_, i) => `https://s${i}.example.com`);
    expect(parseRedirectOrigins(many).ok).toBe(false);
    expect(parseRedirectOrigins(many.slice(0, MAX_REDIRECT_ORIGINS)).ok).toBe(true);
  });

  it('compares the exact origin: a sibling, a parent, another port or scheme is not allowed', () => {
    const allowed = JSON.stringify(['https://shop.example.com']);
    expect(redirectOriginAllowed(allowed, 'https://shop.example.com')).toBe(true);
    for (const o of ['https://example.com', 'https://evil.shop.example.com', 'https://shop.example.com:8443', 'http://shop.example.com', 'https://shop.example.com.evil.example']) {
      expect(redirectOriginAllowed(allowed, o), o).toBe(false);
    }
    for (const stored of ['[]', '', 'not json', '{"a":1}', 'null', '"https://shop.example.com"']) {
      expect(redirectOriginAllowed(stored, 'https://shop.example.com'), stored).toBe(false);
    }
  });
});

describe('checkout.redirectURL in an invoice request', () => {
  const defaults = { currency: 'BTC', expirationMinutes: 15 };
  const parse = (checkout: unknown) => parseInvoiceRequest({ amount: '0.001', checkout }, defaults);

  it('carries a valid URL, with redirectAutomatically false unless asked', () => {
    expect(parse({ redirectURL: 'https://shop.example.com/thanks' })).toMatchObject({
      ok: true,
      value: { redirect: { url: 'https://shop.example.com/thanks', origin: 'https://shop.example.com', automatically: false } },
    });
    expect(parse({ redirectURL: 'https://shop.example.com/thanks', redirectAutomatically: true })).toMatchObject({
      ok: true,
      value: { redirect: { automatically: true } },
    });
  });

  it('has no redirect without a URL (null and absent are the same), and refuses a bad URL or flag with its reason', () => {
    expect(parseInvoiceRequest({ amount: '0.001' }, defaults)).not.toHaveProperty('value.redirect');
    expect(parse({ redirectURL: null, redirectAutomatically: true })).not.toHaveProperty('value.redirect');
    const r = parse({ redirectURL: 'http://shop.example.com/' });
    expect(r).toMatchObject({ ok: false });
    expect(!r.ok && r.message).toMatch(/redirectURL.*https/);
    expect(parse({ redirectURL: 'https://shop.example.com/', redirectAutomatically: 'yes' })).toMatchObject({ ok: false });
  });
});
