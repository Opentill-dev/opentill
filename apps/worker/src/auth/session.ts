// Merchant sessions (ADR 0011). The browser holds an opaque 256-bit id in a `__Host-` cookie (HttpOnly, Secure,
// SameSite=Strict, Path=/); D1 holds only HMAC(SESSION_PEPPER, id). A session ends after 30 minutes idle or
// 12 hours in total, on sign-out, or when the user signs out everywhere. The id is replaced (rotated) at
// sign-in and whenever the session gains privilege (step-up, a new passkey).
//
// CSRF: SameSite=Strict, plus on every state-changing request the Origin header must be PUBLIC_BASE_URL's origin
// and `X-CSRF-Token` must equal HMAC(SESSION_PEPPER, "csrf|" + session hash) (a synchronizer token the page
// gets from GET /auth/session; it changes with the session id).
import type { Context, MiddlewareHandler } from 'hono';
import type { Env } from '../env';
import { checkRateLimits } from '../rate-limit';
import { newFactorHoldHours, newFactorHoldMs, rp, SESSION_ABSOLUTE_MS, SESSION_IDLE_MS, STEP_UP_MS } from './config';
import { constantTimeEqual, pepperedHash, randomToken } from './tokens';

export const SESSION_COOKIE = '__Host-ot_session';
export const LINK_NONCE_COOKIE = '__Host-ot_link';
export const CSRF_HEADER = 'X-CSRF-Token';

export interface SessionInfo {
  idHash: string;
  publicId: string;
  userId: string;
  authMethod: 'passkey' | 'magic-link';
  createdAt: number;
  expiresAt: number;
  stepUpAt: number | null;
  /** How the last step-up was made; null for a session that was never stepped up (or predates migration 0013). */
  stepUpMethod: StepUpMethod | null;
  /** created_at of the passkey or recovery-code set behind the step-up; null = email link, or unknown (before 0014). */
  stepUpFactorAt: number | null;
}

/** 'passkey' and 'recovery-code' are strong; 'magic-link' (an email link, only for a user without a passkey) is not. */
export type StepUpMethod = 'passkey' | 'recovery-code' | 'magic-link';
export type StepUpLevel = 'strong' | 'any';

export type Actor = { kind: 'api-key'; apiKeyId: string } | { kind: 'session'; userId: string; role: 'owner' | 'viewer' };

export type AppEnv = {
  Bindings: Env;
  Variables: { storeId: string; apiKeyId: string; permissions: string[]; userId: string; actor: Actor; session: SessionInfo; role: 'owner' | 'viewer' };
};

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      const v = part.slice(i + 1).trim();
      return /^[A-Za-z0-9_-]{20,100}$/.test(v) ? v : undefined;
    }
  }
  return undefined;
}

export const cookie = (name: string, value: string, maxAgeSeconds: number): string =>
  `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}`;
export const clearCookie = (name: string): string => `${name}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;

interface SessionRow {
  id_hash: string;
  public_id: string;
  user_id: string;
  auth_method: 'passkey' | 'magic-link';
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  step_up_at: number | null;
  step_up_method: StepUpMethod | null;
  step_up_factor_at: number | null;
  revoked_at: number | null;
}

const toInfo = (r: SessionRow): SessionInfo => ({
  idHash: r.id_hash,
  publicId: r.public_id,
  userId: r.user_id,
  authMethod: r.auth_method,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  stepUpAt: r.step_up_at,
  stepUpMethod: r.step_up_method ?? (r.step_up_at === null ? null : 'magic-link'),
  stepUpFactorAt: r.step_up_factor_at ?? null,
});

/** The live session for this cookie header, or undefined. Touches last_seen_at (at most once a minute). */
export async function loadSession(env: Env, cookieHeader: string | undefined, now = Date.now()): Promise<SessionInfo | undefined> {
  const id = readCookie(cookieHeader, SESSION_COOKIE);
  if (!id) return undefined;
  let idHash: string;
  try {
    idHash = await pepperedHash(env.SESSION_PEPPER, 'session', id);
  } catch {
    return undefined; // no pepper: nobody is signed in
  }
  const row = await env.DB.prepare('SELECT * FROM sessions WHERE id_hash = ? AND revoked_at IS NULL').bind(idHash).first<SessionRow>();
  if (!row) return undefined;
  if (now >= row.expires_at || now - row.last_seen_at >= SESSION_IDLE_MS) {
    await env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL').bind(now, idHash).run();
    return undefined;
  }
  if (now - row.last_seen_at > 60_000) {
    await env.DB.prepare('UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?').bind(now, idHash).run();
  }
  return toInfo(row);
}

/** A new session; returns the Set-Cookie value. `replacing` (the cookie's current session, if any) is revoked. */
export async function createSession(
  env: Env,
  o: { userId: string; method: 'passkey' | 'magic-link'; stepUp: StepUpMethod | null; factorAt?: number | null; userAgent?: string | undefined; replacing?: string | undefined; now?: number },
): Promise<{ setCookie: string; session: SessionInfo }> {
  const now = o.now ?? Date.now();
  const id = randomToken(32);
  const idHash = await pepperedHash(env.SESSION_PEPPER, 'session', id);
  const row: SessionRow = {
    id_hash: idHash,
    public_id: randomToken(12),
    user_id: o.userId,
    auth_method: o.method,
    created_at: now,
    last_seen_at: now,
    expires_at: now + SESSION_ABSOLUTE_MS,
    step_up_at: o.stepUp ? now : null,
    step_up_method: o.stepUp,
    step_up_factor_at: o.stepUp ? (o.factorAt ?? null) : null,
    revoked_at: null,
  };
  await env.DB.prepare(
    `INSERT INTO sessions (id_hash, public_id, user_id, auth_method, created_at, last_seen_at, expires_at, step_up_at, step_up_method, step_up_factor_at, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(row.id_hash, row.public_id, row.user_id, row.auth_method, now, now, row.expires_at, row.step_up_at, row.step_up_method, row.step_up_factor_at, (o.userAgent ?? '').slice(0, 200) || null)
    .run();
  if (o.replacing) await revokeByCookie(env, o.replacing, now);
  await env.DB.prepare('UPDATE users SET last_sign_in_at = ? WHERE id = ?').bind(now, o.userId).run();
  return { setCookie: cookie(SESSION_COOKIE, id, Math.floor(SESSION_ABSOLUTE_MS / 1000)), session: toInfo(row) };
}

/**
 * Replace the session id (privilege change). The new row keeps the creation time and the absolute expiry,
 * so rotation never extends a session; `stepUp` (the method used) marks it freshly authenticated, and without it
 * the previous step-up, method included, carries over unchanged.
 */
export async function rotateSession(env: Env, s: SessionInfo, o: { stepUp?: StepUpMethod; factorAt?: number | null; now?: number }): Promise<{ setCookie: string; session: SessionInfo }> {
  const now = o.now ?? Date.now();
  const id = randomToken(32);
  const idHash = await pepperedHash(env.SESSION_PEPPER, 'session', id);
  const stepUpAt = o.stepUp ? now : s.stepUpAt;
  const stepUpMethod = o.stepUp ?? s.stepUpMethod;
  const factorAt = o.stepUp ? (o.factorAt ?? null) : s.stepUpFactorAt;
  await env.DB.prepare(
    `INSERT INTO sessions (id_hash, public_id, user_id, auth_method, created_at, last_seen_at, expires_at, step_up_at, step_up_method, step_up_factor_at, user_agent)
     SELECT ?, ?, user_id, auth_method, created_at, ?, expires_at, ?, ?, ?, user_agent FROM sessions WHERE id_hash = ? AND revoked_at IS NULL`,
  )
    .bind(idHash, randomToken(12), now, stepUpAt, stepUpMethod, factorAt, s.idHash)
    .run();
  const moved = await env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL').bind(now, s.idHash).run();
  if (moved.meta.changes !== 1) throw new Error('session ended while rotating');
  const row = await env.DB.prepare('SELECT * FROM sessions WHERE id_hash = ?').bind(idHash).first<SessionRow>();
  return { setCookie: cookie(SESSION_COOKIE, id, Math.max(0, Math.floor((s.expiresAt - now) / 1000))), session: toInfo(row!) };
}

export async function revokeByCookie(env: Env, cookieValue: string, now = Date.now()): Promise<void> {
  const idHash = await pepperedHash(env.SESSION_PEPPER, 'session', cookieValue);
  await env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL').bind(now, idHash).run();
}

export async function revokeAllSessions(env: Env, userId: string, now = Date.now()): Promise<number> {
  const r = await env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(now, userId).run();
  return r.meta.changes;
}

export const csrfToken = (env: Env, s: SessionInfo): Promise<string> => pepperedHash(env.SESSION_PEPPER, 'csrf', s.idHash);

export const stepUpFresh = (s: SessionInfo, now = Date.now()): boolean => s.stepUpAt !== null && now - s.stepUpAt <= STEP_UP_MS;
export const stepUpUntil = (s: SessionInfo): number | null => (s.stepUpAt === null ? null : s.stepUpAt + STEP_UP_MS);
/** The step-up was made with a passkey or a recovery code (not an email link), whether or not it is still fresh. */
export const stepUpIsStrong = (s: SessionInfo): boolean => s.stepUpMethod === 'passkey' || s.stepUpMethod === 'recovery-code';
/** A fresh step-up of at least `level`. */
export const stepUpSatisfies = (s: SessionInfo, level: StepUpLevel, now = Date.now()): boolean =>
  stepUpFresh(s, now) && (level === 'any' || stepUpIsStrong(s));

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Origin check for any state-changing browser request (also used before a session exists: sign-in, links). */
export function originAllowed(c: Context<AppEnv>): boolean {
  const origin = c.req.header('Origin');
  if (!origin || origin !== rp(c.env).origin) return false;
  const site = c.req.header('Sec-Fetch-Site');
  return site === undefined || site === 'same-origin';
}

const json = (c: Context<AppEnv>, status: 401 | 403 | 429 | 503, code: string, message: string) => {
  c.header('Cache-Control', 'no-store');
  return c.json({ code, message }, status);
};

/**
 * Require a signed-in session. Every state-changing request must also pass the Origin check and carry the
 * CSRF token. Requests are limited per user (reads fail open, writes fail closed). An Authorization header is
 * refused: session routes are for the dashboard, API keys use /api/v1.
 */
export function requireSession(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (c.req.header('Authorization')) return json(c, 403, 'forbidden', 'Session routes do not accept API keys; use /api/v1.');
    const s = await loadSession(c.env, c.req.header('Cookie'));
    if (!s) return json(c, 401, 'unauthenticated', 'Sign in to continue.');
    const write = !SAFE.has(c.req.method);
    if (write) {
      if (!originAllowed(c)) return json(c, 403, 'csrf', 'Request refused: wrong origin.');
      const token = c.req.header(CSRF_HEADER) ?? '';
      if (!constantTimeEqual(token, await csrfToken(c.env, s))) return json(c, 403, 'csrf', 'Request refused: missing or stale CSRF token. Reload the page.');
    }
    const d = await checkRateLimits([{ scope: 'user', binding: c.env.SESSION_RATE_LIMIT_PER_USER, key: `user:${s.userId}`, periodSeconds: 60 }], {
      onError: write ? 'closed' : 'open',
      log: (m) => console.error(m),
    });
    if (!d.ok) {
      c.header('Retry-After', String(d.retryAfterSeconds));
      return d.reason === 'unavailable' ? json(c, 503, 'rate-limit-unavailable', 'Rate limiting is unavailable; try again later.') : json(c, 429, 'rate-limited', 'Too many requests; slow down.');
    }
    c.set('session', s);
    c.set('userId', s.userId);
    await next();
  };
}

/** Why a step-up is refused, as the JSON the dashboard acts on (`strong`: an email link will not do). */
export function stepUpRefusal(c: Context<AppEnv>, level: StepUpLevel): Response {
  c.header('Cache-Control', 'no-store');
  const s = c.get('session');
  const emailOnly = level === 'strong' && s && stepUpFresh(s) && !stepUpIsStrong(s);
  return c.json(
    {
      code: 'step-up-required',
      strong: level === 'strong',
      message: emailOnly
        ? 'An email link is not enough for this. Confirm with a passkey or a recovery code (add a passkey first if you have none).'
        : level === 'strong'
          ? 'Confirm it is you with a passkey or a recovery code to continue.'
          : 'Confirm it is you to continue.',
    },
    403,
  );
}

/**
 * Sensitive actions: a fresh step-up in the last 5 minutes. `strong` (the default) is a passkey assertion or a
 * recovery code: an email link never counts (LOGIN-01: the mailbox must not be enough to move money or silence
 * alerts). `any` also accepts the email link of a user who has no passkey yet, and is used only to enrol the
 * first passkey. API-key actors skip it: their routes have their own permission model.
 */
export function requireStepUp(level: StepUpLevel = 'strong'): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const actor = c.get('actor');
    if (actor?.kind === 'api-key') return next();
    const s = c.get('session');
    if (!s || !stepUpSatisfies(s, level)) return stepUpRefusal(c, level);
    await next();
  };
}

const utcText = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, ' UTC').replace('T', ' ');

/**
 * When the factor behind this session's step-up stops being quarantined (LOGINFIX-01), or undefined when it already is
 * old enough. null: the age is unknown (an email link, or a session from before migration 0014).
 */
export function newFactorHoldUntil(env: Pick<Env, 'NEW_FACTOR_HOLD_HOURS'>, s: SessionInfo, now = Date.now()): number | null | undefined {
  if (!stepUpIsStrong(s) || s.stepUpFactorAt === null) return null;
  const until = s.stepUpFactorAt + newFactorHoldMs(env);
  return until > now ? until : undefined;
}

/**
 * After requireStepUp('strong'): the passkey or recovery-code set behind the step-up must be at least
 * NEW_FACTOR_HOLD_HOURS old. A younger one is refused with `new-factor-hold` and the time it counts from; an unknown
 * age (a session from before 0014) asks for a fresh step-up, which records it. Used for the wallet change request, its
 * email approval, removing a passkey and generating recovery codes; not for sign-in, cancel, more passkeys, the first
 * wallet connect, the old wallet's signature, API keys or webhooks.
 */
export function requireAgedFactor(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const s = c.get('session');
    const until = s ? newFactorHoldUntil(c.env, s) : null;
    if (until === undefined) return next();
    if (until === null) return stepUpRefusal(c, 'strong');
    c.header('Cache-Control', 'no-store');
    const hours = newFactorHoldHours(c.env);
    return c.json(
      {
        code: 'new-factor-hold',
        holdUntil: until,
        holdHours: hours,
        message: `The passkey or recovery codes you confirmed with are less than ${hours} hours old, so they cannot do this yet (a new sign-in factor is held for ${hours} hours, in case it was added by someone else). Confirm with an older passkey or recovery code, or try again after ${utcText(until)}.`,
      },
      403,
    );
  };
}
