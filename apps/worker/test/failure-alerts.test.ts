// The monitoring routes for failures the operator would otherwise only find in logs: /health/webhooks
// (deliveries given up) and /health/config (settings that make the Worker refuse payments).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetHealthCache } from '../src/health';
import type { WebhookJob } from '../src/env';
import { consumeWebhooks, MAX_DELIVERY_ATTEMPTS, redeliver, WEBHOOK_ALERT_SQL, WEBHOOK_ALERT_WINDOW_MS } from '../src/webhook-consumer';
import { addWebhook, createHarness, createInvoice, revealAddress, STORE, type Harness } from './harness';

const HOUR = 3600_000;
let h: Harness;
let invoiceId: string;
let version = 0;

beforeEach(async () => {
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  h = await createHarness();
  invoiceId = await createInvoice(h);
  await addWebhook(h);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Run one new event through the consumer at the given attempt; returns the message. */
async function send(attempts = MAX_DELIVERY_ATTEMPTS) {
  version++;
  const body: WebhookJob = {
    eventId: `${invoiceId}:${version}:InvoiceSettled`, storeId: STORE, invoiceId, type: 'InvoiceSettled',
    data: { manuallyMarked: false, overPaid: false }, version, timestamp: Date.now(),
  };
  const msg = { body, attempts, ack: vi.fn(), retry: vi.fn(), id: 'm', timestamp: new Date() };
  await consumeWebhooks({ messages: [msg] } as unknown as MessageBatch<WebhookJob>, h.env);
  return msg;
}

async function check() {
  resetHealthCache();
  const res = await h.request('/health/webhooks');
  return { status: res.status, body: await res.json() };
}
const GREEN = { status: 200, body: { ok: true, alert: false } };
const RED = { status: 503, body: { ok: false, alert: true } };
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
const failedIds = () => h.db.prepare("SELECT id FROM webhook_deliveries WHERE status = 'failed'").all().map((r) => r.id as string);

describe('/health/webhooks', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    h.webhookStatus = 500;
  });

  it('stays green while a delivery is still retrying, and turns 503 when it is given up', async () => {
    expect(await check()).toEqual(GREEN);
    await send(1);
    await send(MAX_DELIVERY_ATTEMPTS - 1);
    expect(await check()).toEqual(GREEN);
    await send();
    expect(await check()).toEqual(RED);
  });

  it('a refused URL (given up at once) alerts too', async () => {
    h.db.exec("UPDATE webhooks SET url = 'http://hooks.test/insecure'");
    await send(1);
    expect(await check()).toEqual(RED);
  });

  it('a receiver that stays broken alerts for one window, then goes quiet', async () => {
    await send();
    for (let i = 0; i < 5; i++) {
      advance(6 * HOUR); // give-ups keep arriving
      await send();
    }
    expect(failedIds()).toHaveLength(6);
    expect(await check()).toEqual(GREEN);
  });

  it('alerts again after a full window without a give-up', async () => {
    await send();
    advance(WEBHOOK_ALERT_WINDOW_MS + 1);
    expect(await check()).toEqual(GREEN);
    await send();
    expect(await check()).toEqual(RED);
  });

  it("one webhook's long failure does not hide another webhook starting to fail", async () => {
    await send();
    advance(12 * HOUR);
    await send();
    advance(13 * HOUR);
    expect(await check()).toEqual(GREEN);
    await addWebhook(h, 'wh2');
    await send();
    expect(await check()).toEqual(RED);
  });

  it('turns green once every failed delivery was redelivered, and the next give-up alerts afresh', async () => {
    await send();
    await send();
    const [first, second] = failedIds();
    expect(await redeliver(h.env, STORE, 'wh1', first!)).toMatchObject({ ok: true, delivered: false });
    h.webhookStatus = 200;
    await redeliver(h.env, STORE, 'wh1', first!);
    expect(await check()).toEqual(RED);
    await redeliver(h.env, STORE, 'wh1', second!);
    expect(await check()).toEqual(GREEN);
    expect(h.db.prepare('SELECT gave_up_since, gave_up_last FROM webhooks').get()).toMatchObject({ gave_up_since: null, gave_up_last: null });
    h.webhookStatus = 500;
    await send();
    expect(await check()).toEqual(RED);
  });

  it('a later successful event does not clear it: the failed one is still undelivered', async () => {
    await send();
    h.webhookStatus = 200;
    await send(1);
    expect(await check()).toEqual(RED);
  });

  it('a webhook secret that cannot be read is recorded and alerts, without stopping the other webhooks (O-07)', async () => {
    h.webhookStatus = 200;
    await addWebhook(h, 'wh2');
    h.db.exec("UPDATE webhooks SET encrypted_secret = 'v1:broken:broken' WHERE id = 'wh1'");
    const msg = await send();
    expect(msg.retry).toHaveBeenCalled(); // on to the dead-letter queue
    expect(h.db.prepare('SELECT webhook_id, status FROM webhook_deliveries ORDER BY webhook_id').all()).toMatchObject([
      { webhook_id: 'wh1', status: 'failed' },
      { webhook_id: 'wh2', status: 'delivered' },
    ]);
    expect(await check()).toEqual(RED);
  });

  it('answers 503 without detail when D1 cannot be read', async () => {
    h.d1.failNext = /gave_up_since > \?/;
    expect(await check()).toEqual(RED);
  });

  it('reads D1 once per cache window, however many requests', async () => {
    const spy = vi.spyOn(h.d1, 'prepare');
    await Promise.all(Array.from({ length: 10 }, () => h.request('/health/webhooks')));
    await h.request('/health/webhooks');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('looks up by index, never scanning a table', () => {
    const plan = h.db.prepare(`EXPLAIN QUERY PLAN ${WEBHOOK_ALERT_SQL}`).all(0).map((r) => String(r.detail));
    expect(plan.join('\n')).toContain('webhooks_gave_up');
    expect(plan.join('\n')).toContain('webhook_deliveries_status');
    expect(plan.filter((d) => /^SCAN/.test(d))).toEqual([]);
  });
});

describe('/health/config', () => {
  const get = async () => {
    const res = await h.request('/health/config');
    return { status: res.status, body: await res.json() };
  };

  it('is green for a sound configuration', async () => {
    expect(await get()).toEqual({ status: 200, body: { ok: true, alert: false } });
  });

  it.each([
    ['a malformed invoice cap ceiling', { MAX_INVOICE_SATS_CEILING: '100_000' }],
    ['no Turnstile secret', { TURNSTILE_SECRET: undefined }],
    ['a Turnstile test secret in production', { TURNSTILE_SECRET: '1x0000000000000000000000000000000AA' }],
  ])('answers 503 for %s, naming nothing', async (_name, vars) => {
    Object.assign(h.env, vars);
    expect(await get()).toEqual({ status: 503, body: { ok: false, alert: true } });
  });

  it.each([
    ['no WALLET_ENC_KEY', undefined],
    ['a malformed WALLET_ENC_KEY', 'not-base64-32-bytes'],
    ['a valid key that is not the one the wallets were encrypted with', btoa(String.fromCharCode(...new Uint8Array(32).fill(9)))],
  ])('O-08: %s turns health red and refuses invoices and address reveals before anything is promised', async (_name, key) => {
    const id = await createInvoice(h);
    const before = h.db.prepare('SELECT COUNT(*) AS n FROM invoices').get();
    resetHealthCache();
    h.env.WALLET_ENC_KEY = key as string;
    expect(await get()).toEqual({ status: 503, body: { ok: false, alert: true } });
    const res = await h.api(`/api/v1/stores/${STORE}/invoices`, { method: 'POST', body: JSON.stringify({ amount: '0.001' }) });
    expect(res.status).toBe(503);
    expect((await revealAddress(h, id)).status).toBe(503);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM invoices').get()).toEqual(before);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain('config.wallet_enc_key_invalid');
  });

  it('is rate limited with the other health routes', async () => {
    h.env.HEALTH_RATE_LIMIT_PER_IP = { limit: async () => ({ success: false }) } as unknown as RateLimit;
    for (const path of ['/health/config', '/health/webhooks']) {
      const res = await h.request(path);
      expect(res.status).toBe(429);
      expect(res.headers.get('Retry-After')).toBe('60');
    }
  });
});
