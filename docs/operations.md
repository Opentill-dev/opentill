# Operations runbook

Monitoring, incident response, backup and restore, and the kill switch for a
running Opentill deployment. Deploying and going live is in
[deployment.md](deployment.md). Facts here come from the code at `574de6e`;
**(verify)** marks wrangler or Cloudflare behaviour written from memory, and
"not determinable" marks what the repository does not settle.

Conventions: `$BASE` is `PUBLIC_BASE_URL`, `$KEY` an API key, `$STORE` a store
id. Run wrangler from `apps/worker`. D1 is a projection of invoice state; the
invoice Durable Object is the source of truth for an invoice (ADR 0009), so
prefer `GET /api/v1/stores/$STORE/invoices/<id>` over D1 when they disagree.

## Monitoring and alerting

The Worker has no metrics endpoint. `wrangler.toml` enables Workers Logs
(`[observability]`). Alert-grade lines are one JSON object with `level` and
`event`; the full list of events and metric fields is in
[launch-controls.md, section 6](launch-controls.md#6-logs-metrics-and-alerts-rev-35).
The Worker sends no pages itself, and email is not needed for any check below: point an external uptime monitor at the
four health routes, and set up log alerts for the rest where your plan allows.

Watch from outside the Worker, because a log alert cannot report a Worker that logs nothing:
- **Chain.** Request `GET /health/chain` every 5 minutes without a token and page unless the answer contains
  `"alert":false` (a keyword monitor; a timeout, a `503` or a `429` then also fail it). See
  [What `/health/chain` alerts on](#what-healthchain-alerts-on).
- **Webhooks, chain sources and configuration.** The same kind of monitor, one each, on `GET /health/webhooks`,
  `GET /health/sources` and `GET /health/config`. See [Webhook and configuration alerts](#webhook-and-configuration-alerts). Keep the four
  monitors separate, so that one that is already red does not hide another. Test that the monitor's notification
  reaches a person before you rely on it. The merchant gets nothing from these: the operator tells them.
- **A dead cron.** `/health/sources` turns `503` after 20 minutes without a cron tick (`/health/chain` does not
  report this while the header-chain alarm is still running). With log alerts, also alert when no `metrics.tick` line
  arrives for 15 minutes.

### Weekly check

`node scripts/weekly-check.mjs https://your-host report.txt`, from a clean checkout of `main` after `npm ci`, runs
`npm audit` (development tooling advisories are only noted), the checkpoint verification and the four health routes. It needs no secrets and exits 1 when something
needs a look. Do not run it, or any review of an unmerged branch, in the checkout you deploy from.

### What `/health/chain` alerts on

`{"ok":true,"alert":false}` with `200`, otherwise `{"ok":false,"alert":true}` with `503`. It alerts when:

- the header chain has been on hold for 15 minutes, or at once on a deep reorg;
- **no agreed sync has completed for 30 minutes** (both sources down, one down or lagging for that long, or no run
  at all because the alarm and the cron are dead). The log has `header_chain.sync_stale`, repeated every 10 minutes;
- the header-chain object cannot be read.

An agreed sync is a run that found nothing new (`unchanged`) or followed blocks both sources report (`advanced`,
`reorg`), so a long wait for the next block is not an alert. A run is tried every minute and the cron re-arms a dead
alarm every 5 minutes: 30 minutes is some 30 failed runs or 6 cron ticks. A new deployment (and the first one with
this check) has 30 minutes from the first run or request before it can alert. The alert clears with the next agreed
run, and shows up to about 10 seconds late (cache).

On testnet and signet there is no anchored header chain; the same alarm only checks that both sources answer and name
the same block at the lower of their two tips, with the same 30 minutes and the same answer.

**What it does not see:** sources that are both stuck at, or agree up to, an old block look healthy. Compare
`tipHeight` (mainnet, with `HEALTH_TOKEN`) with an independent explorer for that.

### Webhook and configuration alerts

Both answer `{"ok":true,"alert":false}` with `200` or `{"ok":false,"alert":true}` with `503`, need no token and name
no store, webhook, URL or setting. Per IP they share the `/health/chain` limit (30 per minute in all).

**`/health/webhooks`** is `503` when a webhook **began** giving up deliveries in the last 24 hours and still has a
failed one. Also `503` when D1 cannot be read (or migration 0015 is missing).

- A delivery is given up after its 11th attempt (about 2 h 25 min after the first), or at once when the URL is
  refused. Nothing alerts while it is still retrying. The answer is cached for about 10 seconds.
- A webhook that goes on failing does not stay red: one alert lasts at most 24 hours, and further give-ups of that
  webhook raise no new one until 24 hours pass without any. So one broken receiver cannot keep the monitor red for
  ever, **and a green answer does not mean that nothing is undelivered**: check the failed counts (daily routine).
- It turns green before the 24 hours are over once every failed delivery of the webhook was redelivered successfully;
  the next give-up then alerts again. A later event that is delivered normally does not clear it.
- While it is red, a second webhook that starts failing sends no new page. When you handle one, list them all:

  ```sql
  SELECT w.store_id, w.id, datetime(w.gave_up_since / 1000, 'unixepoch') AS began,
         datetime(w.gave_up_last / 1000, 'unixepoch') AS latest, COUNT(d.id) AS failed
    FROM webhooks w JOIN webhook_deliveries d ON d.webhook_id = w.id AND d.status = 'failed'
   WHERE w.gave_up_since IS NOT NULL GROUP BY w.id ORDER BY w.gave_up_last DESC;
  ```

  Then [Webhook receiver outage](#webhook-receiver-outage-and-redelivery). A `webhook.secret_unreadable` log line
  means the cause is on your side (`WALLET_ENC_KEY` or the stored row), not the receiver.
- **It does not see:** a queue that is not being consumed or is far behind; a job that reaches the dead-letter queue
  because D1 failed on its last attempt (no row is written); events of a store with no enabled, subscribed webhook;
  deliveries that failed before migration 0015.

**`/health/sources`** is `503` when one chain source failed 3 of its last 6 checks, or when no check was recorded for
20 minutes. Every 5 minutes the cron asks each source for the tip and for one address (the latest invoice's, or a
fixed unused one before the first invoice), with 15 seconds for the whole answer. A tip more than 3 blocks behind the
other source's counts as a failure. After a source recovers, the route stays red until fewer than 3 of the last 6
checks failed (up to 20 minutes).

- While one source fails, the header chain does not advance past what both sources report, so **no store settles a
  payment in a newer block**.
  Stores also do not record payments while they wait for both. A store with `allow_single_source = 1` can still see
  them on the remaining source, but settles only what is in blocks both sources had already agreed on (ADR 0010).
- The log line `chain.source_failing` names the source and the error. No record for 20 minutes means the cron is not
  running, or the check itself fails on D1 or KV (`source probe failed`).
- It is also `503` until the first cron tick of a new installation.
- When you replace `MEMPOOL_URL`, check that the new server answers `/api/v1/prices`; if not, set `RATES_URL` to one that does.
- If the source does not come back, point `MEMPOOL_URL` or `BLOCKSTREAM_URL` at another independent Esplora server and
  deploy. A late payment seen only after the sources recover is still recorded once it is proven final, while the
  invoice is still watched: 7 days after expiry if it already had a payment waiting for review, otherwise the 24 h
  late window and, while the address cannot be released, up to 30 days more.

**`/health/config`** is `503` while `TURNSTILE_SECRET` is missing, is a Cloudflare test secret on a non-local
deployment, `MAX_INVOICE_SATS_CEILING` is unreadable, or `WALLET_ENC_KEY` is missing, malformed or does not decrypt
the newest wallet: the conditions behind `turnstile.secret_missing`, `turnstile.test_secret`,
`config.invoice_cap_ceiling_invalid` and `config.wallet_enc_key_invalid`, seen without waiting for a request to hit
them. It checks nothing else (not rate-limit bindings or email).

**Other `alert` and `error` log lines have no health route.** For example `reconciler.missing_do_state`,
`wallet_change.*`, `store_event.queue_failed`, `wallet_rolled_back` and `wallet_gap_limit_reached` are
seen only in the logs (see [Log lines](#log-lines)). Without log alerts, search the logs for `ALERT` and `error` daily.

### Endpoints

| Check | Healthy | Alert when | Meaning |
|---|---|---|---|
| `GET /health` | `200 {"ok":true}` | non-200 for 2 minutes | Worker is up. Says nothing about chain or queues. |
| `GET /health/chain` | `200`, `"alert":false` | **`503`** (`ok: false`, `alert: true`) | A hold older than 15 minutes, a deep reorg (`hold.kind: "deep-reorg"`), or no agreed sync for 30 minutes. Page on this. |
| `GET /health/webhooks` | `200`, `"alert":false` | **`503`** | A webhook began giving up deliveries in the last 24 h, or D1 cannot be read. Page on this. |
| `GET /health/sources` | `200`, `"alert":false` | **`503`** | A chain source keeps failing, or the cron stopped: payments wait. Page on this. |
| `GET /health/config` | `200`, `"alert":false` | **`503`** | Turnstile secret, invoice cap ceiling or wallet encryption key unusable: payments are refused. Page on this. |
| `GET /health/chain` body (with `HEALTH_TOKEN`) | `anchored: true`, `lastAgreedAt` recent, `lastSync.status` of `advanced`/`unchanged`/`stale` | `anchored: false` on mainnet; `lastSync.at` older than 5 minutes; `tipHeight` more than about 3 blocks behind the real tip for more than 30 minutes; `hold` present at all (warn); `lastLoad` appearing (warn: the stored chain was repaired) | `lastSync` with `unavailable` for long means a source is unreachable. |
| `GET /api/v1/stores/$STORE/wallet-gap-limit` (key with `canviewstoresettings`) | `canIssue: true`, `overLimit: false`, `headroom` at least half of `walletGapLimit` | `canIssue: false` (page the merchant: checkout is refusing), `overLimit: true`, `headroom` below 50% of the limit (warn), `abandoned` rising | There is no log metric for these; poll the route with a monitoring key per store. |
| `GET .../webhooks/<id>/deliveries?status=failed` | `counts.failed` is 0 or flat | `counts.failed` rising | Same data as the `webhook.failed` metric, per webhook. |

### Log lines

Search for these strings. Severity is a suggestion.

| Line (substring) | Source | Severity | Action |
|---|---|---|---|
| `header_chain.deep_reorg` | `header-chain-object.ts` | **page** | [Deep reorg](#deep-reorg-and-header_chain_reset). |
| `header_chain.hold_long`, `header_chain.hold_ongoing` | same; first after 15 min, then every 10 min | **page** | [Source down or lying](#one-chain-source-down-or-lying). |
| `chain.source_failing` | `source-probe.ts`; every 5 min while a source keeps failing | **page** | [Source down or lying](#one-chain-source-down-or-lying). |
| `header_chain.sync_stale` | `header-chain-object.ts` | **page** | No agreed sync for 30 minutes: [Source down or lying](#one-chain-source-down-or-lying). |
| `header chain on hold`, `header chain hold cleared`, `header chain reorg` | same (warn) | ticket if a hold lasts over 5 min | Settlement is paused for every store while a hold lasts. |
| `stored header chain was repaired` | same (error) | investigate | Expected once after a checkpoint refresh (`rebased`); anything else (`truncated`, `reset`) means damage or a reorg across the checkpoint. |
| `header chain sync failed`, `header chain alarm failed` | `header-chain-object.ts`, `index.ts` (error) | warn; page if sustained | Alarm keeps re-arming; check the sources. |
| `rate refresh failed`, `rate for XXX not refreshed: sources missing or disagree` | `index.ts`, `cron.ts` | warn | After 10 minutes without a refresh that currency fails closed (`422 rate-unavailable`). One currency only means the two sources differ by more than 2%. |
| `reconciler: N watched invoices have no Durable Object state` | `cron.ts` (error) | page if N > 0 persists | Invoice rows watched in D1 whose DO state is missing: data loss or a restore mismatch. |
| `reconcile failed` | `cron.ts` | warn | One invoice's DO threw; it moves to the back of the line. |
| `invoice alarm failed`, `outbox drain failed; the alarm retries` | `invoice-object.ts` | warn; page if many | D1 or queue unavailable. The outbox retries with backoff up to 30 minutes; nothing is dropped. |
| `payment proof not verified; holding` (with `reason`) | `invoice-object.ts` (warn) | info; investigate if long | Why an invoice sits in Confirming (chain hold, block not yet in chain, below checkpoint). |
| `single-source chain check` | same (warn) | info | One source failed or lagged during an invoice check. `status: degraded-hold`: the invoice waited (the default). Any other status: a store with `allow_single_source = 1` used one source. `primaryError`/`secondaryError` say why a source failed. |
| `wallet.address_history_unreadable` | warn | info | A checkout could not get an address (503 `address-unavailable`) because a source did not answer the history check; `errors` says which and why. Repeated: treat as a source outage. |
| `reorg check could not read the header chain` | same (error) | warn | Settled invoices cannot be reorg-checked until the chain object works. |
| `address assignment write failed` | same (error) | warn | An address was issued but the write failed; the allocator is idempotent per invoice. |
| `wallet_change.allocator_record_failed` | `wallet-change.ts` (error) | warn | The wallet is active but the allocator did not record it; it will at the next address issued. |
| `wallet_gap_limit_reached` | `address-allocator-object.ts` (error, with `run`, `limit`, `headroom`, `abandoned`) | **page the merchant** | [Gap-limit lockout](#gap-limit-lockout). |
| `wallet_gap_headroom` | same (warn at 50% and 80%, error at 100%) | tell the merchant | Raise the wallet's gap limit before checkout stops. |
| `wallet_rolled_back` | same (error) | **page** | The database shows a wallet that was replaced before, so no address is issued. See [Backup and restore](#backup-and-restore). |
| `wallet_change.in_use_elsewhere` | `wallet-change.ts` (alert) | **page** | An approved change names a wallet account that another store took meanwhile. It was cancelled, not applied; the owners were told. |
| `wallet.reuse_check_unreadable` | `wallet-change.ts` (error) | ticket | A wallet or request row of another store did not decrypt during the one-account-per-store check, so that row was not compared. Find out why (`WALLET_ENC_KEY`, a corrupt row). |
| `wallet_change.revived_refused` | `wallet-change.ts` (alert) | **page** | A cancelled or superseded change showed up as approved again, usually after a restore. It was cancelled, not applied. |
| `rate limit <scope> unavailable (fail-open)` | `rate-limit.ts` | warn | The binding is missing or erroring; creation and reveals are **unthrottled**. `fail-closed` on redelivery means redelivery returns 503. |
| `TURNSTILE_SECRET is not set; refusing`, `... is a Cloudflare test secret on a non-local deployment` | `turnstile.ts` | **page** at launch | Public checkout is refusing every reveal. |
| `webhook.failed` | `webhook-consumer.ts` (log) | **page** per webhook after the first one in a day | A delivery exhausted its retries. [Receiver outage](#webhook-receiver-outage-and-redelivery). |
| `webhook.delivered`, `webhook.superseded` | same | info | `superseded` is an older event skipped because a newer one was delivered. |
| `webhook job failed` | same (error) | warn | The consumer threw for a job; the message retries. |
| `wallet_change.not_alerted`, `wallet_change.held_not_alerted`, `wallet_change.held_kill_switch`, `wallet_change.realert_failed` | `wallet-change.ts` (alert) | **page** | A wallet change is held: no owner could be emailed, `WALLET_CHANGE_REQUESTS_ENABLED` is off, or `MAINTENANCE` is on. [Wallet change](#wallet-change-watching-and-cancelling-one-adr-0011). |
| `config.wallet_enc_key_invalid` | `app.ts` (alert) | **page** | `WALLET_ENC_KEY` is missing, not 32 bytes of base64, or not the key the wallets were encrypted with. Invoice creation, activation and address reveals answer a generic `503` until the right key is set (the backup from deployment). Never set a new key over existing wallets: see `WALLET_ENC_KEY` rotation and loss. |
| `config.invoice_cap_ceiling_invalid` | `app.ts` (alert) | **page** | `MAX_INVOICE_SATS_CEILING` is set but not a whole number of at least 546 (for example `100_000` or `100,000`). Every invoice above 546 sats is refused until it is fixed and redeployed; `npm run preflight` names the value. |
| `audit.wallet_gap_limit_changed` | `store-routes.ts` (info) | review every one | A payment-safety setting changed through the API. Also in the store's Activity. Keep logs long enough. |

### Queue, DLQ and backlog

- **DLQ depth.** `opentill-webhooks-dlq` has no consumer. Any message in it is a delivery that exhausted 11 attempts. `/health/webhooks` covers this through D1 (see above, with its gaps). You can also alert on depth > 0 in the dashboard (Queues, Metrics) or via Cloudflare's metrics/GraphQL API (**not determinable from this repo**; there is no wrangler command for queue depth that I can vouch for). The D1 view of the same set:

  ```sql
  SELECT webhook_id, COUNT(*) AS failed, MIN(created_at) AS oldest
    FROM webhook_deliveries WHERE status = 'failed' GROUP BY webhook_id;
  ```

- **Main queue backlog.** Alert when `opentill-webhooks` backlog keeps growing (dashboard metric), or when the oldest message is older than about 15 minutes.
- **Abandoned slots.** `abandoned` in `wallet-gap-limit` counts released addresses. They are never reissued and keep counting against the wallet gap limit until a payment at a higher index confirms. A steadily rising number is a store drifting toward lockout.
- **Cron backlog.** The cron nudges at most 200 watched invoices per 5-minute tick (`RECONCILE_BATCH`), oldest check first. Alert when the number of stale watched invoices stays high or grows:

  ```sql
  SELECT COUNT(*) AS stale FROM invoices
   WHERE watching = 1 AND created_at < :now_ms - 900000
     AND (last_checked_at IS NULL OR last_checked_at < :now_ms - 900000)
     AND (address IS NOT NULL OR expires_at < :now_ms - 900000);
  ```

  (`:now_ms` is unix milliseconds. 900000 ms is `STALE_CHECK_MS`, 15 minutes.) Above about 2,000 the reconciler cannot keep up with its own rotation (200 per tick); normally invoice alarms re-arm themselves and the count stays near zero.
- **Invoices waiting for a human.**

  ```sql
  SELECT id, store_id, status, review_reason, updated_at FROM invoices
   WHERE status = 'Expired' AND review_reason IS NOT NULL ORDER BY updated_at;
  ```

  Reasons are `paid-late`, `unconfirmed-at-deadline`, `block-reorged` and `chain-unreadable` (the sources could not be read for 24 h after expiry: check the address yourself). Notify the merchant; they decide with `POST .../status`.

### Suggested routine

Daily: `/health/chain` body, the failed-delivery counts (`/health/webhooks` goes quiet after 24 h) and a log search for `ALERT` and `error`. Weekly: `d1 export` verified by restoring into a scratch database (see Backup), review of `audit:` lines, stale-invoice and review queries above. Every release: checkpoint refresh (deployment.md, section 11). Quarterly: re-read the audit docs for open items.

## Incident runbooks

### Deep reorg and `HEADER_CHAIN_RESET`

**Symptoms.** `header_chain.deep_reorg`; `/health/chain` returns 503 with `hold.kind: "deep-reorg"`. Settlement and finalization are paused for **all stores**; nothing is wrongly settled. It has never happened on mainnet.

**Decide first (human, take your time).** The sources agree on a chain that forks more than 20 blocks below ours, or one that does not contain the checkpoint. Either both sources are wrong or our chain lost the biggest reorg in Bitcoin's history.
1. Compare at least two independent explorers and, ideally, your own node: block hash at the height our `tipHeight` shows, and at tip.
2. If **our chain is right**, do nothing. The hold ends by itself when the sources return to it (a run finds both at our tip agreeing). Keep the kill switch on for new invoices if you want while you wait.
3. If **the new chain is right** and the fork is **at or above the checkpoint**: re-anchor by a deploy. Set a new value (never reuse one) in `apps/worker/wrangler.toml`:

   ```toml
   [vars]
   HEADER_CHAIN_RESET = "2026-12-04-deep-reorg"
   ```

   then `npx wrangler deploy`. On start the object sees the changed value, drops its stored headers and the hold, and re-syncs from the checkpoint over blocks both sources agree on, ending on the heavier chain. Watch `/health/chain` (`lastLoad.kind: "reset"`, `reason` mentions the operator reset). Leave the variable in place afterwards (removing it does nothing) and use a different value next time.
4. If the fork is **below the checkpoint**: release a **new checkpoint on the new chain** (deployment.md, section 11, including `verify-checkpoint.mjs` from an unrestricted machine). The object resets itself because the new checkpoint is not on the stored chain.
5. **Afterwards.** Settled invoices whose blocks left the best chain go to merchant review through the normal reorg watch (`InvoicePaymentReorged`, status `Expired`, `additionalStatus: PaymentReorged`). Tell merchants; do not ship goods for them without a decision. Write a post-mortem.

Nothing a request or a single source can do triggers a reset; only a changed variable or a release can.

### One chain source down or lying

**Symptoms.** `header_chain.sync_stale`, or `/health/chain` shows `lastSync.status` of `unavailable` (a source errored or sent malformed data), `stale` (a source is behind us), `disagree` (different blocks at one height: a **hold**) or `rejected` (agreed data failing the header rules: a **hold**). Invoices stay in `Confirming`; the header chain does not advance past a disagreement.

What each does (ADR 0010): `unavailable` and `stale` set nothing and clear nothing; `disagree`, `rejected` and `deep-reorg` set a sticky hold that ends only when both sources are at our tip and agree. An alert fires when a hold is older than 15 minutes, every 10 minutes after.

Triage:

```sh
for u in https://mempool.space https://blockstream.info; do
  h=$(curl -s $u/api/blocks/tip/height); echo "$u tip=$h hash=$(curl -s $u/api/block-height/$h)"
done
```

- **A source is down or slow:** wait; the other cannot settle anything alone (the chain advances only over blocks both agree on, and the proof is self-verifying). If it is a long outage, point the variable at another independent Esplora (`MEMPOOL_URL` or `BLOCKSTREAM_URL`, for example your own instance) and deploy. Keep the two on **different operators**.
- **A source is lagging (stale indexer):** the chain follows the agreed prefix or the shorter source's tip; no hold. Swap it only if settlement is visibly late.
- **A source lies or disagrees:** identify it against a third explorer or your node, replace it as above. If both sources are compromised the worst case is a hold; they cannot forge a proof cheaply (ADR 0010).
- **Do not** enable `allow_single_source` to get around an outage: the chain still needs both sources to advance (ADR 0010, Consequences), so it would only lower the confirmation safety for that store.
- **Rates:** if only fiat invoices fail (`422 rate-unavailable`), check `rate for XXX not refreshed` lines. BTC and SATS invoices are unaffected.

### Stuck invoices

First find out why, with the invoice itself (`GET .../invoices/<id>`: `status`, `additionalStatus`, `availableStatusesForManualMarking`) and the logs for its id.

| Situation | Cause | Action |
|---|---|---|
| `New`/`Underpaid` past expiry, still watched | alarm died | The cron re-arms it within about 15 minutes. If the reconciler logs `no Durable Object state`, see "Backup and restore". |
| `Processing` (Seen/Confirming) for a long time | chain on hold, block not yet in the verified chain, or a source down | `/health/chain`; log `payment proof not verified; holding` has the reason. Seen has a deadline of expiry + 2 h, then it becomes `Expired` and goes to review. So does a payment that had a confirmation, lost it in a reorg and is no longer listed by either source on two checks in a row. |
| Payment confirmed in a block more than 1008 blocks below the checkpoint | cannot be verified automatically | The reason is on the invoice record (`verification.reason`), which no API route exposes; see logs. The merchant must review it. Refresh the checkpoint so it does not recur. |
| `Expired` with `additionalStatus` `PaidLate`, `PaidPartial` or `PaymentReorged` | needs a decision | The merchant (`canmanageinvoicestatus`) calls `POST .../status` with `Settled` or `Invalid`. |
| `New`, the dashboard says **Awaiting approval** | the store holds invoices for an owner (ADR 0013) | Nothing is wrong: it has no address and takes no payment. An owner approves or declines it in the invoice's drawer (a strong step-up asks for itself). If nobody decides, it expires after the store's hold hours (`InvoiceExpired`). There is no operator route and an API key cannot decide. The pending count is in Settings, Invoice approval; to see a pile-up across stores: `SELECT store_id, COUNT(*) AS waiting, MIN(created_at) AS oldest FROM invoices WHERE approval = 'pending' AND expires_at > (strftime('%s','now') * 1000) GROUP BY store_id` (it uses the partial index). |
| `Processing` and the merchant wants it settled now | none | **Not possible.** The status route only marks `Expired` invoices (`422 invoice-not-markable` otherwise), and there is no operator route. Wait for the chain, or let it expire into review. |

Never edit `invoices.status` in D1: it is a projection, writes are guarded by `state_version`, and the DO would disagree.

### Gap-limit lockout

**Symptoms.** Shoppers see `429 onchain-unavailable` ("temporarily unavailable") on `POST /checkout/:id/onchain`; merchants see `429 gap-limit-reached` from `POST .../activate`; the log has `wallet_gap_limit_reached`; `wallet-gap-limit` shows `canIssue: false`.

Cause (ADR 0005): no address is issued more than `wallet_gap_limit` indexes past the last confirmed payment. Addresses are never reissued, released ones included.

1. `curl -H "Authorization: token $KEY" $BASE/api/v1/stores/$STORE/wallet-gap-limit` and read `run`, `walletGapLimit`, `abandoned`, `headroom`, `overLimit`, `warning`.
2. If the cause is abuse (many reveals, no payments), look at `CHECKOUT_RATE_LIMIT_PER_IP` logs and consider the kill switch for `/checkout/*` while you clean up. The refusal protects the merchant: the wallet only scans up to its own gap limit.
3. To resume, **raise the gap limit in the merchant's wallet first** (Sparrow, Electrum, Ledger Live and others default to 20; set 100 or more) and confirm the wallet now scans that far, **then** `PUT $BASE/api/v1/stores/$STORE/wallet-gap-limit` with `{"walletGapLimit": <n>}` (`canmodifystoresettings`, integer 1 to 1000, logged as `audit.wallet_gap_limit_changed`; from the dashboard it needs a passkey or recovery-code confirmation). Raising it before the wallet scans that far makes payments invisible in the wallet (not lost: the keys still own them).
4. A confirmed payment at a higher index also moves the window forward by itself.
5. `overLimit: true` (typical right after migration 0007 on an old store) means no address is issued until a payment confirms or the limit is raised.

Lowering the limit takes effect immediately, so a leaked key with `canmodifystoresettings` could lock a store out (to 1) or hide payments (to 1000). Review `audit:` lines and keep that permission to few keys.

### Webhook receiver outage and redelivery

Delivery is at-least-once with the retry schedule `min(3600, 10 * 2^(attempts-1))` seconds after each failed attempt, 11 attempts in total (queue `max_retries = 10`), so roughly 2 hours 25 minutes of retries plus request time (10 s timeout each). After that the delivery row is `failed` (kept with its payload, newest 500 per webhook), `webhook.failed` is logged and the queue message goes to `opentill-webhooks-dlq`.

1. Confirm the receiver is back (`curl` it; it must return 2xx and verify both signatures).
2. List what failed: `GET /api/v1/stores/$STORE/webhooks/<webhookId>/deliveries?status=failed&limit=100` (`canviewstoresettings`; newest first; `counts` per status).
3. For each, `POST .../deliveries/<deliveryId>/redeliver` (`canmodifystoresettings`). It sends once, now, with a new `deliveryId`, `originalDeliveryId` and `isRedelivery: true`; ordering checks are skipped, so the receiver must apply only the highest `sequence` per invoice. Limits: 10 per minute per store (`WEBHOOK_REDELIVER_RATE_LIMIT_PER_STORE`; `429`, then wait `Retry-After`); a missing binding gives `503`. Rows from before migration 0009 have no payload (`409 delivery-not-redeliverable`), and so do rows pruned beyond 500.
4. Anything that cannot be redelivered: have the merchant **reconcile by GET** of the open invoices. The invoice state is always current there.
5. Nothing consumes the DLQ. Its messages are informational; the D1 rows are what redelivery uses.

**Do not disable a webhook (`enabled = 0`) to pause delivery.** A job whose store has no enabled, subscribed webhook is acked with nothing recorded, so those events are lost and cannot be redelivered. To stop traffic to a receiver, fix the receiver, or accept the retries.

### One dedicated wallet account per store

Each store needs its own wallet account, never used by another store, another deployment, a staging instance or
BTCPay Server, now or earlier. This holds at provisioning, at first connect from the dashboard and for every wallet
change. Systems that share an account key hand out the same addresses, so **one payment can settle two invoices**.
The code cannot detect it: the history check sees addresses that were paid, not ones shown elsewhere and still
unpaid (audit M-05). Tell merchants to create a new account for opentill and to use it for nothing else. If an
account turns out to be shared, set `stores.disabled = 1`, move the store to a never-used account, and check each
payment to the shared addresses against both systems' orders.

### Wallet change: watching and cancelling one (ADR 0011)

Merchants change their wallet themselves from the dashboard: an owner (with a fresh **passkey or recovery-code**
step-up; an email link is never enough) files the new wallet, approves it with a signature by the **current**
wallet's first address, then the change waits `WALLET_CHANGE_COOLDOWN_HOURS` (default 72, at least 24) and the cron
applies it. If the old wallet cannot sign, the owner can approve by email instead (again after a passkey or recovery
code); that path waits **at least 7 days and at least twice the cooldown** (so 168 h by default). Every owner is
emailed at each step (and 24 h before it applies), the store's webhooks get `StoreWalletChange*` events, and the
audit log records each step.

**A new passkey or recovery-code set is held for `NEW_FACTOR_HOLD_HOURS` (default 72, minimum 24; ADR 0011
amendment 2).** For that long it cannot be the factor for a wallet change request, the email approval of one,
removing a passkey, or **replacing** an existing set of recovery codes (`403 new-factor-hold`; the dashboard says why
and until when). It can sign in, enrol more passkeys, create webhooks and API keys, make the **first** set of recovery
codes, and cancel a change. A merchant who needs it sooner
confirms with an older passkey or an older recovery-code set. Existing sessions from before migration 0014 are asked
to confirm once more, which records the age.

**"This was not me".** The mail about a new passkey, and the mail about new recovery codes, each carry a link
(`/dashboard#notme=...`, valid for the hold time, once) that needs no sign-in. It removes the passkeys and recovery
codes added in the hold window, signs the user out everywhere, cancels the open wallet change of their stores and
mails every owner (audit action `security_not_me`). Tell merchants: if you get that mail and did not add the passkey,
use the link at once, then sign in with an older passkey and look at Security and Activity. If the link is gone or
expired, the operator does what the SQL below does.

The link is a **bearer link**: whoever can read the mailbox can use it, and it can remove the owner's fresh passkey
and codes. It adds no access by itself; an attacker who then enrols their own passkey through the email link ends in
the accepted baseline (a new passkey held for the hold time, then the 7-day email-approval wait, every step mailed to
every owner). Passkeys and codes older than the hold are never removed by it. Treat any "not me" report you did not
expect as a possible mailbox compromise: check Activity, and do not wait for the owner if a wallet change is open
(the report cancels open changes of the user's stores, but check).

An owner who has **no passkey** cannot request a wallet change (nor create webhooks or API keys): the dashboard
tells them to add a passkey first (Settings, Security), or to use a recovery code. The email link signs them in and
is enough to enrol that first passkey, nothing else. Whenever a passkey is added or removed, recovery codes are
made or used, an API key is created or revoked, or a webhook is created or changed, the user and the owners of
their stores get an email and an `audit_log` row.

**Nothing applies without a delivered alert.** An approved change is applied by the cron only when an alert email for
the request and for the approval was accepted by the email service for at least one owner (`request_alerted_at`,
`approval_alerted_at`). Otherwise the change is **held**: the cron retries the alerts every run, the dashboard shows
"No owner has been alerted by email yet", and the log has `wallet_change.not_alerted` and, once the cooldown is
over, `wallet_change.held_not_alerted` on every run. When a late alert finally goes out, the start moves back so
owners keep at least 24 h after it. Fix the email service (EMAIL binding, `EMAIL_FROM`, quota) or cancel the change.

**A change nobody expected is an account takeover until proven otherwise.** Any owner cancels it from Wallet
("Cancel this change": no step-up needed, so it is quick). If no owner can sign in, the operator cancels it:

```sql
-- what is open
SELECT id, store_id, status, requested_by, approved_by, approval_method, new_first_address,
       datetime(not_before / 1000, 'unixepoch') AS takes_effect
  FROM wallet_change_requests WHERE status IN ('pending', 'approved');
-- cancel (the cron never applies a cancelled request)
UPDATE wallet_change_requests SET status = 'cancelled', decided_at = <unix ms> WHERE id = '<request id>' AND status IN ('pending', 'approved');
INSERT INTO audit_log (at, store_id, action, detail) VALUES (<unix ms>, '<store>', 'wallet_change_cancelled', '{"by":"operator"}');
```

Then contain the account: revoke the attacker's sessions (`UPDATE sessions SET revoked_at = <ms> WHERE user_id
= '<user>' AND revoked_at IS NULL`), reset that user's sign-in (below), revoke API keys that may be exposed, and
read the store's audit log (`SELECT * FROM audit_log WHERE store_id = '<store>' OR user_id = '<user>' ORDER BY
id DESC`). Use `WALLET_CHANGE_REQUESTS_ENABLED = "false"` to stop all wallet changes on the deployment while you
investigate (connect and change answer 501, and the cron **holds** approved changes that are due instead of applying
them: `wallet_change.held_kill_switch` on every run. Turn the switch on again to let them apply, or cancel them).

Open email-approved requests that existed before migration 0014 now wait `approved_at + 168 h` (the migration moved
them; the cron also refuses to apply an email approval earlier). Check what is open right after deploying 0014 with
the first query above: `takes_effect` for an email approval is at least a week after its approval.

Alerts to watch: `wallet_change.apply_failed` (an approved change could not be applied: it stays approved
and is retried every cron run; usually the store's active wallet was changed by hand), `email.send_failed`
and `email.not_configured` (owners are NOT being alerted), `wallet_change.not_alerted`,
`wallet_change.held_not_alerted` and `wallet_change.held_kill_switch` (a change is on hold, see above), and every
`audit.wallet_change_*` line. API keys cannot change or disable a webhook (`403 dashboard-required`); they can create
and read webhooks. Webhooks are not the alert channel: the wallet alerts go to the owners by email whatever the
webhooks are subscribed to.

After a change applies: the old wallet row is retired, never deleted; invoices that already showed an old
address keep watching it and a late payment is still flagged on its invoice; the new wallet's indexes start at 0.
Going back to a wallet the store used before is refused (ADR 0005).

**Changing a wallet by hand** (only if the dashboard flow is unavailable): verify the request out of band on a
channel set up before the request, wait at least the cooldown and tell every owner, prepare the config with
`scripts/provision.mjs` code paths (`serializeWallet(parseWallet(...))`, AAD `<storeId>|wallets.encrypted_config|<walletId>`),
retire the old row first, then insert the new one (a moment with no wallet fails safe), and record it in
`audit_log`. Never reuse an earlier wallet of the store.

### Account recovery (operator only)

There is no support backdoor in the Worker. A user who lost every passkey **and** their recovery codes, and
cannot use email links (no email configured, or the mailbox is lost):

1. Verify the person out of band, on a channel set up before the request. Treat it as a takeover attempt until
   proven otherwise (ADDR-06): the request is exactly what an attacker would ask for.
2. `SESSION_PEPPER=... PUBLIC_BASE_URL=... node scripts/provision.mjs --user-id <id> --reset-access > reset.sql`
   (it removes the user's passkeys and recovery codes, ends their sessions, voids their open email and "this was not
   me" links, revokes the API keys they created, cancels the open wallet changes of the stores they own, writes an
   `operator_access_reset` audit row, and prints a new one-time invite link), review it, apply it with
   `wrangler d1 execute`.
3. Give the link to the person over the verified channel, **not** to their account mailbox (it works once and for 1 h).
   They sign in, register a passkey (the link is enough for that), then make new recovery codes.
   Their store memberships and the wallet are untouched. Tell the store's other owners, and the integrators of the
   revoked API keys (they need new keys). The cancelled changes are cancelled in D1 only: no mail is sent for them,
   and a later D1 restore to before the reset revives them, so cancel open changes again after any restore.

A user who still has email and a recovery code: "Email me a link", then confirm with the recovery code (a strong
step-up; the email link alone is not), then Settings, Security to add a new passkey. **The recovery path under the
new-factor hold:**
- With recovery codes that are older than `NEW_FACTOR_HOLD_HOURS`: sign in by email link, confirm with a recovery
  code, add a passkey. The new passkey is held for 72 h (it can sign in, but not file a wallet change); the aged
  recovery codes can confirm a wallet change at once, so nothing is blocked for the merchant. Generate a new set only
  when needed: the new set is held for 72 h as well.
- Without recovery codes (or with codes younger than the hold): sign in by email link, add a passkey (the link is
  enough for the first one), then make the first set of recovery codes at once (that is allowed in the hold window,
  and the codes are themselves held for 72 h as a factor); the wallet cannot be changed, and an existing set cannot
  be replaced, until the passkey (or codes) are 72 h old. This is the intended delay. If the merchant cannot wait, the operator path above applies after the out of
  band check. `NEW_FACTOR_HOLD_HOURS` is deployment-wide and cannot be set below 24.
- A brand-new owner **can** make the first recovery-code set right after enrolling the first passkey (a passkey is
  enough), so a lost only-passkey in the first 72 h still leaves a fallback for signing in and for webhooks and API
  keys; the codes cannot move the wallet until they are 72 h old. Tell them to keep the codes off the account mailbox.

**Provisioning and invites (the trust-on-first-use gap).** The first wallet connect on a store with no wallet is not
held (there is nothing to protect yet and no old wallet to ask). Prefer `scripts/provision.mjs` **with `--wallet`**,
so the wallet is set by the operator before the owner signs up; where that is not possible, connect the wallet right
after the owner's first sign-in and before the store is shared. Send invite and `--reset-access` links over a
**channel other than the account mailbox** (a messenger, a call): whoever reads the mailbox could otherwise use the
link. Apply the reset SQL and hand over the link at once; the hour counts from running the script (LOGINFIX-11).

### `SESSION_PEPPER` rotation

`wrangler secret put SESSION_PEPPER` with a new value signs every user out at once and voids open email links,
invite links and recovery codes (HMACs no longer match). Use it after a suspected leak of the secret or of a D1
copy together with it. Tell users to sign in again (passkeys keep working) and to generate new recovery codes. The audit `ip_hash` is keyed with the pepper too, so rows written before and after a rotation no longer correlate by IP.

### Audit log retention

`audit_log` is append-only: triggers refuse UPDATE, and DELETE of rows younger than 400 days. The cron deletes
older rows. Export it with `wrangler d1 export` (it is in D1) if you must keep it longer. The client IP is stored
as a 16-hex-character hash, the email of the acting user is joined at read time.

### `WALLET_ENC_KEY` rotation

`scripts/rotate-wallet-key.mjs` re-encrypts, offline, every ciphertext kept under the key: `wallets.encrypted_config`,
`wallet_change_requests.encrypted_config` and `webhooks.encrypted_secret`, each with its own AAD. There is no dual-key
period: the service is paused for the minutes the swap takes. From `apps/worker`:

1. Set `MAINTENANCE="1"` and `WALLET_CHANGE_REQUESTS_ENABLED="false"`, deploy. Invoices, reveals and wallet changes stop;
   webhooks that fail in the window are retried by the queue.
2. Make a new key (`openssl rand -base64 32`) and back it up offline **before** going on.
3. `npx wrangler d1 execute opentill --remote --json --command "$(node ../../scripts/rotate-wallet-key.mjs --query)" > rows.json`
4. `OLD_WALLET_ENC_KEY=... NEW_WALLET_ENC_KEY=... node ../../scripts/rotate-wallet-key.mjs rows.json > rotate.sql`.
   It prints nothing if any row does not decrypt with the old key. Review the counts it reports.
5. `npx wrangler d1 execute opentill --remote --file rotate.sql`, then at once
   `npx wrangler secret put WALLET_ENC_KEY` with the new key. Webhook deliveries that fail in this gap are retried
   by the queue (about 2.4 h of retries in all), so keep the gap to minutes.
6. Export again as in step 3 (to `rows-after.json`) and run
   `NEW_WALLET_ENC_KEY=... node ../../scripts/rotate-wallet-key.mjs --verify rows-after.json`. It must report every
   row. `GET /health/config` must be `200` too, but it checks only the newest wallet. A row that `--verify` names
   was changed between the export and the apply: run steps 3 to 5 again for it with the same keys swapped in place
   (old = the key it still decrypts with).
7. Clear `MAINTENANCE` and `WALLET_CHANGE_REQUESTS_ENABLED`, deploy. Delete `rows.json` and `rotate.sql` (ciphertext
   only, but with the old key they decrypt everything). Retire the old key's backup once a D1 backup made after the
   rotation exists: older backups still need the old key.

Each UPDATE applies only if the row still holds the exported ciphertext, so a row changed in between keeps the old
ciphertext and fails to decrypt afterwards; that is why step 1 pauses the service. The rotation is recorded in the
audit log (`operator_wallet_key_rotated`). Rotate after a suspected leak of the key. The exposure of a leak is
**privacy of the stored xpubs and the webhook secrets**; funds cannot be spent (watch-only, ADR 0001). Also issue new
webhook secrets to merchants and treat the xpubs as disclosed.

### `WALLET_ENC_KEY` loss

If the key is lost and no backup exists, nothing stored can be decrypted. Invoices and reveals are refused and
`/health/config` is red (O-08), so no address goes out wrong. Recovery:

1. Keep `MAINTENANCE="1"`. Put a new key in place (`wrangler secret put WALLET_ENC_KEY`) and back it up offline.
   `/health/config` stays red, and every store's invoices are refused, until the first store has connected a new
   account: the check reads the newest wallet row, retired or not.
2. For every store, have the owner connect a **new account** of their wallet. Never reconnect the old account: the
   service can no longer read the old wallet to refuse it, and its indexes would restart at 0, so addresses already
   shown would be issued again. Retire the old rows first:
   `UPDATE wallets SET retired_at = <now ms> WHERE retired_at IS NULL;` and cancel open changes:
   `UPDATE wallet_change_requests SET status = 'cancelled', decided_at = <now ms> WHERE status IN ('pending', 'approved');`
3. Re-create every webhook (its secret is gone) and give the merchant the new secret.
4. Open invoices that already had an address keep being watched by their Durable Object, which holds the address in
   clear, so payments to them are still recorded.

## Backup and restore

What is where:

| Data | Where | Backed up by |
|---|---|---|
| users, stores, API key hashes, wallets, invoices (projection), webhooks, deliveries | D1 | `wrangler d1 export`, D1 Time Travel |
| Invoice records (source of truth for in-flight invoices), allocator state, header chain | Durable Object storage | **nothing in this repo** |
| `WALLET_ENC_KEY`, `TURNSTILE_SECRET` | Worker secrets (cannot be read back) | your offline vault |
| Config and code | git | git |
| Fiat rates | KV | not needed; the cron refreshes them |

**Export on a schedule** (from a CI job or an operator machine, not the Worker):

```sh
npx wrangler d1 export opentill --remote --output backup-$(date -u +%Y%m%dT%H%M%SZ).sql
```

Treat the file as sensitive (encrypted wallet configs, key hashes, webhook secrets in ciphertext, invoice metadata). Encrypt it at rest and keep it away from the vault holding `WALLET_ENC_KEY`: together they decrypt everything.

**Time Travel** gives point-in-time restore of the D1 database for a limited window **(verify the window for your plan)**:

```sh
npx wrangler d1 time-travel info opentill
npx wrangler d1 time-travel restore opentill --timestamp=<unix or RFC3339>   # or --bookmark=<id>; verify flags
```

A restore overwrites the database: **note the bookmark that `restore` prints so you can undo it**.

### A restore rewinds security decisions: do this around every restore

D1 goes back in time; Durable Objects do not. A restore brings back revoked
sessions and API keys, used email links and recovery codes, removed passkeys and
members, enabled stores that had been disabled, and old wallet rows and
wallet-change requests. Follow the steps in this order.

**Before the restore**

1. Set `MAINTENANCE = "1"` **and** `WALLET_CHANGE_REQUESTS_ENABLED = "false"`, deploy, and confirm that a new invoice
   answers 503.
2. Rotate `SESSION_PEPPER` (`npx wrangler secret put SESSION_PEPPER`). Sessions and email links that the restore brings
   back are then useless from the first moment. Passkeys keep working; API keys are not affected. Back up the new value.
3. Save what you must compare with or re-apply afterwards, from the database as it is now (or from `audit.*` log lines
   if it cannot be read). With `<ms>` the restore point in unix milliseconds:

   ```sql
   SELECT * FROM audit_log WHERE at >= <ms> ORDER BY id;  -- passkey_removed, wallet_*, security_not_me, webhook_*
   SELECT id, name, disabled FROM stores;
   SELECT id, user_id FROM passkeys;
   SELECT user_id, store_id, role FROM memberships;
   SELECT id, store_id, url, enabled, events FROM webhooks;
   ```

**After the restore, with both switches still as in step 1**

4. If the restore point is older than a migration, apply it (`npx wrangler d1 migrations apply DB --remote`).
5. **At once** (until then revived API keys work for everything `MAINTENANCE` does not stop), from `apps/worker`:

   ```sh
   npx wrangler d1 execute opentill --remote --file ../../scripts/after-restore.sql
   ```

   It cancels open wallet changes, revokes every session and API key, voids every email link and challenge, deletes
   all recovery codes and **disables every store**. Run it once: running it again later disables the stores you have
   enabled and cancels the changes filed since. Check that both of these return nothing:

   ```sql
   SELECT id FROM wallet_change_requests WHERE status IN ('pending', 'approved');
   SELECT id FROM stores WHERE disabled = 0;
   ```

6. By hand, from what you saved: delete passkeys that had been removed (`DELETE FROM passkeys WHERE id = '<id>'`; compare
   the two passkey lists, but a passkey added after the restore point is simply gone), delete removed memberships, and
   correct webhooks and store limits that had been changed. Do this **before** step 7: a revived passkey of a removed
   or compromised device could file a wallet change.

**Moving wallets, then going live**

`WALLET_CHANGE_REQUESTS_ENABLED = "false"` also turns off wallet **connect** and change, and `MAINTENANCE` holds the
apply of an approved change, so wallets cannot be moved while the switches are on. The per-store `disabled` flag is
what keeps addresses back during the move: a disabled store issues none, but its owners can still sign in, connect a
wallet and change it, and the cron still applies the change.

7. Set `WALLET_CHANGE_REQUESTS_ENABLED` back (remove it or `"true"`) and `MAINTENANCE = "0"`, and deploy. Every store
   is still disabled: do not enable any yet.
8. Decide per store. It **must move** to a **never-used** wallet account if its wallet was connected or changed after the
   restore point, if you cannot tell, or if Durable Object storage was lost too. Otherwise compare its first address in
   the dashboard with the merchant's wallet; if it matches, go to step 10.
9. Move it. An owner signs in (passkey, or an email link) and either **connects** the new wallet (store with none) or
   files a **change** and approves it. A change waits its cooldown (at least 24 h by signature, 7 days by email) before
   the cron applies it; the store stays disabled for all of it. The usual rules apply: a strong step-up, and for a
   change a passkey older than the new-factor hold. Recovery codes are gone: an owner without a passkey enrols one
   through an email link or a [`--reset-access` invite](#account-recovery-operator-only), and it is held for 72 h
   before it can file a change. If that is not possible, use [Changing a wallet by hand](#wallet-change-watching-and-cancelling-one-adr-0011).
10. When the dashboard shows the expected first address and no change is open, enable that store:
    `UPDATE stores SET disabled = 0 WHERE id = '<store>';`. Leave stores that were disabled before the incident disabled.
11. The owners make new API keys (dashboard) for their shops and new recovery codes. Check `wallet-gap-limit` and send
    one small test invoice per store.

The allocator keeps its own memory per wallet: a wallet it has seen continues where it stopped, a replaced wallet is
refused (`wallet_rolled_back`), and a change that was cancelled through the app is not applied
(`wallet_change.revived_refused`). **This does not help if Durable Object storage was lost too, or the Worker is a new
deployment, or the wallet is used elsewhere.** Then only a never-used wallet account is safe: the history check sees
addresses that were paid, not ones that were shown and not yet paid. A change cancelled by `after-restore.sql` is
cancelled in D1 only: after another restore, run it again.

**Restore from an export into a fresh database:**

```sh
npx wrangler d1 create opentill-restored
npx wrangler d1 execute opentill-restored --remote --file backup-<ts>.sql   # verify: large files may need splitting
# put the new database_id in wrangler.toml (keep both switches from step 1), `npm run preflight`, then
npx wrangler d1 migrations list DB --remote    # confirm all 0001..0018 are recorded (the export includes d1_migrations)
npx wrangler d1 execute DB --remote --file ../../scripts/after-restore.sql   # step 5, before the Worker uses this database
npx wrangler deploy
```

**What does not come back.** A D1 restore does not restore Durable Object state, and the two can then disagree:
- Greenfield `GET` reads the invoice from its DO, so API answers stay current; D1 rows may lag until the DO next commits a change (D1 writes are guarded by `state_version <= v`, so a stale snapshot never overwrites a newer one).
- Invoices created after the restore point lose their D1 row, but their Durable Objects still hold them. A row is
  rebuilt from the object the first time the invoice is read through the API (`GET /api/v1/stores/{storeId}/invoices/{id}`,
  with the store's key) or one of its webhooks is sent; each rebuild logs `invoice.row_restored`. The rebuilt row has
  the original amount, currency, metadata and creation time for invoices created by this version or later; older ones
  get the amount in BTC, empty metadata and the rebuild time as creation time (`fromCreation: false` in the log).
  Invoices listed by the API stay missing until one of those happens: ask the merchant's shop to read its open
  invoices by id. If the object is gone too, the webhook is still sent once, recorded without the invoice reference,
  and logs `webhook.invoice_row_missing`: reconcile those with the merchant from the chain and the payloads (audit O-05).
  Rebuilt rows carry the rebuild time as `address_assigned_at` (and `address_released_at`). Listings, dashboards
  and counts read D1 and stay short until every missing invoice has been read: there is no bulk rebuild and no
  alert for rows still missing (ADR 0014).
- Run `wallet-gap-limit` for every store after a restore.
- Reconciler warning `watched invoices have no Durable Object state` means D1 knows invoices the DOs do not (a restore forward, or DO loss); decide per invoice with the merchant using the chain.
- The header chain is public data and re-syncs from the checkpoint.

Whether Durable Object storage itself can be snapshotted or restored through any route in this Worker: **no, not determinable beyond the platform's own features**; nothing in the code calls them.

Do a restore drill (export, restore to a scratch database, run a read-only check) before mainnet and after any schema change.

## Kill switch

`MAINTENANCE = "1"` stops invoice creation, address reveal, activation and applying wallet changes for the whole
deployment; `stores.disabled = 1` stops one store. Commands and exact behaviour:
[launch-controls.md, section 1](launch-controls.md#1-kill-switch-rev-36). The switch fails closed: unset, empty, `0`, `false`, `off` or `no`
are off, and any other value (a typo included) is on, so a stale or mistyped value stops all of the above. Confirm with a
request that must answer 503 (or 200 when off).

If the switch cannot be deployed, a WAF rule blocking `POST` to `/checkout/*` and `/api/v1/stores/*/invoices` is a
stop-gap (it does not cover a `*.workers.dev` hostname), as is revoking API keys.

**What keeps running (and should):** the cron, header-chain sync, every invoice alarm, the outbox, the webhook consumer. Payments to addresses already handed out are still detected, verified and settled.

**What not to do:**
- Do not delete the Worker or a Durable Object class (destroys invoice state, allocator state and the header chain), and do not roll back past a DO migration tag.
- Do not disable webhooks to quiet a receiver: events are dropped, not queued.
- Do not set `HEADER_CHAIN_RESET` as a way to "restart" the chain; it re-syncs from the checkpoint and is for recovery only.

### Shop page

`shop.buy_refused` (a warn or error log line, see the reasons below) means a shopper's purchase on a `/shop/<slug>` page was refused by invoice creation, for example `rate-unavailable` for a fiat-priced store. The shopper sees "cannot be bought right now". Shop invoices carry `metadata.source = "shop"` in the API and webhooks. The shop has its own invoice-creation counter, so it cannot use up the owner's API budget.

Shop page events (all `shop.buy_refused`, with a `reason`): `rate-unavailable` (error: a fiat store has no usable
exchange rate, so the shop sells nothing until rates recover), `currency-changed` (error: the store currency changed
after the price list was published; the owner must publish the shop again), `approval-queue-full` (warn: 25 shop
invoices already wait for manual approval), or the invoice-creation error code (warn).

Payment requests log `payment_request.buy_refused` with the same `reason` values as the shop (`rate-unavailable`, `currency-changed`, `approval-queue-full`, or the invoice error code). Their invoices carry `metadata.source = "payment-request"` and `metadata.paymentRequestId`.
Alert on `payment_request.buy_refused` and `shop.buy_refused` with `reason = rate-unavailable` or `currency-changed`: both mean the public page sells nothing until someone acts (rates recover, or the owner saves the page or request again).
