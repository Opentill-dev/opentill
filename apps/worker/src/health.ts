// The monitoring routes `/health/chain` (REV-19, REV-42), `/health/webhooks`, `/health/sources` and `/health/config`. The
// header-chain object is the one object every settlement depends on, so
// a monitoring route must not be a way to hammer it or D1: the answer is cached for a few seconds per isolate (one
// in-flight call is shared), rate limited per client IP, and the unauthenticated body carries only the verdict.
// The detail (heights, hold reason, last repair) needs `Authorization: Bearer <HEALTH_TOKEN>`.
import { decryptConfig, encryptConfig, sha256Hex } from './crypto';
import { networkOf, walletAad, type Env } from './env';
import type { ChainStatus } from './header-chain-object';
import { parseProbe, SOURCE_PROBE_KEY, sourceAlert } from './source-probe';
import { invoiceCapCeilingInvalid } from './launch-controls';
import { isLocalBaseUrl, isTurnstileTestSecret } from './turnstile';
import { WEBHOOK_ALERT_SQL, WEBHOOK_ALERT_WINDOW_MS } from './webhook-consumer';

/** A fresh answer is reused this long (a hold alert is minutes old by definition, so 10 s hides nothing). */
export const HEALTH_CACHE_MS = 10_000;
/** A failed read is remembered a shorter time, so a flapping object is retried soon but not on every request. */
export const HEALTH_FAILURE_CACHE_MS = 3_000;

type Answer<T> = { ok: true; status: T } | { ok: false; error: string };

const cached = new Map<string, { at: number; ttl: number; answer: Answer<unknown> }>();
const inflight = new Map<string, Promise<Answer<unknown>>>();

/** Test hook: forget the cached answers. */
export function resetHealthCache(): void {
  cached.clear();
  inflight.clear();
}

/** One read per key and window, from the cache when fresh. Concurrent callers share one read. */
async function cachedRead<T>(key: string, now: number, read: () => Promise<T>): Promise<Answer<T>> {
  const hit = cached.get(key);
  if (hit && now - hit.at < hit.ttl) return hit.answer as Answer<T>;
  const running = inflight.get(key);
  if (running) return running as Promise<Answer<T>>;
  const promise = (async (): Promise<Answer<T>> => {
    try {
      const answer: Answer<T> = { ok: true, status: await read() };
      cached.set(key, { at: now, ttl: HEALTH_CACHE_MS, answer });
      return answer;
    } catch (err) {
      const answer: Answer<T> = { ok: false, error: (err as Error).message };
      cached.set(key, { at: now, ttl: HEALTH_FAILURE_CACHE_MS, answer });
      return answer;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, promise);
  return promise;
}

/** The chain object's status. */
export function chainHealth(env: Env, now: number = Date.now()): Promise<Answer<ChainStatus>> {
  const key = networkOf(env);
  return cachedRead(`chain:${key}`, now, async () => env.HEADER_CHAIN.get(env.HEADER_CHAIN.idFromName(key)).status());
}

/** Whether webhook deliveries newly started to be given up (see WEBHOOK_ALERT_WINDOW_MS). `status` is the alert. */
export function webhookHealth(env: Env, now: number = Date.now()): Promise<Answer<boolean>> {
  return cachedRead('webhooks', now, async () => (await env.DB.prepare(WEBHOOK_ALERT_SQL).bind(now - WEBHOOK_ALERT_WINDOW_MS).first()) !== null);
}

/** Whether a chain source keeps failing the cron's probe, or the probe stopped. `status` is the alert. */
export function sourcesHealth(env: Env, now: number = Date.now()): Promise<Answer<boolean>> {
  return cachedRead('sources', now, async () => sourceAlert(parseProbe(await env.RATES.get(SOURCE_PROBE_KEY)), now));
}

/**
 * O-08 (final audit): whether WALLET_ENC_KEY is missing, malformed, or not the key the wallets were encrypted with
 * (the newest wallet row does not decrypt). `status` is the alert. Without it the Worker would accept invoices whose
 * address can never be derived.
 */
export function walletKeyHealth(env: Env, now: number = Date.now()): Promise<Answer<boolean>> {
  return cachedRead('wallet-key', now, async () => {
    const key = env.WALLET_ENC_KEY;
    if (!key) return true;
    const row = await env.DB.prepare('SELECT id, store_id, encrypted_config FROM wallets ORDER BY created_at DESC, id DESC LIMIT 1').first<{
      id: string;
      store_id: string;
      encrypted_config: string;
    }>();
    try {
      if (row) await decryptConfig(key, row.encrypted_config, walletAad(row.store_id, row.id));
      else await encryptConfig(key, 'probe', 'probe');
      return false;
    } catch {
      return true;
    }
  });
}

/**
 * Settings that make the Worker refuse payments and are otherwise only seen as an `alert` log line once a request
 * hits them (`turnstile.secret_missing`, `turnstile.test_secret`, `config.invoice_cap_ceiling_invalid`).
 */
export function configAlert(env: Env): boolean {
  const secret = env.TURNSTILE_SECRET;
  if (!secret || (isTurnstileTestSecret(secret) && !isLocalBaseUrl(env.PUBLIC_BASE_URL))) return true;
  return invoiceCapCeilingInvalid(env);
}

/** Whether the request carries the operator's health token. Compares hashes, so the length and content do not leak. */
export async function hasHealthToken(env: Pick<Env, 'HEALTH_TOKEN'>, authorization: string | undefined): Promise<boolean> {
  const token = env.HEALTH_TOKEN;
  if (!token || token.length < 16) return false; // an unset or trivially short token never unlocks the detail
  const m = /^bearer\s+(\S+)$/i.exec(authorization ?? '');
  if (!m) return false;
  const [a, b] = await Promise.all([sha256Hex(m[1]!), sha256Hex(token)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
