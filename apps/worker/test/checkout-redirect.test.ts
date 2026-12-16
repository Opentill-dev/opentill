// `checkout.redirectURL` (ADDR-04): a return address is accepted only for a site the merchant allowed in the dashboard,
// the allow-list is a dashboard-only security setting, and the shopper status carries the address only while its
// site is still allowed. Pure rules are in packages/core/test/redirect-url.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHarness, createInvoice, migrate, STORE, type Harness } from './harness';
import { addUser, ownerWithPasskey, MINUTE, stepUpWithPasskey } from './auth-helpers';
import { DatabaseSync } from 'node:sqlite';

const T0 = Date.UTC(2026, 11, 6, 12);
const at = (ms: number) => vi.setSystemTime(T0 + ms);
const session = (p: string) => `/session/v1/stores/${STORE}/${p}`;
const SHOP = 'https://shop.example.com';
let h: Harness;

const origins = () => JSON.parse((h.db.prepare('SELECT redirect_origins AS o FROM stores WHERE id = ?').get(STORE) as { o: string }).o) as string[];
const setOrigins = (list: string[]) => h.db.prepare('UPDATE stores SET redirect_origins = ? WHERE id = ?').run(JSON.stringify(list), STORE);
const create = (checkout: Record<string, unknown>) =>
  h.api(`/api/v1/stores/${STORE}/invoices`, { method: 'POST', body: JSON.stringify({ amount: '0.001', checkout }) });
const shopper = async (id: string) => (await (await h.request(`/checkout/${id}/status`)).json()) as Record<string, unknown>;
const invoiceRow = (id: string) =>
  h.db.prepare('SELECT redirect_url AS url, redirect_automatically AS auto FROM invoices WHERE id = ?').get(id) as { url: string | null; auto: number };

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
  h = await createHarness();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the allow-list (stores.redirect_origins)', () => {
  it('starts empty, so no return address is accepted until an owner adds a site', async () => {
    expect(origins()).toEqual([]);
    const get = await h.api(`/api/v1/stores/${STORE}/checkout-redirects`);
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual({ origins: [], max: 10 });
  });

  it('a signed-in owner sets it with a strong step-up: sites are normalised, the change is audited and every owner is mailed', async () => {
    addUser(h, { id: 'u2', email: 'b@example.com', store: STORE, role: 'owner' });
    const { b, auth } = await ownerWithPasskey(h);
    h.emails.length = 0;
    const put = (body: unknown) => b.fetch(session('checkout-redirects'), { method: 'PUT', json: body });
    const res = await put({ origins: ['https://Shop.Example.com/', 'https://shop.example.com', 'https://pay.example.com:8443'] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ origins: [SHOP, 'https://pay.example.com:8443'], max: 10 });
    expect(origins()).toEqual([SHOP, 'https://pay.example.com:8443']);
    for (const to of ['a@example.com', 'b@example.com']) {
      const m = h.emails.find((x) => x.to === to)!;
      expect(m.subject).toContain('sites shoppers return to');
      expect(m.text).toContain(`Added: ${SHOP}`);
      expect(m.text).toContain('By: a@example.com');
    }
    // the same list again changes nothing and mails nobody; removing a site is mailed as removed
    h.emails.length = 0;
    expect((await put({ origins: [SHOP, 'https://pay.example.com:8443'] })).status).toBe(200);
    expect(h.emails).toEqual([]);
    expect((await put({ origins: [SHOP] })).status).toBe(200);
    expect(h.emails.find((x) => x.to === 'b@example.com')!.text).toContain('Removed: https://pay.example.com:8443');
    expect(h.db.prepare("SELECT action, outcome FROM audit_log WHERE action = 'checkout_redirects_changed' ORDER BY id").all()).toHaveLength(3);
    // an empty list switches the return off
    expect((await put({ origins: [] })).status).toBe(200);
    expect(origins()).toEqual([]);
    // a stale step-up is refused
    at(6 * MINUTE);
    const stale = await put({ origins: [SHOP] });
    expect(stale.status).toBe(403);
    expect(await stale.json()).toMatchObject({ code: 'step-up-required', strong: true });
    await stepUpWithPasskey(b, auth);
    expect((await put({ origins: [SHOP] })).status).toBe(200);
  });

  it('does not overwrite a change another owner made in between (409), and says nothing in the audit log or by email about the failed one', async () => {
    const { b } = await ownerWithPasskey(h);
    setOrigins([SHOP]);
    const d1 = h.env.DB;
    const realPrepare = d1.prepare.bind(d1);
    let injected = false;
    d1.prepare = ((sql: string) => {
      if (!injected && sql.startsWith('UPDATE stores SET redirect_origins')) {
        injected = true;
        h.db.prepare('UPDATE stores SET redirect_origins = ? WHERE id = ?').run(JSON.stringify([SHOP, 'https://other.example.com']), STORE);
      }
      return realPrepare(sql);
    }) as typeof d1.prepare;
    h.emails.length = 0;
    const res = await b.fetch(session('checkout-redirects'), { method: 'PUT', json: { origins: ['https://pay.example.com'] } });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'conflict' });
    expect(origins()).toEqual([SHOP, 'https://other.example.com']);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'checkout_redirects_changed'").get()).toEqual({ n: 0 });
    expect(h.emails).toEqual([]);
    d1.prepare = realPrepare;
    expect((await b.fetch(session('checkout-redirects'), { method: 'PUT', json: { origins: ['https://pay.example.com'] } })).status).toBe(200);
  });

  it('refuses anything that is not a list of plain sites (422) and changes nothing', async () => {
    const { b } = await ownerWithPasskey(h);
    setOrigins([SHOP]);
    const many = Array.from({ length: 11 }, (_, i) => `https://s${i}.example.com`);
    for (const body of [{}, { origins: SHOP }, { origins: ['http://shop.example.com'] }, { origins: ['https://shop.example.com/path'] }, { origins: ['https://203.0.113.5'] }, { origins: ['https://localhost'] }, { origins: ['https://*.example.com'] }, { origins: [42] }, { origins: many }]) {
      const res = await b.fetch(session('checkout-redirects'), { method: 'PUT', json: body });
      expect(res.status, JSON.stringify(body).slice(0, 60)).toBe(422);
    }
    expect(origins()).toEqual([SHOP]);
  });

  it('an API key can read the list but cannot change it (a leaked key must not widen it)', async () => {
    setOrigins([SHOP]);
    expect(await (await h.api(`/api/v1/stores/${STORE}/checkout-redirects`)).json()).toMatchObject({ origins: [SHOP] });
    const put = await h.api(`/api/v1/stores/${STORE}/checkout-redirects`, { method: 'PUT', body: JSON.stringify({ origins: ['https://evil.example.com'] }) });
    expect(put.status).toBe(403);
    expect(await put.json()).toMatchObject({ code: 'dashboard-required' });
    expect(origins()).toEqual([SHOP]);
    // a key without the settings permission cannot even read it
    const bare = await createHarness({ permissions: ['btcpay.store.canviewinvoices'] });
    expect((await bare.api(`/api/v1/stores/${STORE}/checkout-redirects`)).status).toBe(403);
  });
});

describe('creating an invoice with checkout.redirectURL', () => {
  it('is refused while the site is not allowed, with a message that says where to allow it, and creates nothing', async () => {
    const res = await create({ redirectURL: `${SHOP}/thanks` });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe('redirect-url-not-allowed');
    expect(body.message).toContain(SHOP);
    expect(body.message).toContain('Return addresses');
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM invoices').get()).toEqual({ n: 0 });
  });

  it('is accepted for an allowed site: the URL is stored normalised, with the automatic flag', async () => {
    setOrigins([SHOP]);
    const plain = (await (await create({ redirectURL: `${SHOP}/thanks?o=1` })).json()) as { id: string };
    expect(invoiceRow(plain.id)).toEqual({ url: `${SHOP}/thanks?o=1`, auto: 0 });
    const auto = (await (await create({ redirectURL: 'https://Shop.Example.com:443/done', redirectAutomatically: true })).json()) as { id: string };
    expect(invoiceRow(auto.id)).toEqual({ url: `${SHOP}/done`, auto: 1 });
  });

  it.each([
    ['a sibling host', 'https://evil.shop.example.com/x'],
    ['the parent host', 'https://example.com/x'],
    ['a look-alike suffix', 'https://shop.example.com.evil.example/x'],
    ['another port', 'https://shop.example.com:8443/x'],
    ['userinfo that hides the host', 'https://shop.example.com@evil.example/x'],
  ])('refuses %s even though a site is allowed', async (_n, url) => {
    setOrigins([SHOP]);
    expect((await create({ redirectURL: url })).status).toBe(422);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM invoices').get()).toEqual({ n: 0 });
  });

  it('refuses a malformed URL as a validation error, before the allow-list', async () => {
    setOrigins([SHOP]);
    for (const url of ['http://shop.example.com/x', 'javascript:alert(1)', `${SHOP}/${'a'.repeat(2000)}`, 'not a url']) {
      const res = await create({ redirectURL: url });
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ code: 'validation-error' });
    }
    expect((await create({ redirectURL: `${SHOP}/x`, redirectAutomatically: 'yes' })).status).toBe(422);
  });

  it('keeps working without a return address, whatever the list holds (null and absent are the same)', async () => {
    const a = await createInvoice(h, { amount: '0.001' });
    const b = (await (await create({ redirectURL: null, redirectAutomatically: true })).json()) as { id: string };
    expect(invoiceRow(a)).toEqual({ url: null, auto: 0 });
    expect(invoiceRow(b.id)).toEqual({ url: null, auto: 0 });
  });
});

describe('the shopper status', () => {
  it('has no returnTo for an invoice without one (the field list is unchanged)', async () => {
    setOrigins([SHOP]);
    const id = await createInvoice(h, { amount: '0.001' });
    expect(await shopper(id)).not.toHaveProperty('returnTo');
  });

  it('carries the URL, its host and the automatic flag while the site is allowed', async () => {
    setOrigins([SHOP]);
    const { id } = (await (await create({ redirectURL: `${SHOP}/thanks?o=1`, redirectAutomatically: true })).json()) as { id: string };
    expect((await shopper(id)).returnTo).toEqual({ url: `${SHOP}/thanks?o=1`, host: 'shop.example.com', automatically: true });
  });

  it('drops it at once when the site is removed from the list, for invoices already created, and brings it back if it is re-added', async () => {
    setOrigins([SHOP]);
    const { id } = (await (await create({ redirectURL: `${SHOP}/thanks` })).json()) as { id: string };
    setOrigins([]);
    expect(await shopper(id)).not.toHaveProperty('returnTo');
    setOrigins(['https://other.example.com']);
    expect(await shopper(id)).not.toHaveProperty('returnTo');
    setOrigins([SHOP]);
    expect(await shopper(id)).toHaveProperty('returnTo');
  });

  it('never returns a stored value that today\'s rules refuse (a row written by hand or by an older rule)', async () => {
    setOrigins([SHOP]);
    const id = await createInvoice(h, { amount: '0.001' });
    for (const bad of ['javascript:alert(1)', 'http://shop.example.com/x', `${SHOP}\\@evil.example/`, '', 'x']) {
      h.db.prepare('UPDATE invoices SET redirect_url = ? WHERE id = ?').run(bad, id);
      expect(await shopper(id), bad).not.toHaveProperty('returnTo');
    }
  });

  it('exposes nothing else from the store row (the join adds no other field)', async () => {
    setOrigins([SHOP]);
    const { id } = (await (await create({ redirectURL: `${SHOP}/x` })).json()) as { id: string };
    const body = await shopper(id);
    expect(Object.keys(body)).not.toContain('redirect_origins');
    expect(JSON.stringify(body)).not.toContain('origins');
  });
});

describe('migration 0017', () => {
  it('adds the columns with safe defaults to a populated database, and bounds the flag', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db, '0016_invoice_order_id_index.sql');
    db.exec("INSERT INTO users (id, email, created_at) VALUES ('u', 'a@example.com', 0)");
    db.exec("INSERT INTO stores (id, owner_user_id, name, created_at) VALUES ('s1', 'u', 'Shop', 0)");
    db.exec(`INSERT INTO invoices (id, store_id, status, amount, currency, amount_sats, created_at, expires_at, updated_at) VALUES ('i1', 's1', 'New', '1', 'BTC', 1000, 0, 0, 0)`);
    migrate(db, undefined, '0016_invoice_order_id_index.sql');
    expect(db.prepare('SELECT redirect_origins AS o FROM stores').get()).toEqual({ o: '[]' });
    expect(db.prepare('SELECT redirect_url AS u, redirect_automatically AS a FROM invoices').get()).toEqual({ u: null, a: 0 });
    expect(() => db.exec("UPDATE invoices SET redirect_automatically = 2 WHERE id = 'i1'")).toThrow(/CHECK/);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
