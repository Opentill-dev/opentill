// Webhook delivery (Queue consumer), audit CODE-13, ADR 0009.
//
// Each message is one committed invoice event. For every enabled webhook of
// the store that subscribes to the event type, POST a BTCPay-compatible body
// signed with `BTCPay-Sig` (and `Opentill-Sig`, WH-01). Every attempt is
// recorded in `webhook_deliveries` under a stable delivery id, so a retried
// message skips deliveries that already succeeded. A message is acked only
// when every delivery succeeded (or is permanently impossible, e.g. a refused
// URL); otherwise it is retried with backoff. Failures are never acked.
//
// Ordering (REV-08): delivery is at-least-once and, across retries, not
// ordered. Every body carries `sequence` (and the `Opentill-Sequence` header):
// the invoice state version of the event, which only grows. The consumer also
// skips an event for a (webhook, invoice) once a newer-version event was
// delivered, so a retried InvoiceProcessing cannot land after InvoiceSettled.
// Concurrent in-flight deliveries can still cross, so receivers should apply
// only the highest sequence they have seen per invoice.
//
// Dead letters: a delivery that fails on its last attempt stays `failed` in
// `webhook_deliveries` (capped per webhook) with its job payload, and the
// queue message goes to the dead-letter queue (wrangler.toml). A merchant
// re-sends one with `redeliver` (POST .../deliveries/:id/redeliver).
//
// Alerting: giving up also marks the webhook (`gave_up_since`, `gave_up_last`), which GET /health/webhooks reads.
//
// Redeliveries (REV-39) never rewrite the original row: each is one row in
// `webhook_redeliveries`. A failed redelivery cannot turn a delivered row into
// `failed` (which would also hide it from the ordering check); a successful one
// does mark a `failed` row `delivered`, because the receiver now has the event.
//
// Signatures (WH-01, REV-39): `Opentill-Sig` is unchanged and signs the EVENT
// time (`t` is when the transition committed, so on a retry it can be hours
// old: do not apply a replay window to it). `Opentill-Delivery-Sig` has the
// same format but `t` is the time of THIS send: apply the replay window there.
import {
  btcpaySignature,
  type GreenfieldEventType,
  type StoreEventType,
  BTCPAY_SIG_HEADER,
  checkWebhookUrl,
  deliveryIdFor,
  opentillSignature,
  storeEventBody,
  OPENTILL_DELIVERY_SIG_HEADER,
  OPENTILL_SEQUENCE_HEADER,
  OPENTILL_SIG_HEADER,
  parseAllowedPorts,
  webhookBody,
  webhookWants,
} from '@opentill/core';
import { decryptConfig } from './crypto';
import { webhookSecretAad, type Env, type WebhookJob } from './env';
import { logEvent } from './log';
import { notifyByEmail } from './payment-email';

/** Queue max_retries (wrangler.toml) + the first attempt. */
export const MAX_DELIVERY_ATTEMPTS = 11;
const TIMEOUT_MS = 10_000;
/** Failed (dead-letter) delivery rows kept per webhook; the oldest are pruned. */
export const MAX_FAILED_DELIVERIES_PER_WEBHOOK = 500;
/**
 * How long `/health/webhooks` stays red for a webhook that began giving up, and how long without a give-up
 * before the next one counts as new. A receiver that stays broken therefore alerts once, not for ever.
 */
export const WEBHOOK_ALERT_WINDOW_MS = 24 * 3600_000;

/** Whether some webhook began giving up within the window and still has a failed delivery. Reads by index only. */
export const WEBHOOK_ALERT_SQL = `SELECT 1 AS n FROM webhooks w
  WHERE w.gave_up_since > ?
    AND EXISTS (SELECT 1 FROM webhook_deliveries d WHERE d.webhook_id = w.id AND d.status = 'failed')
  LIMIT 1`;

/** One structured log line per notable event, for log-based metrics and alerts. */
const metric = (name: string, fields: Record<string, unknown>) =>
  console.log(JSON.stringify({ level: 'info', event: name, metric: name, ...fields }));

export const retryDelaySeconds = (attempts: number): number => Math.min(3600, 10 * 2 ** Math.max(0, attempts - 1));

interface WebhookRow {
  id: string;
  url: string;
  encrypted_secret: string;
  events: string;
}

type DeliveryOutcome = 'delivered' | 'retry' | 'gave-up' | 'superseded';

interface DeliveryResult {
  outcome: DeliveryOutcome;
  httpStatus: number | null;
  error: string | null;
  deliveryId: string;
}

/** Deliver one job to all subscribed webhooks. True when nothing is left to retry. */
export async function deliverJob(env: Env, job: WebhookJob, attempt: number, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const hooks = await env.DB.prepare('SELECT id, url, encrypted_secret, events FROM webhooks WHERE store_id = ? AND enabled = 1')
    .bind(job.storeId)
    .all<WebhookRow>();
  const subscribed = (hooks.results ?? []).filter((h) => webhookWants(h.events, job.type));
  if (subscribed.length === 0) return true;

  let { metadata, rowMissing } = await invoiceMetadata(env, job);
  if (rowMissing) {
    // O-05: rebuild the row from the invoice object, which outlives a D1 restore, then read it again.
    try {
      if ((await env.INVOICE.get(env.INVOICE.idFromName(job.invoiceId)).restoreRow(job.storeId)) !== 'none') ({ metadata, rowMissing } = await invoiceMetadata(env, job));
    } catch (err) {
      logEvent('error', 'invoice.row_restore_failed', { invoiceId: job.invoiceId, storeId: job.storeId, message: (err as Error).message });
    }
  }
  if (rowMissing) {
    // After a D1 restore the invoice object can outlive its row (audit O-05). The event is still sent, but its
    // delivery is recorded without the row (the foreign key would refuse it, and the job would be POSTed again on
    // every retry). Only reached when the invoice object could not rebuild the row (above). A merchant redelivery
    // of such an event carries empty metadata.
    logEvent('error', 'webhook.invoice_row_missing', { invoiceId: job.invoiceId, storeId: job.storeId, eventId: job.eventId });
  }

  let done = true;
  for (const hook of subscribed) {
    const { outcome } = await deliverOne(env, job, hook, metadata, { final: attempt >= MAX_DELIVERY_ATTEMPTS, rowMissing }, fetchImpl);
    if (outcome === 'retry') done = false;
  }
  return done;
}

/** The invoice's metadata for its events; store events (ADR 0011) have none. `rowMissing`: an invoice event with no row. */
async function invoiceMetadata(env: Env, job: WebhookJob): Promise<{ metadata: Record<string, unknown>; rowMissing: boolean }> {
  if (job.kind === 'store') return { metadata: {}, rowMissing: false };
  const invoice = await env.DB.prepare('SELECT metadata FROM invoices WHERE id = ? AND store_id = ?')
    .bind(job.invoiceId, job.storeId)
    .first<{ metadata: string }>();
  return invoice ? { metadata: JSON.parse(invoice.metadata) as Record<string, unknown>, rowMissing: false } : { metadata: {}, rowMissing: true };
}

interface DeliverOptions {
  /** No further retry follows a failure: record it as `failed`. */
  final: boolean;
  /** Merchant redelivery: skips the ordering check and sends a new delivery id. */
  redeliveryOf?: string;
  /** The invoice has no D1 row (O-05): the delivery row is written without the invoice reference. */
  rowMissing?: boolean;
}

async function deliverOne(
  env: Env,
  job: WebhookJob,
  hook: WebhookRow,
  metadata: Record<string, unknown>,
  opts: DeliverOptions,
  fetchImpl: typeof fetch,
): Promise<DeliveryResult> {
  const rowId = deliveryIdFor(job.eventId, hook.id);
  // A redelivery goes out under a fresh id (BTCPay: originalDeliveryId links it); the row stays one. The id comes
  // from a random UUID, not the clock: two redeliveries in the same millisecond must not collide on
  // webhook_redeliveries.id. Same shape as every delivery id (32 hex characters).
  const deliveryId = opts.redeliveryOf ? deliveryIdFor(`${job.eventId}|redelivery|${crypto.randomUUID()}`, hook.id) : rowId;
  const result = (outcome: DeliveryOutcome, httpStatus: number | null = null, error: string | null = null): DeliveryResult => ({
    outcome, httpStatus, error, deliveryId,
  });

  if (!opts.redeliveryOf) {
    const prior = await env.DB.prepare('SELECT status FROM webhook_deliveries WHERE id = ?').bind(rowId).first<{ status: string }>();
    if (prior?.status === 'delivered') return result('delivered');
  }
  if (!opts.redeliveryOf && job.kind !== 'store') {
    // Rows recorded without the invoice reference (O-05) are found by their event id, which starts with the invoice id.
    const newer = await (opts.rowMissing
      ? env.DB.prepare(
          `SELECT 1 AS n FROM webhook_deliveries
            WHERE webhook_id = ? AND invoice_id IS NULL AND event_id LIKE ? AND status = 'delivered' AND event_version > ? LIMIT 1`,
        ).bind(hook.id, `${job.invoiceId}:%`, job.version)
      : env.DB.prepare(
          `SELECT 1 AS n FROM webhook_deliveries
            WHERE webhook_id = ? AND invoice_id = ? AND status = 'delivered' AND event_version > ? LIMIT 1`,
        ).bind(hook.id, job.invoiceId, job.version)
    ).first();
    if (newer) {
      metric('webhook.superseded', { webhookId: hook.id, invoiceId: job.invoiceId, eventId: job.eventId });
      return result('superseded');
    }
  }

  const record = async (status: 'delivered' | 'pending' | 'failed', httpStatus: number | null, error: string | null) => {
    const now = Date.now();
    if (opts.redeliveryOf) {
      // A redelivery is its own attempt row (REV-39); the original row is only ever upgraded.
      await env.DB.prepare(
        `INSERT INTO webhook_redeliveries (id, delivery_id, webhook_id, status, http_status, last_error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(deliveryId, rowId, hook.id, status === 'delivered' ? 'delivered' : 'failed', httpStatus, error, now)
        .run();
      if (status === 'delivered') {
        await env.DB.prepare(
          `UPDATE webhook_deliveries SET status = 'delivered', http_status = ?, last_error = NULL, delivered_at = ?
            WHERE id = ? AND status <> 'delivered'`,
        )
          .bind(httpStatus, now, rowId)
          .run();
        // Nothing left undelivered: the alert is over and the next give-up is a new one.
        await env.DB.prepare(
          `UPDATE webhooks SET gave_up_since = NULL, gave_up_last = NULL
            WHERE id = ? AND NOT EXISTS (SELECT 1 FROM webhook_deliveries WHERE webhook_id = ? AND status = 'failed')`,
        )
          .bind(hook.id, hook.id)
          .run();
        metric('webhook.redelivered', { webhookId: hook.id, invoiceId: job.invoiceId, eventId: job.eventId, deliveryId });
      } else {
        metric('webhook.redelivery_failed', { webhookId: hook.id, invoiceId: job.invoiceId, eventId: job.eventId, deliveryId, httpStatus, error });
      }
      return;
    }
    const upsert = env.DB.prepare(
      `INSERT INTO webhook_deliveries (id, webhook_id, invoice_id, event_type, event_id, status, attempts, http_status, last_error, created_at, delivered_at, event_version, payload)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, attempts = webhook_deliveries.attempts + 1,
         http_status = excluded.http_status, last_error = excluded.last_error, delivered_at = excluded.delivered_at,
         event_version = excluded.event_version, payload = excluded.payload
       WHERE webhook_deliveries.status <> 'delivered'`,
    )
      .bind(rowId, hook.id, job.kind === 'store' || opts.rowMissing ? null : job.invoiceId, job.type, job.eventId, status, httpStatus, error, now, status === 'delivered' ? now : null, job.version, JSON.stringify(job));
    if (status === 'failed') {
      // One transaction: after the last attempt nothing runs again, so the row and the alert mark go together.
      await env.DB.batch([
        upsert,
        env.DB.prepare(
          `UPDATE webhooks SET gave_up_since = CASE WHEN gave_up_last > ? THEN gave_up_since ELSE ? END, gave_up_last = ? WHERE id = ?`,
        ).bind(now - WEBHOOK_ALERT_WINDOW_MS, now, now, hook.id),
      ]);
    } else {
      await upsert.run();
    }
    if (status === 'failed') {
      metric('webhook.failed', { webhookId: hook.id, invoiceId: job.invoiceId, eventId: job.eventId, httpStatus, error });
      // Cap the dead-letter set per webhook; the newest failures are kept.
      await env.DB.prepare(
        `DELETE FROM webhook_deliveries WHERE webhook_id = ? AND status = 'failed' AND id NOT IN (
           SELECT id FROM webhook_deliveries WHERE webhook_id = ? AND status = 'failed' ORDER BY created_at DESC, id LIMIT ?)`,
      )
        .bind(hook.id, hook.id, MAX_FAILED_DELIVERIES_PER_WEBHOOK)
        .run();
    } else if (status === 'delivered') {
      metric('webhook.delivered', { webhookId: hook.id, invoiceId: job.invoiceId, eventId: job.eventId });
    }
  };

  const urlError = checkWebhookUrl(hook.url, { allowedPorts: parseAllowedPorts(env.WEBHOOK_ALLOWED_PORTS) });
  if (urlError) {
    await record('failed', null, urlError);
    return result('gave-up', null, urlError);
  }

  // A secret that cannot be read is a failed attempt like any other: recorded, so a message that ends in the
  // dead-letter queue leaves a `failed` row (final audit O-07), and the store's other webhooks still get theirs.
  let secret: string;
  try {
    secret = await decryptConfig(env.WALLET_ENC_KEY, hook.encrypted_secret, webhookSecretAad(job.storeId, hook.id));
  } catch {
    const reason = 'the webhook secret could not be read';
    logEvent('error', 'webhook.secret_unreadable', { webhookId: hook.id, eventId: job.eventId });
    await record(opts.final ? 'failed' : 'pending', null, reason);
    return result('retry', null, reason);
  }
  const timestamp = Math.floor(job.timestamp / 1000);
  const body =
    job.kind === 'store'
      ? storeEventBody({
          deliveryId,
          webhookId: hook.id,
          type: job.type as StoreEventType,
          timestamp,
          storeId: job.storeId,
          data: job.store ?? {},
          ...(opts.redeliveryOf ? { originalDeliveryId: rowId } : {}),
        })
      : webhookBody({
          deliveryId,
          webhookId: hook.id,
          type: job.type as GreenfieldEventType,
          timestamp,
          storeId: job.storeId,
          invoiceId: job.invoiceId,
          metadata,
          data: job.data,
          paymentMethodId: 'BTC-CHAIN',
          sequence: job.version,
          originalDeliveryId: opts.redeliveryOf ? rowId : undefined,
        });

  let httpStatus: number | null = null;
  let error: string | null = null;
  try {
    const sentAt = Math.floor(Date.now() / 1000);
    const res = await fetchImpl(hook.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Opentill-Webhooks',
        [BTCPAY_SIG_HEADER]: btcpaySignature(secret, body),
        [OPENTILL_SIG_HEADER]: opentillSignature(secret, timestamp, deliveryId, body),
        [OPENTILL_DELIVERY_SIG_HEADER]: opentillSignature(secret, sentAt, deliveryId, body),
        [OPENTILL_SEQUENCE_HEADER]: String(job.version),
      },
      body,
      redirect: 'manual', // never follow redirects (WH-02)
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    httpStatus = res.status;
    if (res.status >= 200 && res.status < 300) {
      await record('delivered', httpStatus, null);
      return result('delivered', httpStatus);
    }
    error = `HTTP ${res.status}`;
  } catch (err) {
    error = (err as Error).message.slice(0, 200);
  }
  await record(opts.final ? 'failed' : 'pending', httpStatus, error);
  return result('retry', httpStatus, error);
}

export type RedeliverResult =
  | { ok: true; delivered: boolean; httpStatus: number | null; error: string | null; deliveryId: string }
  | { ok: false; reason: 'not-found' | 'no-payload' | 'webhook-disabled' };

/**
 * Merchant redelivery of one recorded delivery (REV-08), scoped to the store:
 * the delivery must belong to a webhook of `storeId`. One attempt, now,
 * recorded as its own row in `webhook_redeliveries` (REV-39): a failure never
 * changes the original row. Ordering checks do not apply.
 */
export async function redeliver(
  env: Env,
  storeId: string,
  webhookId: string,
  rowId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RedeliverResult> {
  const hook = await env.DB.prepare('SELECT id, url, encrypted_secret, events, enabled FROM webhooks WHERE id = ? AND store_id = ?')
    .bind(webhookId, storeId)
    .first<WebhookRow & { enabled: number }>();
  const row = hook
    ? await env.DB.prepare('SELECT payload FROM webhook_deliveries WHERE id = ? AND webhook_id = ?').bind(rowId, webhookId).first<{ payload: string | null }>()
    : null;
  if (!hook || !row) return { ok: false, reason: 'not-found' };
  if (!hook.enabled) return { ok: false, reason: 'webhook-disabled' };
  let job: WebhookJob | null = null;
  try {
    job = row.payload ? (JSON.parse(row.payload) as WebhookJob) : null;
  } catch {
    job = null;
  }
  if (!job || job.storeId !== storeId) return { ok: false, reason: 'no-payload' };

  const { metadata } = await invoiceMetadata(env, job);
  const r = await deliverOne(env, job, hook, metadata, { final: true, redeliveryOf: rowId }, fetchImpl);
  return { ok: true, delivered: r.outcome === 'delivered', httpStatus: r.httpStatus, error: r.error, deliveryId: r.deliveryId };
}

export async function consumeWebhooks(batch: MessageBatch<WebhookJob>, env: Env, fetchImpl: typeof fetch = fetch): Promise<void> {
  for (const msg of batch.messages) {
    let done = false;
    await notifyByEmail(env, msg.body);
    try {
      done = await deliverJob(env, msg.body, msg.attempts, fetchImpl);
    } catch (err) {
      console.error('webhook job failed', msg.body.eventId, (err as Error).message);
    }
    if (done) msg.ack();
    else msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) });
  }
}
