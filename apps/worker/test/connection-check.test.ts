// What a BTCPay-style shop calls to check its connection: GET /api/v1/api-keys/current and
// GET /api/v1/stores/:storeId. Both reveal only what the key's holder is entitled to: the key's label and
// permissions, and the store's id, name and default currency.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { addUser, ownerWithPasskey } from './auth-helpers';
import { createHarness, API_KEY, STORE, type Harness } from './harness';

const INVOICE_KEY = ['btcpay.store.cancreateinvoice', 'btcpay.store.canviewinvoices', 'btcpay.store.canmodifyinvoices'];
const current = (h: Harness, init?: RequestInit & { key?: string }) => h.api('/api/v1/api-keys/current', init);

describe('GET /api/v1/api-keys/current', () => {
  it('answers with the label and the permissions of the key, never the key', async () => {
    const h = await createHarness({ permissions: INVOICE_KEY.map((p) => `${p}:${STORE}`) });
    h.db.prepare("UPDATE api_keys SET label = 'Shop' WHERE id = 'k1'").run();
    const res = await current(h);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ label: 'Shop', permissions: INVOICE_KEY.map((p) => `${p}:${STORE}`) });
    expect(text).not.toContain(API_KEY);
  });

  it('lists unscoped permissions as stored and leaves out a scope for another store', async () => {
    const h = await createHarness({ permissions: ['btcpay.store.canviewinvoices', `btcpay.store.cancreateinvoice:${STORE}`, 'btcpay.store.canmodifyinvoices:other'] });
    const body = (await (await current(h)).json()) as { label: string | null; permissions: string[] };
    expect(body.label).toBeNull();
    expect(body.permissions).toEqual(['btcpay.store.canviewinvoices', `btcpay.store.cancreateinvoice:${STORE}`]);
  });

  it('needs a key: 401 without the header, the same 403 for a wrong or a revoked key', async () => {
    const h = await createHarness();
    const none = await h.request('/api/v1/api-keys/current');
    expect(none.status).toBe(401);
    expect(none.headers.get('cache-control')).toBe('no-store');
    expect(await none.json()).toMatchObject({ code: 'unauthenticated' });
    expect((await h.request('/api/v1/api-keys/current', { headers: { Authorization: 'Bearer abc' } })).status).toBe(401);
    const wrong = await current(h, { key: 'not-the-key' });
    expect(wrong.status).toBe(403);
    expect(wrong.headers.get('cache-control')).toBe('no-store');
    const wrongBody = await wrong.json();
    expect(wrongBody).toMatchObject({ code: 'unauthorized' });
    h.db.prepare("UPDATE api_keys SET revoked_at = 1 WHERE id = 'k1'").run();
    const revoked = await current(h);
    expect(revoked.status).toBe(403);
    expect(await revoked.json()).toEqual(wrongBody);
  });

  it('marks the key as used', async () => {
    const h = await createHarness();
    expect((h.db.prepare("SELECT last_used_at FROM api_keys WHERE id = 'k1'").get() as { last_used_at: number | null }).last_used_at).toBeNull();
    await current(h);
    expect((h.db.prepare("SELECT last_used_at FROM api_keys WHERE id = 'k1'").get() as { last_used_at: number }).last_used_at).toBeGreaterThan(0);
  });

  it('is limited per client IP before the database is read, and fails open without the binding', async () => {
    const h = await createHarness();
    const seen: string[] = [];
    h.env.API_KEY_INFO_RATE_LIMIT_PER_IP = { limit: async ({ key }: { key: string }) => (seen.push(key), { success: false }) } as unknown as Env['API_KEY_INFO_RATE_LIMIT_PER_IP'];
    const limited = await current(h, { headers: { 'CF-Connecting-IP': '203.0.113.7' } });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('60');
    expect(limited.headers.get('cache-control')).toBe('no-store');
    expect(await limited.json()).toMatchObject({ code: 'rate-limited' });
    expect(seen).toEqual(['key-info:203.0.113.7']);
    // Refused before the lookup: the key was not even marked as used.
    expect((h.db.prepare("SELECT last_used_at FROM api_keys WHERE id = 'k1'").get() as { last_used_at: number | null }).last_used_at).toBeNull();
    h.env.API_KEY_INFO_RATE_LIMIT_PER_IP = undefined;
    expect((await current(h)).status).toBe(200);
  });

  it('counts a request without the header against nothing: the header check comes first', async () => {
    const h = await createHarness();
    const seen: string[] = [];
    h.env.API_KEY_INFO_RATE_LIMIT_PER_IP = { limit: async ({ key }: { key: string }) => (seen.push(key), { success: true }) } as unknown as Env['API_KEY_INFO_RATE_LIMIT_PER_IP'];
    expect((await h.request('/api/v1/api-keys/current')).status).toBe(401);
    expect(seen).toEqual([]);
  });

  it('is not a way to use the key on another route: it grants nothing by itself', async () => {
    const h = await createHarness({ permissions: [] });
    expect(((await (await current(h)).json()) as { permissions: string[] }).permissions).toEqual([]);
    expect((await h.api(`/api/v1/stores/${STORE}/invoices`)).status).toBe(403);
  });
});

describe('GET /api/v1/stores/:storeId', () => {
  it('lets the three invoice permissions a shop needs read the store, and shows its identity only', async () => {
    const h = await createHarness({ permissions: INVOICE_KEY });
    h.db.prepare("UPDATE stores SET name = 'Example Shop', default_currency = 'USD' WHERE id = ?").run(STORE);
    const res = await h.api(`/api/v1/stores/${STORE}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ id: STORE, name: 'Example Shop', defaultCurrency: 'USD' });
  });

  it('needs canviewinvoices: a create-only key is refused', async () => {
    const h = await createHarness({ permissions: ['btcpay.store.cancreateinvoice'] });
    const res = await h.api(`/api/v1/stores/${STORE}`);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'missing-permission' });
  });

  it('is refused without a key, with a key of another store and with a store that does not exist', async () => {
    const h = await createHarness();
    expect((await h.request(`/api/v1/stores/${STORE}`)).status).toBe(401);
    h.db.prepare("INSERT INTO stores (id, owner_user_id, name, created_at, wallet_gap_limit) VALUES ('s2', 'u1', 'Other', 0, 20)").run();
    expect((await h.api('/api/v1/stores/s2')).status).toBe(403);
    expect((await h.api('/api/v1/stores/no-such-store')).status).toBe(403);
  });

});

describe('GET /session/v1/stores/:storeId (the dashboard mount)', () => {
  let h: Harness;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 3, 12));
    h = await createHarness();
    h.db.prepare("UPDATE stores SET name = 'Example Shop', default_currency = 'USD' WHERE id = ?").run(STORE);
  });
  afterEach(() => vi.useRealTimers());

  it('needs a signed-in member: 401 without a session', async () => {
    expect((await h.request(`/session/v1/stores/${STORE}`)).status).toBe(401);
  });

  it('is readable by a signed-in owner and by a viewer, with the same identity-only body', async () => {
    for (const role of ['owner', 'viewer'] as const) {
      const email = `${role}@example.com`;
      addUser(h, { id: `u-${role}`, email, store: STORE, role });
      const { b } = await ownerWithPasskey(h, email);
      const res = await b.fetch(`/session/v1/stores/${STORE}`);
      expect(res.status, role).toBe(200);
      expect(await res.json(), role).toEqual({ id: STORE, name: 'Example Shop', defaultCurrency: 'USD' });
    }
  });

  it('is a 404 for a signed-in user who is not a member of the store', async () => {
    addUser(h, { id: 'u-out', email: 'outsider@example.com' });
    const { b } = await ownerWithPasskey(h, 'outsider@example.com');
    const res = await b.fetch(`/session/v1/stores/${STORE}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'store-not-found' });
  });
});
