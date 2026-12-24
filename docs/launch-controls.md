# Launch controls

What an operator needs to run Opentill with real money: the kill switch, invoice
caps and tiered confirmations, provisioning, webhook rules, alerts and metrics,
the cost limits on payment proofs, and the chain-data scale limits. It answers
the open items REV-34 to REV-40 and REV-42 of
[security-audit-code-4.md](security-audit-code-4.md) (on main once that audit is
merged).

`docs/operations.md` and `docs/deployment.md` are written on another branch and
are not on `main` yet. This file is self-contained; when they land, the
[follow-ups](#9-follow-ups-for-operationsmd-and-deploymentmd) at the end say what
in them is superseded.

Conventions: `$BASE` is `PUBLIC_BASE_URL`, `$KEY` an API key, `$STORE` a store
id. Run wrangler from `apps/worker`. **(verify)** marks Cloudflare behaviour
written from memory and not exercised here.

Migration `0010_launch_controls.sql` must be applied
(`npx wrangler d1 migrations apply DB --remote`) before this Worker version is
deployed: invoice creation reads the new store columns.

## 1. Kill switch (REV-36)

Two switches, both fail closed, both answer the same generic message so a
shopper learns nothing about which one is on:

```
HTTP 503   Retry-After: 120
{"code":"service-unavailable","message":"The service is temporarily unavailable. Try again later."}
```

| Switch | Scope | Flip it |
|---|---|---|
| `MAINTENANCE` variable | the whole deployment | below |
| `stores.disabled = 1` | one store | SQL only (no API route can set it, so a leaked key cannot undo it) |

**What stops** (503): `POST /api/v1/stores/:id/invoices`, the shopper reveal
`POST /checkout/:invoiceId/onchain` (before the rate limit and Turnstile, so a
paused service spends no siteverify call) and the merchant
`POST .../payment-methods/BTC-CHAIN/activate`. No derivation index is spent
while a switch is on. `MAINTENANCE` also holds approved wallet changes: none
applies while it is on.

**What keeps working:** every GET (invoice status, payment methods, limits,
webhooks, wallet-gap-limit), `/health`, the cron, every invoice alarm (payments
to addresses already handed out are still seen, proven and settled), the
outbox, the webhook consumer and merchant redelivery. That is the safe state:
no new work, old work finishes.

### Flip the global switch

`MAINTENANCE` is off when unset, empty, or `0`, `false`, `off` or `no` (any case).
Any other value, including a typo such as `enabled`, is on: the switch fails
closed, so a mistyped value pauses the service rather than silently leaving it
open. `npm run preflight` errors on a value in `wrangler.toml` that is not one
of the recognised on or off values; it cannot see a value edited in the dashboard.

```sh
# Option 1: edit apps/worker/wrangler.toml ([vars]) and deploy. Reliable, slowest, in git.
#   MAINTENANCE = "1"
npx wrangler deploy

# Option 2: dashboard (Workers, opentill, Settings, Variables), edit MAINTENANCE and deploy the change.
#   A later `wrangler deploy` overwrites a dashboard-only value with wrangler.toml, so put it in the
#   file too, or deploy with --keep-vars (verify).
```

Turn it off the same way (`"0"`). Confirm either direction with a request that
should be refused or accepted:

```sh
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: token $KEY" \
  -H 'content-type: application/json' -d '{"amount":"1000","currency":"SATS"}' \
  $BASE/api/v1/stores/$STORE/invoices        # 503 while on, 200 when off
```

The variable is read on every request, so it takes effect when the new version
is live **(verify the propagation time)**.

### Flip one store

```sh
npx wrangler d1 execute opentill --remote --command "UPDATE stores SET disabled = 1 WHERE id = '<store>'"
# undo
npx wrangler d1 execute opentill --remote --command "UPDATE stores SET disabled = 0 WHERE id = '<store>'"
```

Immediate (checked per request). It pauses one store: for a merchant under
investigation, pause every store they own (ADR 0018). Use it for one merchant or
one leaked key; revoke the key as well (`UPDATE api_keys SET revoked_at = <unix ms>
WHERE id = '<key>'`), because `disabled` stops creation and reveal but not
reads.

### Not covered by the switches

- A WAF rule on `/checkout/*` and `/api/v1/stores/*/invoices` is still the
  fastest block that needs no deploy; the switch is the one that lives in the
  code and cannot be bypassed by another hostname. Disable the `workers.dev`
  route (`workers_dev = false`, not set in this repo) so there is one hostname.
- Settlement is **not** paused by either switch, on purpose. Pausing it is
  a deliberate act on the header chain (`HEADER_CHAIN_RESET`) and is not a
  launch control.

## 2. Per-store invoice cap (REV-36)

`stores.max_invoice_sats`, default **1,000,000 sats (0.01 BTC)**, applied to
every store, including those that existed before the migration. It is checked
on the satoshi amount after fiat conversion, before anything is created (no
Durable Object, no row):

```
HTTP 422  {"code":"amount-too-large","message":"This invoice is above the store's limit of 0.01000000 BTC (1000000 sats)."}
```

Read and change it with an API key (`GET` needs `canviewstoresettings`, `PUT`
needs `canmodifystoresettings`):

```sh
curl -H "Authorization: token $KEY" $BASE/api/v1/stores/$STORE/limits
# {"maxInvoiceSats":1000000,"maxInvoiceSatsCeiling":100000000,"defaultMaxInvoiceSats":1000000,
#  "requiredConfirmations":2,"confirmationTiers":[...],"disabled":false}

curl -X PUT -H "Authorization: token $KEY" -H 'content-type: application/json' \
  -d '{"maxInvoiceSats": 5000000}' $BASE/api/v1/stores/$STORE/limits
```

Bounds: 546 sats (dust) up to `MAX_INVOICE_SATS_CEILING` (default **100,000,000
= 1 BTC**). The ceiling is a variable only the operator can change, so **a leaked
key with `canmodifystoresettings` cannot lift a store's cap above it**; the
operator can go higher in SQL (`UPDATE stores SET max_invoice_sats = ...`, a D1
trigger enforces 546 to 2,100,000,000,000,000) only while the variable is unset.
**When `MAX_INVOICE_SATS_CEILING` is set it also limits every new invoice**: a
store whose cap is higher (including the 1,000,000 sat default) is held to it.
Write it as digits only. A value that is set but unreadable (`100_000`,
`100,000`, below 546) fails safe: the ceiling becomes 546 sats and each refused
or accepted creation logs the alert `config.invoice_cap_ceiling_invalid`.
`npm run preflight` reports it as an error before a deploy.

Every change writes an audit line (see [section 6](#6-logs-metrics-and-alerts-rev-35)):
`event: "audit.max_invoice_sats_changed"` with `storeId`, `apiKeyId`, `from`, `to`.
There is no audit table; keep logs long enough.

Not done: a daily or per-key volume cap, and an amount cap or depth floor for
`allow_single_source` stores. The per-invoice cap bounds one invoice; the
rate limits (30 per key and 60 per store per minute by default) bound the
count. Keep `allow_single_source` off at launch.

## 3. Amount-tiered confirmations (REV-36)

At creation the invoice gets `max(store required_confirmations, tier for the
amount)`, so a tier only raises the depth and never lowers a store's explicit
setting. Tiers are `CONFIRMATION_TIERS`, `minSats:confirmations` pairs; the
highest threshold reached wins. Default:

```
0:2,1000000:3,10000000:6
```

| Amount | Confirmations (store setting 2) |
|---|---|
| under 0.01 BTC | 2 |
| 0.01 BTC up to under 0.1 BTC | 3 |
| 0.1 BTC and above | 6 |

A store that set 4 gets 4 on a small invoice and 6 on a large one. A malformed
`CONFIRMATION_TIERS` is ignored (the default applies) and logs
`config.confirmation_tiers_invalid`. Depth is capped at 99 (migration 0009).
The depth is fixed on the invoice when it is created: changing the variable
does not touch open invoices. With the launch cap the 0.01 BTC and 0.1 BTC tiers
only matter once a store's cap is raised.

## 4. Provisioning (REV-37)

`scripts/provision.mjs` creates a user, store, API key, wallet and webhook and
prints SQL for `wrangler d1 execute`. It never calls Cloudflare. It bundles the
Worker's own code with esbuild (installed with wrangler and vitest by `npm ci`):
the wallet is parsed with `resolveWalletInput`, serialised with
`serializeWallet` and encrypted with `encryptConfig` under the AAD
`<storeId>|wallets.encrypted_config|<walletId>`; the webhook secret uses
`<storeId>|webhooks.encrypted_secret|<webhookId>`; the webhook URL goes through
`checkWebhookUrl`. The test suite runs the output against the real migrations
and the real app.

```sh
export WALLET_ENC_KEY='<base64, the same value as the Worker secret>'   # environment only, never a flag
node scripts/provision.mjs \
  --email owner@example.com --store-name "Corner Shop" \
  --wallet "wpkh([abcd1234/84h/0h/0h]xpub.../0/*)" \
  --webhook-url https://shop.example.com/hooks/opentill > provision.sql
npx wrangler d1 execute opentill --remote --file provision.sql
```

- **stdout** is the SQL and contains no secret in the clear. **stderr** prints
  the API key (`otk_...`, 256 random bits; the database holds its SHA-256) and
  the webhook secret (`whsec_...`, stored encrypted) **once**. They cannot be
  read back.
- The key is scoped to the store and defaults to `cancreateinvoice` and
  `canviewinvoices` (`--permissions` to change). Give `canmodifystoresettings`
  only to an operator key.
- A bare xpub needs `--script-type`; the script prints the first address of each
  type and stops, it never guesses. **Compare the printed first address with the
  merchant's wallet** before taking payments.
- `--wallet-gap-limit` (default 20) **must equal** the gap limit in the merchant's
  wallet.
- `--network` (default `$NETWORK`, else mainnet) must equal the Worker's
  `NETWORK`.
- `--user-id`/`--store-id` add a key, a webhook or a wallet to an existing store;
  the schema allows one active on-chain wallet per store, so a second wallet is
  refused (changing it is the protected dashboard flow of ADR 0011).
- **Merchant sign-in (ADR 0011).** The new user becomes the store's owner
  (`memberships`). With `SESSION_PEPPER` and `PUBLIC_BASE_URL` in the
  environment the script also prints a one-time **invite link** (24 h, single
  use, stored as its HMAC): the owner opens it, registers a passkey, and can
  then connect the wallet and create keys in the dashboard, so `--wallet` and
  the API key are optional (`--no-api-key`). `--store-id <id> --email <new> --role viewer`
  adds a read-only member; `--user-id <id> --reset-access` is the operator-only
  account recovery (docs/operations.md).
- Whether `wrangler d1 execute --file` runs the statements atomically is
  **(verify)**. The statements are ordered so a partial run fails safe (a store
  without a key or wallet cannot take payments); delete the rows by id and rerun.
- Before the first real invoice: create a dust invoice and pay it, end to end.

### Webhook routes

Store-scoped, key-authenticated, audit-logged. Writes need
`canmodifystoresettings` and are rate limited per store
(`WEBHOOK_ADMIN_RATE_LIMIT_PER_STORE`, namespace 1007, 10 per minute, **fails closed**: a missing
binding gives 503). Reads need `canviewstoresettings`.

| Route | |
|---|---|
| `POST /api/v1/stores/:id/webhooks` `{"url": "...", "events": ["InvoiceSettled"], "enabled": true}` | creates; `events` default `["*"]`; the response carries the `secret` **once** |
| `GET /api/v1/stores/:id/webhooks`, `GET .../webhooks/:webhookId` | list, read (never the secret). A viewer in the dashboard gets only the site of the URL, with `urlHidden: true` |
| `PUT .../webhooks/:webhookId` `{"url"?, "events"?, "enabled"?}` | update or disable; enabling re-validates the stored URL |

Unknown fields are refused (`secret` included: the server generates it), at most
10 webhooks per store. **Disabling a webhook loses events:** a job whose store
has no enabled, subscribed webhook is acknowledged with nothing recorded, so
events during the pause are not queued and cannot be redelivered. The response
says so; reconcile open invoices by GET after enabling again. There is no
secret-rotation route: to change a secret, create a new webhook and disable the
old one.

## 5. Webhook delivery rules (REV-39, REV-40)

### URL rules, at creation and again at every delivery

A URL is accepted only if it is `https`, has no user info, uses port 443, and
the host is a name that is not local. Refused: `http`, `user:pw@`, any port but
443, **any IP literal in any encoding** (dotted, decimal `2130706433`, octal
`0177.0.0.1`, hex `0x7f.1`, short `127.1`, IPv6 in brackets, IPv4-mapped IPv6;
refusing all IPs covers loopback, private and link-local ranges), `localhost` and
the suffixes `.localhost`, `.local`, `.internal`, `.localdomain`, `.lan`,
`.home.arpa`, `.intranet`, `.corp`, `.private`, dotless hosts, and **trailing-dot
forms of all of them** (`localhost.`, `x.local.`). A URL over 2,048 characters is
refused. `WEBHOOK_ALLOWED_PORTS` (comma separated, for example `8443`) opens
extra ports for the whole deployment. Because the delivery path re-checks, a row
written by hand, or before a rule existed, still cannot be used to reach an
internal host. DNS rebinding (a public name resolving to a private address) is
not covered here; Workers `fetch` cannot reach private networks.

### Redeliveries are separate attempts

A merchant redelivery (`POST .../deliveries/:id/redeliver`) is recorded in
`webhook_redeliveries` (one row per attempt, linked to the delivery, with the new
delivery id the receiver saw). It **never rewrites the original row**: a failed
redelivery no longer turns a delivered row into `failed`, so the delivery list is
truthful and the ordering check keeps seeing the delivered row. A successful
redelivery of a `failed` row marks it `delivered` (the receiver has the event).
The delivery list shows `redeliveries` per row.

### Signatures and the replay window

Every delivery carries three headers over the same body:

| Header | Format | `t` is |
|---|---|---|
| `BTCPay-Sig` | `sha256=<hex HMAC-SHA256(secret, body)>` | (no timestamp; BTCPay compatible) |
| `Opentill-Sig` | `t=<unix s>,v1=<hex HMAC-SHA256(secret, "<t>.<deliveryId>.<body>")>` | the **event** time: when the invoice state change committed. Unchanged. |
| `Opentill-Delivery-Sig` | same format | the time of **this send** |

`Opentill-Sig`'s `t` is fixed when the event happens, so on the third retry,
an hour later, it is an hour old; a receiver that applied a replay window to it
rejected every retry. **Apply the replay window to `Opentill-Delivery-Sig`**, not
to `Opentill-Sig`:

1. Verify `Opentill-Delivery-Sig` (recompute the HMAC over `t.deliveryId.body` with
   the same `t`, compare in constant time) or `BTCPay-Sig`.
2. Reject if `abs(now - t) > 300` seconds. Keep receiver clocks on NTP.
3. Deduplicate on `deliveryId`; a redelivery has a **new** `deliveryId` and
   `originalDeliveryId` set, so also deduplicate on `originalDeliveryId` plus the
   event.
4. Apply only the highest `sequence` per invoice (`Opentill-Sequence`).
5. Treat `Opentill-Sig` as the signature over the event time if you need to know
   when the event happened, not as a freshness check.

The `Opentill-Sig` format is unchanged, so existing verifiers still verify.

## 6. Logs, metrics and alerts (REV-35)

`wrangler.toml` now has

```toml
[observability]
enabled = true
head_sampling_rate = 1
```

so Workers Logs keeps what the Worker logs (retention depends on your plan;
export with Logpush for longer, **(verify)**). Without it, nothing below is kept.

### Line format

Every alert-grade line is **one JSON object on one line** with `level` and
`event`. Levels: `alert` (page someone), `error`, `warn`, `info`. Alerts also carry
`message` starting with `ALERT `, so a text search for `ALERT` still works.

```json
{"message":"ALERT header chain: deep reorg, operator action needed (ADR 0010, \"Recovery\")","reason":"...","level":"alert","event":"header_chain.deep_reorg"}
```

Filter with `wrangler tail --format json`, or in the dashboard on `event` and `level`.

### Alerts (`level: "alert"`)

| `event` | Meaning |
|---|---|
| `header_chain.deep_reorg` | Sources agree on a fork deeper than 20 blocks. Settlement is paused for all stores. Operator action (ADR 0010, "Recovery"). |
| `header_chain.hold_long` | A header-chain hold is older than 15 minutes. |
| `header_chain.hold_ongoing` | Still on hold, repeated every 10 minutes. |
| `chain.source_failing` | A chain source failed 3 of its last 6 checks: payments wait (`/health/sources`). |
| `header_chain.sync_stale` | No agreed sync of the chain sources for 30 minutes, repeated every 10 minutes. |
| `wallet_change.revived_refused` | A cancelled or superseded wallet change showed up as approved again (restore?). Cancelled, not applied. |
| `reconciler.missing_do_state` | Invoice rows watched in D1 whose Durable Object state is missing (`missing: N`). |
| `turnstile.secret_missing`, `turnstile.test_secret` | Public checkout refuses every reveal. Page at launch. |
| `config.invoice_cap_ceiling_invalid` | `MAX_INVOICE_SATS_CEILING` is unreadable: no invoice above 546 sats can be created until it is fixed. |

### Metric lines (every cron tick, every 5 minutes)

`event: "metrics.tick"`, `level: "info"` (or `warn` when `webhooksFailed > 0` or a
store cannot issue):

| Field | Alert when |
|---|---|
| `webhooksFailed` | `> 0` (deliveries that exhausted their retries: the queue's DLQ set, capped at 500 per webhook in D1) |
| `webhooksFailedOldestSeconds` | very old failures nobody redelivered |
| `webhooksPending` | stays high |
| `staleWatchedInvoices` | above about 2,000, or rising (the reconciler nudges 200 per tick) |
| `invoicesAwaitingReview` | `> 0` for longer than a day: a merchant decision is owed |
| `watchedInvoices` | capacity trend |
| `storesWithAbandoned` | rising |
| `abandonedSlots` | rising (a store drifting toward gap-limit lockout; addresses are never reused, so every abandoned reveal keeps its slot) |
| `storesAtWarning` | `> 0`: a store is at 80% or more of its wallet gap limit |
| `storesOverLimit` | `> 0` |
| `storesCannotIssue` | `> 0`: checkout is refusing for that store; page the merchant |

and one `event: "metrics.store_gap"` line per store that needs attention
(`storeId`, `abandoned`, `level`, `usedPercent`, `overLimit`, `canIssue`, `run`,
`walletGapLimit`, `headroom`, `suggestedLimit`). They are computed from D1, plus the allocator's
**read-only** `status` for at most 20 stores per tick (those with the most
released addresses per D1); nothing here changes allocator or release
behaviour. Stores beyond 20 are counted in `storesWithAbandoned`
but not inspected: poll `GET .../wallet-gap-limit` for those.

Other lines worth a saved search: `webhook.failed` (a delivery gave up; `level`
info with the `metric` field, as before), `webhook.redelivery_failed`,
`invoice.too_many_outputs`, `config.confirmation_tiers_invalid`, and the audit
lines below.

### Audit lines (`level: "info"`, `message: "audit: ..."`)

`audit.wallet_gap_limit_changed`, `audit.max_invoice_sats_changed`,
`audit.webhook_created`, `audit.webhook_updated`. Each carries `storeId`,
`apiKeyId` and the old and new values (never a secret; webhooks log the host
only). The line is the only record: review every one, and keep logs long enough.
The wallet gap limit line changed from a text line with an object argument to
this JSON line; update any saved search on `audit: wallet_gap_limit changed` to
`event = audit.wallet_gap_limit_changed`.

### `/health/chain` (REV-42)

Public, cheap and terse. Rate limited per IP (`HEALTH_RATE_LIMIT_PER_IP`, 30 per
minute, fails open), answered from a 10-second per-isolate cache (failures 3
seconds) with concurrent requests sharing one read of the header-chain object.
Without a token the body is only the verdict:

```json
{"ok":true,"alert":false}      // 200
{"ok":false,"alert":true}      // 503: an alert is open, or the object cannot be read
```

An alert is a long hold, a deep reorg, or no agreed sync of the two chain sources for 30 minutes (mainnet and
testnet); see [operations.md](operations.md#what-healthchain-alerts-on).

With the operator token (`wrangler secret put HEALTH_TOKEN`, at least 16
characters) the full status (anchored, heights, `lastSync`, `hold`, `lastLoad`,
`backfill`) is returned:

```sh
curl -H "Authorization: Bearer $HEALTH_TOKEN" $BASE/health/chain
```

An uptime check pages unless the body contains `"alert":false`. Without `HEALTH_TOKEN` the detail is
never served. A deep reorg or a long hold is visible at most about 10 seconds
late.

`/health/webhooks` (deliveries newly given up), `/health/sources` (a chain source keeps failing) and `/health/config` (payment-blocking settings) answer in the same
public shape and share this rate limit; see [operations.md](operations.md#webhook-and-configuration-alerts).

## 7. Cost limits on payment proofs (REV-38)

A payment is proven **per transaction**, not per output: one raw-transaction
fetch, one merkle proof, one block-size lookup and one header-chain call prove
every output of that transaction that pays the address (all outputs are still
checked individually against the raw bytes). Header-chain answers are reused
within a check.

- `PROOF_TX_BUDGET` (default 10, max 50) transactions are proven per invoice check.
  Each costs about 3 requests per source plus one header-chain call. When a check
  runs out, the invoice stays in Confirming with `verificationNote` "proof budget
  for one check used...", the progress is kept, and the next check (every 2
  minutes while Confirming) proves the rest. An address history holds at most 75
  transactions, so the worst case is 8 checks. **Free plan:** set
  `PROOF_TX_BUDGET = "3"`; a check also spends about 4 requests to observe the
  address and up to a few more for the reorg check.
- More than **100 outputs** to one address (`MAX_LEDGER_ENTRIES`) is not examined:
  nothing settles automatically, the ledger is not stored (it would not fit a
  Durable Object value), and the invoice is reported as unconfirmed ("Seen"), so it
  runs into the Seen deadline (expiry plus 2 hours) and becomes `Expired` with
  `review_reason = unconfirmed-at-deadline`. The reason is on the invoice as
  `verificationNote` ("too many outputs pay this address (N, the limit is 100)...")
  and logged as `invoice.too_many_outputs`. The merchant decides with
  `POST .../status`. Anyone who knows an address can cause this at the price of the
  dust outputs; the money goes to the merchant, so it is a nuisance, not theft.
- A failed local proof still holds the invoice with the reason in
  `verificationNote`, which clears once the proof passes.

## 8. Chain-data sources, caching and scale limits (REV-34)

### Configuring the sources

`MEMPOOL_URL` and `BLOCKSTREAM_URL` take any Esplora-compatible base URL
(no `/api` suffix): the public instances, or your own electrs/esplora. The names
are historical. To use your own as one source:

```toml
MEMPOOL_URL = "https://esplora.internal.example.com"   # your instance; any hostname
BLOCKSTREAM_URL = "https://blockstream.info"           # keep the other on a different operator
```

An instance that wants a key: `wrangler secret put MEMPOOL_AUTH_HEADER` with
`X-Api-Key: <value>` (any `Header-Name: value`), same for `BLOCKSTREAM_AUTH_HEADER`;
the header goes to that source only.

**The two sources must stay independent.** Two names for one source are refused:
if `MEMPOOL_URL` and `BLOCKSTREAM_URL` normalise to the same URL, invoice checks
and the header-chain sync throw (logged as an error) and nothing settles, rather
than "agree" with themselves. Put them on different operators; two instances of
your own on one host is one failure domain. Settlement still needs both to answer
and agree, and the header chain still advances only over blocks both agree on.

### What is cached, and why that keeps the agreement rule

The cache is **per source** and **short**:

| Data | TTL | Notes |
|---|---|---|
| tip height | 10 s | |
| address history | 5 s | unique per address; mainly collapses concurrent identical calls |
| merkle proof | 60 s | memory only |
| block hash at height | 30 s | memory only |
| raw transaction by txid | 1 h | checked against its txid before use |
| block size, block header by hash | 10 min, 1 h | immutable by hash |

- Every key starts with the source's own base URL and a miss is filled from that
  source only. There is no path by which one source's answer is served as the
  other's, so two sources never look more independent, or more in agreement, than
  they are.
- A failure is never cached and an expired entry is never served when the source
  is down: the check sees the error and the agreement rule treats the source as
  unavailable, as before.
- Concurrent identical requests in one isolate share one call.
- The optional KV namespace `CHAIN_CACHE` (create it and uncomment the binding)
  holds only immutable, hash-checked data (raw transactions, block sizes, headers),
  never tip height, address history or merkle proofs. A KV entry is therefore not
  an input to any trust decision: a raw transaction is re-hashed against its txid
  on every use.
- The header-chain sync uses the same factory with the cache **off**: it must see
  each source's current answer.
- `CHAIN_CACHE_DISABLED = "1"` turns the cache off everywhere (debugging an incident).

### Scale limits (be honest about them)

Per open invoice that has an address, the invoice Durable Object polls both
sources every 30 s while New, 60 s Seen, 2 min Confirming. Address history is
unique per address, so **a cache does not reduce it**. Only the tip is shared, and
only between invoices that happen to run in one isolate (Cloudflare does not
promise that).

| Open invoices with an address | Address-history requests (both sources) | With tip (worst case, no sharing) |
|---|---|---|
| 100 | about 6.7 per second | about 13 per second |
| 500 | about 33 per second | about 67 per second |
| 1,000 | about 67 per second | about 133 per second |

The public instances rate-limit and ask heavy users for a paid or self-hosted
instance. A 429 is an error, so every invoice holds at once: nothing is lost, but
nothing progresses, for all stores together. Therefore:

- Run **at least one self-hosted Esplora** before launch, and plan for both beyond
  roughly 100 concurrent open checkouts. That is the real answer to REV-34.
- A paid Workers plan is required (Queues, subrequest budget, Durable Objects).
- `HEADER_SYNC_BATCH` and `PROOF_TX_BUDGET` are the two subrequest dials.
- The header-chain Durable Object is still one hot object per network: every
  verification and reorg check calls `lookup` on it. Load-test with about 500
  concurrent invoices before raising caps. Not done: a read replica of the
  header chain (for example publishing the tip to KV from the sync run).

## 9. Follow-ups for operations.md and deployment.md

When those documents merge, these statements in them are out of date:

- "There is no kill switch in the code" and the "Follow-up recommended" paragraph:
  superseded by section 1; the manual steps A to D remain as defence in depth.
- "The Worker has no metrics endpoint and no `[observability]` block", the
  `ALERT` substring table and the `audit:` search: section 6.
- "`/health/chain` ... returns ... `ok: false, alert: true`" with the body detail:
  the detail needs `HEALTH_TOKEN`.
- Webhook "Do not disable a webhook": still true; the route now says so.
- deployment.md "Known gaps": no provisioning (section 4), no amount cap (section
  2), no kill switch (section 1), no `[observability]` (section 6).
- A failed redelivery no longer leaves the row `failed` (section 5); the migration
  count is now `0001..0010`.
- `HEALTH_TOKEN` and `CHAIN_CACHE` belong in the secrets and resources tables.

## Known limits of this change

- `address-allocator-object.ts` builds its own `EsploraClient` for the history
  check from `MEMPOOL_URL`/`BLOCKSTREAM_URL`, so it does not send the auth headers
  and is not covered by the same-source check or the cache. If a source needs a
  header, that check fails closed (`address-unavailable`). The fix is one line
  (`chainSources(env, { cache: false, timeoutMs })`), left for the allocator
  change that is under way separately.
- No daily volume cap, no single-source amount cap, no launch cap on the invoice
  expiry (price lock of up to 24 hours remains).
- Provisioning cannot rotate a key or a webhook secret; it only adds rows.
