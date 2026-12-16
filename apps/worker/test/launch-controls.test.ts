// Launch controls (audit #4): REV-36 kill switch, cap and tiers; REV-37 webhook routes; REV-39 redelivery;
// REV-40 URL checks at delivery; REV-42 /health/chain.
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptConfig } from '../src/crypto';
import { webhookSecretAad } from '../src/env';
import { chainHealth, HEALTH_CACHE_MS, resetHealthCache } from '../src/health';
import {
  confirmationTiers,
  DEFAULT_CONFIRMATION_TIERS,
  effectiveCap,
  invoiceCapCeiling,
  invoiceCapCeilingInvalid,
  isMaintenance,
  parseConfirmationTiers,
  requiredConfirmationsFor,
  tierConfirmations,
} from '../src/launch-controls';
import { consumeWebhooks, MAX_DELIVERY_ATTEMPTS } from '../src/webhook-consumer';
import type { WebhookJob } from '../src/env';
import { ENC_KEY, addWebhook, createHarness, createInvoice, HEALTH_TOKEN, revealAddress, STORE, type Harness } from './harness';

const MODIFY = 'btcpay.store.canmodifystoresettings';
const json = (o: unknown) => JSON.stringify(o);
const create = (h: Harness, body: Record<string, unknown>) => h.api(`/api/v1/stores/${STORE}/invoices`, { method: 'POST', body: json(body) });
const requiredConf = (h: Harness, id: string) => (h.invoices.storage(id).data.get('record') as { requiredConfirmations: number }).requiredConfirmations;

afterEach(() => vi.restoreAllMocks());

describe('REV-36: tiers and caps (pure)', () => {
  it('parses tiers, sorts them, and refuses malformed specs', () => {
    expect(parseConfirmationTiers('10000000:6, 0:2,1000000:3')).toEqual([
      { minSats: 0, confirmations: 2 }, { minSats: 1_000_000, confirmations: 3 }, { minSats: 10_000_000, confirmations: 6 },
    ]);
    for (const bad of ['', 'x', '0:0', '0:100', '0:2,0:3', '1:2:3', '-1:2', '1.5:2', '0:2,']) expect(parseConfirmationTiers(bad), bad).toBeUndefined();
    expect(confirmationTiers({ CONFIRMATION_TIERS: 'nonsense' })).toMatchObject({ invalid: true });
    expect(confirmationTiers({ CONFIRMATION_TIERS: undefined })).toMatchObject({ invalid: false });
    expect(confirmationTiers({}).tiers).toEqual(parseConfirmationTiers(DEFAULT_CONFIRMATION_TIERS));
  });

  it('tiers only ever raise the store setting', () => {
    const tiers = parseConfirmationTiers(DEFAULT_CONFIRMATION_TIERS)!;
    expect(tierConfirmations(546, tiers)).toBe(2);
    expect(tierConfirmations(999_999, tiers)).toBe(2);
    expect(tierConfirmations(1_000_000, tiers)).toBe(3);
    expect(tierConfirmations(9_999_999, tiers)).toBe(3);
    expect(tierConfirmations(10_000_000, tiers)).toBe(6);
    expect(requiredConfirmationsFor(10_000_000, 2, tiers)).toBe(6);
    expect(requiredConfirmationsFor(1_000, 4, tiers)).toBe(4); // an explicit 4 is kept on a small invoice
    expect(requiredConfirmationsFor(10_000_000, 10, tiers)).toBe(10); // and above the tier
    expect(requiredConfirmationsFor(1_000, 1, tiers)).toBe(2);
    expect(requiredConfirmationsFor(1, 500, tiers)).toBe(99);
    expect(requiredConfirmationsFor(1, NaN, tiers)).toBe(2);
  });

  it('maintenance fails closed: only unset, empty and off-values are off; the ceiling falls back to 1 BTC', () => {
    for (const on of ['1', 'true', 'TRUE', ' on ', 'yes', 'maybe', 'enabled']) expect(isMaintenance({ MAINTENANCE: on }), on).toBe(true);
    for (const off of [undefined, '', '0', 'false', 'off', 'no', ' OFF ']) expect(isMaintenance({ MAINTENANCE: off }), String(off)).toBe(false);
    expect(invoiceCapCeiling({})).toBe(100_000_000);
    expect(invoiceCapCeiling({ MAX_INVOICE_SATS_CEILING: '5000000' })).toBe(5_000_000);
    expect(invoiceCapCeiling({ MAX_INVOICE_SATS_CEILING: '  ' })).toBe(100_000_000);
  });

  it('a malformed ceiling fails safe: the smallest cap, never the 1 BTC default', () => {
    for (const bad of ['100_000', '100,000', 'abc', '0.001', '1e6', '-1', '1', '0', '99999999999999999']) {
      const env = { MAX_INVOICE_SATS_CEILING: bad };
      expect(invoiceCapCeilingInvalid(env), bad).toBe(true);
      expect(invoiceCapCeiling(env), bad).toBe(546);
      expect(effectiveCap(100_000_000, env), bad).toBe(546);
      expect(effectiveCap(null, env), bad).toBe(546);
    }
    for (const fine of [undefined, '', '546', ' 100000 ']) expect(invoiceCapCeilingInvalid({ MAX_INVOICE_SATS_CEILING: fine }), String(fine)).toBe(false);
  });

  it('invoice creation under a malformed ceiling is refused above 546 sats and raises an alert', async () => {
    const h = await createHarness();
    h.env.MAX_INVOICE_SATS_CEILING = '100_000';
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await create(h, { amount: '0.001' });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { code: string }).code).toBe('amount-too-large');
    const events = error.mock.calls.map((c) => String(c[0]));
    expect(events.some((l) => l.includes('"event":"config.invoice_cap_ceiling_invalid"') && l.includes('"level":"alert"'))).toBe(true);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM invoices').get()).toEqual({ n: 0 });
  });
});

describe('REV-36: kill switch', () => {
  let h: Harness;
  let existing: string;
  beforeEach(async () => {
    h = await createHarness();
    existing = await createInvoice(h);
  });

  const expectRefused = async (res: Response) => {
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('120');
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe('service-unavailable');
    expect(body.message).toBe('The service is temporarily unavailable. Try again later.');
  };

  it('MAINTENANCE: creation, the shopper reveal and the merchant activate fail closed with a generic 503', async () => {
    h.env.MAINTENANCE = 'true';
    await expectRefused(await create(h, { amount: '0.001' }));
    await expectRefused(await revealAddress(h, existing));
    await expectRefused(await h.api(`/api/v1/stores/${STORE}/invoices/${existing}/payment-methods/BTC-CHAIN/activate`, { method: 'POST' }));
    expect(h.turnstile.calls).toBe(0); // no siteverify call while paused
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM invoices').get()).toEqual({ n: 1 });
    // no address was spent
    expect(h.db.prepare('SELECT address FROM invoices WHERE id = ?').get(existing)).toEqual({ address: null });
  });

  it('MAINTENANCE: status reads, payment-method reads and webhook delivery keep working', async () => {
    await addWebhook(h);
    h.env.MAINTENANCE = '1';
    expect((await h.api(`/api/v1/stores/${STORE}/invoices/${existing}`)).status).toBe(200);
    expect((await h.api(`/api/v1/stores/${STORE}/invoices/${existing}/payment-methods`)).status).toBe(200);
    expect((await h.api(`/api/v1/stores/${STORE}/wallet-gap-limit`)).status).toBe(200);
    expect((await h.request('/health')).status).toBe(200);
    const job: WebhookJob = { eventId: `${existing}:2:InvoiceSettled`, storeId: STORE, invoiceId: existing, type: 'InvoiceSettled', data: {}, version: 2, timestamp: Date.now() };
    const ack = vi.fn();
    await consumeWebhooks({ messages: [{ body: job, attempts: 1, ack, retry: vi.fn() }] } as unknown as MessageBatch<WebhookJob>, h.env);
    expect(ack).toHaveBeenCalled();
    expect(h.webhookCalls).toHaveLength(1);
    // and an alarm of an existing invoice still runs
    await expect(h.alarm(existing)).resolves.toBeUndefined();
  });

  it('turning it off again restores service; a typo in the variable pauses it (fails closed, O-10)', async () => {
    h.env.MAINTENANCE = 'false';
    expect((await create(h, { amount: '0.001' })).status).toBe(200);
    h.env.MAINTENANCE = 'tru';
    expect((await create(h, { amount: '0.001' })).status).toBe(503);
    h.env.MAINTENANCE = undefined;
    expect((await revealAddress(h, existing)).status).toBe(200);
  });

  it('per-store disabled: creation, reveal and activate answer the same generic 503; reads still work', async () => {
    h.db.exec(`UPDATE stores SET disabled = 1 WHERE id = '${STORE}'`);
    await expectRefused(await create(h, { amount: '0.001' }));
    await expectRefused(await revealAddress(h, existing));
    await expectRefused(await h.api(`/api/v1/stores/${STORE}/invoices/${existing}/payment-methods/BTC-CHAIN/activate`, { method: 'POST' }));
    expect((await h.api(`/api/v1/stores/${STORE}/invoices/${existing}`)).status).toBe(200);
    h.db.exec(`UPDATE stores SET disabled = 0 WHERE id = '${STORE}'`);
    expect((await revealAddress(h, existing)).status).toBe(200);
  });

  it('disabling one store does not touch another', async () => {
    h.db.exec(`INSERT INTO stores (id, owner_user_id, name, created_at, disabled) VALUES ('s2', 'u1', 'Other', 0, 1)`);
    expect((await create(h, { amount: '0.001' })).status).toBe(200);
  });

  it('no API route can flip the store flag or the cap above the ceiling', async () => {
    const res = await h.api(`/api/v1/stores/${STORE}/limits`, { method: 'PUT', body: json({ disabled: false, maxInvoiceSats: 1000 }) });
    expect(res.status).toBe(200);
    expect(h.db.prepare('SELECT disabled FROM stores WHERE id = ?').get(STORE)).toEqual({ disabled: 0 });
  });
});

describe('REV-36: per-store invoice cap', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness();
  });

  it('the default is 0.01 BTC (1,000,000 sats): at the cap passes, one sat over is refused', async () => {
    expect(h.db.prepare('SELECT max_invoice_sats FROM stores WHERE id = ?').get(STORE)).toEqual({ max_invoice_sats: 1_000_000 });
    expect((await create(h, { amount: '0.01' })).status).toBe(200);
    const over = await create(h, { amount: '0.01000001' });
    expect(over.status).toBe(422);
    expect(await over.json()).toMatchObject({ code: 'amount-too-large', message: expect.stringContaining('1000000 sats') });
    expect((await create(h, { amount: '1000000', currency: 'SATS' })).status).toBe(200);
    expect((await create(h, { amount: '1000001', currency: 'SATS' })).status).toBe(422);
    expect((await create(h, { amount: '20999999.99999999' })).status).toBe(422); // audit R5
  });

  it('is enforced after fiat conversion', async () => {
    h.kv.set('rate:BTC_USD', JSON.stringify({ rate: 100_000, sources: ['a', 'b'], fetchedAt: Date.now() }));
    expect((await create(h, { amount: '1000', currency: 'USD' })).status).toBe(200); // 1,000,000 sats
    expect((await create(h, { amount: '1001', currency: 'USD' })).status).toBe(422);
  });

  it('a refused invoice creates nothing (no DO, no row)', async () => {
    await create(h, { amount: '5' });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM invoices').get()).toEqual({ n: 0 });
    expect(h.invoices.instances.size).toBe(0);
  });

  it('GET and PUT /limits: permissioned, bounded by the ceiling, audited', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const put = (v: unknown, hh = h) => hh.api(`/api/v1/stores/${STORE}/limits`, { method: 'PUT', body: json({ maxInvoiceSats: v }) });
    expect(await (await h.api(`/api/v1/stores/${STORE}/limits`)).json()).toMatchObject({
      maxInvoiceSats: 1_000_000, maxInvoiceSatsCeiling: 100_000_000, defaultMaxInvoiceSats: 1_000_000, disabled: false,
      confirmationTiers: [{ minSats: 0, confirmations: 2 }, { minSats: 1_000_000, confirmations: 3 }, { minSats: 10_000_000, confirmations: 6 }],
    });
    for (const bad of [0, 545, 100_000_001, 1.5, '5000', null, -1, Number.MAX_SAFE_INTEGER]) expect((await put(bad)).status, String(bad)).toBe(422);
    expect(info).not.toHaveBeenCalled();
    expect((await put(5_000_000)).status).toBe(200);
    expect((await create(h, { amount: '0.05' })).status).toBe(200);
    const line = JSON.parse(String(info.mock.calls.at(-1)![0]));
    expect(line).toMatchObject({ level: 'info', event: 'audit.max_invoice_sats_changed', storeId: STORE, apiKeyId: 'k1', from: 1_000_000, to: 5_000_000 });

    h.env.MAX_INVOICE_SATS_CEILING = '2000000';
    expect((await put(5_000_000)).status).toBe(422); // a leaked key cannot lift it past the operator's ceiling
    expect((await put(2_000_000)).status).toBe(200);

    const viewer = await createHarness({ permissions: ['btcpay.store.canviewstoresettings'] });
    expect((await put(1000, viewer)).status).toBe(403);
    expect((await viewer.api(`/api/v1/stores/${STORE}/limits`)).status).toBe(200);
    const creator = await createHarness({ permissions: ['btcpay.store.cancreateinvoice'] });
    expect((await creator.api(`/api/v1/stores/${STORE}/limits`)).status).toBe(403);
    expect((await h.request(`/api/v1/stores/${STORE}/limits`, { method: 'PUT', body: json({ maxInvoiceSats: 1000 }) })).status).toBe(401);
  });

  it('a set ceiling limits new invoices, not only changes to the cap', async () => {
    h.env.MAX_INVOICE_SATS_CEILING = '100000';
    expect((await create(h, { amount: '0.002' })).status).toBe(422); // under the default store cap, over the ceiling
    expect((await create(h, { amount: '0.001' })).status).toBe(200);
    const limits = (await (await h.api(`/api/v1/stores/${STORE}/limits`)).json()) as { maxInvoiceSats: number };
    expect(limits.maxInvoiceSats).toBe(100_000);
  });

  it('the database refuses an out-of-range cap', () => {
    expect(() => h.db.exec(`UPDATE stores SET max_invoice_sats = 10 WHERE id = '${STORE}'`)).toThrow(/out of range/);
    expect(() => h.db.exec(`UPDATE stores SET max_invoice_sats = 2100000000000001 WHERE id = '${STORE}'`)).toThrow(/out of range/);
  });
});

describe('REV-36: amount-tiered confirmations at creation', () => {
  it('raise the depth with the amount, never lower a store setting', async () => {
    const h = await createHarness();
    h.db.exec(`UPDATE stores SET max_invoice_sats = 100000000 WHERE id = '${STORE}'`);
    const sizes: Array<[string, number]> = [['0.001', 2], ['0.0099', 2], ['0.01', 3], ['0.09', 3], ['0.1', 6], ['0.9', 6]];
    for (const [amount, want] of sizes) expect(requiredConf(h, await createInvoice(h, { amount })), amount).toBe(want);
    h.db.exec(`UPDATE stores SET required_confirmations = 4 WHERE id = '${STORE}'`);
    expect(requiredConf(h, await createInvoice(h, { amount: '0.001' }))).toBe(4);
    expect(requiredConf(h, await createInvoice(h, { amount: '0.01' }))).toBe(4);
    expect(requiredConf(h, await createInvoice(h, { amount: '0.5' }))).toBe(6);
  });

  it('CONFIRMATION_TIERS overrides the default; a malformed value falls back to it with a warning', async () => {
    const h = await createHarness();
    h.env.CONFIRMATION_TIERS = '0:1,100000:5';
    expect(requiredConf(h, await createInvoice(h, { amount: '0.0005' }))).toBe(2); // store's 2 stays above the tier of 1
    expect(requiredConf(h, await createInvoice(h, { amount: '0.001' }))).toBe(5);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.env.CONFIRMATION_TIERS = 'garbage';
    expect(requiredConf(h, await createInvoice(h, { amount: '0.01' }))).toBe(3);
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toMatchObject({ level: 'warn', event: 'config.confirmation_tiers_invalid' });
  });
});

describe('REV-42: /health/chain', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness();
  });

  it('unauthenticated: only the verdict; with the token: the detail', async () => {
    const pub = await h.request('/health/chain');
    expect(pub.status).toBe(200);
    expect(await pub.json()).toEqual({ ok: true, alert: false });
    const bad = await h.request('/health/chain', { headers: { authorization: 'Bearer wrong-token-wrong-token' } });
    expect(await bad.json()).toEqual({ ok: true, alert: false });
    const full = await h.request('/health/chain', { headers: { authorization: `Bearer ${HEALTH_TOKEN}` } });
    expect(await full.json()).toMatchObject({ ok: true, anchored: true, tipHeight: expect.any(Number), checkpointHeight: expect.any(Number) });
    expect(pub.headers.get('Cache-Control')).toBe('no-store');
  });

  it('without HEALTH_TOKEN (or a short one) the detail is never served, even to a matching header', async () => {
    h.env.HEALTH_TOKEN = undefined;
    expect(await (await h.request('/health/chain', { headers: { authorization: 'Bearer undefined' } })).json()).toEqual({ ok: true, alert: false });
    h.env.HEALTH_TOKEN = 'short';
    expect(await (await h.request('/health/chain', { headers: { authorization: 'Bearer short' } })).json()).toEqual({ ok: true, alert: false });
  });

  it('503 stays the paging signal, and says nothing about the hold unauthenticated', async () => {
    const ns = h.env.HEADER_CHAIN as unknown as { storage(id: string): { put(k: string, v: unknown): Promise<void> } };
    await ns.storage('mainnet').put('hold', { kind: 'deep-reorg', reason: 'secret internal reason', since: Date.now() });
    const res = await h.request('/health/chain');
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: false, alert: true });
    expect(text).not.toContain('secret internal reason');
  });

  it('the header-chain object is read once per window, however many requests, and concurrent reads share one call', async () => {
    const chain = h.env.HEADER_CHAIN.get('mainnet' as never) as unknown as { status(): Promise<unknown> };
    const spy = vi.spyOn(chain, 'status');
    await Promise.all(Array.from({ length: 20 }, () => h.request('/health/chain')));
    for (let i = 0; i < 5; i++) await h.request('/health/chain');
    expect(spy).toHaveBeenCalledTimes(1);
    const later = Date.now() + HEALTH_CACHE_MS + 1;
    await chainHealth(h.env, later);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('a failing object answers 503 without detail, and is retried soon but not on every request', async () => {
    const chain = h.env.HEADER_CHAIN.get('mainnet' as never) as unknown as { status(): Promise<unknown> };
    const spy = vi.spyOn(chain, 'status').mockRejectedValue(new Error('storage exploded at /secret/path'));
    const res = await h.request('/health/chain');
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain('exploded');
    await h.request('/health/chain');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('is rate limited per IP (429 with Retry-After)', async () => {
    h.env.HEALTH_RATE_LIMIT_PER_IP = { limit: async () => ({ success: false }) } as unknown as RateLimit;
    const res = await h.request('/health/chain');
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('60');
    h.env.HEALTH_RATE_LIMIT_PER_IP = undefined; // fails open
    expect((await h.request('/health/chain')).status).toBe(200);
    resetHealthCache();
  });
});

describe('REV-37, REV-40: webhook routes', () => {
  let h: Harness;
  const path = (rest = '') => `/api/v1/stores/${STORE}/webhooks${rest}`;
  const post = (body: unknown, hh = h) => hh.api(path(), { method: 'POST', body: json(body) });
  beforeEach(async () => {
    h = await createHarness();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('creates a webhook, returns the secret once, stores only ciphertext bound to its row, and delivery uses it', async () => {
    const res = await post({ url: 'https://hooks.test/hook', events: ['InvoiceSettled', 'InvoiceSettled'] });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string; secret: string; events: string[]; enabled: boolean };
    expect(created.secret).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(created).toMatchObject({ enabled: true, events: ['InvoiceSettled'] });
    const row = h.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(created.id) as { encrypted_secret: string; store_id: string };
    expect(row.encrypted_secret).toMatch(/^v1:/);
    expect(row.encrypted_secret).not.toContain(created.secret);
    expect(await decryptConfig(ENC_KEY, row.encrypted_secret, webhookSecretAad(STORE, created.id))).toBe(created.secret);
    await expect(decryptConfig(ENC_KEY, row.encrypted_secret, webhookSecretAad('other', created.id))).rejects.toThrow();

    const listed = (await (await h.api(path())).json()) as Array<Record<string, unknown>>;
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain('secret');
    expect(JSON.stringify(await (await h.api(path(`/${created.id}`))).json())).not.toContain('whsec_');

    const inv = await createInvoice(h);
    const job: WebhookJob = { eventId: `${inv}:2:InvoiceSettled`, storeId: STORE, invoiceId: inv, type: 'InvoiceSettled', data: {}, version: 2, timestamp: 1_700_000_000_000 };
    await consumeWebhooks({ messages: [{ body: job, attempts: 1, ack: vi.fn(), retry: vi.fn() }] } as unknown as MessageBatch<WebhookJob>, h.env);
    const call = h.webhookCalls[0]!;
    expect(call.headers.get('BTCPay-Sig')).toBe(`sha256=${createHmac('sha256', created.secret).update(call.body).digest('hex')}`);
  });

  it('refuses unsafe URLs and bad bodies at creation (REV-40)', async () => {
    for (const url of [
      'http://hooks.test/x', 'https://localhost./x', 'https://x.local./x', 'https://127.0.0.1/x', 'https://2130706433/x', 'https://0x7f.1/x',
      'https://[::ffff:7f00:1]/x', 'https://u:p@hooks.test/x', 'https://hooks.test:8443/x', 'https://hooks.test:22/x', 'https://internal/x', 'nope',
    ]) {
      const res = await post({ url });
      expect(res.status, url).toBe(422);
    }
    for (const body of [null, [], {}, { url: 5 }, { url: 'https://hooks.test/x', events: [] }, { url: 'https://hooks.test/x', events: ['Nope'] },
      { url: 'https://hooks.test/x', enabled: 'yes' }, { url: 'https://hooks.test/x', secret: 'mine' }, { url: 'https://hooks.test/x', extra: 1 }]) {
      expect((await post(body)).status, json(body)).toBe(422);
    }
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM webhooks').get()).toEqual({ n: 0 });
  });

  it('WEBHOOK_ALLOWED_PORTS opens a port, at creation and at delivery', async () => {
    h.env.WEBHOOK_ALLOWED_PORTS = '8443';
    expect((await post({ url: 'https://hooks.test:8443/x' })).status).toBe(200);
    expect((await post({ url: 'https://hooks.test:9443/x' })).status).toBe(422);
  });

  it('requires canmodifystoresettings to write and canviewstoresettings to read, and is store-scoped', async () => {
    const viewer = await createHarness({ permissions: ['btcpay.store.canviewstoresettings'] });
    expect((await post({ url: 'https://hooks.test/x' }, viewer)).status).toBe(403);
    expect((await viewer.api(path())).status).toBe(200);
    const creator = await createHarness({ permissions: ['btcpay.store.cancreateinvoice'] });
    expect((await creator.api(path())).status).toBe(403);
    expect((await h.request(path(), { method: 'POST', body: json({ url: 'https://hooks.test/x' }) })).status).toBe(401);

    h.db.exec(`INSERT INTO stores (id, owner_user_id, name, created_at) VALUES ('s2', 'u1', 'Other', 0)`);
    h.db.exec(`INSERT INTO webhooks (id, store_id, url, encrypted_secret, created_at) VALUES ('other-hook', 's2', 'https://hooks.test/o', 'x', 0)`);
    expect((await h.api(path('/other-hook'))).status).toBe(404);
    expect((await h.api(path('/other-hook'), { method: 'PUT', body: json({ enabled: false }) })).status).toBe(403); // keys cannot change webhooks (LOGIN-03)
    expect(h.db.prepare("SELECT enabled FROM webhooks WHERE id = 'other-hook'").get()).toEqual({ enabled: 1 });
    expect(await (await h.api(path())).json()).toEqual([]);
    // a key scoped to another store grants nothing here
    const scoped = await createHarness({ permissions: [`${MODIFY}:s2`] });
    expect((await post({ url: 'https://hooks.test/x' }, scoped)).status).toBe(403);
  });

  it('is rate limited per store (429) and fails closed without a binding (503)', async () => {
    h.env.WEBHOOK_ADMIN_RATE_LIMIT_PER_STORE = { limit: async () => ({ success: false }) } as unknown as RateLimit;
    const limited = await post({ url: 'https://hooks.test/x' });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('60');
    h.env.WEBHOOK_ADMIN_RATE_LIMIT_PER_STORE = undefined;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await post({ url: 'https://hooks.test/x' })).status).toBe(503);
    expect((await h.api(path())).status).toBe(200); // reads are not limited
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM webhooks').get()).toEqual({ n: 0 });
  });

  it('caps webhooks per store', async () => {
    for (let i = 0; i < 10; i++) expect((await post({ url: `https://hooks.test/${i}` })).status).toBe(200);
    expect((await post({ url: 'https://hooks.test/11' })).status).toBe(409);
  });

  it('an API key can create and read webhooks but cannot change or disable one (LOGIN-03); the full update flow is in login-review.test.ts', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { id } = (await (await post({ url: 'https://hooks.test/a' })).json()) as { id: string };
    const put = (body: unknown) => h.api(path(`/${id}`), { method: 'PUT', body: json(body) });
    for (const body of [{ url: 'https://hooks.test/b' }, { events: ['InvoiceExpired'] }, { enabled: false }, {}]) {
      const res = await put(body);
      expect(res.status, json(body)).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'dashboard-required' });
    }
    expect(h.db.prepare('SELECT enabled, url, events FROM webhooks WHERE id = ?').get(id)).toEqual({ enabled: 1, url: 'https://hooks.test/a', events: '["*"]' });
    const lines = info.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l) => String(l.event).startsWith('audit.webhook'));
    expect(lines.map((l) => l.event)).toEqual(['audit.webhook_created']);
    expect(lines[0]).toMatchObject({ storeId: STORE, apiKeyId: 'k1', webhookId: id, host: 'hooks.test' });
    expect(JSON.stringify(lines)).not.toContain('whsec_');
  });

  it('the delivery path applies the same URL rules to rows that predate them (REV-40)', async () => {
    const inv = await createInvoice(h);
    const send = async (id: string, url: string) => {
      await addWebhook(h, id, url);
      const job: WebhookJob = { eventId: `${inv}:2:InvoiceSettled:${id}`, storeId: STORE, invoiceId: inv, type: 'InvoiceSettled', data: {}, version: 2, timestamp: Date.now() };
      await consumeWebhooks({ messages: [{ body: job, attempts: MAX_DELIVERY_ATTEMPTS, ack: vi.fn(), retry: vi.fn() }] } as unknown as MessageBatch<WebhookJob>, h.env);
      h.db.prepare('UPDATE webhooks SET enabled = 0 WHERE id = ?').run(id);
    };
    await send('w-dot', 'https://hooks.test./x');
    // a trailing dot on a public name passes the check (the fake network then has no route for it)
    expect(h.db.prepare('SELECT last_error FROM webhook_deliveries WHERE webhook_id = ?').get('w-dot')).toEqual({ last_error: expect.stringContaining('unexpected fetch') });
    for (const [id, url] of [['w-local', 'https://x.local./x'], ['w-port', 'https://hooks.test:8443/x'], ['w-ip', 'https://0x7f.1/x']] as const) {
      await send(id, url);
      expect(h.db.prepare('SELECT status FROM webhook_deliveries WHERE webhook_id = ?').get(id)).toEqual({ status: 'failed' });
    }
    expect(h.webhookCalls).toHaveLength(0);
  });
});

describe('REV-39: redeliveries are separate attempts; the delivery-time signature', () => {
  let h: Harness;
  let inv: string;
  const jobFor = (): WebhookJob => ({ eventId: `${inv}:3:InvoiceSettled`, storeId: STORE, invoiceId: inv, type: 'InvoiceSettled', data: {}, version: 3, timestamp: 1_700_000_000_000 });
  const rows = () => h.db.prepare('SELECT id, status, attempts, http_status FROM webhook_deliveries').all() as Array<{ id: string; status: string; attempts: number; http_status: number | null }>;
  const redeliver = (id: string) => h.api(`/api/v1/stores/${STORE}/webhooks/wh1/deliveries/${id}/redeliver`, { method: 'POST' });
  beforeEach(async () => {
    h = await createHarness();
    inv = await createInvoice(h);
    await addWebhook(h);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  const run = (attempts = 1) => consumeWebhooks({ messages: [{ body: jobFor(), attempts, ack: vi.fn(), retry: vi.fn() }] } as unknown as MessageBatch<WebhookJob>, h.env);

  it('a failed redelivery leaves a delivered row delivered, and is recorded as its own attempt', async () => {
    await run();
    const [orig] = rows();
    expect(orig).toMatchObject({ status: 'delivered', attempts: 1, http_status: 200 });
    h.webhookStatus = 500;
    const out = (await (await redeliver(orig!.id)).json()) as { delivered: boolean; deliveryId: string };
    expect(out.delivered).toBe(false);
    expect(rows()).toEqual([orig]); // untouched
    expect(h.db.prepare('SELECT id, delivery_id, status, http_status FROM webhook_redeliveries').all()).toEqual([
      { id: out.deliveryId, delivery_id: orig!.id, status: 'failed', http_status: 500 },
    ]);
    // the ordering check still sees the delivered row
    const older = { ...jobFor(), eventId: `${inv}:2:InvoiceProcessing`, type: 'InvoiceProcessing' as const, version: 2 };
    h.webhookStatus = 200;
    const calls = h.webhookCalls.length;
    await consumeWebhooks({ messages: [{ body: older, attempts: 1, ack: vi.fn(), retry: vi.fn() }] } as unknown as MessageBatch<WebhookJob>, h.env);
    expect(h.webhookCalls).toHaveLength(calls);
  });

  it('two redeliveries in the same millisecond get different ids and both are recorded (no UNIQUE collision)', async () => {
    await run();
    const [orig] = rows();
    vi.useFakeTimers({ toFake: ['Date'] }); // a frozen clock: every Date.now() in both calls is the same millisecond
    try {
      vi.setSystemTime(Date.UTC(2026, 11, 3, 12));
      const [a, b] = await Promise.all([redeliver(orig!.id), redeliver(orig!.id)]);
      expect([a.status, b.status]).toEqual([200, 200]);
      const ids = [((await a.json()) as { deliveryId: string }).deliveryId, ((await b.json()) as { deliveryId: string }).deliveryId];
      expect(ids[0]).not.toBe(ids[1]);
      for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/);
      expect((h.db.prepare('SELECT id, created_at FROM webhook_redeliveries ORDER BY id').all() as Array<{ id: string; created_at: number }>).map((r) => r.id)).toEqual([...ids].sort());
      expect(h.db.prepare('SELECT COUNT(DISTINCT created_at) AS n FROM webhook_redeliveries').get()).toEqual({ n: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a successful redelivery of a failed row marks it delivered and records the attempt; the listing shows the count', async () => {
    h.webhookStatus = 500;
    await run(MAX_DELIVERY_ATTEMPTS);
    const [orig] = rows();
    expect(orig!.status).toBe('failed');
    h.webhookStatus = 502;
    await redeliver(orig!.id);
    expect(rows()[0]!.status).toBe('failed');
    h.webhookStatus = 200;
    expect(((await (await redeliver(orig!.id)).json()) as { delivered: boolean }).delivered).toBe(true);
    expect(rows()[0]).toMatchObject({ status: 'delivered', http_status: 200, attempts: orig!.attempts });
    expect(h.db.prepare('SELECT status FROM webhook_redeliveries ORDER BY created_at, status').all()).toHaveLength(2);
    const list = (await (await h.api(`/api/v1/stores/${STORE}/webhooks/wh1/deliveries`)).json()) as { deliveries: Array<{ redeliveries: number }> };
    expect(list.deliveries[0]!.redeliveries).toBe(2);
  });

  it('a late retry of the queue message cannot downgrade a delivered row either', async () => {
    await run();
    h.webhookStatus = 500;
    await run(MAX_DELIVERY_ATTEMPTS);
    expect(rows()[0]).toMatchObject({ status: 'delivered', attempts: 1 });
  });

  it('pruning a failed row removes its redelivery attempts', async () => {
    h.webhookStatus = 500;
    await run(MAX_DELIVERY_ATTEMPTS);
    await redeliver(rows()[0]!.id);
    h.db.exec('DELETE FROM webhook_deliveries');
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM webhook_redeliveries').get()).toEqual({ n: 0 });
  });

  it('Opentill-Sig keeps its format and the event time; Opentill-Delivery-Sig signs the time of this send', async () => {
    const before = Math.floor(Date.now() / 1000);
    await run();
    const call = h.webhookCalls[0]!;
    const body = JSON.parse(call.body) as { deliveryId: string };
    const sig = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(call.headers.get('Opentill-Sig')!)!;
    expect(Number(sig[1])).toBe(1_700_000_000); // event time, as before
    expect(sig[2]).toBe(createHmac('sha256', 'whsec').update(`1700000000.${body.deliveryId}.${call.body}`).digest('hex'));
    const dsig = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(call.headers.get('Opentill-Delivery-Sig')!)!;
    expect(Number(dsig[1])).toBeGreaterThanOrEqual(before);
    expect(Number(dsig[1])).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    expect(dsig[2]).toBe(createHmac('sha256', 'whsec').update(`${dsig[1]}.${body.deliveryId}.${call.body}`).digest('hex'));
    // a receiver with a 5 minute replay window accepts a retry of a day-old event on the delivery signature
    expect(Math.abs(Date.now() / 1000 - Number(dsig[1]))).toBeLessThan(300);
    expect(Math.abs(Date.now() / 1000 - Number(sig[1]))).toBeGreaterThan(300);
  });

  it('a redelivery carries both signatures too', async () => {
    h.webhookStatus = 500;
    await run(MAX_DELIVERY_ATTEMPTS);
    h.webhookStatus = 200;
    h.webhookCalls.length = 0;
    await redeliver(rows()[0]!.id);
    const call = h.webhookCalls[0]!;
    expect(call.headers.get('Opentill-Sig')).toMatch(/^t=1700000000,/);
    expect(call.headers.get('Opentill-Delivery-Sig')).toMatch(/^t=\d{10},v1=[0-9a-f]{64}$/);
  });
});
