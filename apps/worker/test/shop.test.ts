// The public shop page: the owner's price list, and a shopper buying at the owner's price (ADR 0016).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHarness, STORE, type Harness } from './harness';
import { ownerWithPasskey } from './auth-helpers';
import { MAX_BODY_BYTES } from '../src/app';
import { parseShopConfig } from '../src/shop';

const session = (p: string) => `/session/v1/stores/${STORE}/${p}`;
let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  h.db.prepare("UPDATE stores SET default_currency = 'BTC' WHERE id = ?").run(STORE);
});
afterEach(() => vi.restoreAllMocks());

const shopper = (slug: string, path: string, init: RequestInit = {}) => h.request(`/shop/${slug}${path}`, { ...init, headers: { 'CF-Connecting-IP': '203.0.113.9', 'cf-turnstile-response': 'tok:shop-buy', 'content-type': 'application/json', ...(init.headers as object) } });
const publish = async (items: unknown[], slug: string | null = 'corner-shop') => {
  const { b } = await ownerWithPasskey(h);
  const res = await b.fetch(session('shop'), { method: 'PUT', json: { slug, items } });
  return { b, res };
};

describe('price list validation', () => {
  it('accepts good lists and refuses bad ones', () => {
    expect(parseShopConfig({ slug: 'corner-shop', items: [{ name: 'Coffee', amount: '0.0001' }] }).ok).toBe(true);
    expect(parseShopConfig({ slug: null, items: [] }).ok).toBe(true);
    for (const bad of [
      { slug: 'Ab', items: [] }, { slug: 'a--b', items: [] }, { slug: '-ab', items: [] }, { slug: 'dashboard', items: [] },
      { slug: 'ok-shop', items: [{ name: '', amount: '1' }] }, { slug: 'ok-shop', items: [{ name: '<b>', amount: '1' }] },
      { slug: 'ok-shop', items: [{ name: 'x', amount: '0' }] }, { slug: 'ok-shop', items: [{ name: 'x', amount: '-1' }] },
      { slug: 'ok-shop', items: Array.from({ length: 25 }, () => ({ name: 'x', amount: '1' })) }, { slug: 'ok-shop' }, null,
    ]) expect(parseShopConfig(bad).ok).toBe(false);
  });
});

describe('owner settings', () => {
  it('publishes, reads back, audits; an API key and a duplicate slug are refused', async () => {
    const { b, res } = await publish([{ name: 'Coffee', amount: '0.0001' }]);
    expect(await res.json()).toEqual({ slug: 'corner-shop', items: 1 });
    const read = (await (await b.fetch(session('shop'))).json()) as { slug: string; items: Array<{ id: string; name: string }> };
    expect(read.slug).toBe('corner-shop');
    expect(read.items[0]!.name).toBe('Coffee');
    expect(h.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'shop_changed'").get()).toEqual({ n: 1 });
    expect((await h.api(`/api/v1/stores/${STORE}/shop`, { method: 'PUT', body: JSON.stringify({ slug: 'x-shop', items: [] }) })).status).toBe(403);
    h.db.prepare("INSERT INTO stores (id, owner_user_id, name, created_at, wallet_gap_limit, allow_single_source, shop_slug) VALUES ('s2', 'u1', 'Other', 0, 20, 0, 'taken-slug')").run();
    expect((await b.fetch(session('shop'), { method: 'PUT', json: { slug: 'taken-slug', items: [] } })).status).toBe(409);
    expect((await b.fetch(session('shop'), { method: 'PUT', json: { slug: 'bad slug', items: [] } })).status).toBe(422);
  });

  it('keeps an item id across edits, so an open shop page keeps working', async () => {
    const { b } = await publish([{ name: 'Coffee', amount: '0.0001' }]);
    const first = ((await (await b.fetch(session('shop'))).json()) as { items: Array<{ id: string }> }).items[0]!.id;
    await b.fetch(session('shop'), { method: 'PUT', json: { slug: 'corner-shop', items: [{ id: first, name: 'Coffee (large)', amount: '0.0002' }] } });
    const after = ((await (await b.fetch(session('shop'))).json()) as { items: Array<{ id: string; name: string }> }).items;
    expect(after[0]).toMatchObject({ id: first, name: 'Coffee (large)' });
  });
});

describe('the public page', () => {
  it('lists the price list without store internals; unknown or unpublished shops are 404', async () => {
    await publish([{ name: 'Coffee', amount: '0.0001' }]);
    const res = await shopper('corner-shop', '/items');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['currency', 'items', 'name']);
    expect(JSON.stringify(body)).not.toContain(STORE);
    expect((await shopper('nope-shop', '/items')).status).toBe(404);
    expect((await shopper('x', '/items')).status).toBe(404);
  });

  it('a purchase makes an invoice at the owner’s price and ignores any amount the client sends', async () => {
    await publish([{ name: 'Coffee', amount: '0.0001' }]);
    const items = ((await (await shopper('corner-shop', '/items')).json()) as { items: Array<{ id: string }> }).items;
    const res = await shopper('corner-shop', '/buy', { method: 'POST', body: JSON.stringify({ itemId: items[0]!.id, amount: '0.0000001', currency: 'USD' }) });
    expect(res.status).toBe(200);
    const { checkoutLink } = (await res.json()) as { checkoutLink: string };
    expect(checkoutLink).toMatch(/\/i\/[0-9a-f-]{36}$/);
    const row = h.db.prepare('SELECT amount, currency, metadata FROM invoices ORDER BY created_at DESC LIMIT 1').get() as { amount: string; currency: string; metadata: string };
    expect(row.amount).toBe('0.0001');
    expect(row.currency).toBe('BTC');
    expect(JSON.parse(row.metadata)).toMatchObject({ itemDesc: 'Coffee', source: 'shop' });
  });

  it('refuses without the bot check, for an unknown item, a removed item, and a disabled store', async () => {
    await publish([{ name: 'Coffee', amount: '0.0001' }]);
    const items = ((await (await shopper('corner-shop', '/items')).json()) as { items: Array<{ id: string }> }).items;
    const buy = (itemId: string, headers: Record<string, string> = {}) => shopper('corner-shop', '/buy', { method: 'POST', body: JSON.stringify({ itemId }), headers });
    expect((await h.request('/shop/corner-shop/buy', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ itemId: items[0]!.id }) })).status).toBe(403);
    // a token solved for the checkout's address reveal cannot be used here
    expect((await buy(items[0]!.id, { 'cf-turnstile-response': 'tok' })).status).toBe(403);
    expect((await buy('00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect((await buy('not-an-id')).status).toBe(404);
    h.db.prepare('UPDATE stores SET disabled = 1 WHERE id = ?').run(STORE);
    expect((await buy(items[0]!.id)).status).toBe(503);
    expect((await shopper('corner-shop', '/items')).status).toBe(404);
  });
  it('stops selling when the store currency changed after publishing, and caps shop invoices waiting for approval', async () => {
    await publish([{ name: 'Coffee', amount: '0.0001' }]);
    const items = ((await (await shopper('corner-shop', '/items')).json()) as { items: Array<{ id: string }> }).items;
    const buy = () => shopper('corner-shop', '/buy', { method: 'POST', body: JSON.stringify({ itemId: items[0]!.id }) });
    h.db.prepare("UPDATE stores SET invoice_approval = 'manual'").run();
    for (let n = 0; n < 25; n++) expect((await buy()).status).toBe(200);
    expect((await buy()).status).toBe(429);
    // held invoices whose hold has run out no longer count, so abandoned orders cannot close the shop for good
    h.db.prepare("UPDATE invoices SET expires_at = 1 WHERE approval = 'pending'").run();
    expect((await buy()).status).toBe(200);
    h.db.prepare("UPDATE invoices SET expires_at = 9999999999999 WHERE approval = 'pending'").run();
    expect((await buy()).status).toBe(429);
    h.db.prepare("UPDATE stores SET invoice_approval = 'off'").run();
    h.db.prepare("UPDATE stores SET default_currency = 'USD' WHERE id = ?").run(STORE);
    expect((await buy()).status).toBe(503);
  });

  it('the database refuses a 25th shop item', async () => {
    await publish([{ name: 'Coffee', amount: '1' }]);
    const ins = h.db.prepare('INSERT INTO shop_items (id, store_id, name, amount, position) VALUES (?, ?, ?, ?, ?)');
    for (let n = 0; n < 23; n++) ins.run(crypto.randomUUID(), STORE, `x${n}`, '1', n + 1);
    expect(() => ins.run(crypto.randomUUID(), STORE, 'one too many', '1', 99)).toThrow(/limit/);
  });
});

describe('prices with leading zeros', () => {
  it('are saved without them, and one saved before that rule can be bought', async () => {
    const { b } = await publish([{ name: 'Coffee', amount: '00.0015' }]);
    const item = ((await (await b.fetch(session('shop'))).json()) as { items: Array<{ id: string; amount: string }> }).items[0]!;
    expect(item.amount).toBe('0.0015');
    h.db.prepare("UPDATE shop_items SET amount = '00.0015' WHERE id = ?").run(item.id);
    expect((await shopper('corner-shop', '/buy', { method: 'POST', body: JSON.stringify({ itemId: item.id }) })).status).toBe(200);
    expect(h.db.prepare('SELECT amount, amount_sats FROM invoices').get()).toEqual({ amount: '0.0015', amount_sats: 150_000 });
  });
});

describe('request size', () => {
  it('a body over the limit is refused before it is parsed, with and without a Content-Length', async () => {
    const body = JSON.stringify({ itemId: 'x'.repeat(MAX_BODY_BYTES) });
    for (const headers of [{}, { 'content-length': String(body.length) }]) {
      const res = await shopper('corner-shop', '/buy', { method: 'POST', body, headers });
      expect(res.status).toBe(413);
      expect(await res.json()).toMatchObject({ code: 'payload-too-large' });
    }
  });
});
