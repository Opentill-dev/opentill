// An owner adds another store from the dashboard (ADR 0018).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHarness, type Harness } from './harness';
import { addUser, Browser, MINUTE, ownerWithPasskey, signInByEmail, stepUpWithPasskey } from './auth-helpers';
import { createStore, MAX_STORES_PER_OWNER, parseStoreName } from '../src/store-create';

let h: Harness;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.UTC(2026, 11, 22, 12));
  h = await createHarness();
});
afterEach(() => vi.useRealTimers());

const add = (b: Browser, json: unknown = { name: 'Second Shop', currency: 'EUR' }, init = {}) => b.fetch('/account/stores', { method: 'POST', json, ...init });
const stores = () => (h.db.prepare('SELECT COUNT(*) AS n FROM stores').get() as { n: number }).n;

describe('POST /account/stores', () => {
  it('creates an empty store the user owns, audited and mailed, and leaves the other store alone', async () => {
    const { b } = await ownerWithPasskey(h);
    const before = h.db.prepare(`SELECT * FROM stores WHERE id = 's1'`).get();
    h.db.prepare(`UPDATE stores SET required_confirmations = 3 WHERE id = 's1'`).run();
    const res = await add(b, { name: '  Second   Shop ', currency: 'EUR' });
    expect(res.status).toBe(201);
    const made = (await res.json()) as { id: string; name: string };
    expect(made).toEqual({ id: made.id, name: 'Second Shop', currency: 'EUR' });
    expect(h.db.prepare('SELECT owner_user_id, name, default_currency, required_confirmations, max_invoice_sats, wallet_gap_limit, disabled, allow_single_source FROM stores WHERE id = ?').get(made.id)).toEqual({
      owner_user_id: 'u1', name: 'Second Shop', default_currency: 'EUR', required_confirmations: 3, max_invoice_sats: 1_000_000, wallet_gap_limit: 20, disabled: 0, allow_single_source: 0,
    });
    for (const t of ['wallets', 'api_keys', 'webhooks']) expect(h.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE store_id = ?`).get(made.id), t).toEqual({ n: 0 });
    expect(h.db.prepare(`SELECT * FROM stores WHERE id = 's1'`).get()).toEqual({ ...before, required_confirmations: 3 });
    expect((await b.session()).stores).toEqual([{ id: made.id, name: 'Second Shop', role: 'owner' }, { id: 's1', name: 'Shop', role: 'owner' }]);
    expect((await b.fetch(`/session/v1/stores/${made.id}/wallet`)).status).toBe(200);
    expect(h.db.prepare(`SELECT user_id, store_id FROM audit_log WHERE action = 'store_created'`).all()).toEqual([{ user_id: 'u1', store_id: made.id }]);
    const mail = h.emails.at(-1)!;
    expect(mail.to).toBe('a@example.com');
    expect(mail.text).toContain('"Second Shop"');
    expect((await b.fetch(`/session/v1/stores/${made.id}/invoices`, { method: 'POST', json: { amount: '5', currency: 'EUR' } })).ok).toBe(false); // no wallet: no payment
  });

  it('needs a session, the CSRF token, the right origin and a strong step-up', async () => {
    expect((await add(new Browser(h))).status).toBe(401);
    const { b, auth } = await ownerWithPasskey(h);
    expect((await add(b, undefined, { csrf: 'wrong' })).status).toBe(403);
    expect((await add(b, undefined, { origin: 'https://evil.example' })).status).toBe(403);
    vi.setSystemTime(Date.now() + 6 * MINUTE);
    expect(await (await add(b)).json()).toMatchObject({ code: 'step-up-required' });
    expect(stores()).toBe(1);
    await stepUpWithPasskey(b, auth);
    expect((await add(b)).status).toBe(201);
  });

  it('an email-link session is not enough, and an API key cannot reach it', async () => {
    const b = new Browser(h);
    await signInByEmail(b, 'a@example.com');
    expect(await (await add(b)).json()).toMatchObject({ code: 'step-up-required' });
    expect((await h.api('/account/stores', { method: 'POST', body: JSON.stringify({ name: 'X', currency: 'BTC' }) })).ok).toBe(false);
    expect(stores()).toBe(1);
  });

  it('refuses a viewer, a user without a store, and an owner with a paused store', async () => {
    addUser(h, { id: 'u2', email: 'viewer@example.com', store: 's1', role: 'viewer' });
    addUser(h, { id: 'u3', email: 'none@example.com' });
    for (const email of ['viewer@example.com', 'none@example.com']) {
      const { b } = await ownerWithPasskey(h, email);
      expect((await b.session()).newStore, email).toBeNull();
      const res = await add(b);
      expect([res.status, ((await res.json()) as { code: string }).code], email).toEqual([403, 'owner-required']);
    }
    const { b } = await ownerWithPasskey(h);
    h.db.prepare(`UPDATE stores SET disabled = 1 WHERE id = 's1'`).run();
    expect(await (await add(b)).json()).toMatchObject({ code: 'store-paused' });
    expect(stores()).toBe(1);
  });

  it('refuses bad names, a name in use and a currency the deployment does not price', async () => {
    const { b } = await ownerWithPasskey(h);
    for (const json of [{}, { name: ' ', currency: 'BTC' }, { name: 'x'.repeat(61), currency: 'BTC' }, { name: 'a\nb', currency: 'BTC' }, { name: 'a\u202eb', currency: 'BTC' }, { name: '\u3164', currency: 'BTC' }, { name: 5, currency: 'BTC' }, { name: 'Ok' }, { name: 'Ok', currency: 'XXX' }, { name: 'Ok', currency: 'eur' }]) {
      expect((await add(b, json)).status, JSON.stringify(json)).toBe(422);
    }
    expect(await (await add(b, { name: 'SHOP', currency: 'BTC' })).json()).toMatchObject({ code: 'name-in-use' });
    expect(stores()).toBe(1);
  });

  it('stops at the limit, also for requests at the same time', async () => {
    const results = await Promise.all(Array.from({ length: MAX_STORES_PER_OWNER + 5 }, (_, i) => createStore(h.env, { userId: 'u1', name: `Shop ${i}`, currency: 'BTC' })));
    expect(results.filter((r) => r.ok)).toHaveLength(MAX_STORES_PER_OWNER - 1);
    expect(stores()).toBe(MAX_STORES_PER_OWNER);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM memberships').get()).toEqual({ n: MAX_STORES_PER_OWNER });
    expect(await createStore(h.env, { userId: 'u1', name: 'One more', currency: 'BTC' })).toMatchObject({ code: 'store-limit' });
  });

  it('two requests with the same name at once make one store', async () => {
    const r = await Promise.all(['Twin', 'twin'].map((name) => createStore(h.env, { userId: 'u1', name, currency: 'BTC' })));
    expect(r.filter((x) => x.ok)).toHaveLength(1);
    expect(stores()).toBe(2);
  });

  it('the operator can turn it off', async () => {
    const { b } = await ownerWithPasskey(h);
    expect((await b.session()).newStore).toMatchObject({ currencies: expect.arrayContaining(['BTC']) });
    h.env.STORE_CREATION_ENABLED = 'false';
    expect((await b.session()).newStore).toBeNull();
    expect(await (await add(b)).json()).toMatchObject({ code: 'not-available' });
    expect(stores()).toBe(1);
  });
});

it('store names keep other alphabets and count characters, not bytes', () => {
  expect(parseStoreName(' Крамниця ')).toBe('Крамниця');
  expect(parseStoreName('🟧'.repeat(60))).toBe('🟧'.repeat(60));
  expect(parseStoreName('🟧'.repeat(61))).toBeUndefined();
});
