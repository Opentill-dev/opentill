// Merchant sign-in, step-up and account security (ADR 0011).
//
// Public (no session), each limited per client IP (fails closed) and checked for Origin:
//   GET  /auth/session                 who is signed in (or not), the CSRF token, the deployment's options
//   POST /auth/passkey/options         Turnstile ("sign-in"), then WebAuthn options for a discoverable passkey
//   POST /auth/passkey/verify          the assertion -> a new session
//   POST /auth/magic-link              Turnstile ("email-link"); always the same answer (no account enumeration)
//   POST /auth/magic-link/consume      the token from the link, in the browser that asked for it (nonce cookie)
// Signed in (CSRF checked on every write):
//   POST /auth/sign-out, /auth/sign-out-everywhere
//   POST /auth/step-up/passkey/options + /verify, /auth/step-up/recovery-code (strong), /auth/step-up/email (no
//        passkey only; weak: it can enrol the first passkey and nothing else, LOGIN-01)
//   GET/POST/PATCH/DELETE /account/passkeys, GET/POST /account/recovery-codes, GET/DELETE /account/sessions
//   POST /account/stores (strong): an owner adds another store (ADR 0018)
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { checkRateLimits } from '../rate-limit';
import { requireTurnstile } from '../turnstile';
import { audit } from './audit';
import { authConfig, CHALLENGE_TTL_MS, LINK_TTL_MS, newFactorHoldHours, rp, STEP_UP_MS } from './config';
import { alertAccount, alertOwners, sendEmail, untrustedLabel } from './email';
import { alertFactorAdded, lockAfterNotMe, takeNotMeLink } from './not-me';
import { linkBudgetUsed } from './link-budget';
import {
  clearCookie,
  cookie,
  createSession,
  csrfToken,
  LINK_NONCE_COOKIE,
  loadSession,
  originAllowed,
  readCookie,
  requireSession,
  requireStepUp,
  revokeAllSessions,
  newFactorHoldUntil,
  requireAgedFactor,
  rotateSession,
  SESSION_COOKIE,
  stepUpIsStrong,
  stepUpRefusal,
  stepUpSatisfies,
  stepUpUntil,
  type AppEnv,
  type SessionInfo,
} from './session';
import { b64url, constantTimeEqual, newRecoveryCode, normalizeEmail, normalizeRecoveryCode, pepperedHash, randomToken } from './tokens';
import { createStore, parseStoreName, STORE_NAME_MAX, storeCreationEnabled, storeCurrencies } from '../store-create';
import { approveWalletChangeByEmail } from '../wallet-change';

export const authRoutes = new Hono<AppEnv>();

type Status = 400 | 401 | 403 | 404 | 409 | 422 | 429 | 503;
const fail = (c: Context<AppEnv>, status: Status, code: string, message: string) => {
  c.header('Cache-Control', 'no-store');
  return c.json({ code, message }, status);
};
const ipOf = (c: Context<AppEnv>) => c.req.header('CF-Connecting-IP') ?? 'unknown';

const utc = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, ' UTC').replace('T', ' ');

/**
 * Tell the user and the owners of their stores that a sign-in factor changed (LOGIN-02). Nobody should be able to
 * add a passkey or replace the recovery codes silently: the stolen-session attacker's first move is persistence.
 */
async function notifyFactorChange(c: Context<AppEnv>, userId: string, subject: string, what: string, notMe?: 'passkey' | 'recovery-codes'): Promise<void> {
  const host = rp(c.env).id;
  const who = (await c.env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(userId).first<{ email: string }>())?.email ?? 'a user';
  const text =
    `${what}\n\nAccount: ${who}\nService: ${host}\nTime: ${utc(Date.now())}\n\n` +
    `If this was not you or a co-owner, someone may be signed in as ${who}: sign in, review Security (passkeys, recovery codes, API keys), sign out everywhere and tell your operator. ` +
    `Anything they added stays until you remove it.`;
  // A new passkey or new recovery codes carry a "this was not me" link (works with the email alone, only reduces access).
  if (notMe) await alertFactorAdded(c.env, userId, notMe, `${subject} (${host})`, text);
  else await alertAccount(c.env, userId, `${subject} (${host})`, text);
}

/** Run `p` after the response when the runtime allows it (equal response times for known and unknown emails). */
async function background(c: Context<AppEnv>, p: Promise<unknown>): Promise<void> {
  const safe = p.catch((err: Error) => console.error('background task failed', err.message));
  try {
    c.executionCtx.waitUntil(safe);
  } catch {
    await safe; // no execution context (tests)
  }
}

/** Public route guard: sign-in configured, same origin for writes, limited per IP (fails closed). */
function publicGuard(route: string) {
  return async (c: Context<AppEnv>, next: () => Promise<void>) => {
    c.header('Cache-Control', 'no-store');
    if (!authConfig(c.env).signIn) return fail(c, 503, 'sign-in-unavailable', 'Sign-in is not configured on this service.');
    if (c.req.method !== 'GET' && !originAllowed(c)) return fail(c, 403, 'csrf', 'Request refused: wrong origin.');
    const d = await checkRateLimits([{ scope: 'ip', binding: c.env.AUTH_RATE_LIMIT_PER_IP, key: `auth:${route}:${ipOf(c)}`, periodSeconds: 60 }], {
      onError: 'closed',
      log: (m) => console.error(m),
    });
    if (!d.ok) {
      c.header('Retry-After', String(d.retryAfterSeconds));
      return d.reason === 'unavailable'
        ? fail(c, 503, 'rate-limit-unavailable', 'Rate limiting is unavailable; try again later.')
        : fail(c, 429, 'rate-limited', 'Too many attempts; wait a minute and try again.');
    }
    await next();
  };
}

// --- Challenges ----------------------------------------------------------------------------------------------

async function saveChallenge(c: Context<AppEnv>, challenge: string, purpose: 'sign-in' | 'step-up' | 'register', sessionHash: string | null): Promise<string> {
  const id = randomToken(16);
  await c.env.DB.prepare('INSERT INTO webauthn_challenges (id, challenge, purpose, session_hash, expires_at) VALUES (?, ?, ?, ?, ?)')
    .bind(id, challenge, purpose, sessionHash, Date.now() + CHALLENGE_TTL_MS)
    .run();
  return id;
}

/** Use a challenge once: it must exist, match the purpose (and session), be unused and unexpired. */
async function takeChallenge(c: Context<AppEnv>, id: unknown, purpose: string, sessionHash: string | null): Promise<string | undefined> {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{10,40}$/.test(id)) return undefined;
  const now = Date.now();
  const r = await c.env.DB.prepare(
    `UPDATE webauthn_challenges SET used_at = ? WHERE id = ? AND purpose = ? AND used_at IS NULL AND expires_at > ?
       AND ((? IS NULL AND session_hash IS NULL) OR session_hash = ?)`,
  )
    .bind(now, id, purpose, now, sessionHash, sessionHash)
    .run();
  if (r.meta.changes !== 1) return undefined;
  const row = await c.env.DB.prepare('SELECT challenge FROM webauthn_challenges WHERE id = ?').bind(id).first<{ challenge: string }>();
  return row?.challenge;
}

interface PasskeyRow {
  id: string;
  user_id: string;
  public_key: string;
  sign_count: number;
  transports: string;
  name: string;
  backed_up: number;
  created_at: number;
  last_used_at: number | null;
}
const fromB64url = (s: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (ch) => ch.charCodeAt(0));
const transportsOf = (row: PasskeyRow) => {
  try {
    return JSON.parse(row.transports) as AuthenticatorTransportFuture[];
  } catch {
    return [];
  }
};
type AuthenticatorTransportFuture = 'ble' | 'cable' | 'hybrid' | 'internal' | 'nfc' | 'smart-card' | 'usb';

/** Verify an assertion against a stored passkey; updates its counter. Returns the passkey row or undefined. */
async function verifyAssertion(c: Context<AppEnv>, challenge: string, response: unknown, userId?: string): Promise<PasskeyRow | undefined> {
  const r = response as AuthenticationResponseJSON | null;
  if (!r || typeof r !== 'object' || typeof r.id !== 'string' || r.id.length > 1400) return undefined;
  const pk = await c.env.DB.prepare('SELECT * FROM passkeys WHERE id = ?').bind(r.id).first<PasskeyRow>();
  if (!pk || (userId !== undefined && pk.user_id !== userId)) return undefined;
  const { id: rpID, origin } = rp(c.env);
  try {
    const v = await verifyAuthenticationResponse({
      response: r,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: { id: pk.id, publicKey: fromB64url(pk.public_key), counter: pk.sign_count, transports: transportsOf(pk) },
      requireUserVerification: true,
    });
    if (!v.verified) return undefined;
    await c.env.DB.prepare('UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?').bind(v.authenticationInfo.newCounter, Date.now(), pk.id).run();
    return pk;
  } catch {
    return undefined;
  }
}

const passkeyCount = async (c: Context<AppEnv>, userId: string) =>
  (await c.env.DB.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?').bind(userId).first<{ n: number }>())?.n ?? 0;

async function sessionBody(c: Context<AppEnv>, s: SessionInfo) {
  const user = await c.env.DB.prepare('SELECT id, email FROM users WHERE id = ?').bind(s.userId).first<{ id: string; email: string }>();
  const stores = await c.env.DB.prepare(
    'SELECT s.id, s.name, m.role FROM memberships m JOIN stores s ON s.id = m.store_id WHERE m.user_id = ? ORDER BY s.name, s.id',
  )
    .bind(s.userId)
    .all<{ id: string; name: string; role: 'owner' | 'viewer' }>();
  const codes = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL').bind(s.userId).first<{ n: number }>();
  const cfg = authConfig(c.env);
  return {
    authenticated: true,
    user,
    method: s.authMethod,
    csrfToken: await csrfToken(c.env, s),
    stepUpUntil: stepUpUntil(s),
    stepUpMethod: s.stepUpMethod,
    stepUpStrong: stepUpIsStrong(s),
    // Until when the factor behind the step-up is held (a new passkey or recovery-code set): null = not held.
    newFactorHoldUntil: newFactorHoldUntil(c.env, s) ?? null,
    newFactorHoldHours: newFactorHoldHours(c.env),
    expiresAt: s.expiresAt,
    passkeys: await passkeyCount(c, s.userId),
    recoveryCodesLeft: codes?.n ?? 0,
    stores: stores.results ?? [],
    features: { email: cfg.email, walletConnect: cfg.walletConnect, walletChange: cfg.walletChange },
    // What the "add a store" form offers; null when this user cannot add one (ADR 0018).
    newStore: storeCreationEnabled(c.env) && (stores.results ?? []).some((x) => x.role === 'owner') ? { currencies: storeCurrencies(c.env) } : null,
  };
}

// --- Who am I -------------------------------------------------------------------------------------------------

authRoutes.get('/auth/session', async (c) => {
  c.header('Cache-Control', 'no-store');
  const cfg = authConfig(c.env);
  const d = await checkRateLimits([{ scope: 'ip', binding: c.env.AUTH_RATE_LIMIT_PER_IP, key: `auth:session:${ipOf(c)}`, periodSeconds: 60 }], { onError: 'open' });
  if (!d.ok) return fail(c, 429, 'rate-limited', 'Too many requests; slow down.');
  const s = cfg.signIn ? await loadSession(c.env, c.req.header('Cookie')) : undefined;
  if (!s) return c.json({ authenticated: false, signIn: cfg.signIn, email: cfg.email });
  return c.json(await sessionBody(c, s));
});

// --- Passkey sign-in --------------------------------------------------------------------------------------------

authRoutes.post('/auth/passkey/options', publicGuard('passkey-options'), requireTurnstile('sign-in'), async (c) => {
  const { id: rpID } = rp(c.env);
  const options = await generateAuthenticationOptions({ rpID, userVerification: 'required', timeout: CHALLENGE_TTL_MS });
  const challengeId = await saveChallenge(c, options.challenge, 'sign-in', null);
  return c.json({ challengeId, options });
});

authRoutes.post('/auth/passkey/verify', publicGuard('passkey-verify'), async (c) => {
  const body = await c.req.json<{ challengeId?: unknown; response?: unknown }>().catch(() => null);
  const challenge = await takeChallenge(c, body?.challengeId, 'sign-in', null);
  const refused = () => fail(c, 401, 'sign-in-failed', 'That passkey was not accepted. Try again, or use another passkey.');
  if (!challenge) return refused();
  const pk = await verifyAssertion(c, challenge, body?.response);
  if (!pk) {
    const known = typeof (body?.response as { id?: unknown })?.id === 'string'
      ? await c.env.DB.prepare('SELECT user_id FROM passkeys WHERE id = ?').bind((body!.response as { id: string }).id.slice(0, 1400)).first<{ user_id: string }>()
      : null;
    await audit(c.env, { action: 'sign_in', userId: known?.user_id ?? null, outcome: 'fail', ip: ipOf(c), detail: { method: 'passkey' } });
    return refused();
  }
  const { setCookie, session } = await createSession(c.env, {
    userId: pk.user_id,
    method: 'passkey',
    stepUp: 'passkey',
    factorAt: pk.created_at,
    userAgent: c.req.header('User-Agent'),
    replacing: readCookie(c.req.header('Cookie'), SESSION_COOKIE),
  });
  await audit(c.env, { action: 'sign_in', userId: pk.user_id, ip: ipOf(c), detail: { method: 'passkey', passkey: pk.name } });
  c.header('Set-Cookie', setCookie);
  return c.json(await sessionBody(c, session));
});

// --- Email links --------------------------------------------------------------------------------------------------

const LINK_SENT = 'If an account exists for that address, a sign-in link is on its way. It works once, for 15 minutes, in this browser only.';

/** Store a link for a known user and send it. `purpose` decides the page fragment and the text. */
async function issueLink(
  c: Context<AppEnv>,
  o: { userId: string; email: string; purpose: 'sign-in' | 'step-up' | 'wallet-change'; nonce: string; sessionHash: string | null; requestId?: string; storeName?: string },
): Promise<boolean> {
  const now = Date.now();
  if (await linkBudgetUsed(c.env, { userId: o.userId, kind: o.purpose, ...(o.requestId ? { requestId: o.requestId } : {}) })) return false;
  const token = randomToken(32);
  await c.env.DB.prepare(
    `INSERT INTO magic_links (token_hash, user_id, purpose, nonce_hash, session_hash, request_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(await pepperedHash(c.env.SESSION_PEPPER, 'link', token), o.userId, o.purpose, await pepperedHash(c.env.SESSION_PEPPER, 'nonce', o.nonce), o.sessionHash, o.requestId ?? null, now, now + LINK_TTL_MS)
    .run();
  const base = rp(c.env).origin;
  const link = `${base}/dashboard#link=${token}`;
  const host = new URL(base).host;
  const texts = {
    'sign-in': { subject: `Sign in to ${host}`, text: `Open this link to sign in to the payment dashboard at ${host}:\n\n${link}\n\nIt works once, for 15 minutes, and only in the browser where you asked for it. If you did not ask, ignore this email: nothing happens without the link.` },
    'step-up': { subject: `Confirm it is you on ${host}`, text: `Open this link to confirm it is you on ${host}. It is enough to add your first passkey, nothing else: wallet, webhook and API key changes need a passkey or a recovery code:\n\n${link}\n\nIt works once, for 15 minutes, in the browser where you asked for it. If you did not ask, someone may be signed in as you: sign out everywhere from Settings, Security.` },
    'wallet-change': { subject: `Approve the wallet change for ${o.storeName ?? 'your store'}`, text: `Someone signed in as you asked to change the bitcoin wallet that receives the payments of ${o.storeName ?? 'your store'} on ${host}, and chose to approve it by email.\n\nOnly open this link if that was you and you checked the new first address in your new wallet:\n\n${link}\n\nIt works once, for 15 minutes, in the browser where you asked. After approval the change waits for the cooldown and every owner is alerted; any owner can cancel it. If this was not you, do not open the link: sign in, cancel the change and sign out everywhere.` },
  }[o.purpose];
  await sendEmail(c.env, { to: o.email, ...texts });
  await audit(c.env, { action: 'email_link_sent', userId: o.userId, ip: ipOf(c), detail: { purpose: o.purpose } });
  return true;
}

authRoutes.post('/auth/magic-link', publicGuard('email-link'), requireTurnstile('email-link'), async (c) => {
  const body = await c.req.json<{ email?: unknown }>().catch(() => null);
  const email = normalizeEmail(body?.email);
  if (!email) return fail(c, 422, 'validation-error', 'Enter your email address.');
  const perEmail = await checkRateLimits(
    [{ scope: 'email', binding: c.env.MAGIC_LINK_RATE_LIMIT_PER_EMAIL, key: `ml:${(await pepperedHash(c.env.SESSION_PEPPER, 'email', email)).slice(0, 32)}`, periodSeconds: 60 }],
    { onError: 'closed', log: (m) => console.error(m) },
  );
  if (!perEmail.ok) {
    return perEmail.reason === 'unavailable'
      ? fail(c, 503, 'rate-limit-unavailable', 'Rate limiting is unavailable; try again later.')
      : fail(c, 429, 'rate-limited', 'Too many links asked for; wait a minute and try again.');
  }
  const nonce = randomToken(24);
  c.header('Set-Cookie', cookie(LINK_NONCE_COOKIE, nonce, Math.floor(LINK_TTL_MS / 1000)));
  const user = await c.env.DB.prepare('SELECT id, email FROM users WHERE email = ?').bind(email).first<{ id: string; email: string }>();
  if (user && authConfig(c.env).email) await background(c, issueLink(c, { userId: user.id, email: user.email, purpose: 'sign-in', nonce, sessionHash: null }));
  return c.json({ sent: true, message: LINK_SENT }, 202);
});

authRoutes.post('/auth/magic-link/consume', publicGuard('email-link-consume'), async (c) => {
  const body = await c.req.json<{ token?: unknown }>().catch(() => null);
  const invalid = () => fail(c, 400, 'link-invalid', 'This link cannot be used: it was used already, it expired, or it was opened in another browser. Ask for a new one from this browser.');
  if (typeof body?.token !== 'string' || !/^[A-Za-z0-9_-]{40,60}$/.test(body.token)) return invalid();
  const tokenHash = await pepperedHash(c.env.SESSION_PEPPER, 'link', body.token);
  const now = Date.now();
  const link = await c.env.DB.prepare('SELECT * FROM magic_links WHERE token_hash = ?').bind(tokenHash).first<{
    user_id: string; purpose: 'sign-in' | 'step-up' | 'wallet-change' | 'invite'; nonce_hash: string | null; session_hash: string | null; request_id: string | null; expires_at: number; used_at: number | null;
  }>();
  if (!link || link.used_at !== null || link.expires_at <= now) return invalid();
  if (link.purpose !== 'invite') {
    const nonce = readCookie(c.req.header('Cookie'), LINK_NONCE_COOKIE);
    if (!nonce || !link.nonce_hash || !constantTimeEqual(await pepperedHash(c.env.SESSION_PEPPER, 'nonce', nonce), link.nonce_hash)) return invalid();
  }
  const current = await loadSession(c.env, c.req.header('Cookie'));
  if ((link.purpose === 'step-up' || link.purpose === 'wallet-change') && (!current || current.idHash !== link.session_hash || current.userId !== link.user_id)) return invalid();
  const used = await c.env.DB.prepare('UPDATE magic_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?').bind(now, tokenHash, now).run();
  if (used.meta.changes !== 1) return invalid();
  const headers: string[] = [clearCookie(LINK_NONCE_COOKIE)];

  if (link.purpose === 'sign-in' || link.purpose === 'invite') {
    // A link is a (weak) step-up only for a user who has no passkey yet (first run), enough to enrol the first
    // passkey and nothing else: wallet, webhook and API key changes need a passkey or a recovery code (LOGIN-01).
    // With a passkey, a link is no step-up at all.
    const hasPasskey = (await passkeyCount(c, link.user_id)) > 0;
    const { setCookie, session } = await createSession(c.env, {
      userId: link.user_id,
      method: 'magic-link',
      stepUp: hasPasskey ? null : 'magic-link',
      userAgent: c.req.header('User-Agent'),
      replacing: readCookie(c.req.header('Cookie'), SESSION_COOKIE),
    });
    await audit(c.env, { action: 'sign_in', userId: link.user_id, ip: ipOf(c), detail: { method: link.purpose === 'invite' ? 'invite-link' : 'email-link' } });
    headers.push(setCookie);
    for (const h of headers) c.header('Set-Cookie', h, { append: true });
    return c.json({ ...(await sessionBody(c, session)), purpose: link.purpose });
  }
  if (link.purpose === 'step-up') {
    const { setCookie, session } = await rotateSession(c.env, current!, { stepUp: 'magic-link' });
    await audit(c.env, { action: 'step_up', userId: link.user_id, ip: ipOf(c), detail: { method: 'email-link' } });
    headers.push(setCookie);
    for (const h of headers) c.header('Set-Cookie', h, { append: true });
    return c.json({ ...(await sessionBody(c, session)), purpose: link.purpose });
  }
  // wallet-change: approve the request this link was made for (owner check inside). The session must hold a
  // passkey or recovery-code step-up (the route that sent the link demanded it; a session that was only
  // stepped up by email never gets here, LOGIN-01).
  if (!stepUpIsStrong(current!)) return fail(c, 403, 'step-up-required', 'Confirm with a passkey or a recovery code before opening this link.');
  if (newFactorHoldUntil(c.env, current!) !== undefined) return fail(c, 403, 'new-factor-hold', 'The passkey or recovery code behind this session is too new to approve a wallet change yet. Confirm with an older one, or wait.');
  const r = await approveWalletChangeByEmail(c.env, { requestId: link.request_id ?? '', userId: link.user_id, ip: ipOf(c) });
  for (const h of headers) c.header('Set-Cookie', h, { append: true });
  if (!r.ok) return fail(c, 409, r.code, r.message);
  return c.json({ ...(await sessionBody(c, current!)), purpose: link.purpose, walletChange: r.request });
});

// --- "This was not me" ---------------------------------------------------------------------------------------------

// The link in an alert mail for a new passkey or new recovery codes. The page behind /dashboard#notme=<token> asks for
// a confirmation; only this POST acts (same-origin only, limited per IP). It needs no session: whoever has the mail can
// use it, and all it can do is remove recently added factors, end sessions and cancel open wallet changes (auth/not-me.ts).
authRoutes.post('/auth/not-me', publicGuard('not-me'), async (c) => {
  const body = await c.req.json<{ token?: unknown }>().catch(() => null);
  const invalid = () => fail(c, 400, 'link-invalid', 'This link cannot be used: it was used already or it expired. If you still think someone else has access, ask for a sign-in link and review Security, or tell your operator.');
  if (typeof body?.token !== 'string' || !/^[A-Za-z0-9_-]{40,60}$/.test(body.token)) return invalid();
  const taken = await takeNotMeLink(c.env, body.token);
  if (!taken) return invalid();
  const r = await lockAfterNotMe(c.env, { userId: taken.userId, recipientUserId: taken.recipientUserId, kind: taken.kind, ip: ipOf(c) });
  c.header('Set-Cookie', clearCookie(SESSION_COOKIE));
  return c.json({ done: true, ...r });
});

// --- Signed in ----------------------------------------------------------------------------------------------------

authRoutes.use('/auth/sign-out', requireSession());
authRoutes.use('/auth/sign-out-everywhere', requireSession());
authRoutes.use('/auth/step-up/*', requireSession());
authRoutes.use('/account/*', requireSession());

authRoutes.post('/auth/sign-out', async (c) => {
  const s = c.get('session');
  await c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL').bind(Date.now(), s.idHash).run();
  await audit(c.env, { action: 'session_revoked', userId: s.userId, ip: ipOf(c), detail: { reason: 'sign-out' } });
  c.header('Set-Cookie', clearCookie(SESSION_COOKIE));
  return c.json({ signedOut: true });
});

authRoutes.post('/auth/sign-out-everywhere', async (c) => {
  const s = c.get('session');
  const n = await revokeAllSessions(c.env, s.userId);
  await audit(c.env, { action: 'sessions_revoked_all', userId: s.userId, ip: ipOf(c), detail: { sessions: n } });
  c.header('Set-Cookie', clearCookie(SESSION_COOKIE));
  return c.json({ signedOut: true, sessions: n });
});

/** After a successful step-up: rotate the session (privilege change) and answer with the new state. */
async function stepUpDone(c: Context<AppEnv>, method: 'passkey' | 'recovery-code', factorAt: number | null) {
  const { setCookie, session } = await rotateSession(c.env, c.get('session'), { stepUp: method, factorAt });
  await audit(c.env, { action: 'step_up', userId: session.userId, ip: ipOf(c), detail: { method } });
  c.header('Set-Cookie', setCookie);
  return c.json(await sessionBody(c, session));
}

authRoutes.post('/auth/step-up/passkey/options', async (c) => {
  const s = c.get('session');
  const rows = await c.env.DB.prepare('SELECT * FROM passkeys WHERE user_id = ?').bind(s.userId).all<PasskeyRow>();
  const mine = rows.results ?? [];
  if (mine.length === 0) return fail(c, 409, 'no-passkey', 'You have no passkey yet. Confirm by email instead, or add a passkey first.');
  const options = await generateAuthenticationOptions({
    rpID: rp(c.env).id,
    userVerification: 'required',
    timeout: CHALLENGE_TTL_MS,
    allowCredentials: mine.map((p) => ({ id: p.id, transports: transportsOf(p) })),
  });
  return c.json({ challengeId: await saveChallenge(c, options.challenge, 'step-up', s.idHash), options });
});

authRoutes.post('/auth/step-up/passkey/verify', async (c) => {
  const s = c.get('session');
  const body = await c.req.json<{ challengeId?: unknown; response?: unknown }>().catch(() => null);
  const challenge = await takeChallenge(c, body?.challengeId, 'step-up', s.idHash);
  const pk = challenge ? await verifyAssertion(c, challenge, body?.response, s.userId) : undefined;
  if (!pk) {
    await audit(c.env, { action: 'step_up', userId: s.userId, outcome: 'fail', ip: ipOf(c), detail: { method: 'passkey' } });
    return fail(c, 401, 'step-up-failed', 'That passkey was not accepted.');
  }
  return stepUpDone(c, 'passkey', pk.created_at);
});

authRoutes.post('/auth/step-up/recovery-code', async (c) => {
  const s = c.get('session');
  const body = await c.req.json<{ code?: unknown }>().catch(() => null);
  const code = typeof body?.code === 'string' ? normalizeRecoveryCode(body.code) : '';
  const now = Date.now();
  let ok = false;
  if (/^[a-z2-9]{10}$/.test(code)) {
    const hash = await pepperedHash(c.env.SESSION_PEPPER, 'recovery', `${s.userId}|${code}`);
    const r = await c.env.DB.prepare('UPDATE recovery_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL').bind(now, s.userId, hash).run();
    ok = r.meta.changes === 1;
  }
  await audit(c.env, { action: 'recovery_code_used', userId: s.userId, outcome: ok ? 'ok' : 'fail', ip: ipOf(c) });
  if (!ok) return fail(c, 401, 'step-up-failed', 'That recovery code is not valid or was used already.');
  await notifyFactorChange(c, s.userId, 'A recovery code was used', 'A recovery code was used to confirm a sensitive action. It cannot be used again.');
  // The age of a recovery code is the age of its set: regenerating replaces the set, so it starts again (LOGINFIX-01).
  const set = await c.env.DB.prepare('SELECT MAX(created_at) AS at FROM recovery_codes WHERE user_id = ?').bind(s.userId).first<{ at: number | null }>();
  return stepUpDone(c, 'recovery-code', set?.at ?? null);
});

authRoutes.post('/auth/step-up/email', async (c) => {
  const s = c.get('session');
  if ((await passkeyCount(c, s.userId)) > 0) return fail(c, 409, 'use-passkey', 'You have a passkey: confirm with it (or with a recovery code).');
  if (!authConfig(c.env).email) return fail(c, 503, 'email-unavailable', 'Email is not configured on this service.');
  const user = (await c.env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(s.userId).first<{ email: string }>())!;
  const nonce = randomToken(24);
  const sent = await issueLink(c, { userId: s.userId, email: user.email, purpose: 'step-up', nonce, sessionHash: s.idHash });
  if (!sent) return fail(c, 429, 'rate-limited', 'Too many links in the last hour; try again later.');
  c.header('Set-Cookie', cookie(LINK_NONCE_COOKIE, nonce, Math.floor(LINK_TTL_MS / 1000)));
  return c.json({ sent: true, message: `We sent a confirmation link to ${user.email}. Open it in this browser within 15 minutes.` }, 202);
});

// --- Passkeys -----------------------------------------------------------------------------------------------------

const presentPasskey = (p: PasskeyRow) => ({ id: p.id, name: p.name, createdAt: p.created_at, lastUsedAt: p.last_used_at, backedUp: p.backed_up === 1 });
const validName = (n: unknown): string | undefined => {
  if (typeof n !== 'string') return undefined;
  const t = n.trim().replace(/\s+/g, ' ');
  return t.length >= 1 && t.length <= 60 && !/[\u0000-\u001f]/.test(t) ? t : undefined;
};

authRoutes.get('/account/passkeys', async (c) => {
  const rows = await c.env.DB.prepare('SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at').bind(c.get('userId')).all<PasskeyRow>();
  return c.json({ passkeys: (rows.results ?? []).map(presentPasskey), canRemoveLast: authConfig(c.env).email });
});

/**
 * Adding a passkey: a user who has none yet may enrol the first one after an email link (first run). A user who has
 * one needs a passkey or a recovery code, so a mailbox alone cannot add a second factor of its own (LOGIN-01).
 */
const enrolPasskeyGate: MiddlewareHandler<AppEnv> = async (c, next) => {
  const s = c.get('session');
  const level = (await passkeyCount(c, s.userId)) === 0 ? 'any' : 'strong';
  if (!stepUpSatisfies(s, level)) return stepUpRefusal(c, level);
  await next();
};

authRoutes.post('/account/passkeys/options', enrolPasskeyGate, async (c) => {
  const s = c.get('session');
  const user = (await c.env.DB.prepare('SELECT id, email FROM users WHERE id = ?').bind(s.userId).first<{ id: string; email: string }>())!;
  const existing = await c.env.DB.prepare('SELECT * FROM passkeys WHERE user_id = ?').bind(s.userId).all<PasskeyRow>();
  if ((existing.results ?? []).length >= 10) return fail(c, 409, 'passkey-limit', 'You have 10 passkeys; remove one first.');
  const { id: rpID, name: rpName } = rp(c.env);
  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    userName: user.email,
    userID: new Uint8Array(new TextEncoder().encode(user.id)),
    attestationType: 'none',
    timeout: CHALLENGE_TTL_MS,
    excludeCredentials: (existing.results ?? []).map((p) => ({ id: p.id, transports: transportsOf(p) })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  return c.json({ challengeId: await saveChallenge(c, options.challenge, 'register', s.idHash), options });
});

authRoutes.post('/account/passkeys', enrolPasskeyGate, async (c) => {
  const s = c.get('session');
  const body = await c.req.json<{ challengeId?: unknown; response?: unknown; name?: unknown }>().catch(() => null);
  const name = validName(body?.name) ?? 'Passkey';
  const challenge = await takeChallenge(c, body?.challengeId, 'register', s.idHash);
  if (!challenge) return fail(c, 400, 'challenge-invalid', 'This request expired; start again.');
  const { id: rpID, origin } = rp(c.env);
  let info;
  try {
    const v = await verifyRegistrationResponse({
      response: body?.response as RegistrationResponseJSON,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    });
    if (!v.verified) throw new Error('not verified');
    info = v.registrationInfo;
  } catch {
    return fail(c, 400, 'registration-failed', 'The passkey could not be verified. Try again.');
  }
  const cred = info.credential;
  const now = Date.now();
  try {
    await c.env.DB.prepare(
      'INSERT INTO passkeys (id, user_id, public_key, sign_count, transports, name, backed_up, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
      .bind(cred.id, s.userId, b64url(cred.publicKey), cred.counter, JSON.stringify(cred.transports ?? []), name, info.credentialBackedUp ? 1 : 0, now)
      .run();
  } catch {
    return fail(c, 409, 'passkey-exists', 'This passkey is registered already.');
  }
  await audit(c.env, { action: 'passkey_added', userId: s.userId, ip: ipOf(c), detail: { passkeyId: cred.id.slice(0, 16), name } });
  await notifyFactorChange(c, s.userId, 'A passkey was added', `A new passkey named ${untrustedLabel(name)} was added to the account. It can confirm webhooks and API keys at once, and a wallet change after ${newFactorHoldHours(c.env)} hours.`, 'passkey');
  // Privilege change: a new id for the session (the step-up it had carries over, nothing more).
  const { setCookie, session } = await rotateSession(c.env, s, {});
  c.header('Set-Cookie', setCookie);
  return c.json({ passkey: { id: cred.id, name, createdAt: now, lastUsedAt: null, backedUp: info.credentialBackedUp }, session: await sessionBody(c, session) }, 201);
});

authRoutes.patch('/account/passkeys/:id', async (c) => {
  const name = validName((await c.req.json<{ name?: unknown }>().catch(() => null))?.name);
  if (!name) return fail(c, 422, 'validation-error', 'A name is 1 to 60 characters.');
  const r = await c.env.DB.prepare('UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ?').bind(name, c.req.param('id'), c.get('userId')).run();
  if (r.meta.changes !== 1) return fail(c, 404, 'not-found', 'Passkey not found');
  await audit(c.env, { action: 'passkey_renamed', userId: c.get('userId'), ip: ipOf(c), detail: { name } });
  return c.json({ id: c.req.param('id'), name });
});

authRoutes.delete('/account/passkeys/:id', requireStepUp('strong'), requireAgedFactor(), async (c) => {
  const userId = c.get('userId');
  const pk = await c.env.DB.prepare('SELECT * FROM passkeys WHERE id = ? AND user_id = ?').bind(c.req.param('id'), userId).first<PasskeyRow>();
  if (!pk) return fail(c, 404, 'not-found', 'Passkey not found');
  if ((await passkeyCount(c, userId)) === 1 && !authConfig(c.env).email) {
    return fail(c, 409, 'last-passkey', 'This is your only passkey and email sign-in is not configured here: add another passkey before removing it.');
  }
  // W-03: sessions do not record which passkey signed them in or stepped them up, so removing a passkey (often a lost or
  // stolen device) ends every OTHER session of the user in the same transaction. The session that removes it stays: it
  // has just stepped up with a strong factor.
  const current = c.get('session');
  const [, ended] = await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?').bind(pk.id, userId),
    c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id_hash != ?').bind(Date.now(), userId, current.idHash),
  ]);
  await audit(c.env, { action: 'passkey_removed', userId, ip: ipOf(c), detail: { passkeyId: pk.id.slice(0, 16), name: pk.name, sessionsEnded: ended!.meta.changes } });
  await notifyFactorChange(c, userId, 'A passkey was removed', `The passkey named ${untrustedLabel(pk.name)} was removed from the account. Every other session of the account was signed out (${ended!.meta.changes}).`);
  return c.json({ removed: true, sessionsEnded: ended!.meta.changes });
});

// --- Recovery codes -----------------------------------------------------------------------------------------------

authRoutes.get('/account/recovery-codes', async (c) => {
  const r = await c.env.DB.prepare('SELECT COUNT(*) AS n, MAX(created_at) AS at FROM recovery_codes WHERE user_id = ? AND used_at IS NULL').bind(c.get('userId')).first<{ n: number; at: number | null }>();
  return c.json({ remaining: r?.n ?? 0, generatedAt: r?.at ?? null });
});

/**
 * The new-factor hold applies to REPLACING an active recovery-code set, not to the first one (no unused code exists):
 * new codes are themselves held as a step-up factor for NEW_FACTOR_HOLD_HOURS, so creating them gives an attacker
 * nothing, while an owner who loses their only passkey in the first hours would otherwise have no fallback. The first
 * set still needs a strong step-up.
 */
const agedFactorIfReplacingCodes: MiddlewareHandler<AppEnv> = async (c, next) => {
  const n = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL').bind(c.get('userId')).first<{ n: number }>();
  if ((n?.n ?? 0) === 0) return next();
  return requireAgedFactor()(c, next);
};

authRoutes.post('/account/recovery-codes', requireStepUp('strong'), agedFactorIfReplacingCodes, async (c) => {
  const userId = c.get('userId');
  const codes = Array.from({ length: 10 }, newRecoveryCode);
  const now = Date.now();
  await c.env.DB.prepare('DELETE FROM recovery_codes WHERE user_id = ?').bind(userId).run();
  for (const code of codes) {
    await c.env.DB.prepare('INSERT INTO recovery_codes (id, user_id, code_hash, created_at) VALUES (?, ?, ?, ?)')
      .bind(crypto.randomUUID(), userId, await pepperedHash(c.env.SESSION_PEPPER, 'recovery', `${userId}|${normalizeRecoveryCode(code)}`), now)
      .run();
  }
  await audit(c.env, { action: 'recovery_codes_generated', userId, ip: ipOf(c) });
  await notifyFactorChange(c, userId, 'New recovery codes were generated', 'New recovery codes were generated. The previous codes no longer work.', 'recovery-codes');
  return c.json({ codes, message: 'Store these codes somewhere safe. Each works once, in place of a passkey, to confirm a sensitive change. They are not shown again.' }, 201);
});

// --- Stores -------------------------------------------------------------------------------------------------------

authRoutes.post('/account/stores', requireStepUp('strong'), async (c) => {
  if (!storeCreationEnabled(c.env)) return fail(c, 403, 'not-available', 'Adding a store from the dashboard is turned off on this service. Ask your operator.');
  const body = await c.req.json<{ name?: unknown; currency?: unknown }>().catch(() => null);
  const name = parseStoreName(body?.name);
  if (!name) return fail(c, 422, 'validation-error', `Give the store a name of 1 to ${STORE_NAME_MAX} characters, on one line.`);
  const currencies = storeCurrencies(c.env);
  const currency = body?.currency;
  if (typeof currency !== 'string' || !currencies.includes(currency)) return fail(c, 422, 'validation-error', `Choose a currency: ${currencies.join(', ')}.`);
  const userId = c.get('userId');
  const r = await createStore(c.env, { userId, name, currency });
  if (!r.ok) return fail(c, r.status, r.code, r.message);
  await audit(c.env, { action: 'store_created', storeId: r.id, userId, ip: ipOf(c), detail: { name, currency } });
  // The store exists now: a failure while telling the owner must not be reported as a failure to create it.
  try {
    const who = (await c.env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(userId).first<{ email: string }>())?.email ?? 'an owner';
    await alertOwners(
      c.env,
      r.id,
      `A store was added to your account (${rp(c.env).id})`,
      `A store named ${untrustedLabel(name, STORE_NAME_MAX)} was added. It has no wallet yet, so it cannot take payments.\n\nBy: ${who}\nService: ${rp(c.env).id}\nTime: ${utc(Date.now())}\n\n` +
        `If this was not you, someone may be signed in as ${who}: sign in, review Security, sign out everywhere and tell your operator.`,
    );
  } catch (err) {
    console.error('store-created mail failed', (err as Error).message);
  }
  return c.json({ id: r.id, name, currency }, 201);
});

// --- Sessions -----------------------------------------------------------------------------------------------------

authRoutes.get('/account/sessions', async (c) => {
  const s = c.get('session');
  const now = Date.now();
  const rows = await c.env.DB.prepare(
    `SELECT public_id, id_hash, auth_method, created_at, last_seen_at, expires_at, user_agent FROM sessions
      WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? AND last_seen_at > ? ORDER BY last_seen_at DESC LIMIT 50`,
  )
    .bind(s.userId, now, now - 30 * 60_000)
    .all<{ public_id: string; id_hash: string; auth_method: string; created_at: number; last_seen_at: number; expires_at: number; user_agent: string | null }>();
  return c.json({
    sessions: (rows.results ?? []).map((r) => ({
      id: r.public_id, current: r.id_hash === s.idHash, method: r.auth_method, createdAt: r.created_at, lastSeenAt: r.last_seen_at, expiresAt: r.expires_at, userAgent: r.user_agent,
    })),
    stepUpWindowMs: STEP_UP_MS,
  });
});

authRoutes.delete('/account/sessions/:id', async (c) => {
  const s = c.get('session');
  const r = await c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE public_id = ? AND user_id = ? AND revoked_at IS NULL').bind(Date.now(), c.req.param('id'), s.userId).run();
  if (r.meta.changes !== 1) return fail(c, 404, 'not-found', 'Session not found');
  await audit(c.env, { action: 'session_revoked', userId: s.userId, ip: ipOf(c), detail: { reason: 'revoked-from-list' } });
  return c.json({ revoked: true });
});
