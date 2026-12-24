# Deployment runbook

How to deploy Opentill to Cloudflare Workers and go live with real money in
stages. Day-to-day operation (monitoring, incidents, backups, the kill switch)
is in [operations.md](operations.md); merchants and integrators read
[integrator-guide.md](integrator-guide.md).

Everything here is derived from `apps/worker/wrangler.toml`,
`apps/worker/src/env.ts`, `index.ts`, `cron.ts`, `header-chain-object.ts`, the
migrations, the ADRs and the code audits. Where something cannot be determined
from the repository it says so. Commands use `npx wrangler` (wrangler 4, as in
`apps/worker/package.json`); wrangler's flags change between releases, so run
`npx wrangler <command> --help` before the first use of any command below.
Anything marked **(verify)** is written from memory of wrangler's documentation
and was not run here.

> Status: 1.0 for capped use, on-chain only (README). This runbook gets a deployment
> safely to a small, supervised mainnet launch. It does not make the project
> audited or finished: read "Known gaps before real value" first.

## 0. Known gaps before real value

These are facts about the code at `574de6e`; the plan below works around them,
and each is a candidate for a follow-up change.

| Gap | Consequence | Workaround in this runbook |
|---|---|---|
| **Merchant sign-in and wallet changes need configuration** (ADR 0011). Sign-in needs `SESSION_PEPPER` and `TURNSTILE_SECRET`; email links, owner alerts and wallet *changes* also need an email sender (Cloudflare Email Service). | Without the pepper nobody can sign in (503). Without email, passkey sign-in and the first wallet connect work, but wallet changes answer 501 and nobody can recover a lost passkey except through the operator. | Section 3 ("Secrets", "Email"). `scripts/provision.mjs` creates the first owner and prints a one-time invite link (section 6). |
| **The amount cap is per invoice, not a total.** Default 0.01 BTC per store; owners can raise it up to `MAX_INVOICE_SATS_CEILING` (default 1 BTC). When the variable is set, no new invoice may exceed it, whatever the store's cap. | Many small invoices are bounded only by rate limits. | Set `MAX_INVOICE_SATS_CEILING` to the most you accept ([launch-controls.md](launch-controls.md#2-per-store-invoice-cap-rev-36)). |
| **`WALLET_ENC_KEY` cannot be rotated.** `wallets.key_id` exists but no code reads it. | Losing the key makes every stored wallet and webhook secret unreadable; leaking it exposes xpubs (privacy, not funds) and webhook secrets. | [operations.md, key rotation](operations.md#wallet_enc_key-rotation). Back the key up offline before the first mainnet invoice. |
| **Testnet and signet are unanchored.** ADR 0010: no checkpoint, per-invoice unanchored proof check. | Fine for rehearsal, never for value. | `NETWORK = "testnet"` is for staging only. |
| **Only mainnet has the anchored header chain**, and its single checkpoint is a hard-coded constant. | Trust in the checkpoint is trust in this repository; a stale checkpoint costs sync time. | Section 11 (verify before first deploy, refresh at releases). |
| **Both chain sources must be up and agree** for the chain to advance (ADR 0010). | A mempool.space or Blockstream outage delays settlement everywhere. It never settles anything wrongly. | Monitoring (operations.md), and optionally your own Esplora via `MEMPOOL_URL` / `BLOCKSTREAM_URL`. |
| DO storage (invoice records, allocator state, header chain) **is not in `wrangler d1 export`**. | A D1 restore does not restore Durable Object state. | operations.md, "Backup and restore" explains what is rebuildable. |

## 1. Prerequisites

- A Cloudflare account on the **Workers Paid plan.** Queues and the header-chain
  subrequest budget make the free plan a poor fit: a header sync run costs
  about `4 + HEADER_SYNC_BATCH` subrequests, and the free plan allows 50
  (ADR 0010; `wrangler.toml` says to use 10 or less there). Whether every
  feature in this repo is available on the free plan was not checked.
- A domain on Cloudflare for the public URL (`PUBLIC_BASE_URL`), and a Turnstile
  widget for that hostname (dashboard: Turnstile, add widget).
- Node 22.12+ (`.nvmrc` says 22) and `npm ci`. `npx wrangler login`, or set
  `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for CI.
- Outbound access to `https://mempool.space`, `https://blockstream.info` and
  `https://api.coinbase.com` (rates) from Workers (default; nothing to do), and
  from the machine that runs `scripts/verify-checkpoint.mjs` (section 11).
- A password manager or offline store for `WALLET_ENC_KEY`.
- Read: ADR 0005, 0009 and 0010, and
  [security-audit-code-3.md](security-audit-code-3.md).

Before anything else:

```sh
npm ci
npm run typecheck && npm test
npm run preflight        # expected to FAIL on a fresh checkout: placeholders
```

`npm run preflight` ([scripts/preflight.mjs](../scripts/preflight.mjs)) reads
the config and the source and checks: placeholder ids, contiguous migrations,
every binding in `env.ts` present in `wrangler.toml`, secrets not in `[vars]`,
queue and DLQ names, `max_retries` against `MAX_DELIVERY_ATTEMPTS - 1`, DO
class exports and migration tags, rate-limit namespaces and a cron trigger.
It reads files only: it cannot tell you the resources exist or that ids are
correct.

## 2. Cloudflare resources

Create them once, per environment (production and staging are separate
resources, section 9). Names are the ones in `wrangler.toml`.

| Resource | Binding / name | Created by | Where it is used |
|---|---|---|---|
| D1 database | `DB`, database `opentill`, `migrations_dir = "migrations"` | `wrangler d1 create opentill`, then paste `database_id` | users, stores, API keys, wallets, invoices, webhooks, deliveries |
| KV namespace | `RATES` | `wrangler kv namespace create RATES`, paste `id` | fiat rates `rate:BTC_<CUR>` written by the cron |
| Queue (producer + consumer) | `WEBHOOKS` -> `opentill-webhooks` | `wrangler queues create opentill-webhooks` | one job per committed invoice event |
| Dead-letter queue | `opentill-webhooks-dlq` | `wrangler queues create opentill-webhooks-dlq` **before** deploying the consumer | messages that exhausted `max_retries = 10` |
| Rate limits | the `[[ratelimits]]` blocks, below | in `wrangler.toml` only, nothing to create | see below |
| Durable Objects | `INVOICE` / `InvoiceObject`, `ALLOCATOR` / `AddressAllocatorObject`, `HEADER_CHAIN` / `HeaderChainObject` | by `wrangler deploy` through `[[migrations]]` | see below |
| Cron trigger | `*/5 * * * *` | `[triggers] crons` in `wrangler.toml` | rates, header-chain alarm, invoice reconciler |
| Turnstile widget | site key in `TURNSTILE_SITE_KEY`, secret in `TURNSTILE_SECRET` | dashboard | the public checkout reveal route |

```sh
cd apps/worker
npx wrangler d1 create opentill                  # prints database_id
npx wrangler kv namespace create RATES           # prints id  (older wrangler: "kv:namespace")
npx wrangler queues create opentill-webhooks
npx wrangler queues create opentill-webhooks-dlq
```

Edit `apps/worker/wrangler.toml`: replace `database_id` and the KV `id`,
`PUBLIC_BASE_URL` and `TURNSTILE_SITE_KEY` (all four are flagged by preflight).
Commit the ids if your repository is private and they are not sensitive to you;
they are identifiers, not credentials.

### Rate-limit bindings

All of them are required for production (`wrangler.toml` lists every binding with a comment; preflight checks
that the ids are unique). Counters are per Cloudflare location and approximate (`rate-limit.ts`). `namespace_id`
is a positive integer, as a string, **unique in your Cloudflare account**: workers that share one share counters.
`period` must be 10 or 60.

| Binding | namespace_id | Default | Key | On error |
|---|---|---|---|---|
| `INVOICE_RATE_LIMIT_PER_KEY` | 1001 | 30 / 60 s | `key:<apiKeyId>` | fails **open** (error log) |
| `INVOICE_RATE_LIMIT_PER_STORE` | 1002 | 60 / 60 s | `store:<storeId>` | fails **open** |
| `CHECKOUT_RATE_LIMIT_PER_IP` | 1003 | 20 / 60 s | `ip:<CF-Connecting-IP>` | fails **closed** (REV-30) |
| `WEBHOOK_REDELIVER_RATE_LIMIT_PER_STORE` | 1004 | 10 / 60 s | `redeliver:<storeId>` | fails **closed** |
| `CHECKOUT_REVEAL_RATE_LIMIT_PER_STORE` | 1005 | 10 / 60 s | `reveal:<storeId>` | fails **closed** |
| `HEALTH_RATE_LIMIT_PER_IP` | 1006 | 30 / 60 s | `health:<ip>` (all four monitoring routes) | fails open |
| `WEBHOOK_ADMIN_RATE_LIMIT_PER_STORE` | 1007 | 10 / 60 s | `webhook-admin:<storeId>` | fails **closed** |
| `CHECKOUT_STATUS_RATE_LIMIT_PER_IP` | 1008 | 120 / 60 s | `status-ip:<ip>` | fails open |
| `INVOICE_LIST_RATE_LIMIT_PER_KEY` | 1009 | 60 / 60 s | `list:<apiKeyId>` (`list:user:<id>` for a session) | fails open |
| `AUTH_RATE_LIMIT_PER_IP` | 1010 | 20 / 60 s | `auth:<route>:<ip>` (sign-in, email links, `/auth/session`) | fails **closed** (`/auth/session`: open) |
| `MAGIC_LINK_RATE_LIMIT_PER_EMAIL` | 1011 | 2 / 60 s | `ml:<HMAC of the address>` (plus 5 links per user per hour in D1) | fails **closed** |
| `SESSION_RATE_LIMIT_PER_USER` | 1012 | 120 / 60 s | `user:<userId>` (every signed-in request) | reads open, writes **closed** |
| `WALLET_RATE_LIMIT_PER_STORE` | 1013 | 10 / 60 s | `wallet:<storeId>` (wallet preview, connect, change) | fails **closed** |
| `API_KEY_INFO_RATE_LIMIT_PER_IP` | 1014 | 30 / 60 s | `key-info:<ip>` (`GET /api/v1/api-keys/current`) | fails open |

If you deploy a second Worker (staging) in the same account, give it different
ids (for example 2001 to 2014).

### Durable Objects and migration tags

| Tag | Adds | Binding |
|---|---|---|
| `v1` | `InvoiceObject` (SQLite-backed) | `INVOICE`: one per invoice, `idFromName(invoiceId)` |
| `v2` | `AddressAllocatorObject` | `ALLOCATOR`: one per store, `idFromName(storeId)` |
| `v3` | `HeaderChainObject` | `HEADER_CHAIN`: one per network, `idFromName(NETWORK)` |

Tags apply in order the first time a version containing them is deployed.
Never edit, reorder or reuse an applied tag; add `v4` for any new class or
rename. These migrations only create classes. They cannot be rolled back by
redeploying older code (section 8).

## 3. Secrets and variables

### Secrets (never in `wrangler.toml`)

| Name | Required | How to generate | Notes |
|---|---|---|---|
| `WALLET_ENC_KEY` | yes | `openssl rand -base64 32` | base64 of exactly 32 random bytes (AES-256-GCM). Encrypts wallet configs and webhook secrets, with the row bound in as AAD (`env.ts: walletAad, webhookSecretAad`). A wrong length throws at first use. **Store a copy offline**; there is no rotation (operations.md). |
| `TURNSTILE_SECRET` | yes | the widget's secret key from the dashboard | Without it, Turnstile-gated routes (the checkout reveal, passkey sign-in, email links) answer `503` (fail closed). Cloudflare's test secrets (`1x0000000000000000000000000000000AA`) are refused unless `PUBLIC_BASE_URL` is localhost. |
| `SESSION_PEPPER` | yes for merchant sign-in | `openssl rand -base64 32` | base64 of at least 32 random bytes. Keys the HMAC of session ids, email-link tokens, recovery codes and CSRF tokens (ADR 0011); D1 holds only those HMACs. Without it every sign-in route answers 503. **Rotating it signs everyone out and voids open links, invite links and recovery codes** (users regenerate codes). Give the same value to `scripts/provision.mjs` (environment) for invite links. |

```sh
cd apps/worker
WALLET_ENC_KEY=$(openssl rand -base64 32)
echo "$WALLET_ENC_KEY"                                    # copy it into your vault NOW
printf %s "$WALLET_ENC_KEY" | npx wrangler secret put WALLET_ENC_KEY   # reading stdin: verify
npx wrangler secret put TURNSTILE_SECRET                  # paste when prompted
openssl rand -base64 32 | npx wrangler secret put SESSION_PEPPER      # keep a copy for provision.mjs invites
npx wrangler secret list                                  # names only
unset WALLET_ENC_KEY
```

`wrangler secret put` before the first deploy may offer to create the Worker;
whether that works in your wrangler version is **(verify)**. Either order is
safe: until the secrets exist, the Worker fails closed.

Local development uses `apps/worker/.dev.vars` (git-ignored; check
`.gitignore` before putting anything in it).

### Variables (`[vars]` in `wrangler.toml`)

| Name | Required | Default / example | Meaning |
|---|---|---|---|
| `NETWORK` | yes | `"mainnet"` | `"mainnet"` or `"testnet"`. **Anything else behaves as mainnet** (`networkOf`), and preflight rejects it. Wallets for the other network are refused (`WRONG_NETWORK`). Decides the `HEADER_CHAIN` instance name. Do not change it on a populated deployment. |
| `PUBLIC_BASE_URL` | yes | `https://pay.example.com` | Base of `checkoutLink` and the **hostname Turnstile tokens must have been solved on**. https only (localhost is allowed for dev). |
| `MEMPOOL_URL` | yes | `https://mempool.space` | Primary chain source, and the first rate source unless `RATES_URL` is set. Any Esplora-compatible base URL, no trailing path. |
| `RATES_URL` | no | value of `MEMPOOL_URL` | First rate source: a mempool instance that answers `/api/v1/prices`. **Set it when `MEMPOOL_URL` has no price feed** (plain Esplora, some mempool instances), or fiat invoices are refused after 10 minutes. |
| `BLOCKSTREAM_URL` | yes | `https://blockstream.info` | Second chain source. |
| `TURNSTILE_SITE_KEY` | yes | placeholder | Public site key of the widget. |
| `SOURCE_URL` | no | upstream repository | Where `/source` (the footer link on both pages) redirects: the source code of the version you run (AGPL-3.0 section 13). **Set it if you changed the code.** https only. |
| `WALLET_CHANGE_COOLDOWN_HOURS` | yes | `"72"` | Hours an **approved** wallet change waits before the cron applies it (ADR 0011). Values below 24 are treated as 24. Owners are alerted at request, approval, 24 h before and on apply, and can cancel throughout. |
| `NEW_FACTOR_HOLD_HOURS` | no | `"72"` | Hours a new passkey or recovery-code set is held before it can confirm a wallet change request or its email approval, remove a passkey or replace an existing recovery-code set (the first set is not held; ADR 0011, amendment 2). Minimum 24, maximum 720: a lower or non-numeric value is refused (72 is used), a higher one is capped at 720, and `npm run preflight` errors on both. The same time is the life of the "this was not me" links in the alert mails. |
| `WALLET_CHANGE_REQUESTS_ENABLED` | no | unset (commented) | Kill switch for wallet connect and change from the dashboard. `"false"` turns both off (501). Unset or `"true"`: on while `SESSION_PEPPER` and `TURNSTILE_SECRET` are set; a change also needs email. |
| `STORE_CREATION_ENABLED` | no | unset (commented) | Whether an owner can add another store from the dashboard (ADR 0018), up to 10. `"false"`: only the operator creates stores. **If you host stores for other people, decide this before you deploy.** |
| `EMAIL_FROM` | with `EMAIL` | `"Opentill <no-reply@pay.example.com>"` | Sender for the `EMAIL` binding, on a domain onboarded to Cloudflare Email Service. Preflight errors if the binding exists without it. |
| `RATE_CURRENCIES` | no | `"USD,EUR,GBP,CAD,CHF,AUD,JPY"` (code default `USD,EUR`) | Fiat codes the cron prices. BTC and SATS invoices need no rate. |
| `COINBASE_URL` | no | `https://api.coinbase.com` | Second rate source. |
| `HEADER_SYNC_BATCH` | no | `"20"` (commented out in the file) | Headers per sync run, 1 to 200. Free plan: 10 or less. |
| `HEADER_CHAIN_RESET` | no | unset | **Recovery only.** When this value changes at deploy the header chain drops its headers and re-syncs from the checkpoint. Use a dated reason string such as `2026-12-04-deep-reorg`. Leave unset normally. See operations.md. |

The allocator, rates and every alert in operations.md also depend on
`MEMPOOL_URL` and `BLOCKSTREAM_URL` being two **independent** operators. If you
point both at instances you run yourself, you lose the point of the two-source
rule.

### Shop page

An owner can publish a price list at `/shop/<slug>` (dashboard, Settings, Shop page; migrations 0023 and 0024, [ADR 0016](adr/0016-shop-page.md)). Buying is public and guarded by Turnstile (action `shop-buy`), the per-IP checkout limit and its own shop counter (same limit as invoices, separate key) and a cap of 25 shop invoices waiting for approval, so no new binding is needed. Nothing is published until an owner saves an address.

### Email (sign-in links, security alerts and payment emails)

Payment emails (migration 0022, [plan](email-notifications-plan.md)) use the same sender. Owners get "payment received" and "needs attention" mails (partial, late or reorged payments); "expired unpaid" and a shopper receipt (to the invoice's `buyerEmail`) are opt-in. Owners set all four in the dashboard under Settings, Email notifications. Each mail is sent once per invoice, a store is capped at 200 mails a day for each of three groups: paid mails with receipts, attention mails, expired mails (`email.daily_cap` alert), and a failed send never delays settlement (`email.send_failed`).

Merchant sign-in sends email for: sign-in links (the fallback to passkeys), the link that lets a user who has
no passkey yet enrol the first one, the email approval of a wallet change, and **alerts to every store owner** about
wallet connect, every step of a wallet change, and changes to passkeys, recovery codes, API keys and webhooks. A
wallet change is **held** until an alert email has been accepted for at least one owner, so a broken sender
(`email.send_failed`) stops changes instead of letting them through silently. The worker uses one small interface (`apps/worker/src/auth/email.ts`) with two
senders:

- **Cloudflare Email Service** (production): onboard your sending domain in the dashboard (Email Service, Workers
  Paid plan; Email Sending is in public beta), then uncomment in `wrangler.toml`

  ```toml
  [[send_email]]
  name = "EMAIL"
  ```

  and set `EMAIL_FROM` in `[vars]` to an address on that domain. Do not restrict the binding to fixed
  destination addresses: merchants' addresses are not known in advance. Check SPF/DKIM/DMARC with the
  dashboard's checks and send yourself a link before go-live (sign in with "Email me a link").
- **Development logger**: only when `PUBLIC_BASE_URL` is `localhost`/`127.0.0.1`, the message (link included) is
  written to the log (`event: "email.dev"`). It never activates on a public URL.

Without a sender: passkey sign-in, the first wallet connect and everything else work; "Email me a link" is
hidden, the last passkey cannot be removed, wallet **changes** answer 501 (their alerts are a control), and a
user who loses every passkey needs the operator (`scripts/provision.mjs --reset-access`, operations.md). A failed
send is logged as `ALERT` (`email.send_failed`, `email.not_configured`): alert on it.

To use another provider, implement `EmailSender` (`send({ to, subject, text })`) in `email.ts`; keep the rule that
a sign-in link is never logged on a public deployment.

## 4. Logs and alerts (do this before go-live)

Pick one of: enable Workers Logs (dashboard, or `[observability]` in
`wrangler.toml` **(verify)**), a Logpush job, or at minimum `npx wrangler tail`
in a terminal you watch during launch. Alert on the log lines and endpoints in
[operations.md](operations.md#monitoring-and-alerting). Set up the uptime
checks on `GET /health`, `GET /health/chain`, `GET /health/webhooks`,
`GET /health/sources` and `GET /health/config` now, so the launch stages have something to watch. They do
not need email.

## 5. Migrations

D1 migrations live in `apps/worker/migrations`, are numbered `0001` to `0018`
and are applied by wrangler in order, once each. Preflight checks that the
sequence has no gap or duplicate.

```sh
cd apps/worker
npx wrangler d1 migrations list DB --remote
npx wrangler d1 migrations apply DB --remote
```

Migrations 0020 (automatic reveal setting) and 0021 (store branding) add columns that the
new code selects, so apply them **before** deploying the Worker version that uses them.

Wrangler stops at the first failing file; it should apply each file atomically
**(verify)**. Do not edit a migration that has been applied anywhere.
`npm run check:migrations` applies them all to a local D1 (CI runs it). Before
the first mainnet deploy, apply them to a remote staging D1 as well: the local
check does not prove the remote service accepts them. `0011` was corrected
before any release (it used a `TEMP` table, which D1 refuses).

| # | File | What it changes | Notes for a populated database |
|---|---|---|---|
| 0001 | `init` | `users`, `stores`, `api_keys` (SHA-256 key hash only), `wallets` (encrypted config, `next_index`, `retired_at`), `invoices`, `webhooks`, `webhook_deliveries` | |
| 0002 | `no_address_reuse` | unique indexes on `(wallet_id, derivation_index)` and `address`; triggers refusing an index without a wallet; `wallet_change_requests` | **Fails** if existing rows already share an index or address. Only possible for data from before this migration shipped. |
| 0003 | `single_source_opt_in` | `stores.allow_single_source` (default 0) | Existing stores stay strict. |
| 0004 | `wallet_change_requested_by` | `wallet_change_requests.requested_by` | Pending requests with no requester are set to `rejected`. |
| 0005 | `store_gap_window_and_bounds` | `stores.gap_window` (default 20, 1..1000); bound triggers on `underpay_tolerance`, `invoice_expiration_minutes`, `next_index` (never decreases) | Triggers are not retroactive. |
| 0006 | `invoice_lifecycle` | `state_version`, `address_assigned_at`, `address_released_at`, `watching`, `last_checked_at`, `review_reason`; `webhook_deliveries.event_id` | Defaults make old rows valid. |
| 0007 | `wallet_gap_limit` | **renames** `stores.gap_window` to `wallet_gap_limit` (values kept) | Incompatible with code from before this migration, and the new code needs it: no compatibility window (REV-25). See "Upgrading". |
| 0008 | `address_reuse` | `invoices.address_reusable`; **sets it to 1 for every released row**; **drops and recreates** the two unique indexes as partial indexes (`WHERE address_released_at IS NULL`); adds `invoices_address_lookup`; two `BEFORE` triggers refusing to put a non-reusable address on another invoice | Rebuilds indexes over `invoices`; on a big table expect it to take a while. The allocator re-checks both sources before it ever reissues a carried-over row. |
| 0009 | `webhook_ordering_dlq_and_schema_bounds` | `webhook_deliveries.event_version` and `payload`; indexes for ordering, status and the reconciler; `required_confirmations` 1..99 triggers; `requested_by` required on insert | Rows written before it have no payload, so they cannot be redelivered (409). Out-of-range existing rows are not touched. |
| 0010 | `launch_controls` | per-store cap and `disabled`; `webhook_redeliveries` | Existing stores get the 0.01 BTC cap. |
| 0011 | `no_reuse` | withdraws address reuse; unique indexes and never-reuse triggers; `address_reuse_conflicts` | Query `address_reuse_conflicts` afterwards. |
| 0012 | `merchant_auth` | memberships, sessions, passkeys, audit log | Old pending wallet requests are rejected. |
| 0013 | `login_review_fixes` | alert timestamps on wallet changes and related columns | Additive. |

**0014 (`new_factor_quarantine`, additive, ADR 0011 amendment 2).** Adds `sessions.step_up_factor_at` and the table
`not_me_links`, and moves `not_before` of every open **email-approved** wallet change to `approved_at + 168 h` (and
resets its 24 h reminder). Effects to expect when it is applied to a live database: every signed-in session is asked
to confirm with a passkey or recovery code once more before a wallet change, passkey removal or replacing recovery codes
(the age of the factor is then recorded); an email-approved change that was waiting on the old 72 h clock waits
longer, and the owners get the 24 h reminder again. Nothing is deleted. Rolling back the code is safe (the columns and
table are ignored by older code), but an older worker would apply those email approvals on the old clock again.

**0015 (`webhook_give_up_alert`, additive).** Adds `webhooks.gave_up_since`, `gave_up_last` and a partial index, for
`GET /health/webhooks`. **Apply it before deploying the code:** without the columns, a delivery on its last attempt is
not recorded as `failed` (its message only reaches the dead-letter queue) and the route answers 503. Older code ignores
the columns. Deliveries that failed earlier do not alert.

**0016 (`invoice_order_id_index`, additive).** Adds the index `invoices_store_order_id` on the store id and the
order id in the invoice metadata, for `GET .../invoices?orderId=`. No column changes. Apply it **before** the code
that uses it: the code is still correct without the index, but each lookup then parses the metadata of every invoice
of the store (bounded by the route's rate limit, but a large store reads its whole table per call). Building the
index reads every invoice once, so on a store with very many invoices expect a short wait. `metadata` is always the
JSON of an object (default `{}`), so the expression cannot fail on a row; to see it for yourself first:
`SELECT COUNT(*) FROM invoices WHERE NOT json_valid(metadata)` is 0.

**0017 (`checkout_return_url`, additive).** Adds `stores.redirect_origins` (JSON list, default `[]`),
`invoices.redirect_url` and `invoices.redirect_automatically` (default 0). New columns with defaults, no data
change and no index. The code before it never reads them and the code after it needs them, so apply it
**before** the code that uses it (the order the upgrade steps already give). After the upgrade a shop that sends
`checkout.redirectURL` is refused (`422 redirect-url-not-allowed`) until an owner adds its site in the dashboard
(Settings, Return addresses), so tell merchants before deploying if their shop software sends one.

**0018 (`invoice_approval`, additive, ADR 0013).** Adds `stores.invoice_approval` (`off` by default) and
`stores.approval_hold_hours` (72), `invoices.approval` (NULL for every existing invoice) and the partial index
`invoices_approval`. Nothing changes for a store until an owner turns approval on in Settings; existing invoices are
untouched. The code before it never reads the columns and the code after it needs them, so apply it **before** the
code that uses it. After the upgrade the invoice list accepts `?approval=pending`, a webhook that subscribes to `*`
receives one new event type, `InvoiceApproved`, and `InvoiceInvalid` may carry `declined: true`; a receiver that
rejects unknown event types or fields should be told first.

### Upgrading a populated database

For a database that has real data and is moving from a pre-0007 schema (0007,
0008 and 0009 are the risky ones). A fresh database needs none of this.

1. **Read the audit notes** you are crossing: REV-25 (0007), REV-16 (0008), REV-03 (invoice records).
2. **Quiesce the write path** so no invoice is created or address revealed between schema and code: use the kill switch in operations.md (WAF rule or key revocation). Webhooks, the cron and DO alarms may keep running; they are safe to run across a short window but keep it short.
3. **Back up**, and note the Time Travel bookmark:

   ```sh
   cd apps/worker
   npx wrangler d1 export opentill --remote --output ../../backup-$(date -u +%Y%m%dT%H%M%SZ).sql
   npx wrangler d1 time-travel info opentill          # note the bookmark / timestamp (verify flags)
   ```

   `d1 export` writes schema and data as SQL **(verify: the database may be
   unavailable for writes while it runs; flags `--no-data`, `--no-schema` and
   `--table` exist)**. Keep the file off the Worker's account if you can.
4. **Record the stores' current limits** (these become the 0007 values):

   ```sh
   npx wrangler d1 execute opentill --remote --command \
     "SELECT id, gap_window FROM stores"
   ```

   0007 carries `gap_window` over unchanged, but the meaning changes: it must
   equal the gap limit configured in the merchant's **wallet** (default 20 in
   most wallets). Raise the wallet's limit first, then the store's, together.
5. `npm run preflight` against the production config, then
   `npx wrangler d1 migrations apply DB --remote`.
6. **Immediately** `npx wrangler deploy` the matching code. Between steps 5 and
   6 the old code reads a column that no longer exists (allocator `load` fails;
   reveals return `503 address-unavailable`).
7. **Check for stores over their limit.** A store whose issued run was already
   above its limit under the old semantics gets no new address until a payment
   confirms or the limit is raised:

   ```sh
   curl -s -H "Authorization: token $KEY" "$BASE/api/v1/stores/$STORE/wallet-gap-limit"
   ```

   Look at `overLimit`, `run`, `abandoned`, `headroom` and
   `warning`. If `overLimit` is true, raise the gap limit in the wallet first,
   then `PUT .../wallet-gap-limit` (see the integrator guide, "Gap limit").
8. **Invoice Durable Objects** written before the lifecycle work are normalised
   when read (README, REV-03). No draining is needed.
9. Un-quiesce, then run the verification in section 7 on the live deployment.

## 6. Provisioning the first store

> **Each store needs its own wallet account, never used anywhere else:** not by another store, another
> deployment, a staging instance or BTCPay Server, now or earlier. Two systems with the same account key hand
> out the same addresses, and one payment can settle an invoice on both. Create a new account in the wallet for
> every store. Nothing in the code can detect this: the history check sees addresses that were paid, not ones
> another system has shown and is still waiting on (audit M-05;
> [operations.md](operations.md#one-dedicated-wallet-account-per-store)).

Use `scripts/provision.mjs` (REV-37): it creates the user, the store, the owner membership (ADR 0011), and
optionally an API key, the wallet and a webhook, with the Worker's own code, and prints SQL for
`wrangler d1 execute`. With `SESSION_PEPPER` and `PUBLIC_BASE_URL` in the environment (the Worker's values) it
also prints a **one-time invite link** (24 h, single use, stored as its HMAC) for the owner:

```sh
WALLET_ENC_KEY=... SESSION_PEPPER=... PUBLIC_BASE_URL=https://pay.yourdomain \
  node scripts/provision.mjs --email owner@shop.example --store-name "Corner Shop" > provision.sql
npx wrangler d1 execute opentill --remote --file provision.sql      # from apps/worker
```

Send the invite link over a channel you trust. Opening it signs the owner in; the dashboard then asks for a
passkey, and the owner connects the wallet (Wallet screen: paste, compare the first address, confirm) and creates
the plugin's API key (Settings, API keys). `--store-id <id> --email <new user> --role viewer` adds a read-only
member. The hand-written SQL below remains a reference for what the script writes.

Run these with `wrangler d1 execute opentill --remote --command` or `--file`.
Keep the exact column list: it is what the schema requires today. Every new user also needs a row in
`memberships (user_id, store_id, role, created_at)` with role `owner` or `viewer`.

```sql
INSERT INTO users (id, email, created_at) VALUES ('<user-uuid>', 'merchant@example.com', <unix ms>);

INSERT INTO stores (id, owner_user_id, name, default_currency, invoice_expiration_minutes,
                    required_confirmations, wallet_gap_limit, allow_single_source, created_at)
VALUES ('<store-uuid>', '<user-uuid>', 'Shop', 'USD', 15, 3, 20, 0, <unix ms>);
-- required_confirmations 1..99 (default 2); underpay_tolerance 0..0.05; expiration 1..1440 minutes.
-- allow_single_source stays 0 (strict) for launch.
```

**API key.** Generate a high-entropy token, store only its SHA-256 hex digest
(the token itself is shown to the merchant once):

```sh
KEY=$(openssl rand -hex 32)
HASH=$(printf %s "$KEY" | sha256sum | cut -d' ' -f1)
```

```sql
INSERT INTO api_keys (id, key_hash, store_id, user_id, label, permissions, created_at)
VALUES ('<key-uuid>', '<HASH>', '<store-uuid>', '<user-uuid>', 'shop plugin',
        '["btcpay.store.cancreateinvoice","btcpay.store.canviewinvoices"]', <unix ms>);
```

Permissions are a JSON array of BTCPay names (integrator guide, section 1).
Give a key the least it needs. The `Authorization: token <KEY>` header hashes
the whole token with SHA-256 (`app.ts`, `crypto.ts: sha256Hex`).

**Wallet.** `wallets.encrypted_config` is `v1:<base64 iv>:<base64 ciphertext>`,
AES-256-GCM with `WALLET_ENC_KEY`, and the AAD string
`<storeId>|wallets.encrypted_config|<walletId>`. The plaintext is the JSON from
`serializeWallet(parseWallet(<xpub|descriptor>))`:

```json
{"v":1,"scriptType":"p2wpkh","network":"mainnet","receiveXpub":"xpub..."}
```

(`origin` is optional; `scriptType` is `p2wpkh`, `p2sh-p2wpkh` or `p2tr`.)
`receiveXpub` is the receive-branch key derived from what the merchant pasted,
and `parseWallet` also validates depth, network and refuses private key
material. **Do not hand-build this JSON**: use the core functions (as the test
harness does) so the validation runs. Then:

```sql
INSERT INTO wallets (id, store_id, kind, encrypted_config, created_at)
VALUES ('<wallet-uuid>', '<store-uuid>', 'onchain', '<v1:...>', <unix ms>);
```

Have the merchant compare the first addresses with their wallet's before any
real payment (a wrong script type derives addresses their wallet does not
watch; REV-23). One active wallet per store and kind is enforced by a unique
index.

**Webhook.** `webhooks.encrypted_secret` uses the same format with AAD
`<storeId>|webhooks.encrypted_secret|<webhookId>`; the secret is a random string
you give the merchant (`openssl rand -hex 32`). URLs must be https with a public
hostname (no IP literals, no credentials). `events` defaults to `["*"]`.

```sql
INSERT INTO webhooks (id, store_id, url, encrypted_secret, enabled, events, created_at)
VALUES ('<webhook-uuid>', '<store-uuid>', 'https://shop.example/hook', '<v1:...>', 1, '["*"]', <unix ms>);
```

## 7. Deploy order and verification

Order, for a first deployment:

1. Resources (section 2), ids into `wrangler.toml`.
2. `npm ci && npm run typecheck && npm test`.
3. `scripts/verify-checkpoint.mjs` from an unrestricted machine (section 11). **Do not skip on the first deploy.**
4. Secrets (section 3).
5. `npm run preflight` must pass with **no errors**. Read the warnings.
6. Build and dry run: `npm run build` (builds the checkout and dashboard assets, then `wrangler deploy --dry-run`); it should list all bindings. **Run it before every deploy**: the Worker ships whatever is in `apps/checkout/dist`.
7. `npx wrangler d1 migrations apply DB --remote`.
8. `npm run deploy -w @opentill/worker` (or `npx wrangler deploy` in `apps/worker`). This applies DO tags `v1` to `v3`, attaches the queue consumer and DLQ, and installs the cron.
9. Point `PUBLIC_BASE_URL`'s hostname at the Worker (custom domain or route in the dashboard; `wrangler.toml` has no `routes`, so this is a dashboard step **(or add a routes block; not tested here)**).
10. Provision the first store (section 6).
11. Verify (below). Only then put it in front of anyone.

For an upgrade: back up (section 5, step 3), migrations, then deploy code, in
that order and close together when a migration renames or drops something (0007
and 0008 do); for additive migrations either order works but migrations first
is safer.

Before applying **0016** to a database that already has invoices, run
`npx wrangler d1 execute DB --remote --command "SELECT COUNT(*) FROM invoices WHERE NOT json_valid(metadata)"`
(from `apps/worker`). It must print 0: `CREATE INDEX` fails on a row that
holds invalid JSON, and a bad row would make later inserts fail too. The
Worker writes `metadata` only when it creates an invoice, as the JSON of an
object, so a non-zero count means a row was written by hand; fix or remove
that row first.

### Verification after deploy

1. **Liveness.** `curl -s $BASE/health` returns `{"ok":true}`.
   `curl -s -i $BASE/health/config` and `$BASE/health/webhooks` return 200,
   and `$BASE/health/sources` does after the first cron tick (about 5 minutes).
2. **Header chain.** `curl -s -i $BASE/health/chain`. On mainnet, a few minutes
   after the first deploy expect HTTP 200, `ok: true`, `anchored: true`,
   `checkpointHeight: 978400` (or the current checkpoint), a `tipHeight` that
   rises towards the real tip (about 144 headers per day since the checkpoint,
   20 per run, one run every 5 s while behind, so a few hours of backlog
   clears in minutes), and `lastSync.status` of `advanced` then `unchanged`.
   `503` means an alert is open (hold older than 15 min, a deep reorg, or no
   agreed sync of the two sources for 30 min).
   On `NETWORK = "testnet"` it reports `anchored: false`; that is expected, not
   healthy-by-proof. HTTP 200 there means only that the sources agreed lately
   (or that the first 30 minutes are not over).
3. **Cron ran.** After 5 to 10 minutes: no `rate refresh failed` or `rate for XXX not refreshed` lines; `npx wrangler kv key list --binding RATES --remote` shows `rate:BTC_USD` **(verify command)**. If rates fail, fiat invoices answer `422 rate-unavailable`; BTC and SATS invoices still work.
4. **Auth and rate limits.** `curl -s -H "Authorization: token $KEY" $BASE/api/v1/stores/$STORE/wallet-gap-limit` returns the run summary; a wrong key returns 403.
   **Merchant sign-in:** `curl -s $BASE/auth/session` returns `{"authenticated":false,"signIn":true,...}` (`signIn:false` means `SESSION_PEPPER` or `TURNSTILE_SECRET` is missing). Open the invite link, register a passkey, sign out, sign in with the passkey, and with "Email me a link" (the email must arrive). Then Settings, Security: generate recovery codes and store them.
5. **Invoice walkthrough** (see the stages in section 10 for which network and amount):
   1. `POST /api/v1/stores/$STORE/invoices` with `{"amount":"0.00005","currency":"BTC"}` returns an invoice with `derivationIndex: null` (no address yet, ADR 0008).
   2. Reveal: `POST /checkout/<invoiceId>/onchain` with a valid Turnstile token (header `cf-turnstile-response`). Expect `address`, `bip21`. **Compare the address with the wallet's address at that index.**
   3. Pay from a separate wallet. Poll `GET .../invoices/<id>`: `New`, then `Processing` while the payment is seen and confirming (both sources must agree), then `Settled` once `required_confirmations` is reached and the local proof verifies.
   4. Webhook receiver got `InvoiceReceivedPayment`, `InvoiceProcessing`, `InvoiceSettled` with increasing `Opentill-Sequence`, and both signatures verified.
   5. `GET .../webhooks/<id>/deliveries` shows `delivered` counts; no `failed`.
   6. Let one invoice expire unpaid; confirm `Expired` and no leftover alert.
6. **Failure drills** on staging before mainnet: a receiver that returns 500 (retries, then DLQ, `/health/webhooks` turns 503 and the monitor notifies, then `redeliver` turns it green), the kill switch, and a restore from `d1 export`.

## 8. Rollback notes

| Thing | Reversible? | How, and the catch |
|---|---|---|
| Worker code | yes | `npx wrangler rollback` or redeploy the previous commit **(verify)**. The previous code must still match the D1 schema and DO storage. After 0007, code from before it cannot run (`gap_window` no longer exists). |
| `[vars]` and secrets | yes | Redeploy or `wrangler secret put`. Changing `NETWORK` on a populated deployment is not a supported rollback. Changing `WALLET_ENC_KEY` makes stored ciphertext unreadable. |
| D1 migrations | **no** (forward-only) | There are no down migrations. To go back: restore from `d1 export` or D1 Time Travel to a timestamp before the migration (this also discards every write since, including invoices and delivery rows; reconcile with DO state). Prefer fixing forward with a new migration `0010`. |
| 0007 rename | only manually | `ALTER TABLE stores RENAME COLUMN wallet_gap_limit TO gap_window;` then old code works. Newer code will not. |
| 0008 | partly | The `address_reusable = 1` backfill and the changed indexes can be reversed by SQL only if no address has been reissued since; once reissued, the same address sits on two rows (one released) and re-creating the old global-unique index would fail. Treat as one-way after traffic. |
| DO migrations `v1` to `v3` | **no** | Classes can only be added or renamed with new tags; deleting a class deletes its data. Rolling back code that lacks `HeaderChainObject` while `v3` is applied breaks the binding. |
| DO storage (invoice records, allocator, header chain) | no export | Header chain is a cache and self-heals (ADR 0010). Allocator state is re-seeded from D1 when the wallet id changes or the state is missing; invoice records are the source of truth for in-flight invoices and cannot be rebuilt from D1 (D1 holds a projection). |
| Queue consumer / DLQ | yes | Detach by redeploying without the consumer; messages wait in the queue (retention is Cloudflare's, check your plan). Do not delete queues that hold messages. |
| `HEADER_CHAIN_RESET` | yes | Removing the variable does nothing; the reset already happened. Setting a new value resets again. |
| Checkpoint refresh | yes | Redeploy the previous checkpoint; the object re-anchors (`reset` or `rebased`, logged). |

## 9. Staging environment

`wrangler.toml` defines no `[env.*]` blocks. Wrangler environments do not
inherit bindings (every binding must be redefined per environment), so the least
surprising approach is a separate config file that is a copy of
`apps/worker/wrangler.toml`, not committed with real ids:

```sh
cp apps/worker/wrangler.toml apps/worker/wrangler.staging.toml
```

Edit the copy:

- `name = "opentill-staging"`.
- Its own D1 (`opentill-staging`), KV, and queues
  (`opentill-staging-webhooks` and `opentill-staging-webhooks-dlq`; update
  `[[queues.producers]]` and the consumer, including `dead_letter_queue`).
- **Different** `namespace_id`s for every `[[ratelimits]]` block (for example 2001 upward).
- Its own Turnstile widget on the staging hostname, and its own `PUBLIC_BASE_URL`, `TURNSTILE_SITE_KEY`.
- A **different** `WALLET_ENC_KEY` and Turnstile secret (secrets are per Worker).
- DO classes and `[[migrations]]` tags stay the same; they are per Worker, so staging gets its own `HeaderChainObject`.
- `NETWORK = "testnet"` for the signet/testnet stage (below).

Check and deploy it:

```sh
npm run preflight -- --config apps/worker/wrangler.staging.toml --queue opentill-staging-webhooks
cd apps/worker
npx wrangler d1 migrations apply DB --remote -c wrangler.staging.toml
npx wrangler deploy -c wrangler.staging.toml
npx wrangler secret put WALLET_ENC_KEY -c wrangler.staging.toml
```

(`-c`/`--config` is wrangler's config flag; **verify** it on your version.)
Preflight cannot know the staging file is the one you deploy, so always pass the
same path to both.

**Testnet and signet specifics.**
`NETWORK` has only `mainnet` and `testnet`; signet shares the `tb1` address and
`tpub` formats with testnet, so a signet rehearsal is `NETWORK = "testnet"` with
signet Esplora URLs, for example `MEMPOOL_URL = "https://mempool.space/signet"`
and `BLOCKSTREAM_URL = "https://blockstream.info/signet"` (the code appends
`/api/...` to the base). The two sources must be different operators, and both
must serve address history on signet, not only the tip height: check
`/signet/api/address/<a tb1 address>/txs` on each before choosing it. Price
rehearsal invoices in `BTC` or `SATS`: fiat rates read `/api/v1/prices` under the
`MEMPOOL_URL` base, and test-network prices mean nothing. The non-mainnet proof
check accepts headers down to signet's proof-of-work limit, so it says very
little about the real chain. On a non-mainnet network there is no anchored chain:
`/health/chain` shows `anchored: false`, the header-chain alarm returns
`unavailable` every minute (harmless, REV-29), and proofs use the old unanchored
check (ADR 0010, point 7). So staging proves the plumbing, not the chain defences.

One signet payment was settled end to end with a local `wrangler dev` (December
2026): invite link, passkey, recovery codes, wallet connection, checkout reveal,
confirmation and `PaidOver`. Webhooks, expiry and underpayment were not part of
that run. Test faucets ask for a human check, so the payment step cannot be
automated.

## 10. Staged go-live plan

Move to the next stage only when every exit criterion of the current one is met
for the stated time. The amounts and times are suggestions, not properties of
the code.

**Stage 0: local.** `npm run typecheck`, `npm test`, `npm run preflight` (errors only for placeholders), `npm run dev` with the Turnstile test secret in `.dev.vars` and a localhost `PUBLIC_BASE_URL`.

**Stage 1: staging on signet/testnet** (section 9). Full walkthrough (section 7) including:
the webhook receiver returning 500 and then recovering (delivery goes `failed`, the message reaches the DLQ after 11 attempts, `redeliver` works); an expired and a late-paid invoice (merchant review through `POST .../status`); 25 abandoned reveals to see the gap-limit refusal and the generic public 429 (`onchain-unavailable`) against the merchant's detailed `gap-limit-reached`; a kill-switch drill; a backup export and a Time Travel restore into a scratch database.
Exit: every item above done once, no unexplained error logs for 48 h.

**Stage 2: mainnet, internal only, dust.** Production worker, mainnet, **one store you own**, your own wallet, `required_confirmations` 3 (or more), `allow_single_source = 0`, invoice amounts of a few thousand sats (above 546 sats dust, the minimum). Before any payment:
`node scripts/verify-checkpoint.mjs` passed on the commit that is deployed; `/health/chain` is `200` and `anchored: true` with the tip within a couple of blocks of mempool.space; alerts wired and tested by a synthetic hold or by silencing a source in staging; `WALLET_ENC_KEY` backed up and a restore drill done.
Run at least: one paid-and-settled invoice, one underpaid, one expired unpaid, one late payment, and compare every address with the wallet. Exit: a week with no `ALERT`, no `webhook.failed`, DLQ empty, every invoice in the right terminal state.

**Stage 3: one real merchant, hard cap.** A trusted merchant, with:
- the store cap and `MAX_INVOICE_SATS_CEILING` set to an agreed amount per invoice, and the integration refusing orders above it; start low (for example 100 USD equivalent) and keep it under the cost-of-forgery figures in ADR 0010 by a wide margin;
- a **least-privilege API key**: `cancreateinvoice` and `canviewinvoices` only; the merchant needs `canmanageinvoicestatus` only to settle or invalidate reviewed invoices, and `canmodifystoresettings` only for gap limit and redelivery;
- `required_confirmations` of 3 or higher for anything above dust, single-source off, the merchant's wallet gap limit raised (100 or more, ADR 0005) **and** `wallet_gap_limit` set to match;
- the operator on call, the kill switch tested, the merchant told what the generic 429 means and how to read `/wallet-gap-limit`.
Exit: two weeks, no unexplained alert, at least some tens of settled invoices, a reviewed reorg-style review drill on staging, and the merchant confirms every payment appears in their wallet.

**Stage 4: raise limits gradually.** Raise one dimension at a time and wait a week between steps: order cap (for example 2x), then rate limits for busy stores (`INVOICE_RATE_LIMIT_PER_KEY` and `_PER_STORE`; the per-store limit stays above the per-key one), then a second and third merchant, then public onboarding. Keep single-source mode off for stores with large amounts (ADR 0010: settlement then needs both sources anyway for the chain to advance). Re-run the checkpoint refresh and verification at each release (section 11). Stop and go back a stage after any `ALERT` that is not understood.

## 11. Checkpoint verification and refresh (ADR 0010)

The mainnet checkpoint is a hard-coded block in
`packages/core/src/chain/checkpoints.ts`: height 978400, its 80-byte header,
and the first block of its difficulty epoch (977760) whose timestamp anchors the
retarget at 979776. Every value was fetched from both mempool.space and
Blockstream and committed only because both agreed. The development shell could
not reach those hosts, so the network half of the verification has to be run by
you.

### Before the first deploy (and before every deploy that changes the checkpoint)

From a machine with unrestricted internet access (not a sandbox or a locked-down
CI runner; the audits' sandboxes got 403s):

```sh
npm ci
node scripts/verify-checkpoint.mjs        # exit 0 only if both sources match
```

It checks, for the checkpoint block and the epoch-start block: the header
hashes to the committed hash and meets its own nBits target (local), and each
of `https://mempool.space` and `https://blockstream.info` returns the same hash
at that height, the same 80-byte header, and metadata (height, bits, time)
matching the header. Every line must say `ok`; any `FAIL`, or a source it could
not reach, is a **no-go**. It fails closed when it cannot reach a source.
Also run it from a second network if you can (the sources are trusted, but a
single path to them is not).

Audit 3 notes that whether 977760 is really the first block of its epoch is not
provable locally; the script cross-checks it against both sources, and 977760
is divisible by 2016 (977760 / 2016 = 485).

### Refreshing the checkpoint

Cadence: **at every release**, and independently when the checkpoint is more
than about 2 to 3 months old or older than your longest invoice life plus the
late-payment watch (ADR 0010: "no older than the shortest invoice life" for
payments below it). An older checkpoint is still safe; it only means more
headers to download at first start (about 144 per day) and a larger stored chain
(about 8 MB a year; the object trims itself on refresh).

1. Choose a block **several hundred blocks deep** (for example current tip minus 500 to 1000) that is on the chain the object has stored (any recent block of the real chain is). If you cross a retarget (height divisible by 2016), the epoch-start block changes too: the epoch start is `height - (height % 2016)`.
2. Fetch, from **both** sources, the hash at the height (`/api/block-height/<h>`), the header (`/api/block/<hash>/header`) and the metadata (`/api/block/<hash>`), for the checkpoint and the epoch start. Use the two sources' answers only if identical.
3. Update `packages/core/src/chain/checkpoints.ts`: `height`, `headerHex`, `epochStartHeight`, `epochStartHeaderHex`, `MAINNET_CHECKPOINT_HASH`, `MAINNET_EPOCH_START_HASH` and the doc comment. The verify script reads the constants with regular expressions that depend on the current layout (`\n  height: N,`, `headerHex:`, `epochStartHeight:`, `epochStartHeaderHex:`), so keep the formatting.
4. Update the assertions of the committed headers in `packages/core/test/header-chain.test.ts` (it pins height 978400) and the figures quoted in ADR 0010 if you want the text to stay true.
5. `node scripts/verify-checkpoint.mjs` (unrestricted machine), `npm test`, then review the diff **by a second person**: the checkpoint is trusted data.
6. Deploy as a normal release. **No manual step is needed**: the header-chain object compares the stored chain with the new checkpoint and reports `rebased` (new checkpoint is on the stored chain, older headers dropped), `truncated`, or `reset` (logged with `console.error('stored header chain was repaired', ...)`, visible in `GET /health/chain` under `lastLoad`). A `reset` right after a refresh to a block you know is on the main chain is worth investigating before the next release.

Recovery from a reorg deeper than 20 blocks, or a fork below the checkpoint, is in
[operations.md](operations.md#deep-reorg-and-header_chain_reset).

### Payment requests

An owner can make pay links at `/pay/<id>` (dashboard, Settings, Payment requests; migration 0025, [ADR 0017](adr/0017-payment-requests.md)). Paying is public and guarded like the shop page: Turnstile (action `pay-request`), the per-IP checkout limit, its own invoice counter and a cap of 25 public invoices waiting for approval. No new binding is needed.
