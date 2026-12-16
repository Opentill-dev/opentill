// Regressions for the final audit findings closed after the first fix round (docs/security-audit-final.md):
// security headers on every answer (W-12) and webhooks for an invoice whose D1 row a restore removed (O-05).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebhookJob } from '../src/env';
import { consumeWebhooks, MAX_DELIVERY_ATTEMPTS } from '../src/webhook-consumer';
import { addWebhook, createHarness, createInvoice, revealAddress, STORE, type Harness } from './harness';

let h: Harness;
beforeEach(async () => {
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  h = await createHarness();
});
afterEach(() => vi.restoreAllMocks());

describe('W-12: HSTS and nosniff on every answer', () => {
  it.each(['/health', '/health/chain', '/no-such-route', `/api/v1/stores/${STORE}/invoices`])('%s', async (path) => {
    const res = await h.request(path);
    expect(res.headers.get('Strict-Transport-Security')).toMatch(/^max-age=\d{8,}/);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });
});

describe('O-05: an invoice whose D1 row is gone (a restore to an older point)', () => {
  it('the row is rebuilt from the invoice object, with the creation data, by the API read and by the next webhook', async () => {
    const res = await h.api(`/api/v1/stores/${STORE}/invoices`, { method: 'POST', body: JSON.stringify({ amount: '0.0015', currency: 'BTC', metadata: { orderId: 'A-17' } }) });
    const invoiceId = ((await res.json()) as { id: string }).id;
    const before = h.db.prepare('SELECT amount, currency, metadata, created_at, expires_at, amount_sats, redirect_url FROM invoices WHERE id = ?').get(invoiceId);
    h.db.prepare('DELETE FROM invoices WHERE id = ?').run(invoiceId);
    const got = await h.api(`/api/v1/stores/${STORE}/invoices/${invoiceId}`);
    expect(got.status).toBe(200);
    expect(await got.json()).toMatchObject({ id: invoiceId, amount: '0.0015', currency: 'BTC', metadata: { orderId: 'A-17' } });
    expect(h.db.prepare('SELECT amount, currency, metadata, created_at, expires_at, amount_sats, redirect_url FROM invoices WHERE id = ?').get(invoiceId)).toEqual(before);
    // the object rebuilds only into its own store, and an unknown id stays 404
    h.db.prepare('DELETE FROM invoices WHERE id = ?').run(invoiceId);
    expect(await h.env.INVOICE.get(h.env.INVOICE.idFromName(invoiceId)).restoreRow('another-store')).toBe('none');
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM invoices WHERE id = ?').get(invoiceId)).toEqual({ n: 0 });
    expect((await h.api(`/api/v1/stores/${STORE}/invoices/${crypto.randomUUID()}`)).status).toBe(404);
    // the webhook path
    await addWebhook(h);
    const body: WebhookJob = {
      eventId: `${invoiceId}:9:InvoiceSettled`, storeId: STORE, invoiceId, type: 'InvoiceSettled',
      data: { manuallyMarked: false, overPaid: false }, version: 9, timestamp: Date.now(),
    };
    const msg = { body, attempts: 1, ack: vi.fn(), retry: vi.fn(), id: 'm', timestamp: new Date() };
    await consumeWebhooks({ messages: [msg] } as unknown as MessageBatch<WebhookJob>, h.env);
    expect(h.webhookCalls).toHaveLength(1);
    expect(JSON.parse(String(h.webhookCalls[0]!.body)).metadata).toEqual({ orderId: 'A-17' });
    expect(h.db.prepare('SELECT status, invoice_id FROM webhook_deliveries').get()).toMatchObject({ status: 'delivered', invoice_id: invoiceId });
  });

  it('a record from before this change (no creation data), with an address: the row comes back with its address, the amount in BTC and empty metadata', async () => {
    const invoiceId = await createInvoice(h);
    expect((await revealAddress(h, invoiceId)).status).toBe(200);
    const storage = h.invoices.storage(invoiceId);
    const rec = (await storage.get<Record<string, unknown>>('record'))!;
    delete rec.creation;
    await storage.put('record', rec);
    const before = h.db.prepare('SELECT address, wallet_id, derivation_index, amount_sats, expires_at FROM invoices WHERE id = ?').get(invoiceId);
    h.db.prepare('DELETE FROM invoices WHERE id = ?').run(invoiceId);
    expect((await h.api(`/api/v1/stores/${STORE}/invoices/${invoiceId}`)).status).toBe(200);
    expect(h.db.prepare('SELECT address, wallet_id, derivation_index, amount_sats, expires_at FROM invoices WHERE id = ?').get(invoiceId)).toEqual(before);
    expect(h.db.prepare('SELECT amount, currency, metadata FROM invoices WHERE id = ?').get(invoiceId)).toEqual({ amount: '0.00150000', currency: 'BTC', metadata: '{}' });
  });

  it('a rebuild that fails answers 404 and logs, never 500', async () => {
    const invoiceId = await createInvoice(h);
    h.db.prepare('DELETE FROM invoices WHERE id = ?').run(invoiceId);
    const real = h.env.INVOICE;
    h.env.INVOICE = { idFromName: (n: string) => real.idFromName(n), get: () => ({ restoreRow: async () => { throw new Error('FOREIGN KEY constraint failed'); } }) } as unknown as typeof real;
    expect((await h.api(`/api/v1/stores/${STORE}/invoices/${invoiceId}`)).status).toBe(404);
    h.env.INVOICE = real;
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain('invoice.row_restore_failed');
  });

  it('without an invoice object: delivered once, recorded without the row, and not POSTed again', async () => {
    const invoiceId = crypto.randomUUID(); // a row and an object both gone
    await addWebhook(h);
    h.db.exec('PRAGMA foreign_keys = ON');
    const body: WebhookJob = {
      eventId: `${invoiceId}:9:InvoiceSettled`, storeId: STORE, invoiceId, type: 'InvoiceSettled',
      data: { manuallyMarked: false, overPaid: false }, version: 9, timestamp: Date.now(),
    };
    const msg = { body, attempts: 1, ack: vi.fn(), retry: vi.fn(), id: 'm', timestamp: new Date() };
    await consumeWebhooks({ messages: [msg] } as unknown as MessageBatch<WebhookJob>, h.env);
    expect(h.webhookCalls).toHaveLength(1);
    expect(msg.ack).toHaveBeenCalled();
    expect(msg.retry).not.toHaveBeenCalled();
    const row = h.db.prepare('SELECT status, invoice_id, payload FROM webhook_deliveries').get() as Record<string, unknown>;
    expect(row).toMatchObject({ status: 'delivered', invoice_id: null });
    expect(JSON.parse(row.payload as string).invoiceId).toBe(invoiceId); // still redeliverable and traceable
    expect(MAX_DELIVERY_ATTEMPTS).toBeGreaterThan(1);

    // An older event retried after the newer one was delivered is still superseded.
    const old = { ...msg, body: { ...body, eventId: `${invoiceId}:5:InvoiceProcessing`, type: 'InvoiceProcessing' as const, version: 5 }, ack: vi.fn() };
    await consumeWebhooks({ messages: [old] } as unknown as MessageBatch<WebhookJob>, h.env);
    expect(h.webhookCalls).toHaveLength(1);
    expect(old.ack).toHaveBeenCalled();
  });
});

describe('O-14: AGPL source offer', () => {
  it('/source redirects to SOURCE_URL (https only) or the upstream repository, and both pages link to it', async () => {
    const loc = async () => (await h.request('/source', { redirect: 'manual' })).headers.get('Location');
    expect(await loc()).toBe('https://github.com/opentill-dev/opentill');
    h.env.SOURCE_URL = 'https://git.example/fork';
    expect(await loc()).toBe('https://git.example/fork');
    h.env.SOURCE_URL = 'javascript:alert(1)';
    expect(await loc()).toBe('https://github.com/opentill-dev/opentill');
    const { readFileSync } = await import('node:fs');
    for (const page of ['checkout.html', 'dashboard.html', 'shop.html', 'pay.html']) {
      expect(readFileSync(new URL(`../../checkout/public/${page}`, import.meta.url), 'utf8'), page).toContain('href="/source"');
    }
  });
});
