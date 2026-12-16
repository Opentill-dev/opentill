# Architecture

How Opentill is built and why. This is the detailed design text that used to
live in the README; decisions are recorded in the [ADRs](adr/) and listed in
[docs/README.md](README.md).

## Design principles

- **No spending keys, ever.** On-chain uses an output descriptor or
  xpub/ypub/zpub (a bare xpub asks the merchant to pick the address type
  after showing the first address of each; ADR 0003). Private key material is
  rejected; only the receive-branch xpub is stored. (Lightning via Nostr Wallet Connect is planned later.)
- **Never reuse an address, lazy addresses.** Creating an invoice allocates
  nothing. The on-chain address is assigned once per invoice, when the payer
  reveals it in checkout (Turnstile-gated, with per-store and per-shopper
  reveal budgets) or the integration activates the payment method (ADR 0008).
  Each address comes from a per-store allocator, is checked for prior on-chain
  history, is issued to one invoice only, ever, and is never more than the
  merchant wallet's gap limit past the last confirmed payment (store setting
  `wallet_gap_limit`, default 20, up to 1000; it must equal the gap limit
  configured in the wallet, so every payment shows up there). A released or
  abandoned address is never reissued, so a late payment can never be credited
  to another customer, and it keeps counting toward that limit. The price is
  that a burst of unpaid reveals can use up the limit: reveal budgets, headroom
  alerts (50/80/100%) and the merchant view bound and expose it, and the fix
  is to raise the gap limit in the wallet and then in the store settings (ADR
  0005, "Residual risk"). At the limit, shoppers see a generic "temporarily
  unavailable"; the merchant sees the run, headroom, a level, a
  `suggestedLimit` and what to do in
  `GET /api/v1/stores/:storeId/wallet-gap-limit`. Wallets that allow it (BIP44
  gap limit) should be set to 100 or more, with the store setting to match.
- **Merchant sign-in with passkeys** (ADR 0011). Email links as the fallback,
  no passwords, server-side sessions in a `__Host-` cookie (30 min idle, 12 h
  max), CSRF tokens, a passkey step-up for every sensitive change, recovery
  codes, owner and viewer roles per store, and an append-only audit log the
  owners can read.
- **Wallet changes are not an API operation.** No API key or MCP route can
  change the wallet. In the dashboard, an owner files the new wallet after a
  passkey step-up; it must be approved by a signature from the **current**
  wallet (BIP-322 or classic signmessage) or, if that wallet cannot sign, by an
  email confirmation, and then waits 72 h (at least 24) while every owner is
  emailed, webhooks get `StoreWalletChange*` events and any owner can cancel.
  New invoices keep the old wallet until then (ADDR-01).
- **Serverless.** One Cloudflare Worker: API, hosted checkout, one Durable
  Object per invoice, one allocator Durable Object per store, D1, KV, Queues
  and Cron. No node to run.
- **Two chain sources.** mempool.space is primary, Blockstream Esplora is the
  second check. A payment is final only when both report the tx in the same
  block hash at the required depth, tracked per output in a payment ledger
  (split payments are summed). On disagreement the invoice holds its state.
  If one source is down the invoice also holds by default; a store can opt in
  (`allow_single_source = 1`) to use the remaining source with one extra
  confirmation. Before an invoice settles, each payment is verified locally:
  raw transaction, merkle proof, and header proof of work up to the required
  depth (ADR 0002). Settled invoices are watched to 6 confirmations for
  reorgs; late payments wait for the merchant's decision instead of settling.
- **Nothing is lost between stores.** Each invoice Durable Object commits its
  state with an outbox (D1 update, webhook, allocator) that is retried until
  delivered; alarms always re-arm, and a cron reconciler restarts any that
  stopped. Webhooks are BTCPay-compatible (`BTCPay-Sig`) plus a timestamped
  `Opentill-Sig` (ADR 0009).
- **Plugin compatible.** A Greenfield-compatible API subset so existing
  e-commerce plugins can talk to it: create and get invoices, payment methods,
  mark status, webhooks. API key permissions use BTCPay's names
  (`btcpay.store.cancreateinvoice`, `canviewinvoices`,
  `canmanageinvoicestatus`, ...). Endpoints that need a hot wallet return
  `501` with a reason.
- **Crypto-agile.** Address types are an explicit enum behind one
  `deriveAddress(config, index)` entry point (default P2WPKH).

## Layout

```
packages/core     pure TypeScript: descriptors and address derivation,
                  invoice state machine, address allocator, Esplora client,
                  payment ledger, two-source agreement (tested with vitest)
apps/worker       Cloudflare Worker (Hono): API, Durable Object per invoice,
                  D1 migrations, cron and queue handlers
apps/checkout     hosted shopper checkout (/i/:id) and merchant dashboard
                  (/dashboard): TypeScript + esbuild, served as worker assets
docs              white paper and whiteboard links, ADRs, security audit
```

## Development and operations notes

(Moved from the README; the short version of the development commands is in the [README](../README.md#quick-start).)

Requires Node 22.12+ (`.nvmrc`).

```sh
npm install
npm test                         # all workspaces
npm test -w @opentill/core    # core only
npm run typecheck
npm run build
npm run dev                      # wrangler dev for apps/worker
```

**Deploying:** follow [docs/deployment.md](deployment.md) (resources, secrets,
migrations, staged go-live), run `npm run preflight` to catch leftover
placeholders and missing bindings, and keep [docs/operations.md](operations.md)
(monitoring, incidents, kill switch) and the
[integrator guide](integrator-guide.md) at hand. In short: before deploying
the worker, create the D1 database, KV namespace and queues (including
`opentill-webhooks-dlq`) and replace the placeholder ids in `apps/worker/wrangler.toml`, then apply
`apps/worker/migrations` with `wrangler d1 migrations apply`. Set `NETWORK`
(`mainnet` or `testnet`; wallets for the other network are refused) and
`RATE_CURRENCIES` in `[vars]`.

Upgrading a deployment that already has invoices:

- Migration 0007 renames `stores.gap_window` to `wallet_gap_limit` and keeps
  the values. It now means the gap limit configured in the merchant's wallet:
  set it to match the wallet (raise both together), default 20.
- Migration 0008 (reuse of released addresses) is withdrawn by migration 0011
  (ADR 0005, REV-30/31/41): addresses are never reused. 0011 drops the reuse
  column and triggers and restores full uniqueness of address and index over
  all invoice rows. Rows released under any rule keep counting toward the gap
  run. If 0008's reuse had put one address on two invoices, 0011 still
  applies: it lists the earlier holders in `address_reuse_conflicts` and flags
  them; run `SELECT * FROM address_reuse_conflicts` after migrating and
  reconcile any payment to those addresses by hand. Deploy 0011 with the code.
  A store whose run is above its limit is not silently broken: nothing new is
  issued until a payment confirms past the run or the limit is raised, and
  `GET .../wallet-gap-limit` reports `overLimit`, `suggestedLimit` and a
  warning. List all stores near or over their limit with
  `wrangler d1 execute opentill --remote --file=apps/worker/reports/stores-near-gap-limit.sql`
  (REV-25). Raise the gap limit in the wallet first, then `wallet_gap_limit`.
- New in this release: `CHECKOUT_REVEAL_RATE_LIMIT_PER_STORE` (rate-limit
  namespace 1005) must be bound, and the checkout reveal limits now fail
  closed: a missing binding returns 503 on `POST /checkout/:invoiceId/onchain`.
  Optional vars `REVEAL_BUDGET_PER_STORE_HOUR` and
  `REVEAL_BUDGET_PER_SHOPPER_HOUR` tune the hourly budgets (defaults: half the
  gap limit, at least 10, per store; 5 per client IP).
- `GET .../payment-methods` no longer assigns an address (REV-07); reading it
  shows `activated: false` until checkout or `POST .../activate` (needs
  `btcpay.store.canmodifyinvoices`) assigns one.
- Invoice Durable Object records written before the lifecycle work (no
  `version`, `network`, `watching`) are normalized automatically when read
  (`version` 1, the deployment's network, `watching` true), so in-flight
  invoices keep progressing; no manual step and no need to drain invoices
  first (audit REV-03).

Worker tests run the real Hono app and Durable Object classes in node, against
D1 on `node:sqlite` with the real migrations (`apps/worker/test/harness.ts`).

Abuse protection (ADR 0007):

- **Rate limits.** Invoice creation is limited per API key (30/min) and per
  store (60/min), and checkout address reveals per client IP (20/min), by the
  `[[ratelimits]]` bindings in `wrangler.toml`. Each
  `namespace_id` must be unique in your Cloudflare account; tune `limit` there.
  Over the limit the API returns `429 rate-limited` with `Retry-After`.
- **Turnstile.** Create a Turnstile widget, set its site key as
  `TURNSTILE_SITE_KEY` in `wrangler.toml` and its secret with
  `wrangler secret put TURNSTILE_SECRET`. Without the secret, Turnstile-gated
  routes return 503. For `npm run dev`, put Cloudflare's always-pass test
  secret in `apps/worker/.dev.vars` and a localhost `PUBLIC_BASE_URL`:
  `TURNSTILE_SECRET=1x0000000000000000000000000000000AA` (test secrets are
  refused on any other host).
- Any browser-facing route that changes state without an API key or a session
  (the checkout address reveal `POST /checkout/:invoiceId/onchain`, the
  passkey sign-in and email-link requests; payment links later) must use the
  `requireTurnstile(action)` middleware from `apps/worker/src/turnstile.ts`.
- Merchant sign-in needs the `SESSION_PEPPER` secret (and, for email links and
  wallet changes, the Cloudflare Email Service binding): docs/deployment.md.
  `node scripts/verify-webauthn-workerd.mjs` checks that the WebAuthn library
  runs on workerd.

Hosted UI (apps/checkout, see its README): `npm run build` builds it before the
worker; the worker serves `/i/:invoiceId` (shopper checkout) and `/dashboard`
(merchant dashboard: sign-in, invoices, wallet connect and change, webhooks,
activity, settings, security, API keys) and the static files, under a strict CSP with
self-hosted fonts and Turnstile as the only third party. The shopper page polls
the public `GET /checkout/:invoiceId/status` (allow-listed fields, rate limited
by `CHECKOUT_STATUS_RATE_LIMIT_PER_IP`, ids are random UUIDs); the dashboard
lists invoices with `GET /api/v1/stores/:storeId/invoices` (`canviewinvoices`,
rate limited by `INVOICE_LIST_RATE_LIMIT_PER_KEY`). Screenshots: `docs/ui/`.

Third-party fonts (SIL OFL 1.1) are listed in [NOTICE](../NOTICE).

The npm scope is `@opentill/`.
