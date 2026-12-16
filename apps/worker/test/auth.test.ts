// Merchant sign-in (ADR 0011): passkeys with a simulated authenticator, email links, sessions, CSRF, step-up,
// recovery codes and passkey management. Every test drives the real routes through app.request.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHarness, type Harness } from './harness';
import { SoftAuthenticator } from './authenticator';
import { addUser, agePasskeys, Browser, lastLinkToken, MINUTE, ORIGIN, ownerWithPasskey, registerPasskey, signInByEmail, signInWithPasskey, stepUpWithPasskey } from './auth-helpers';

let h: Harness;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.UTC(2026, 11, 3, 12));
  h = await createHarness();
});
afterEach(() => vi.useRealTimers());
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const count = (sql: string, ...p: Array<string | number>) => (h.db.prepare(sql).get(...p) as { n: number }).n;

describe('passkeys (WebAuthn, simulated ES256 authenticator)', () => {
  it('first run: an email link signs in a user without a passkey, who registers one and signs in with it', async () => {
    const b = new Browser(h);
    const first = await signInByEmail(b, 'a@example.com');
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ authenticated: true, method: 'magic-link', passkeys: 0, stores: [{ id: 's1', role: 'owner' }] });
    const auth = await registerPasskey(b, 'MacBook');
    expect(h.db.prepare('SELECT name, sign_count FROM passkeys').all()).toEqual([{ name: 'MacBook', sign_count: 0 }]);
    const fresh = new Browser(h);
    const res = await signInWithPasskey(fresh, auth);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ authenticated: true, method: 'passkey', user: { email: 'a@example.com' } });
    expect(count(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'sign_in' AND outcome = 'ok'`)).toBe(2);
  });

  it('the session cookie is __Host-, HttpOnly, Secure, SameSite=Strict, Path=/ and holds 256 bits; only its HMAC is stored', async () => {
    const { b } = await ownerWithPasskey(h);
    const set = b.lastSetCookie.find((c) => c.startsWith('__Host-ot_session='))!;
    expect(set).toMatch(/; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=43200$/);
    const value = b.cookies.get('__Host-ot_session')!;
    expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(h.db.prepare('SELECT * FROM sessions').all())).not.toContain(value);
  });

  it('an assertion for another origin or relying party, or without user verification, is refused', async () => {
    const { auth } = await ownerWithPasskey(h);
    expect((await signInWithPasskey(new Browser(h), auth, { origin: 'https://evil.example' })).status).toBe(401);
    auth.userVerified = false;
    expect((await signInWithPasskey(new Browser(h), auth)).status).toBe(401);
    auth.userVerified = true;
    const b = new Browser(h);
    const opts = (await (await b.fetch('/auth/passkey/options', { method: 'POST', json: {}, turnstile: 'tok:sign-in' })).json()) as { challengeId: string; options: { challenge: string } };
    const wrongRp = await b.fetch('/auth/passkey/verify', { method: 'POST', json: { challengeId: opts.challengeId, response: await auth.assert(opts.options, { rpId: 'evil.example' }) } });
    expect(wrongRp.status).toBe(401);
    expect(count(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'sign_in' AND outcome = 'fail'`)).toBe(3);
  });

  it('a challenge works once, and expires after 5 minutes', async () => {
    const { auth } = await ownerWithPasskey(h);
    const b = new Browser(h);
    const opts = (await (await b.fetch('/auth/passkey/options', { method: 'POST', json: {}, turnstile: 'tok:sign-in' })).json()) as { challengeId: string; options: { challenge: string } };
    const response = await auth.assert(opts.options);
    expect((await b.fetch('/auth/passkey/verify', { method: 'POST', json: { challengeId: opts.challengeId, response } })).status).toBe(200);
    expect((await b.fetch('/auth/passkey/verify', { method: 'POST', json: { challengeId: opts.challengeId, response } })).status).toBe(401);
    const o2 = (await (await b.fetch('/auth/passkey/options', { method: 'POST', json: {}, turnstile: 'tok:sign-in' })).json()) as { challengeId: string; options: { challenge: string } };
    later(5 * MINUTE + 1);
    expect((await b.fetch('/auth/passkey/verify', { method: 'POST', json: { challengeId: o2.challengeId, response: await auth.assert(o2.options) } })).status).toBe(401);
  });

  it('a cloned authenticator (signature counter going backwards) is refused', async () => {
    const { auth } = await ownerWithPasskey(h);
    await signInWithPasskey(new Browser(h), auth); // counter 2
    const b = new Browser(h);
    const opts = (await (await b.fetch('/auth/passkey/options', { method: 'POST', json: {}, turnstile: 'tok:sign-in' })).json()) as { challengeId: string; options: { challenge: string } };
    const res = await b.fetch('/auth/passkey/verify', { method: 'POST', json: { challengeId: opts.challengeId, response: await auth.assert(opts.options, { counter: 1 }) } });
    expect(res.status).toBe(401);
  });

  it('passkey sign-in needs Turnstile for the sign-in action and the right Origin', async () => {
    const b = new Browser(h);
    expect((await b.fetch('/auth/passkey/options', { method: 'POST', json: {} })).status).toBe(403);
    expect((await b.fetch('/auth/passkey/options', { method: 'POST', json: {}, turnstile: 'tok:checkout-onchain' })).status).toBe(403);
    expect((await b.fetch('/auth/passkey/options', { method: 'POST', json: {}, turnstile: 'tok:sign-in', origin: 'https://evil.example' })).status).toBe(403);
    expect((await b.fetch('/auth/passkey/options', { method: 'POST', json: {}, turnstile: 'tok:sign-in' })).status).toBe(200);
  });

  it('sign-in routes answer 503 when SESSION_PEPPER is missing (fail closed)', async () => {
    h.env.SESSION_PEPPER = undefined;
    const b = new Browser(h);
    expect((await b.fetch('/auth/passkey/options', { method: 'POST', json: {}, turnstile: 'tok:sign-in' })).status).toBe(503);
    expect((await b.fetch('/auth/magic-link', { method: 'POST', json: { email: 'a@example.com' }, turnstile: 'tok:email-link' })).status).toBe(503);
    expect(await b.session()).toMatchObject({ authenticated: false, signIn: false });
  });
});

describe('email links', () => {
  const ask = (b: Browser, email: string) => b.fetch('/auth/magic-link', { method: 'POST', json: { email }, turnstile: 'tok:email-link' });

  it('no account enumeration: an unknown email gets the same answer, nothing is stored and nothing is sent', async () => {
    const known = await ask(new Browser(h), 'a@example.com');
    const unknown = await ask(new Browser(h), 'nobody@example.com');
    expect(known.status).toBe(202);
    expect(unknown.status).toBe(202);
    expect(await unknown.json()).toEqual(await known.json());
    expect(unknown.headers.getSetCookie().map((c) => c.split('=')[0])).toEqual(known.headers.getSetCookie().map((c) => c.split('=')[0]));
    expect(h.emails.map((m) => m.to)).toEqual(['a@example.com']);
    expect(count('SELECT COUNT(*) AS n FROM magic_links')).toBe(1);
  });

  it('the stored link is a hash: the token in the email is not in the database', async () => {
    await ask(new Browser(h), 'A@Example.com ');
    const token = lastLinkToken(h, 'a@example.com');
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(h.db.prepare('SELECT * FROM magic_links').all())).not.toContain(token);
  });

  it('a link works once', async () => {
    const b = new Browser(h);
    expect((await signInByEmail(b, 'a@example.com')).status).toBe(200);
    const again = await b.fetch('/auth/magic-link/consume', { method: 'POST', json: { token: lastLinkToken(h, 'a@example.com') } });
    expect(again.status).toBe(400);
  });

  it('a link expires after 15 minutes', async () => {
    const b = new Browser(h);
    await ask(b, 'a@example.com');
    later(15 * MINUTE + 1);
    expect((await b.fetch('/auth/magic-link/consume', { method: 'POST', json: { token: lastLinkToken(h, 'a@example.com') } })).status).toBe(400);
  });

  it('a link only works in the browser that asked (nonce cookie); a failed try elsewhere does not burn it', async () => {
    const asker = new Browser(h);
    await ask(asker, 'a@example.com');
    const token = lastLinkToken(h, 'a@example.com');
    const thief = new Browser(h, '198.51.100.9');
    expect((await thief.fetch('/auth/magic-link/consume', { method: 'POST', json: { token } })).status).toBe(400);
    thief.cookies.set('__Host-ot_link', 'x'.repeat(32));
    expect((await thief.fetch('/auth/magic-link/consume', { method: 'POST', json: { token } })).status).toBe(400);
    expect((await asker.fetch('/auth/magic-link/consume', { method: 'POST', json: { token } })).status).toBe(200);
  });

  it('rate limits: per email (binding, fails closed), at most 5 links an hour per user, Turnstile required', async () => {
    const b = new Browser(h);
    expect((await b.fetch('/auth/magic-link', { method: 'POST', json: { email: 'a@example.com' } })).status).toBe(403);
    for (let i = 0; i < 7; i++) expect((await ask(b, 'a@example.com')).status).toBe(202);
    expect(h.emails).toHaveLength(5);
    h.env.MAGIC_LINK_RATE_LIMIT_PER_EMAIL = { limit: async () => ({ success: false }) } as unknown as RateLimit;
    expect((await ask(b, 'a@example.com')).status).toBe(429);
    h.env.MAGIC_LINK_RATE_LIMIT_PER_EMAIL = undefined;
    expect((await ask(b, 'a@example.com')).status).toBe(503);
  });

  it('with a passkey registered, an email link signs in but is not a step-up', async () => {
    const { b: owner } = await ownerWithPasskey(h);
    void owner;
    const b = new Browser(h);
    const res = await signInByEmail(b, 'a@example.com');
    expect(await res.json()).toMatchObject({ method: 'magic-link', stepUpUntil: null, passkeys: 1 });
    expect((await b.fetch('/account/recovery-codes', { method: 'POST', json: {} })).status).toBe(403);
  });
});

describe('sessions', () => {
  it('idle timeout: 30 minutes without a request ends the session', async () => {
    const { b } = await ownerWithPasskey(h);
    later(29 * MINUTE);
    expect(await b.session()).toMatchObject({ authenticated: true });
    later(29 * MINUTE);
    expect(await b.session()).toMatchObject({ authenticated: true });
    later(30 * MINUTE);
    expect(await b.session()).toMatchObject({ authenticated: false });
  });

  it('absolute timeout: 12 hours, whatever the activity', async () => {
    const { b } = await ownerWithPasskey(h);
    for (let i = 0; i < 25; i++) {
      later(29 * MINUTE + 59_000);
      await b.session();
    }
    expect(await b.session()).toMatchObject({ authenticated: false });
  });

  it('rotation: signing in again replaces the session id and ends the old one', async () => {
    const { b, auth } = await ownerWithPasskey(h);
    const before = b.cookies.get('__Host-ot_session')!;
    const stolen = new Browser(h);
    stolen.cookies.set('__Host-ot_session', before);
    await signInWithPasskey(b, auth);
    expect(b.cookies.get('__Host-ot_session')).not.toBe(before);
    expect(await stolen.session()).toMatchObject({ authenticated: false });
  });

  it('rotation: a step-up replaces the session id (privilege change)', async () => {
    const { b, auth } = await ownerWithPasskey(h);
    const before = b.cookies.get('__Host-ot_session')!;
    expect((await stepUpWithPasskey(b, auth)).status).toBe(200);
    expect(b.cookies.get('__Host-ot_session')).not.toBe(before);
    const old = new Browser(h);
    old.cookies.set('__Host-ot_session', before);
    expect(await old.session()).toMatchObject({ authenticated: false });
  });

  it('CSRF: a write without the token, with a stale token, from another origin or cross-site is refused', async () => {
    const { b } = await ownerWithPasskey(h);
    const write = (o: Parameters<Browser['fetch']>[1]) => b.fetch('/session/v1/stores/s1/wallet-gap-limit', { method: 'PUT', json: { walletGapLimit: 30 }, ...o });
    expect((await write({ csrf: null })).status).toBe(403);
    expect((await write({ csrf: 'f'.repeat(64) })).status).toBe(403);
    expect((await write({ origin: 'https://evil.example' })).status).toBe(403);
    expect((await write({ origin: null })).status).toBe(403);
    expect((await write({ headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
    expect(h.db.prepare(`SELECT wallet_gap_limit FROM stores WHERE id = 's1'`).get()).toEqual({ wallet_gap_limit: 20 });
    expect((await write({})).status).toBe(200);
  });

  it('a session route refuses an API key, and the API routes ignore the session cookie', async () => {
    const { b } = await ownerWithPasskey(h);
    expect((await b.fetch('/session/v1/stores/s1/invoices', { headers: { Authorization: 'token test-api-key' } })).status).toBe(403);
    expect((await b.fetch('/api/v1/stores/s1/invoices')).status).toBe(401);
  });

  it('sign out, sign out everywhere, and revoking one session from the list', async () => {
    const { b, auth } = await ownerWithPasskey(h);
    const other = new Browser(h, '198.51.100.20');
    await signInWithPasskey(other, auth);
    const list = (await (await b.fetch('/account/sessions')).json()) as { sessions: Array<{ id: string; current: boolean }> };
    expect(list.sessions).toHaveLength(2);
    const theirs = list.sessions.find((s) => !s.current)!;
    expect((await b.fetch(`/account/sessions/${theirs.id}`, { method: 'DELETE' })).status).toBe(200);
    expect(await other.session()).toMatchObject({ authenticated: false });
    await signInWithPasskey(other, auth);
    expect((await b.fetch('/auth/sign-out-everywhere', { method: 'POST', json: {} })).status).toBe(200);
    expect(await b.session()).toMatchObject({ authenticated: false });
    expect(await other.session()).toMatchObject({ authenticated: false });
    const third = new Browser(h);
    await signInWithPasskey(third, auth);
    expect((await third.fetch('/auth/sign-out', { method: 'POST', json: {} })).status).toBe(200);
    expect(await third.session()).toMatchObject({ authenticated: false });
    expect(count(`SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('session_revoked', 'sessions_revoked_all')`)).toBe(3);
  });
});

describe('step-up', () => {
  it('a sensitive action needs a passkey assertion within the last 5 minutes', async () => {
    const { b, auth } = await ownerWithPasskey(h);
    expect((await b.fetch('/account/recovery-codes', { method: 'POST', json: {} })).status).toBe(201); // sign-in was the assertion
    later(5 * MINUTE + 1);
    const refused = await b.fetch('/account/recovery-codes', { method: 'POST', json: {} });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'step-up-required' });
    expect((await stepUpWithPasskey(b, auth)).status).toBe(200);
    expect((await b.fetch('/account/recovery-codes', { method: 'POST', json: {} })).status).toBe(201);
  });

  it("another user's passkey cannot step up this session", async () => {
    addUser(h, { id: 'u2', email: 'b@example.com', store: 's1' });
    const { auth: theirs } = await ownerWithPasskey(h, 'b@example.com');
    const { b } = await ownerWithPasskey(h, 'a@example.com');
    later(6 * MINUTE);
    expect((await stepUpWithPasskey(b, theirs)).status).toBe(401);
  });

  it('recovery codes: 10, shown once, hashed, each works once as a step-up, regenerating voids the old ones', async () => {
    const { b } = await ownerWithPasskey(h);
    const { codes } = (await (await b.fetch('/account/recovery-codes', { method: 'POST', json: {} })).json()) as { codes: string[] };
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(c).toMatch(/^[a-z2-9]{5}-[a-z2-9]{5}$/);
    agePasskeys(h); // past the new-factor hold: a code set younger than that cannot regenerate the set (LOGINFIX-01)
    expect(JSON.stringify(h.db.prepare('SELECT * FROM recovery_codes').all())).not.toContain(codes[0]!.replace('-', ''));
    later(6 * MINUTE);
    expect((await b.fetch('/auth/step-up/recovery-code', { method: 'POST', json: { code: codes[0]!.toUpperCase() } })).status).toBe(200);
    expect(await b.session()).toMatchObject({ recoveryCodesLeft: 9 });
    later(6 * MINUTE);
    expect((await b.fetch('/auth/step-up/recovery-code', { method: 'POST', json: { code: codes[0] } })).status).toBe(401);
    expect((await b.fetch('/auth/step-up/recovery-code', { method: 'POST', json: { code: codes[1] } })).status).toBe(200);
    const fresh = (await (await b.fetch('/account/recovery-codes', { method: 'POST', json: {} })).json()) as { codes: string[] };
    later(6 * MINUTE);
    expect((await b.fetch('/auth/step-up/recovery-code', { method: 'POST', json: { code: codes[2] } })).status).toBe(401);
    expect((await b.fetch('/auth/step-up/recovery-code', { method: 'POST', json: { code: fresh.codes[0] } })).status).toBe(200);
    expect(count(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'recovery_code_used' AND outcome = 'ok'`)).toBe(3);
    expect(count(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'recovery_code_used' AND outcome = 'fail'`)).toBe(2);
  });

  it('a user without a passkey steps up with an email link bound to the session; a user with one cannot', async () => {
    const b = new Browser(h);
    await signInByEmail(b, 'a@example.com');
    later(6 * MINUTE);
    expect((await b.fetch('/account/passkeys/options', { method: 'POST', json: {} })).status).toBe(403);
    expect((await b.fetch('/auth/step-up/email', { method: 'POST', json: {} })).status).toBe(202);
    const token = lastLinkToken(h, 'a@example.com');
    const other = new Browser(h);
    other.cookies.set('__Host-ot_link', b.cookies.get('__Host-ot_link')!);
    expect((await other.fetch('/auth/magic-link/consume', { method: 'POST', json: { token } })).status).toBe(400); // not that session
    expect((await b.fetch('/auth/magic-link/consume', { method: 'POST', json: { token } })).status).toBe(200);
    expect((await b.fetch('/account/passkeys/options', { method: 'POST', json: {} })).status).toBe(200);
    await registerPasskey(b);
    expect((await b.fetch('/auth/step-up/email', { method: 'POST', json: {} })).status).toBe(409);
  });
});

describe('passkey management', () => {
  it('list, rename, add a second, remove one (step-up), audited', async () => {
    const { b, auth } = await ownerWithPasskey(h);
    const second = await registerPasskey(b, 'Phone');
    const list = (await (await b.fetch('/account/passkeys')).json()) as { passkeys: Array<{ id: string; name: string }> };
    expect(list.passkeys.map((p) => p.name)).toEqual(['Laptop', 'Phone']);
    expect((await b.fetch(`/account/passkeys/${second.id}`, { method: 'PATCH', json: { name: 'Pixel' } })).status).toBe(200);
    later(6 * MINUTE);
    expect((await b.fetch(`/account/passkeys/${second.id}`, { method: 'DELETE' })).status).toBe(403);
    await stepUpWithPasskey(b, auth); // the older passkey: a passkey added minutes ago cannot remove one (LOGINFIX-01)
    expect((await b.fetch(`/account/passkeys/${second.id}`, { method: 'DELETE' })).status).toBe(200);
    expect(count('SELECT COUNT(*) AS n FROM passkeys')).toBe(1);
    expect(h.db.prepare(`SELECT action FROM audit_log WHERE action LIKE 'passkey_%' ORDER BY id`).all().map((r) => (r as { action: string }).action)).toEqual([
      'passkey_added', 'passkey_added', 'passkey_renamed', 'passkey_removed',
    ]);
  });

  it('the last passkey cannot be removed when email sign-in is not configured', async () => {
    const { b } = await ownerWithPasskey(h);
    const [pk] = ((await (await b.fetch('/account/passkeys')).json()) as { passkeys: Array<{ id: string }> }).passkeys;
    h.env.EMAIL = undefined;
    expect((await b.fetch(`/account/passkeys/${pk!.id}`, { method: 'DELETE' })).status).toBe(409);
    h.env.EMAIL = { send: async () => undefined };
    expect((await b.fetch(`/account/passkeys/${pk!.id}`, { method: 'DELETE' })).status).toBe(200);
  });

  it("a passkey of another user cannot be renamed or removed", async () => {
    addUser(h, { id: 'u2', email: 'b@example.com' });
    const { b: theirs } = await ownerWithPasskey(h, 'b@example.com');
    const [pk] = ((await (await theirs.fetch('/account/passkeys')).json()) as { passkeys: Array<{ id: string }> }).passkeys;
    const { b } = await ownerWithPasskey(h);
    expect((await b.fetch(`/account/passkeys/${pk!.id}`, { method: 'PATCH', json: { name: 'mine' } })).status).toBe(404);
    expect((await b.fetch(`/account/passkeys/${pk!.id}`, { method: 'DELETE' })).status).toBe(404);
  });

  it('a registration for another origin is refused', async () => {
    const { b } = await ownerWithPasskey(h);
    const auth = await SoftAuthenticator.create(ORIGIN);
    const o = (await (await b.fetch('/account/passkeys/options', { method: 'POST', json: {} })).json()) as { challengeId: string; options: { challenge: string; user: { id: string } } };
    const res = await b.fetch('/account/passkeys', { method: 'POST', json: { challengeId: o.challengeId, response: await auth.register(o.options, { origin: 'https://evil.example' }) } });
    expect(res.status).toBe(400);
  });
});
