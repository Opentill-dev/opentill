// Cloudflare Turnstile server-side validation (audit IDX-03, DOS-01).
//
// Every browser-facing route that changes state without an API key must use
// `requireTurnstile(action)`. That includes the future public checkout and
// payment-link routes that reveal an on-chain address. Validation fails closed:
// no token, a bad token, a mismatched action/hostname, a missing secret or an
// unreachable siteverify endpoint all refuse the request.
import type { Context, MiddlewareHandler } from 'hono';
import { logAlert } from './log';

export const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
/** Header and JSON body field carrying the widget token. */
export const TURNSTILE_FIELD = 'cf-turnstile-response';
/** Turnstile tokens are at most 2048 characters. */
const MAX_TOKEN_LENGTH = 2048;
const TIMEOUT_MS = 5_000;

export interface VerifyTurnstileOptions {
  token: string | null | undefined;
  remoteIp?: string | null | undefined;
  secret: string | null | undefined;
  /** If set, the `action` the widget was rendered with must match. */
  expectedAction?: string;
  /** If set, the `hostname` the challenge was served on must match. */
  expectedHostname?: string;
  fetchImpl?: typeof fetch;
}

export interface TurnstileResult {
  success: boolean;
  /** Siteverify `error-codes`, plus local ones: network-error, action-mismatch, hostname-mismatch. */
  errorCodes: string[];
  action?: string;
  hostname?: string;
  challengeTs?: string;
}

interface SiteverifyResponse {
  success?: boolean;
  'error-codes'?: string[];
  action?: string;
  hostname?: string;
  challenge_ts?: string;
}

const fail = (...errorCodes: string[]): TurnstileResult => ({ success: false, errorCodes });

export async function verifyTurnstile(opts: VerifyTurnstileOptions): Promise<TurnstileResult> {
  if (!opts.secret) return fail('missing-input-secret');
  const token = opts.token?.trim();
  if (!token) return fail('missing-input-response');
  if (token.length > MAX_TOKEN_LENGTH) return fail('invalid-input-response');

  const doFetch = opts.fetchImpl ?? fetch;
  const body: Record<string, string> = {
    secret: opts.secret,
    response: token,
    // Lets the one retry below be treated as the same validation, not a reused token.
    idempotency_key: crypto.randomUUID(),
  };
  if (opts.remoteIp) body.remoteip = opts.remoteIp;

  let data: SiteverifyResponse | undefined;
  for (let attempt = 0; attempt < 2 && !data; attempt++) {
    try {
      const res = await doFetch(SITEVERIFY_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status >= 500) continue;
      data = (await res.json()) as SiteverifyResponse;
    } catch {
      // Network error, timeout or a non-JSON body: retry once, then fail closed.
    }
  }
  if (!data) return fail('network-error');

  const result: TurnstileResult = {
    success: data.success === true,
    errorCodes: Array.isArray(data['error-codes']) ? data['error-codes'] : [],
  };
  if (data.action !== undefined) result.action = data.action;
  if (data.hostname !== undefined) result.hostname = data.hostname;
  if (data.challenge_ts !== undefined) result.challengeTs = data.challenge_ts;
  if (!result.success) return result;

  // A token solved for another action or site must not be accepted here.
  if (opts.expectedAction !== undefined && result.action !== opts.expectedAction) {
    return { ...result, success: false, errorCodes: ['action-mismatch'] };
  }
  if (opts.expectedHostname !== undefined && result.hostname !== opts.expectedHostname) {
    return { ...result, success: false, errorCodes: ['hostname-mismatch'] };
  }
  return result;
}

/**
 * Cloudflare's published test secrets (1x…AA pass, 2x…AA fail, 3x…AA duplicate).
 * Their responses carry hostname "example.com" and no action, so action and
 * hostname checks are skipped for them. They are refused unless PUBLIC_BASE_URL
 * is a local host (CODE-18): a test secret in production would accept any token.
 */
export const isTurnstileTestSecret = (secret: string): boolean => /^[123]x0{31}AA$/.test(secret);

export function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost');
  } catch {
    return false;
  }
}

interface TurnstileBindings {
  TURNSTILE_SECRET?: string;
  PUBLIC_BASE_URL: string;
}

async function readToken(c: Context): Promise<string | undefined> {
  const header = c.req.header(TURNSTILE_FIELD);
  if (header) return header;
  if (!(c.req.header('content-type') ?? '').toLowerCase().includes('application/json')) return undefined;
  // Hono caches the parsed body, so the route handler can still call c.req.json().
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  const value = body?.[TURNSTILE_FIELD];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Hono middleware: refuse the request unless it carries a valid Turnstile token
 * (header `cf-turnstile-response` or the same JSON body field) for `action`,
 * solved on the PUBLIC_BASE_URL host.
 */
export function requireTurnstile(
  action: string,
  fetchImpl?: typeof fetch,
): MiddlewareHandler<{ Bindings: TurnstileBindings }> {
  return async (c, next) => {
    const secret = c.env.TURNSTILE_SECRET;
    if (!secret) {
      logAlert('turnstile.secret_missing', 'TURNSTILE_SECRET is not set; refusing (fail closed)');
      return c.json({ code: 'turnstile-unavailable', message: 'Bot protection is not configured.' }, 503);
    }
    const token = await readToken(c);
    if (!token) {
      return c.json({ code: 'turnstile-required', message: 'Complete the bot check and try again.' }, 403);
    }
    const test = isTurnstileTestSecret(secret);
    if (test && !isLocalBaseUrl(c.env.PUBLIC_BASE_URL)) {
      logAlert('turnstile.test_secret', 'TURNSTILE_SECRET is a Cloudflare test secret on a non-local deployment; refusing (fail closed)');
      return c.json({ code: 'turnstile-unavailable', message: 'Bot protection is not configured.' }, 503);
    }
    const opts: VerifyTurnstileOptions = {
      token,
      secret,
      remoteIp: c.req.header('CF-Connecting-IP'),
    };
    if (fetchImpl) opts.fetchImpl = fetchImpl;
    if (!test) {
      opts.expectedAction = action;
      opts.expectedHostname = new URL(c.env.PUBLIC_BASE_URL).hostname;
    }
    const result = await verifyTurnstile(opts);
    if (!result.success) {
      if (result.errorCodes.includes('network-error')) {
        return c.json({ code: 'turnstile-unavailable', message: 'Bot check could not be verified; try again.' }, 503);
      }
      return c.json({ code: 'turnstile-failed', message: 'Bot check failed; refresh and try again.' }, 403);
    }
    await next();
  };
}
