// Webhook queue consumer and cron jobs (CODE-13, CODE-03).
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveryIdFor } from '@opentill/core';
import { RECONCILE_BATCH, reconcileInvoices, refreshRates, STALE_CHECK_MS } from '../src/cron';
import type { WebhookJob } from '../src/env';
import { consumeWebhooks, MAX_DELIVERY_ATTEMPTS, MAX_FAILED_DELIVERIES_PER_WEBHOOK } from '../src/webhook-consumer';
import { addWebhook, createHarness, createInvoice, revealAddress, STORE, type Harness } from './harness';

const job = (invoiceId: string, over: Partial<WebhookJob> = {}): WebhookJob => ({
  eventId: `${invoiceId}:3:InvoiceSettled`,
  storeId: STORE,
  invoiceId,
  type: 'InvoiceSettled',
  data: { manuallyMarked: false, overPaid: false },
  version: 3,
  timestamp: 1_700_000_000_000,
  ...over,
});

function batch(jobs: WebhookJob[], attempts = 1) {
  const messages = jobs.map((body) => ({ body, attempts, ack: vi.fn(), retry: vi.fn(), id: 'm', timestamp: new Date() }));
  return { batch: { messages, queue: 'q', ackAll: vi.fn(), retryAll: vi.fn() } as unknown as MessageBatch<WebhookJob>, messages };
}

describe('webhook consumer (CODE-13)', () => {
  let h: Harness;
  let invoiceId: string;
  beforeEach(async () => {
    h = await createHarness();
    invoiceId = await createInvoice(h, { amount: '0.0015', metadata: { orderId: 'A1' } });
    await addWebhook(h);
  });
  const deliveries = () => h.db.prepare('SELECT id, status, attempts, http_status, event_id FROM webhook_deliveries').all();

  it('CODE-13: delivers a BTCPay-signed body, records the delivery and acks', async () => {
    const { batch: b, messages } = batch([job(invoiceId)]);
    await consumeWebhooks(b, h.env);
    expect(messages[0]!.ack).toHaveBeenCalled();
    expect(messages[0]!.retry).not.toHaveBeenCalled();
    const call = h.webhookCalls[0]!;
    expect(call.headers.get('BTCPay-Sig')).toBe(`sha256=${createHmac('sha256', 'whsec').update(call.body).digest('hex')}`);
    expect(call.headers.get('Opentill-Sig')).toMatch(/^t=1700000000,v1=[0-9a-f]{64}$/);
    const deliveryId = deliveryIdFor(`${invoiceId}:3:InvoiceSettled`, 'wh1');
    expect(JSON.parse(call.body)).toMatchObject({
      deliveryId, webhookId: 'wh1', type: 'InvoiceSettled', storeId: STORE, invoiceId, metadata: { orderId: 'A1' },
      timestamp: 1_700_000_000, manuallyMarked: false, overPaid: false, isRedelivery: false,
    });
    expect(deliveries()).toEqual([{ id: deliveryId, status: 'delivered', attempts: 1, http_status: 200, event_id: `${invoiceId}:3:InvoiceSettled` }]);
  });

  it('CODE-13: a failed delivery is retried with backoff, never acked, and a duplicate later is not re-sent', async () => {
    h.webhookStatus = 500;
    const first = batch([job(invoiceId)]);
    await consumeWebhooks(first.batch, h.env);
    expect(first.messages[0]!.ack).not.toHaveBeenCalled();
    expect(first.messages[0]!.retry).toHaveBeenCalledWith({ delaySeconds: 10 });
    expect(deliveries()).toMatchObject([{ status: 'pending', attempts: 1, http_status: 500 }]);

    h.webhookStatus = 200;
    const second = batch([job(invoiceId)], 2);
    await consumeWebhooks(second.batch, h.env);
    expect(second.messages[0]!.ack).toHaveBeenCalled();
    expect(deliveries()).toMatchObject([{ status: 'delivered', attempts: 2 }]);

    const dup = batch([job(invoiceId)], 1);
    await consumeWebhooks(dup.batch, h.env);
    expect(dup.messages[0]!.ack).toHaveBeenCalled();
    expect(h.webhookCalls).toHaveLength(2);
  });

  it('CODE-13: the last attempt is recorded as failed', async () => {
    h.webhookStatus = 404;
    const { batch: b, messages } = batch([job(invoiceId)], MAX_DELIVERY_ATTEMPTS);
    await consumeWebhooks(b, h.env);
    expect(messages[0]!.retry).toHaveBeenCalled();
    expect(deliveries()).toMatchObject([{ status: 'failed' }]);
  });

  it('only subscribed webhooks; a refused URL gives up without retrying (WH-02)', async () => {
    h.db.exec(`UPDATE webhooks SET events = '["InvoiceExpired"]'`);
    await addWebhook(h, 'wh2', 'http://hooks.test/insecure');
    const { batch: b, messages } = batch([job(invoiceId, { type: 'InvoiceSettled' })]);
    await consumeWebhooks(b, h.env);
    expect(messages[0]!.ack).toHaveBeenCalled();
    expect(h.webhookCalls).toHaveLength(0);
    expect(deliveries()).toMatchObject([{ status: 'failed' }]);
  });

  it('acks when the store has no webhooks', async () => {
    h.db.exec('DELETE FROM webhooks');
    const { batch: b, messages } = batch([job(invoiceId)]);
    await consumeWebhooks(b, h.env);
    expect(messages[0]!.ack).toHaveBeenCalled();
  });
});

describe('webhook ordering, dead letters and redelivery (REV-08)', () => {
  let h: Harness;
  let invoiceId: string;
  const failedJob = () => job(invoiceId, { eventId: `${invoiceId}:2:InvoiceProcessing`, type: 'InvoiceProcessing', version: 2 });
  const rows = (where = '1=1') => h.db.prepare(`SELECT id, status, attempts, event_version, payload FROM webhook_deliveries WHERE ${where}`).all() as Array<{
    id: string; status: string; attempts: number; event_version: number | null; payload: string | null;
  }>;
  const redeliverPath = (id: string, hook = 'wh1') => `/api/v1/stores/${STORE}/webhooks/${hook}/deliveries/${id}/redeliver`;

  beforeEach(async () => {
    h = await createHarness();
    invoiceId = await createInvoice(h);
    await addWebhook(h);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it('every delivery carries a monotonic sequence (header and body); signatures are unchanged', async () => {
    await consumeWebhooks(batch([job(invoiceId, { eventId: `${invoiceId}:2:InvoiceProcessing`, type: 'InvoiceProcessing', version: 2 }), job(invoiceId)]).batch, h.env);
    expect(h.webhookCalls.map((c) => c.headers.get('Opentill-Sequence'))).toEqual(['2', '3']);
    for (const call of h.webhookCalls) {
      expect(call.headers.get('BTCPay-Sig')).toBe(`sha256=${createHmac('sha256', 'whsec').update(call.body).digest('hex')}`);
      expect(JSON.parse(call.body).sequence).toBe(Number(call.headers.get('Opentill-Sequence')));
    }
  });

  it('a retried older event is skipped once a newer one was delivered', async () => {
    h.webhookStatus = 500;
    const first = batch([failedJob()]);
    await consumeWebhooks(first.batch, h.env); // Processing fails and waits for a retry
    h.webhookStatus = 200;
    await consumeWebhooks(batch([job(invoiceId)]).batch, h.env); // Settled (v3) is delivered meanwhile
    const calls = h.webhookCalls.length;
    const retry = batch([failedJob()], 2);
    await consumeWebhooks(retry.batch, h.env);
    expect(retry.messages[0]!.ack).toHaveBeenCalled();
    expect(h.webhookCalls).toHaveLength(calls); // not sent after Settled
    // A different invoice is not affected.
    const other = await createInvoice(h);
    await consumeWebhooks(batch([failedJob(), job(other, { eventId: `${other}:2:InvoiceProcessing`, type: 'InvoiceProcessing', version: 2 })], 1).batch, h.env);
    expect(h.webhookCalls.at(-1)!.body).toContain(other);
  });

  it('after N failures the delivery is dead-lettered: failed, with its payload, the message still goes to the queue DLQ', async () => {
    h.webhookStatus = 500;
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt++) {
      const b = batch([failedJob()], attempt);
      await consumeWebhooks(b.batch, h.env);
      expect(b.messages[0]!.retry).toHaveBeenCalled();
      expect(b.messages[0]!.ack).not.toHaveBeenCalled();
      expect(rows()[0]!.status).toBe(attempt < MAX_DELIVERY_ATTEMPTS ? 'pending' : 'failed');
    }
    const [row] = rows();
    expect(row).toMatchObject({ attempts: MAX_DELIVERY_ATTEMPTS, event_version: 2 });
    expect(JSON.parse(row!.payload!)).toMatchObject({ invoiceId, version: 2 });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"metric":"webhook.failed"'));
  });

  it('the failed set is capped per webhook, keeping the newest', async () => {
    const ins = h.db.prepare(`INSERT INTO webhook_deliveries (id, webhook_id, invoice_id, event_type, status, attempts, created_at) VALUES (?, 'wh1', ?, 'InvoiceSettled', 'failed', 11, ?)`);
    for (let i = 0; i < MAX_FAILED_DELIVERIES_PER_WEBHOOK + 5; i++) ins.run(`old${i}`, invoiceId, i + 1);
    h.webhookStatus = 500;
    await consumeWebhooks(batch([failedJob()], MAX_DELIVERY_ATTEMPTS).batch, h.env);
    const failed = rows(`status = 'failed'`);
    expect(failed).toHaveLength(MAX_FAILED_DELIVERIES_PER_WEBHOOK);
    expect(failed.some((r) => r.id === 'old0')).toBe(false);
    expect(failed.some((r) => r.event_version === 2)).toBe(true);
  });

  async function deadLetter(): Promise<string> {
    h.webhookStatus = 500;
    await consumeWebhooks(batch([failedJob()], MAX_DELIVERY_ATTEMPTS).batch, h.env);
    h.webhookStatus = 200;
    h.webhookCalls.length = 0;
    return rows(`status = 'failed'`)[0]!.id;
  }

  it('redelivery re-sends a failed delivery with a new id, isRedelivery and valid signatures', async () => {
    const id = await deadLetter();
    const res = await h.api(redeliverPath(id), { method: 'POST' });
    expect(res.status).toBe(200);
    const out = (await res.json()) as { delivered: boolean; deliveryId: string };
    expect(out.delivered).toBe(true);
    const call = h.webhookCalls[0]!;
    expect(call.headers.get('BTCPay-Sig')).toBe(`sha256=${createHmac('sha256', 'whsec').update(call.body).digest('hex')}`);
    expect(JSON.parse(call.body)).toMatchObject({ isRedelivery: true, originalDeliveryId: id, deliveryId: out.deliveryId, type: 'InvoiceProcessing', sequence: 2 });
    expect(out.deliveryId).not.toBe(id);
    expect(rows(`id = '${id}'`)[0]!.status).toBe('delivered');
  });

  it('a failing redelivery reports it and stays failed', async () => {
    const id = await deadLetter();
    h.webhookStatus = 502;
    const out = (await (await h.api(redeliverPath(id), { method: 'POST' })).json()) as { delivered: boolean; httpStatus: number };
    expect(out).toMatchObject({ delivered: false, httpStatus: 502 });
    expect(rows(`id = '${id}'`)[0]!.status).toBe('failed');
  });

  it('redelivery and listing are store-scoped and permission-checked', async () => {
    const id = await deadLetter();
    h.db.exec(`INSERT INTO stores (id, owner_user_id, name, created_at) VALUES ('s2', 'u1', 'Other', 0)`);
    h.db.exec(`INSERT INTO webhooks (id, store_id, url, encrypted_secret, created_at) VALUES ('wh2', 's2', 'https://hooks.test/x', 'x', 0)`);
    expect((await h.api(redeliverPath(id, 'wh2'), { method: 'POST' })).status).toBe(404); // another store's webhook
    expect((await h.api(redeliverPath('nope'), { method: 'POST' })).status).toBe(404);
    expect((await h.api(`/api/v1/stores/${STORE}/webhooks/wh2/deliveries`)).status).toBe(404);
    expect((await h.request(redeliverPath(id), { method: 'POST' })).status).toBe(401);

    const viewer = await createHarness({ permissions: ['btcpay.store.canviewstoresettings'] });
    await addWebhook(viewer);
    expect((await viewer.api(redeliverPath('x'), { method: 'POST' })).status).toBe(403); // view is not modify
    expect((await viewer.api(`/api/v1/stores/${STORE}/webhooks/wh1/deliveries`)).status).toBe(200);
    const noView = await createHarness({ permissions: ['btcpay.store.cancreateinvoice'] });
    expect((await noView.api(`/api/v1/stores/${STORE}/webhooks/wh1/deliveries`)).status).toBe(403);
    expect(h.webhookCalls).toHaveLength(0);
  });

  it('lists deliveries with per-status counts', async () => {
    await deadLetter();
    const out = (await (await h.api(`/api/v1/stores/${STORE}/webhooks/wh1/deliveries?status=failed`)).json()) as {
      counts: Record<string, number>; deliveries: Array<{ status: string; sequence: number }>;
    };
    expect(out.counts).toEqual({ failed: 1 });
    expect(out.deliveries).toMatchObject([{ status: 'failed', sequence: 2 }]);
  });

  it('redelivery is rate limited (429) and fails closed without a limiter (503)', async () => {
    const id = await deadLetter();
    h.env.WEBHOOK_REDELIVER_RATE_LIMIT_PER_STORE = { limit: async () => ({ success: false }) } as unknown as RateLimit;
    const limited = await h.api(redeliverPath(id), { method: 'POST' });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('60');
    h.env.WEBHOOK_REDELIVER_RATE_LIMIT_PER_STORE = undefined;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await h.api(redeliverPath(id), { method: 'POST' })).status).toBe(503);
    expect(h.webhookCalls).toHaveLength(0);
  });

  it('a delivery recorded before payloads were kept cannot be redelivered (409)', async () => {
    h.db.exec(`INSERT INTO webhook_deliveries (id, webhook_id, invoice_id, event_type, status, attempts, created_at) VALUES ('legacy', 'wh1', '${invoiceId}', 'InvoiceSettled', 'failed', 11, 1)`);
    expect((await h.api(redeliverPath('legacy'), { method: 'POST' })).status).toBe(409);
  });
});

describe('cron reconciler (CODE-03)', () => {
  afterEach(() => vi.useRealTimers());

  it('CODE-03: re-arms an invoice whose alarm chain died, and skips recently checked ones', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const T0 = Date.UTC(2026, 11, 3);
    vi.setSystemTime(T0);
    const h = await createHarness();
    const dead = await createInvoice(h);
    const fine = await createInvoice(h);
    await revealAddress(h, dead);
    h.invoices.storage(dead).alarm = null; // the chain broke
    h.invoices.storage(fine).alarm = null;
    const now = T0 + STALE_CHECK_MS + 1;
    h.db.prepare('UPDATE invoices SET last_checked_at = ? WHERE id = ?').run(now - 1000, fine);
    const r = await reconcileInvoices(h.env, now);
    expect(r).toEqual({ nudged: 1, missing: 0 });
    expect(h.invoices.storage(dead).alarm).not.toBeNull();
    expect(h.invoices.storage(fine).alarm).toBeNull();
  });
});

describe('cron reconciler selection (REV-09)', () => {
  afterEach(() => vi.useRealTimers());
  const T0 = Date.UTC(2026, 11, 3);

  /** Clone `from` n times as unassigned, watched invoices (what a busy store accumulates). */
  function bulkUnassigned(h: Harness, from: string, n: number): void {
    const cols = (h.db.prepare('PRAGMA table_info(invoices)').all() as Array<{ name: string }>).map((c) => c.name).filter((c) => c !== 'id');
    const ins = h.db.prepare(`INSERT INTO invoices (id, ${cols.join(',')}) SELECT ?, ${cols.map((c) => (['address', 'derivation_index', 'wallet_id'].includes(c) ? 'NULL' : c)).join(',')} FROM invoices WHERE id = ?`);
    h.db.exec('BEGIN');
    for (let i = 0; i < n; i++) ins.run(`bulk${i}`, from);
    h.db.exec('COMMIT');
    h.db.prepare(`UPDATE invoices SET address = NULL, derivation_index = NULL, wallet_id = NULL, last_checked_at = NULL, created_at = ? WHERE id LIKE 'bulk%'`).run(T0);
  }

  it('REV-09: thousands of unassigned invoices do not starve a stuck assigned one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const h = await createHarness();
    const stuck = await createInvoice(h);
    await revealAddress(h, stuck);
    h.invoices.storage(stuck).alarm = null;
    bulkUnassigned(h, stuck, 3000);
    h.db.prepare(`UPDATE invoices SET expires_at = ? WHERE id LIKE 'bulk%'`).run(T0 + 24 * 3_600_000);
    const now = T0 + STALE_CHECK_MS + 1;
    // Old behaviour: 3000 never-checked invoices sort first and fill every batch of 200.
    const r = await reconcileInvoices(h.env, now);
    expect(r).toEqual({ nudged: 1, missing: 0 });
    expect(h.invoices.storage(stuck).alarm).not.toBeNull();
  });

  it('REV-09: unassigned invoices long past expiry that are still watched are reconciled; the batch is capped and rotates', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const h = await createHarness();
    const base = await createInvoice(h);
    bulkUnassigned(h, base, 450);
    h.db.prepare(`UPDATE invoices SET expires_at = ? WHERE id LIKE 'bulk%'`).run(T0 + 1);
    h.db.prepare(`UPDATE invoices SET watching = 0 WHERE id = ?`).run(base);
    const now = T0 + 2 * STALE_CHECK_MS;
    for (let tick = 0; tick < 3; tick++) {
      const before = (h.db.prepare('SELECT COUNT(*) AS n FROM invoices WHERE last_checked_at = ?').get(now) as { n: number }).n;
      const r = await reconcileInvoices(h.env, now);
      expect(r.nudged + r.missing).toBeLessThanOrEqual(RECONCILE_BATCH);
      const after = (h.db.prepare('SELECT COUNT(*) AS n FROM invoices WHERE last_checked_at = ?').get(now) as { n: number }).n;
      expect(after - before).toBe(r.nudged + r.missing); // fresh invoices each tick: oldest check first
    }
    expect((h.db.prepare('SELECT COUNT(*) AS n FROM invoices WHERE last_checked_at = ?').get(now) as { n: number }).n).toBe(450);
  });
});

describe('rate refresh (CODE-13)', () => {
  const NOW = 1_700_000_000_000;
  const fetchWith = (mempool: unknown, coinbase: unknown) =>
    (async (url: string | URL | Request) =>
      String(url).includes('mempool') ? Response.json(mempool) : Response.json(coinbase)) as typeof fetch;

  it('CODE-13: stores timestamped rates when two sources agree; skips a currency when they do not', async () => {
    const h = await createHarness();
    const updated = await refreshRates(h.env, NOW, fetchWith(
      { time: 1, USD: 100_000, EUR: 90_000 },
      { data: { currency: 'BTC', rates: { USD: '100500', EUR: '99000' } } },
    ));
    expect(updated).toEqual(['USD']);
    expect(JSON.parse(h.kv.get('rate:BTC_USD')!)).toEqual({ rate: 100_250, sources: [new URL(h.env.MEMPOOL_URL).host, 'coinbase'], fetchedAt: NOW });
    expect(h.kv.has('rate:BTC_EUR')).toBe(false);
  });

  it('RATES_URL: prices come from it, not from a chain source without a price feed', async () => {
    const h = await createHarness();
    h.env.RATES_URL = 'https://prices.example/';
    const asked: string[] = [];
    const fetchPrices = (async (url: string | URL | Request) => {
      asked.push(String(url));
      return Response.json(String(url).includes('prices.example') ? { USD: 100_000 } : { data: { currency: 'BTC', rates: { USD: '100500' } } });
    }) as typeof fetch;
    expect(await refreshRates(h.env, NOW, fetchPrices)).toEqual(['USD']);
    expect(asked[0]).toBe('https://prices.example/api/v1/prices');
    expect(JSON.parse(h.kv.get('rate:BTC_USD')!).sources).toEqual(['prices.example', 'coinbase']);
  });

  it('CODE-13: one source down means no update (the old rate ages out)', async () => {
    const h = await createHarness();
    const failing = (async (url: string | URL | Request) =>
      String(url).includes('mempool') ? new Response('down', { status: 503 }) : Response.json({ data: { currency: 'BTC', rates: { USD: '1' } } })) as typeof fetch;
    expect(await refreshRates(h.env, NOW, failing)).toEqual([]);
  });
});
