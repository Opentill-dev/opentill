// Rate limiting on top of the Workers Rate Limiting binding (audit IDX-03, DOS-01).
//
// The binding is best-effort: counters are per Cloudflare location, cached
// locally and synchronised in the background, so a distributed client can
// exceed a limit somewhat. It bounds abuse; it is not an exact quota. The hard,
// fail-closed limit on index spend stays the allocator's wallet gap limit (ADR 0005).
//
// Limits themselves live in wrangler.toml (`[[ratelimits]]`, period 10 or 60 s);
// this module only decides what to do with the binding's answers, so it can be
// unit-tested with a fake binding.

/** The part of the `RateLimit` binding we use (matches @cloudflare/workers-types). */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface RateLimitRule {
  /** Short name for logs and the error message, e.g. "api-key". */
  scope: string;
  /** Binding from Env; `undefined` if it is not configured (treated like a failure). */
  binding: RateLimiter | undefined;
  /** Counter key, e.g. `key:<apiKeyId>` or `store:<storeId>`. */
  key: string;
  /** The binding's `simple.period` in seconds; used for Retry-After. */
  periodSeconds: 10 | 60;
}

export type RateLimitDecision =
  | { ok: true; degraded: string[] }
  | { ok: false; reason: 'limited' | 'unavailable'; scope: string; retryAfterSeconds: number };

export interface CheckOptions {
  /** What to do when a binding is missing or `.limit()` throws. */
  onError: 'open' | 'closed';
  log?: (message: string) => void;
}

/**
 * Checks the rules in order and stops at the first one that refuses.
 * Note: the binding only counts calls it allows, so a request refused by a later
 * rule has still been counted by the earlier ones. Put the narrowest rule first.
 */
export async function checkRateLimits(rules: RateLimitRule[], opts: CheckOptions): Promise<RateLimitDecision> {
  const degraded: string[] = [];
  for (const rule of rules) {
    let success: boolean;
    try {
      if (!rule.binding) throw new Error('rate limit binding not configured');
      ({ success } = await rule.binding.limit({ key: rule.key }));
    } catch (err) {
      opts.log?.(`rate limit ${rule.scope} unavailable (fail-${opts.onError}): ${(err as Error).message}`);
      if (opts.onError === 'closed') {
        return { ok: false, reason: 'unavailable', scope: rule.scope, retryAfterSeconds: rule.periodSeconds };
      }
      degraded.push(rule.scope);
      continue;
    }
    if (!success) return { ok: false, reason: 'limited', scope: rule.scope, retryAfterSeconds: rule.periodSeconds };
  }
  return { ok: true, degraded };
}

// Invoice creation (POST /api/v1/stores/:storeId/invoices).
//
// Defaults in wrangler.toml: 30 per API key and 60 per store, per 60 s per
// location. One store's checkout rarely opens more than a few invoices a minute;
// raise the limits for high-volume stores (a busy POS or a flash sale) rather
// than for everyone. The per-store limit is above the per-key one so a store
// with two integrations (e.g. shop plugin and POS) is not starved by one of them.
// These limits cap cost and volume (DOS-01). Creating an invoice no longer
// spends a derivation index: addresses are assigned lazily (ADR 0008).
//
// Fail OPEN when the binding errors. Failing closed would be preferable only if
// it could not lock stores out for long, but it can: a missing or misconfigured
// binding throws on every call, which would block invoice creation for every
// store until a redeploy. Failing open is acceptable here because the route is
// API-key authenticated (abuse is attributable and the key revocable) and the
// allocator's wallet gap limit remains a hard, fail-closed cap on index spend.
// Future unauthenticated public routes are gated by Turnstile, which fails closed.
export const INVOICE_RATE_LIMIT_PERIOD_SECONDS = 60;

export function invoiceCreationRules(
  bindings: { perKey: RateLimiter | undefined; perStore: RateLimiter | undefined },
  ids: { apiKeyId: string; storeId: string },
): RateLimitRule[] {
  return [
    { scope: 'api-key', binding: bindings.perKey, key: `key:${ids.apiKeyId}`, periodSeconds: INVOICE_RATE_LIMIT_PERIOD_SECONDS },
    { scope: 'store', binding: bindings.perStore, key: `store:${ids.storeId}`, periodSeconds: INVOICE_RATE_LIMIT_PERIOD_SECONDS },
  ];
}

// Merchant invoice list (GET /api/v1/stores/:storeId/invoices). One page reads up to 100 invoice objects, so
// it is limited per API key (`list:<apiKeyId>`). Fails open like invoice creation: the route is authenticated,
// spends nothing scarce and only reads the key's own store.
export const INVOICE_LIST_RATE_LIMIT_PERIOD_SECONDS = 60;

export function invoiceListRules(perKey: RateLimiter | undefined, apiKeyId: string): RateLimitRule[] {
  return [{ scope: 'api-key', binding: perKey, key: `list:${apiKeyId}`, periodSeconds: INVOICE_LIST_RATE_LIMIT_PERIOD_SECONDS }];
}

// API key lookup without a store (GET /api/v1/api-keys/current). Unauthenticated until the key is found, so it is
// limited per client IP (`key-info:<ip>`), before the D1 read. Fails open like the other cheap reads: it spends
// nothing scarce and the key is 256 bits, so this only bounds cost.
export const API_KEY_INFO_RATE_LIMIT_PERIOD_SECONDS = 60;

export function apiKeyInfoRules(perIp: RateLimiter | undefined, ip: string): RateLimitRule[] {
  return [{ scope: 'ip', binding: perIp, key: `key-info:${ip}`, periodSeconds: API_KEY_INFO_RATE_LIMIT_PERIOD_SECONDS }];
}

// Public checkout address reveal (POST /checkout/:invoiceId/onchain, ADR 0008).
// Two bindings, both FAIL CLOSED (REV-30): addresses are never reused, so every
// reveal that is not paid keeps its slot inside the wallet gap limit, and a
// missing or failing binding must not turn into unlimited slot burning.
// - per client IP (binding 1003), before Turnstile so a flood does not cost
//   siteverify calls;
// - per store (binding 1005, burst brake), after Turnstile, once the invoice's
//   store is known.
// The bindings are per-minute and approximate. The exact hourly budgets per
// store and per shopper live in the store's allocator object (ADR 0005).
export const CHECKOUT_RATE_LIMIT_PERIOD_SECONDS = 60;

export function checkoutRevealRules(perIp: RateLimiter | undefined, ip: string): RateLimitRule[] {
  return [{ scope: 'ip', binding: perIp, key: `ip:${ip}`, periodSeconds: CHECKOUT_RATE_LIMIT_PERIOD_SECONDS }];
}

export function checkoutRevealStoreRules(perStore: RateLimiter | undefined, storeId: string): RateLimitRule[] {
  return [{ scope: 'store', binding: perStore, key: `reveal:${storeId}`, periodSeconds: CHECKOUT_RATE_LIMIT_PERIOD_SECONDS }];
}

// Public checkout status read (GET /checkout/:invoiceId/status). The page polls it
// with backoff (one request per 5 to 60 s per open tab), so the limit is higher than
// the reveal limit and has its own counter key: polling must never eat the reveal
// budget. Fails open like the reveal: the route spends nothing scarce, the invoice id
// is an unguessable capability, and unknown ids cost one D1 read.
export const CHECKOUT_STATUS_RATE_LIMIT_PERIOD_SECONDS = 60;

export function checkoutStatusRules(perIp: RateLimiter | undefined, ip: string): RateLimitRule[] {
  return [{ scope: 'ip', binding: perIp, key: `status-ip:${ip}`, periodSeconds: CHECKOUT_STATUS_RATE_LIMIT_PERIOD_SECONDS }];
}

// Merchant webhook redelivery (POST .../webhooks/:id/deliveries/:id/redeliver, REV-08).
// Each call makes an outbound request to the merchant's URL, so it is limited per
// store and fails CLOSED: a missing binding refuses redelivery (503) instead of
// leaving an unbounded fetch trigger. Nothing else depends on this route.
export const WEBHOOK_REDELIVER_RATE_LIMIT_PERIOD_SECONDS = 60;

export function webhookRedeliverRules(perStore: RateLimiter | undefined, storeId: string): RateLimitRule[] {
  return [{ scope: 'store', binding: perStore, key: `redeliver:${storeId}`, periodSeconds: WEBHOOK_REDELIVER_RATE_LIMIT_PERIOD_SECONDS }];
}

// Webhook create/update/disable (REV-37): per store, fails CLOSED like redelivery. Each write validates a
// merchant-supplied URL and touches a secret, and nothing else depends on the route.
export const WEBHOOK_ADMIN_RATE_LIMIT_PERIOD_SECONDS = 60;

export function webhookAdminRules(perStore: RateLimiter | undefined, storeId: string): RateLimitRule[] {
  return [{ scope: 'store', binding: perStore, key: `webhook-admin:${storeId}`, periodSeconds: WEBHOOK_ADMIN_RATE_LIMIT_PERIOD_SECONDS }];
}

// `/health/chain` (REV-42): per client IP, fails open (the answer is also cached, so the object behind it is
// reached at most once per cache window per isolate whatever this binding does).
export const HEALTH_RATE_LIMIT_PERIOD_SECONDS = 60;

export function healthRules(perIp: RateLimiter | undefined, ip: string): RateLimitRule[] {
  return [{ scope: 'ip', binding: perIp, key: `health:${ip}`, periodSeconds: HEALTH_RATE_LIMIT_PERIOD_SECONDS }];
}
