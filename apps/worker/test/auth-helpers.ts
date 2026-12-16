// A cookie-keeping "browser" for the session routes, and shortcuts to sign a user in through the real routes
// (email link, passkey registration, passkey sign-in). Used by the auth, roles and wallet tests.
import { BASE_URL, type Harness } from './harness';
import { SoftAuthenticator } from './authenticator';

export const ORIGIN = BASE_URL;

export class Browser {
  cookies = new Map<string, string>();
  csrf = '';
  /** Raw Set-Cookie headers of the last response. */
  lastSetCookie: string[] = [];
  constructor(readonly h: Harness, readonly ip = '203.0.113.7') {}

  cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  async fetch(path: string, init: RequestInit & { json?: unknown; origin?: string | null; csrf?: string | null; turnstile?: string } = {}): Promise<Response> {
    const { json, origin, csrf, turnstile, ...rest } = init;
    const headers = new Headers(rest.headers);
    if (this.cookies.size) headers.set('Cookie', this.cookieHeader());
    headers.set('CF-Connecting-IP', this.ip);
    const method = (rest.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && origin !== null) headers.set('Origin', origin ?? ORIGIN);
    if (method !== 'GET' && csrf !== null && (csrf ?? this.csrf)) headers.set('X-CSRF-Token', csrf ?? this.csrf);
    if (turnstile) headers.set('cf-turnstile-response', turnstile);
    if (json !== undefined) headers.set('content-type', 'application/json');
    const res = await this.h.request(path, { ...rest, method, headers, ...(json !== undefined ? { body: JSON.stringify(json) } : {}) });
    this.lastSetCookie = res.headers.getSetCookie();
    for (const sc of this.lastSetCookie) {
      const [pair, ...attrs] = sc.split(';');
      const i = pair!.indexOf('=');
      const name = pair!.slice(0, i).trim();
      const value = pair!.slice(i + 1).trim();
      if (attrs.some((a) => /max-age=0\b/i.test(a.trim())) || value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const clone = res.clone();
    const body = (await clone.json().catch(() => null)) as { csrfToken?: string; session?: { csrfToken?: string } } | null;
    if (body?.csrfToken) this.csrf = body.csrfToken;
    if (body?.session?.csrfToken) this.csrf = body.session.csrfToken;
    return res;
  }

  async session(): Promise<Record<string, unknown>> {
    return (await (await this.fetch('/auth/session')).json()) as Record<string, unknown>;
  }
}

/** Insert a user (and optionally a membership). */
export function addUser(h: Harness, o: { id: string; email: string; store?: string; role?: 'owner' | 'viewer' }): void {
  h.db.prepare('INSERT INTO users (id, email, created_at) VALUES (?, ?, 0)').run(o.id, o.email);
  if (o.store) h.db.prepare('INSERT INTO memberships (user_id, store_id, role, created_at) VALUES (?, ?, ?, 0)').run(o.id, o.store, o.role ?? 'owner');
}

/** The link token in the last email to `to`. */
export function lastLinkToken(h: Harness, to: string): string {
  const mail = [...h.emails].reverse().find((m) => m.to === to);
  const m = mail && /#link=([A-Za-z0-9_-]+)/.exec(mail.text);
  if (!m) throw new Error(`no link mailed to ${to}`);
  return m[1]!;
}

/** Ask for an email link and open it in the same browser: a magic-link session. */
export async function signInByEmail(b: Browser, email: string): Promise<Response> {
  const asked = await b.fetch('/auth/magic-link', { method: 'POST', json: { email }, turnstile: 'tok:email-link' });
  if (asked.status !== 202) throw new Error(`magic-link: ${asked.status} ${await asked.text()}`);
  return b.fetch('/auth/magic-link/consume', { method: 'POST', json: { token: lastLinkToken(b.h, email) } });
}

/** Register a passkey for the signed-in user (the session must be stepped up). */
export async function registerPasskey(b: Browser, name = 'Laptop'): Promise<SoftAuthenticator> {
  const auth = await SoftAuthenticator.create(ORIGIN);
  const o = (await (await b.fetch('/account/passkeys/options', { method: 'POST', json: {} })).json()) as { challengeId: string; options: { challenge: string; user: { id: string } } };
  const res = await b.fetch('/account/passkeys', { method: 'POST', json: { challengeId: o.challengeId, response: await auth.register(o.options), name } });
  if (res.status !== 201) throw new Error(`register: ${res.status} ${await res.text()}`);
  return auth;
}

export async function signInWithPasskey(b: Browser, auth: SoftAuthenticator, o: { origin?: string } = {}): Promise<Response> {
  const opts = (await (await b.fetch('/auth/passkey/options', { method: 'POST', json: {}, turnstile: 'tok:sign-in' })).json()) as { challengeId: string; options: { challenge: string } };
  return b.fetch('/auth/passkey/verify', { method: 'POST', json: { challengeId: opts.challengeId, response: await auth.assert(opts.options, o) } });
}

export async function stepUpWithPasskey(b: Browser, auth: SoftAuthenticator): Promise<Response> {
  const opts = (await (await b.fetch('/auth/step-up/passkey/options', { method: 'POST', json: {} })).json()) as { challengeId: string; options: { challenge: string } };
  return b.fetch('/auth/step-up/passkey/verify', { method: 'POST', json: { challengeId: opts.challengeId, response: await auth.assert(opts.options) } });
}

/**
 * A signed-in owner with a passkey (first run: email link, then a passkey, then a passkey sign-in). The passkey is
 * made 100 hours old before the sign-in, so it is past the new-factor hold (LOGINFIX-01) and the session can request
 * a wallet change; pass `{ young: true }` to keep it brand new.
 */
export async function ownerWithPasskey(h: Harness, email = 'a@example.com', o: { young?: boolean } = {}): Promise<{ b: Browser; auth: SoftAuthenticator }> {
  const b = new Browser(h);
  await signInByEmail(b, email);
  const auth = await registerPasskey(b);
  if (!o.young) agePasskeys(h, email);
  const res = await signInWithPasskey(b, auth);
  if (res.status !== 200) throw new Error(`passkey sign-in: ${res.status} ${await res.text()}`);
  return { b, auth };
}

/** Make every passkey of `email` (and its recovery codes) older by `hours` (default 100). */
export function agePasskeys(h: Harness, email = 'a@example.com', hours = 100): void {
  const user = h.db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: string };
  h.db.prepare('UPDATE passkeys SET created_at = created_at - ? WHERE user_id = ?').run(hours * 3_600_000, user.id);
  h.db.prepare('UPDATE recovery_codes SET created_at = created_at - ? WHERE user_id = ?').run(hours * 3_600_000, user.id);
}

/** Move the clock of everything that reads Date.now(). Use with vi.useFakeTimers({ toFake: ['Date'] }). */
export const MINUTE = 60_000;
