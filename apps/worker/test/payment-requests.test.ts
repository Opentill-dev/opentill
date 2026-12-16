// Payment requests (docs/adr/0017-payment-requests.md): owner creates pay links; the public page makes invoices.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHarness, STORE, type Harness } from './harness';
import { ownerWithPasskey } from './auth-helpers';
import { parsePaymentRequest } from '../src/payment-requests';

let h: Harness;
beforeEach(async () => {
  owner = undefined;
  h = await createHarness();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  h.db.prepare("UPDATE stores SET default_currency = 'BTC' WHERE id = ?").run(STORE);
});
afterEach(() => vi.restoreAllMocks());

const NOW = 1_800_000_000_000;
const SESSION = (p: string) => `/session/v1/stores/${STORE}/${p}`;
const payer = (id: string, path: string, init: RequestInit = {}) => h.request(`/pay/${id}${path}`, { ...init, headers: { 'CF-Connecting-IP': '203.0.113.9', 'cf-turnstile-response': 'tok:pay-request', 'content-type': 'application/json', ...(init.headers as object) } });
let owner: Awaited<ReturnType<typeof ownerWithPasskey>>['b'] | undefined;
const create = async (body: unknown) => {
  const b = owner ?? (owner = (await ownerWithPasskey(h)).b);
  const res = await b.fetch(SESSION('payment-requests'), { method: 'POST', json: body });
  return { b, res, json: (await res.clone().json().catch(() => ({}))) as { id: string; link: string } };
};

describe('validation', () => {
  it('accepts good requests and refuses bad ones', () => {
    expect(parsePaymentRequest({ title: ' Invoice 42 ', amount: '25.50', expiresAt: NOW + 1000 }, NOW)).toMatchObject({ ok: true, value: { title: 'Invoice 42', amount: '25.50', description: '' } });
    expect(parsePaymentRequest({ title: 'Tip jar' }, NOW)).toMatchObject({ ok: true, value: { amount: null, expiresAt: null } });
    for (const bad of [{ title: '' }, { title: '<b>x' }, { title: 'a', amount: '0' }, { title: 'a', amount: '1e3' }, { title: 'a', expiresAt: NOW - 1 }, { title: 'a', expiresAt: NOW + 400 * 86_400_000 }, { title: 'a', description: 'x'.repeat(301) }, null]) {
      expect(parsePaymentRequest(bad, NOW).ok).toBe(false);
    }
  });
});

describe('owner', () => {
  it('creates, lists with the invoice count, closes; audits; an API key cannot', async () => {
    const { b, res, json } = await create({ title: 'Deposit', description: 'Thanks', amount: '0.001' });
    expect(res.status).toBe(201);
    expect(json.link).toMatch(/\/pay\/[0-9a-f-]{36}$/);
    expect((await payer(json.id, '/pay', { method: 'POST', body: '{}' })).status).toBe(200);
    const list = (await (await b.fetch(SESSION('payment-requests'))).json()) as { requests: Array<{ id: string; status: string; invoices: number; currency: string }> };
    expect(list.requests[0]).toMatchObject({ id: json.id, status: 'open', invoices: 1, currency: 'BTC' });
    expect((await b.fetch(SESSION(`payment-requests/${json.id}/close`), { method: 'POST', json: {} })).status).toBe(200);
    expect((await b.fetch(SESSION(`payment-requests/${json.id}/close`), { method: 'POST', json: {} })).status).toBe(404);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'payment_request_changed'").get()).toMatchObject({ n: 2 });
    const key = await h.request(`/api/v1/stores/${STORE}/payment-requests`, { method: 'POST', headers: { authorization: `token ${h.apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ title: 'x' }) });
    expect([401, 403, 404]).toContain(key.status);
  });

  it('a disabled store hides its requests and refuses payment', async () => {
    const { json } = await create({ title: 'Deposit', amount: '0.001' });
    h.db.prepare('UPDATE stores SET disabled = 1 WHERE id = ?').run(STORE);
    expect((await payer(json.id, '/info')).status).toBe(404);
    expect((await payer(json.id, '/pay', { method: 'POST', body: '{}' })).status).toBe(503);
  });

  it('refuses bad input with 422', async () => {
    expect((await create({ title: '' })).res.status).toBe(422);
  });
});

describe('the public page', () => {
  it('shows the request; unknown and malformed ids are 404', async () => {
    const { json } = await create({ title: 'Deposit', amount: '0.001' });
    const info = (await (await payer(json.id, '/info')).json()) as Record<string, unknown>;
    expect(info).toMatchObject({ title: 'Deposit', amount: '0.001', currency: 'BTC', status: 'open' });
    expect(JSON.stringify(info)).not.toContain(STORE);
    expect((await payer('00000000-0000-4000-8000-000000000000', '/info')).status).toBe(404);
    expect((await payer('nope', '/info')).status).toBe(404);
  });

  it('a fixed amount ignores what the client sends; an open amount is validated', async () => {
    const fixed = (await create({ title: 'Fixed', amount: '0.001' })).json;
    expect((await payer(fixed.id, '/pay', { method: 'POST', body: JSON.stringify({ amount: '0.00000001' }) })).status).toBe(200);
    const open = (await create({ title: 'Open' })).json;
    expect((await payer(open.id, '/pay', { method: 'POST', body: '{}' })).status).toBe(422);
    expect((await payer(open.id, '/pay', { method: 'POST', body: JSON.stringify({ amount: '-1' }) })).status).toBe(422);
    expect((await payer(open.id, '/pay', { method: 'POST', body: JSON.stringify({ amount: '0.002' }) })).status).toBe(200);
    const rows = h.db.prepare('SELECT amount, metadata FROM invoices ORDER BY created_at').all() as Array<{ amount: string; metadata: string }>;
    expect(rows.map((r) => r.amount)).toEqual(['0.001', '0.002']);
    expect(JSON.parse(rows[0]!.metadata)).toMatchObject({ source: 'payment-request', paymentRequestId: fixed.id, itemDesc: 'Fixed' });
  });

  it('refuses without the right bot check, after closing, after expiry and when the store currency changed', async () => {
    const { json } = await create({ title: 'Deposit', amount: '0.001' });
    expect((await payer(json.id, '/pay', { method: 'POST', body: '{}', headers: { 'cf-turnstile-response': 'tok:shop-buy' } })).status).toBe(403);
    h.db.prepare('UPDATE payment_requests SET expires_at = 1 WHERE id = ?').run(json.id);
    expect((await payer(json.id, '/pay', { method: 'POST', body: '{}' })).status).toBe(409);
    expect(((await (await payer(json.id, '/info')).json()) as { status: string }).status).toBe('expired');
    h.db.prepare('UPDATE payment_requests SET expires_at = NULL WHERE id = ?').run(json.id);
    h.db.prepare("UPDATE stores SET default_currency = 'USD' WHERE id = ?").run(STORE);
    expect((await payer(json.id, '/pay', { method: 'POST', body: '{}' })).status).toBe(503);
    h.db.prepare("UPDATE stores SET default_currency = 'BTC' WHERE id = ?").run(STORE);
    h.db.prepare('UPDATE payment_requests SET closed_at = 1 WHERE id = ?').run(json.id);
    expect((await payer(json.id, '/pay', { method: 'POST', body: '{}' })).status).toBe(409);
  });

  it('caps public invoices waiting for approval, and the database caps requests per store', async () => {
    const { json } = await create({ title: 'Deposit', amount: '0.001' });
    h.db.prepare("UPDATE stores SET invoice_approval = 'manual'").run();
    for (let n = 0; n < 10; n++) expect((await payer(json.id, '/pay', { method: 'POST', body: '{}' })).status).toBe(200);
    // one link holds at most 10 of the queue, so another link still works
    expect((await payer(json.id, '/pay', { method: 'POST', body: '{}' })).status).toBe(429);
    const other = (await create({ title: 'Other', amount: '0.001' })).json;
    for (let n = 0; n < 10; n++) expect((await payer(other.id, '/pay', { method: 'POST', body: '{}' })).status).toBe(200);
    const third = (await create({ title: 'Third', amount: '0.001' })).json;
    for (let n = 0; n < 5; n++) expect((await payer(third.id, '/pay', { method: 'POST', body: '{}' })).status).toBe(200);
    expect((await payer(third.id, '/pay', { method: 'POST', body: '{}' })).status).toBe(429); // the store-wide 25 is reached
    const ins = h.db.prepare('INSERT INTO payment_requests (id, store_id, title, description, currency, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    for (let n = 0; n < 197; n++) ins.run(crypto.randomUUID(), STORE, `t${n}`, '', 'BTC', n);
    expect(() => ins.run(crypto.randomUUID(), STORE, 'one too many', '', 'BTC', 1)).toThrow(/limit/);
    // closing frees a slot
    h.db.prepare('UPDATE payment_requests SET closed_at = 1 WHERE id = ?').run(json.id);
    expect(() => ins.run(crypto.randomUUID(), STORE, 'fits now', '', 'BTC', 1)).not.toThrow();
  });
});
