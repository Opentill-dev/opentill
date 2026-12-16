# ADR 0007: Rate limits on invoice creation; Turnstile on browser-facing writes

Status: accepted (partly addresses audit IDX-03 and DOS-01; follows ADR 0005;
amended by code audit #1: public checkout route, wallet change route disabled;
amended by ADR 0011: merchant sign-in routes, wallet routes behind the session)

## Context

Every on-chain invoice spends a derivation index, and the allocator refuses
once 20 unpaid indexes are ahead of the last paid one (ADR 0005). Invoice
spam therefore blocks a store's on-chain checkout (IDX-03). Each open invoice
also costs chain-API requests, Durable Object time and queue work (DOS-01).
Today invoices are created only through the API-key authenticated Greenfield
route; public checkout and payment-link routes are planned. The one
browser-facing write without an API key is the wallet change request, which
has no session auth yet.

## Decision

- **Rate limits** on `POST /api/v1/stores/:storeId/invoices` (and the dashboard's `POST /session/v1/stores/:storeId/invoices`, counted per signed-in user instead of per key) with the Workers
  Rate Limiting binding: `INVOICE_RATE_LIMIT_PER_KEY` (key `key:<apiKeyId>`,
  default 30/60 s) and `INVOICE_RATE_LIMIT_PER_STORE` (key `store:<storeId>`,
  default 60/60 s). Over the limit the API returns Greenfield-style
  `429 {"code":"rate-limited"}` with `Retry-After` set to the period. The
  decision logic is a pure helper (`apps/worker/src/rate-limit.ts`).
- **Fail open** if the binding is missing or `.limit()` throws, with an error
  log. A persistent binding failure (misconfiguration, missing binding) would
  otherwise block invoice creation for every store until a redeploy. The route
  is authenticated (abuse is attributable, keys are revocable), and the
  allocator's gap window stays a hard, fail-closed cap on index spend. The
  helper also supports fail-closed for future routes that want it.
- **Turnstile** (`apps/worker/src/turnstile.ts`): `verifyTurnstile()` calls
  siteverify with an idempotency key, checks the expected action and hostname
  (`PUBLIC_BASE_URL`'s host), retries once on a network error or 5xx, and
  otherwise **fails closed**. `requireTurnstile(action)` reads the token from
  the `cf-turnstile-response` header or JSON body field. It is required on every
  browser-facing route that changes state without an API key. Today:
  - `POST /checkout/:invoiceId/onchain` (action `checkout-onchain`), which
    reveals, and on first use assigns, the invoice's on-chain address
    (ADR 0008). It is also rate-limited per client IP
    (`CHECKOUT_RATE_LIMIT_PER_IP`, key `ip:<CF-Connecting-IP>`, default
    20/60 s) **before** Turnstile, so a flood does not cost siteverify calls,
    then a per-store burst brake (`CHECKOUT_REVEAL_RATE_LIMIT_PER_STORE`,
    namespace 1005, key `reveal:<storeId>`, default 10/60 s) after Turnstile.
    Both **fail closed** (amended for audit #4, REV-30): addresses are never
    reused, so an unpaid reveal keeps its slot in the wallet gap limit, and a
    missing or failing binding must not become unlimited slot burning; it
    answers 503 `rate-limit-unavailable`. Exact hourly budgets per store and
    per shopper are kept in the store's allocator object (ADR 0005).
  - Merchant sign-in (ADR 0011): `POST /auth/passkey/options` (action
    `sign-in`) and `POST /auth/magic-link` (action `email-link`). Every public
    `/auth/*` route is also limited per client IP (`AUTH_RATE_LIMIT_PER_IP`,
    namespace 1010, key `auth:<route>:<ip>`, 20/60 s) and **fails closed**;
    email links also per address (`MAGIC_LINK_RATE_LIMIT_PER_EMAIL`, 1011, key
    `ml:<HMAC of the address>`, 2/60 s, fails closed) plus 5 per user per hour
    in D1.
  - The old unauthenticated `POST /stores/:storeId/wallet/change-request` is
    gone (CODE-02). Wallet routes now live under `/session/v1/stores/:id/wallet`
    and need an owner session, the CSRF token and a fresh passkey step-up; they
    do not run Turnstile any more (a user-verified passkey assertion proves a
    person better than a CAPTCHA, and Turnstile guarded the sign-in before it).
    They are limited per store (`WALLET_RATE_LIMIT_PER_STORE`, 1013, fails
    closed). Signed-in requests are limited per user
    (`SESSION_RATE_LIMIT_PER_USER`, 1012: reads fail open, writes closed).
  Future payment-link routes must use it before creating an invoice.
- Config: `TURNSTILE_SITE_KEY` is a var; `TURNSTILE_SECRET` is a secret. With
  no secret, Turnstile-gated routes return 503. Cloudflare's published test
  secrets skip the action/hostname checks (their responses carry neither), and
  are refused unless `PUBLIC_BASE_URL` is a local host (CODE-18).

## Consequences

- Counters are per Cloudflare location and eventually consistent, so limits
  are approximate; a distributed client can exceed them. They cap cost and
  volume. Since ADR 0008, creating an invoice spends no index at all; only an
  address reveal does, and reveals are bounded by Turnstile, the per-IP limit
  and the store's gap window (ADR 0005). An alert when the gap window is full
  is still TODO.
- Limits are global to the deployment (wrangler.toml), not per store. Busy
  stores on a shared deployment may need higher limits or per-store overrides
  (a Durable Object counter) later.
- Every `namespace_id` must be unique in the Cloudflare account; deployments
  sharing an account must pick different ids or they share counters.
- A Turnstile outage blocks new sign-ins (by design: fail closed); signed-in
  sessions keep working.
- Per-IP limits exist for the checkout reveal; per-ASN limits do not.
