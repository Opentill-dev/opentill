# ADR 0009: Invoice outbox, self-healing alarms and webhook delivery

Status: accepted (code audit #1: CODE-03, CODE-13, CODE-16; design audit
DO-02, DO-03, WH-01, WH-02, RATE-01)

## Context

The invoice Durable Object wrote its new state, then updated D1, then enqueued
the webhook. If D1 or the queue failed, the alarm's retry saw no change and
skipped both: D1 stayed stale and `InvoiceSettled` was never sent. An alarm
that threw stopped re-arming, and nothing restarted it. The queue consumer
acked every job without delivering it, and rates carried no timestamp.

## Decision

- **Source of truth.** Durable Object storage holds the invoice record, with a
  `version` that increments on every committed change.
- **Outbox.** A transition writes the new record and its outbox entries in one
  storage put. Entries are delivered in order and removed only after success;
  every entry is idempotent:
  - `d1`: `UPDATE invoices SET ..., state_version = v WHERE id = ? AND
    state_version <= v`, so old snapshots never overwrite newer ones.
  - `webhook`: a queue message with a stable event id
    (`<invoiceId>:<version>:<type>`).
  - `markUsed` / `release`: allocator operations, idempotent. They follow the
    D1 entry that records the same fact, so an allocator rebuilt from D1
    agrees.
- **Alarms.** The alarm drains the outbox, checks the chain, drains again, and
  in `finally` re-arms from stored state (`nextCheckAt`, never incremental),
  with exponential backoff after failures (5 s base for the outbox, the poll
  interval otherwise, capped at 30 min). When nothing is left to watch, the
  DO sets D1 `watching = 0` and stops.
- **Stale writes (CODE-16).** The alarm reads the record, does its network
  I/O, re-reads it, and discards its observation if the version changed in
  between (e.g. the merchant marked the invoice meanwhile).
- **Reconciler (cron, every 5 min).** Invoices with `watching = 1` whose
  `last_checked_at` is older than 15 minutes are nudged with `ensureAlarm()`,
  which re-arms from stored state if no alarm is set. The DO refreshes
  `last_checked_at` at most every 5 minutes.
- **Webhooks (queue consumer).** For each enabled webhook of the store that
  subscribes to the event type, POST a BTCPay-compatible body
  (`deliveryId`, `webhookId`, `originalDeliveryId`, `isRedelivery`, `type`,
  `timestamp`, `storeId`, `invoiceId`, `metadata` and the event fields
  `overPaid`, `manuallyMarked`, `partiallyPaid`, `afterExpiration`) with:
  - `BTCPay-Sig: sha256=<hex HMAC-SHA256(UTF8(secret), body)>`, the format in
    BTCPay's Greenfield webhook documentation, for plugin compatibility;
  - `Opentill-Sig: t=<unix seconds>,v1=<hex HMAC-SHA256(secret,
    "<t>.<deliveryId>.<body>")>`, so receivers can reject replays (WH-01).
  The delivery id is derived from (event id, webhook id), so retries and
  duplicate queue messages reuse it; `webhook_deliveries` records each attempt
  and a delivered one is never sent again. Only https URLs with a public
  hostname are called, redirects are not followed (WH-02). A message is acked
  only when every delivery succeeded or is permanently impossible; otherwise
  `msg.retry()` with backoff. The last attempt is recorded as `failed`.
- **Rates.** The cron stores `{ rate, sources, fetchedAt }` per currency in KV,
  only when mempool.space and Coinbase agree within 2%. Pricing refuses a rate
  older than 10 minutes or without a timestamp (fail closed for that
  currency).

## Consequences

- D1 and webhooks are eventually consistent with the DO, but never lose a
  transition. Receivers may see a webhook more than once and must dedupe by
  `deliveryId` (stable per event and webhook) or re-fetch the invoice.
- Greenfield reads of an invoice come from the DO, so they are current even
  while the outbox is still draining.
- After `max_retries` the queue message goes to the dead-letter queue
  (`opentill-webhooks-dlq`, wrangler.toml); its deliveries stay `failed` in
  `webhook_deliveries`.
- Webhook secrets are encrypted with `WALLET_ENC_KEY` (AAD bound to the row).
  Managing webhooks (create, rotate) is not part of this change.

## Addendum: ordering, dead letters, redelivery, reconciler selection (REV-08, REV-09)

- **Ordering.** Delivery stays at-least-once and not strictly ordered across
  retries. Every body carries `sequence` and every request an
  `Opentill-Sequence` header: the invoice state version of the event, which
  only grows. The consumer skips an event for a (webhook, invoice) once an event
  with a higher version was delivered (`webhook.superseded` log line), so a
  retried `InvoiceProcessing` is not sent after `InvoiceSettled`. In-flight
  deliveries can still cross, so receivers should apply only the highest
  sequence seen per invoice, or re-fetch the invoice. `BTCPay-Sig` is unchanged
  (the body gained a field, the HMAC is still over the raw body).
- **Dead letters.** A delivery that fails on its last attempt is `failed` in
  `webhook_deliveries` with its job payload (migration 0009), capped at 500
  failed rows per webhook (oldest pruned). The queue message goes to a
  dead-letter queue binding. `webhook.failed`, `webhook.delivered` and
  `webhook.superseded` are logged as JSON lines for log-based metrics and
  alerts; `GET /api/v1/stores/:storeId/webhooks/:webhookId/deliveries` shows
  recent deliveries and per-status counts (needs `canviewstoresettings`).
- **Redelivery.** `POST /api/v1/stores/:storeId/webhooks/:webhookId/deliveries/:deliveryId/redeliver`
  (needs `canmodifystoresettings`, store-scoped, rate limited per store, fails
  closed) re-sends one recorded delivery once, now, with a new `deliveryId`,
  `originalDeliveryId` set and `isRedelivery: true`. Rows written before 0009
  have no payload and return 409.
- **Reconciler selection.** Unassigned invoices (no address) have one alarm and
  are excluded unless long past expiry and still watched. Candidates are taken
  oldest check first, at most 200 per tick; nudged and failed invoices get
  `last_checked_at = now` so the set rotates and a poison invoice cannot block it.
