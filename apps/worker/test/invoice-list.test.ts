// GET /api/v1/stores/:storeId/invoices: the merchant invoice list (Greenfield-compatible).
// Auth and permission, store isolation, filters (status, dates), paging bounds, ordering,
// the rate limit, and that each item is exactly the GET-by-id object.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../src/crypto';
import { INVOICE_LIST_MAX_SKIP, INVOICE_LIST_MAX_TAKE } from '../src/app';
import { createHarness, createInvoice, STORE, type Harness } from './harness';

const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const at = (ms: number) => vi.setSystemTime(T0 + ms);
const list = (h: Harness, query = '', init?: RequestInit & { key?: string }) => h.api(`/api/v1/stores/${STORE}/invoices${query}`, init);
const ids = async (res: Response) => ((await res.json()) as Array<{ id: string }>).map((i) => i.id);

/** Second store with its own key and one invoice, written straight into D1. */
async function otherStore(h: Harness): Promise<{ key: string; invoiceId: string }> {
  const key = 'other-store-key';
  h.db.prepare(`INSERT INTO stores (id, owner_user_id, name, created_at, wallet_gap_limit) VALUES ('s2', 'u1', 'Other', 0, 20)`).run();
  h.db.prepare(`INSERT INTO api_keys (id, key_hash, store_id, user_id, permissions, created_at) VALUES ('k2', ?, 's2', 'u1', ?, 0)`)
    .run(await sha256Hex(key), JSON.stringify(['btcpay.store.canmodifystoresettings']));
  const res = await h.api('/api/v1/stores/s2/invoices', { method: 'POST', key, body: JSON.stringify({ amount: '0.001' }) });
  expect(res.status).toBe(200);
  return { key, invoiceId: ((await res.json()) as { id: string }).id };
}

let h: Harness;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
  h = await createHarness();
});
afterEach(() => vi.useRealTimers());

describe('GET /api/v1/stores/:storeId/invoices', () => {
  it('lists the store invoices newest first, each item identical to GET by id', async () => {
    const a = await createInvoice(h, { amount: '0.001', metadata: { orderId: 'A-1' } });
    at(60_000);
    const b = await createInvoice(h, { amount: '0.002' });
    at(120_000);
    const res = await list(h);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const items = (await res.json()) as Array<Record<string, unknown>>;
    expect(items.map((i) => i.id)).toEqual([b, a]);
    for (const item of items) {
      const one = await (await h.api(`/api/v1/stores/${STORE}/invoices/${String(item.id)}`)).json();
      expect(item).toEqual(one);
    }
    expect(items[1]).toMatchObject({ metadata: { orderId: 'A-1' }, status: 'New', storeId: STORE });
  });

  it('returns an empty array for a store without invoices', async () => {
    expect(await (await list(h)).json()).toEqual([]);
  });

  it('needs an API key and canviewinvoices', async () => {
    const none = await h.request(`/api/v1/stores/${STORE}/invoices`);
    expect(none.status).toBe(401);
    expect((await list(h, '', { key: 'wrong' })).status).toBe(403);
    const createOnly = await createHarness({ permissions: ['btcpay.store.cancreateinvoice'] });
    const res = await list(createOnly);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'missing-permission' });
    const viewOnly = await createHarness({ permissions: [`btcpay.store.canviewinvoices:${STORE}`] });
    expect((await list(viewOnly)).status).toBe(200);
  });

  it('is store-isolated: a key sees only its own store, and cannot list another store', async () => {
    const mine = await createInvoice(h);
    const other = await otherStore(h);
    expect(await ids(await list(h))).toEqual([mine]);
    expect(await ids(await h.api('/api/v1/stores/s2/invoices', { key: other.key }))).toEqual([other.invoiceId]);
    // Store 1's key on store 2's path, and store 2's key on store 1's path: refused before any query.
    expect((await h.api('/api/v1/stores/s2/invoices')).status).toBe(403);
    expect((await list(h, '', { key: other.key })).status).toBe(403);
  });

  it('a key scoped to another store gets nothing', async () => {
    const scoped = await createHarness({ permissions: ['btcpay.store.canviewinvoices:other'] });
    expect((await list(scoped)).status).toBe(403);
  });

  it('filters by Greenfield status (repeatable), mapping Processing and an underpaid New', async () => {
    const fresh = await createInvoice(h);
    at(1000);
    const seen = await createInvoice(h);
    at(2000);
    const done = await createInvoice(h);
    at(3000);
    const under = await createInvoice(h);
    // The filter runs on the D1 status the outbox maintains; set it directly for the scenario.
    const set = (id: string, status: string) => h.db.prepare('UPDATE invoices SET status = ? WHERE id = ?').run(status, id);
    set(seen, 'Seen');
    set(done, 'Settled');
    set(under, 'Underpaid');
    expect(await ids(await list(h, '?status=New'))).toEqual([under, fresh]);
    expect(await ids(await list(h, '?status=Processing'))).toEqual([seen]);
    expect(await ids(await list(h, '?status=Settled'))).toEqual([done]);
    expect(await ids(await list(h, '?status=Settled&status=Processing'))).toEqual([done, seen]);
    expect(await ids(await list(h, '?status=Invalid'))).toEqual([]);
  });

  it('refuses an unknown or internal status name (422)', async () => {
    for (const q of ['?status=Seen', '?status=Underpaid', '?status=new', '?status=', "?status=New'--", `?${'status=New&'.repeat(6)}`]) {
      const res = await list(h, q);
      expect(res.status, q).toBe(422);
      expect(await res.json()).toMatchObject({ code: 'validation-error' });
    }
  });

  it('filters by creation date (unix seconds, inclusive)', async () => {
    const first = await createInvoice(h);
    at(3_600_000);
    const second = await createInvoice(h);
    at(7_200_000);
    const third = await createInvoice(h);
    const s = (ms: number) => Math.floor((T0 + ms) / 1000);
    expect(await ids(await list(h, `?startDate=${s(3_600_000)}`))).toEqual([third, second]);
    expect(await ids(await list(h, `?endDate=${s(3_600_000)}`))).toEqual([second, first]);
    expect(await ids(await list(h, `?startDate=${s(1000)}&endDate=${s(3_600_000)}`))).toEqual([second]);
    for (const q of ['?startDate=abc', '?endDate=-1', '?startDate=1.5', `?startDate=${s(10_000)}&endDate=${s(0)}`]) {
      expect((await list(h, q)).status, q).toBe(422);
    }
  });

  it('pages with take and skip, default 50, bounded', async () => {
    const made: string[] = [];
    for (let i = 0; i < 5; i++) {
      at(i * 1000);
      made.push(await createInvoice(h));
    }
    const newest = [...made].reverse();
    expect(await ids(await list(h, '?take=2'))).toEqual(newest.slice(0, 2));
    expect(await ids(await list(h, '?take=2&skip=2'))).toEqual(newest.slice(2, 4));
    expect(await ids(await list(h, '?take=2&skip=4'))).toEqual(newest.slice(4));
    expect(await ids(await list(h, '?skip=5'))).toEqual([]);
    expect(await ids(await list(h, `?take=${INVOICE_LIST_MAX_TAKE}`))).toEqual(newest);
    for (const q of ['?take=0', `?take=${INVOICE_LIST_MAX_TAKE + 1}`, '?take=-1', '?take=1e3', '?take=x', '?skip=-1', `?skip=${INVOICE_LIST_MAX_SKIP + 1}`]) {
      const res = await list(h, q);
      expect(res.status, q).toBe(422);
    }
  });

  it('applies the default page size of 50', async () => {
    for (let i = 0; i < 52; i++) {
      at(i);
      await createInvoice(h);
    }
    expect((await ids(await list(h))).length).toBe(50);
  });

  it('is rate limited per API key with its own counter (429 + Retry-After) and fails open', async () => {
    const keys: string[] = [];
    let allow = true;
    h.env.INVOICE_LIST_RATE_LIMIT_PER_KEY = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: allow }) } as unknown as RateLimit;
    expect((await list(h)).status).toBe(200);
    allow = false;
    const res = await list(h);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(keys).toEqual(['list:k1', 'list:k1']);
    // Invoice creation does not use this counter.
    await createInvoice(h);
    expect(keys).toEqual(['list:k1', 'list:k1']);
    delete (h.env as { INVOICE_LIST_RATE_LIMIT_PER_KEY?: unknown }).INVOICE_LIST_RATE_LIMIT_PER_KEY;
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await list(h)).status).toBe(200);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it('never assigns an address (reading spends no derivation index)', async () => {
    const id = await createInvoice(h);
    await list(h);
    expect(h.db.prepare('SELECT address FROM invoices WHERE id = ?').get(id)).toEqual({ address: null });
    expect(await h.allocators.storage(STORE).get('allocator')).toBeUndefined();
  });

  it('skips a row whose invoice object belongs to another store (defence in depth)', async () => {
    const mine = await createInvoice(h);
    const other = await otherStore(h);
    // A corrupted row claiming store 1 for store 2's invoice must not leak it.
    h.db.prepare('UPDATE invoices SET store_id = ? WHERE id = ?').run(STORE, other.invoiceId);
    expect(await ids(await list(h))).toEqual([mine]);
  });
});
