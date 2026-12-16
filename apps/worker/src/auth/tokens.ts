// Random tokens, peppered hashes and constant-time comparison for merchant sign-in (ADR 0011).
// Every secret the browser or an email holds (session id, email link token, recovery code) is stored only as
// HMAC-SHA256(SESSION_PEPPER, "<purpose>|<value>"), so a read of D1 alone gives nothing usable.

export const b64url = (bytes: Uint8Array): string => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** `bytes` random bytes, base64url (32 bytes = 256 bits by default). */
export const randomToken = (bytes = 32): string => b64url(crypto.getRandomValues(new Uint8Array(bytes)));

/** The pepper must be base64 of at least 32 bytes. */
export function pepperBytes(pepper: string | undefined): Uint8Array | undefined {
  if (!pepper) return undefined;
  try {
    const raw = Uint8Array.from(atob(pepper.trim()), (c) => c.charCodeAt(0));
    return raw.length >= 32 ? raw : undefined;
  } catch {
    return undefined;
  }
}

const keyCache = new Map<string, Promise<CryptoKey>>();
function hmacKey(pepper: string): Promise<CryptoKey> {
  let k = keyCache.get(pepper);
  if (!k) {
    const raw = pepperBytes(pepper);
    if (!raw) throw new Error('SESSION_PEPPER must be base64 of at least 32 bytes');
    k = crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    keyCache.set(pepper, k);
  }
  return k;
}

export type HashPurpose = 'session' | 'csrf' | 'link' | 'nonce' | 'recovery' | 'email' | 'ip' | 'notme';

/** Hex HMAC-SHA256(pepper, "<purpose>|<value>"). Throws when the pepper is missing or too short. */
export async function pepperedHash(pepper: string | undefined, purpose: HashPurpose, value: string): Promise<string> {
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(pepper ?? ''), new TextEncoder().encode(`${purpose}|${value}`));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time string equality (length leaks, content does not). */
export function constantTimeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/** Ten recovery codes: 10 base32 characters each (50 bits), shown as xxxxx-xxxxx. */
const B32 = 'abcdefghijkmnpqrstuvwxyz23456789'; // no l, o, 0, 1
export function newRecoveryCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  const chars = [...bytes].map((b) => B32[b & 31]!).join('');
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
}
/** What the user typed, normalized: lower case, no spaces or dashes. */
export const normalizeRecoveryCode = (s: string): string => s.toLowerCase().replace(/[\s-]/g, '');

/** Lower-cased, trimmed email, or undefined when it does not look like one. */
export function normalizeEmail(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const e = raw.trim().toLowerCase();
  return e.length <= 254 && /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/.test(e) ? e : undefined;
}
