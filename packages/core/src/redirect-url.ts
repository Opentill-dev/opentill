/**
 * The address a shopper may be sent back to after the hosted checkout (`checkout.redirectURL`).
 *
 * The shopper's browser follows it, so this is not about reaching internal services (webhooks, WH-02) but about
 * sending a payer to a page the merchant never meant (ADDR-04): an invoice may carry a redirect URL only when its
 * origin is one the merchant allowed in the dashboard. This file holds the pure rules; the store's list and the
 * comparison live in the Worker.
 *
 * - https only, no credentials, a host name that is public (no IP literal in any encoding, no local or internal
 *   name), at most 2000 characters, no whitespace or control characters.
 * - An allowed origin is `https://host` or `https://host:port`: no path, query or fragment.
 */
import { NON_PUBLIC_SUFFIXES } from './webhooks';

export const MAX_REDIRECT_URL_LENGTH = 2000;
export const MAX_REDIRECT_ORIGINS = 10;

export type RedirectResult<T> = { ok: true; value: T } | { ok: false; message: string };

// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARS = /[\x00-\x20\x7f-\x9f\\]/;

function parseHttps(raw: unknown, what: string, maxLength: number): RedirectResult<URL> {
  if (typeof raw !== 'string' || raw.length === 0) return { ok: false, message: `${what} must be a text` };
  if (raw.length > maxLength) return { ok: false, message: `${what} must be at most ${maxLength} characters` };
  if (FORBIDDEN_CHARS.test(raw)) return { ok: false, message: `${what} must not contain spaces, control characters or backslashes` };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, message: `${what} is not a URL` };
  }
  if (url.protocol !== 'https:') return { ok: false, message: `${what} must use https` };
  if (url.username || url.password) return { ok: false, message: `${what} must not contain credentials` };
  // The parser keeps a trailing dot (`localhost.`); the name is the same host.
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (host === '' || host.startsWith('[') || host.includes(':')) return { ok: false, message: `${what} must use a host name, not an IP address` };
  const lastLabel = host.slice(host.lastIndexOf('.') + 1);
  if (/^(0x[0-9a-f]*|\d+)$/i.test(lastLabel)) return { ok: false, message: `${what} must use a host name, not an IP address` };
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host)) return { ok: false, message: `${what} must use a plain host name (letters, digits, hyphens and dots)` };
  if (host === 'localhost' || !host.includes('.') || NON_PUBLIC_SUFFIXES.some((s) => host.endsWith(s))) {
    return { ok: false, message: `${what} must use a public host` };
  }
  return { ok: true, value: url };
}

/** A redirect URL from an invoice: the normalised URL and its origin. */
export function parseRedirectUrl(raw: unknown): RedirectResult<{ url: string; origin: string }> {
  const r = parseHttps(raw, 'checkout.redirectURL', MAX_REDIRECT_URL_LENGTH);
  return r.ok ? { ok: true, value: { url: r.value.href, origin: r.value.origin } } : r;
}

/** One allowed origin from the store setting, normalised (`https://Shop.Example.com/` becomes `https://shop.example.com`). */
export function parseRedirectOrigin(raw: unknown): RedirectResult<string> {
  const r = parseHttps(raw, 'a return address', 253 + 'https://'.length + 6);
  if (!r.ok) return r;
  const u = r.value;
  if (u.hostname.endsWith('.')) return { ok: false, message: 'a return address must not end its host name with a dot' };
  if ((u.pathname !== '/' && u.pathname !== '') || u.search !== '' || u.hash !== '') {
    return { ok: false, message: 'a return address is a site only, like https://shop.example.com, with no path, query or fragment' };
  }
  return { ok: true, value: u.origin };
}

/** The store's list: up to MAX_REDIRECT_ORIGINS origins, normalised and without repeats (an empty list is valid: no return). */
export function parseRedirectOrigins(raw: unknown): RedirectResult<string[]> {
  if (!Array.isArray(raw)) return { ok: false, message: 'origins must be a list of sites' };
  if (raw.length > MAX_REDIRECT_ORIGINS) return { ok: false, message: `at most ${MAX_REDIRECT_ORIGINS} return addresses` };
  const out: string[] = [];
  for (const item of raw) {
    const r = parseRedirectOrigin(item);
    if (!r.ok) return r;
    if (!out.includes(r.value)) out.push(r.value);
  }
  return { ok: true, value: out };
}

/** Whether `origin` (as `new URL(...).origin` gives it) is one of the allowed origins (JSON array text, as stored). */
export function redirectOriginAllowed(allowedJson: string, origin: string): boolean {
  try {
    const list = JSON.parse(allowedJson) as unknown;
    return Array.isArray(list) && list.includes(origin);
  } catch {
    return false;
  }
}
