// GET /api/v1/stores/:storeId/invoices?orderId=: the shop's own order id, matched exactly against metadata.orderId.
// A shop uses it after a crash or timeout to find the invoice of an order before it creates another.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../src/crypto';
import { INVOICE_LIST_MAX_ORDER_IDS, INVOICE_LIST_MAX_ORDER_ID_LENGTH, invoiceListQuery } from '../src/store-routes';
import { createHarness, createInvoice, STORE, type Harness } from './harness';

const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const at = (ms: number) => vi.setSystemTime(T0 + ms);
const list = (h: Harness, query = '', init?: RequestInit & { key?: string }) => h.api(`/api/v1/stores/${STORE}/invoices${query}`, init);
const ids = async (res: Response) => ((await res.json()) as Array<{ id: string }>).map((i) => i.id);

let h: Harness;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
  h = await createHarness();
});
afterEach(() => vi.useRealTimers());

/** An invoice per step, one minute apart, so the newest-first order is known. */
async function make(metadata: Record<string, unknown>, amount = '0.001'): Promise<string> {
  const id = await createInvoice(h, { amount, metadata });
  at((Date.now() - T0) + 60_000);
  return id;
}

describe('?orderId=', () => {
  it('returns the invoices whose metadata.orderId is exactly that value, newest first', async () => {
    const a1 = await make({ orderId: 'A-1' });
    await make({ orderId: 'A-2' });
    const a1again = await make({ orderId: 'A-1' }); // a second invoice for the same order (a replaced one)
    await make({});
    await make({ note: 'A-1' }); // the value under another key does not count
    expect(await ids(await list(h, '?orderId=A-1'))).toEqual([a1again, a1]);
    expect(await ids(await list(h, '?orderId=nope'))).toEqual([]);
  });

  it('is exact: case matters, and a prefix or a substring does not match', async () => {
    const id = await make({ orderId: 'Order-ABC' });
    expect(await ids(await list(h, '?orderId=Order-ABC'))).toEqual([id]);
    for (const wrong of ['order-abc', 'Order-AB', 'rder-ABC', 'Order-ABC%20']) expect(await ids(await list(h, `?orderId=${wrong}`)), wrong).toEqual([]);
  });

  it('is repeatable and the values are alternatives', async () => {
    const a = await make({ orderId: 'A' });
    const b = await make({ orderId: 'B' });
    await make({ orderId: 'C' });
    expect(await ids(await list(h, '?orderId=A&orderId=B'))).toEqual([b, a]);
    expect(await ids(await list(h, '?orderId=A&orderId=A'))).toEqual([a]);
  });

  it('matches a numeric orderId by its decimal text, and not a value that merely looks like one', async () => {
    const n = await make({ orderId: 1234 });
    await make({ orderId: '12345' });
    expect(await ids(await list(h, '?orderId=1234'))).toEqual([n]);
    expect(await ids(await list(h, '?orderId=1234.0'))).toEqual([]);
  });

  it('has an order id only for a string or an exactly held whole number: a boolean, a decimal or a huge number has none', async () => {
    const big = await make({ orderId: 9007199254740991 });
    await make({ orderId: true });
    await make({ orderId: 1.5 });
    await make({ orderId: null });
    await make({ orderId: { a: 1 } });
    await make({});
    expect(await ids(await list(h, '?orderId=1'))).toEqual([]);
    expect(await ids(await list(h, '?orderId=true'))).toEqual([]);
    expect(await ids(await list(h, '?orderId=1.5'))).toEqual([]);
    expect(await ids(await list(h, '?orderId=9007199254740991'))).toEqual([big]);
  });

  it('treats the value as data: quotes, percent signs and SQL text only match themselves', async () => {
    const odd = await make({ orderId: "x' OR '1'='1" });
    const pct = await make({ orderId: '100%_off' });
    await make({ orderId: 'plain' });
    expect(await ids(await list(h, `?orderId=${encodeURIComponent("x' OR '1'='1")}`))).toEqual([odd]);
    expect(await ids(await list(h, `?orderId=${encodeURIComponent('100%_off')}`))).toEqual([pct]);
    expect(await ids(await list(h, `?orderId=${encodeURIComponent("' OR '1'='1")}`))).toEqual([]);
    expect(await ids(await list(h, '?orderId=%25'))).toEqual([]);
    expect(await ids(await list(h, '?orderId=_'))).toEqual([]);
  });

  it('never returns another store\'s invoice, even for the same order id', async () => {
    const mine = await make({ orderId: 'SAME' });
    h.db.prepare(`INSERT INTO stores (id, owner_user_id, name, created_at, wallet_gap_limit) VALUES ('s2', 'u1', 'Other', 0, 20)`).run();
    h.db.prepare(`INSERT INTO api_keys (id, key_hash, store_id, user_id, permissions, created_at) VALUES ('k2', ?, 's2', 'u1', ?, 0)`)
      .run(await sha256Hex('other-store-key'), JSON.stringify(['btcpay.store.canmodifystoresettings']));
    const res = await h.api('/api/v1/stores/s2/invoices', { method: 'POST', key: 'other-store-key', body: JSON.stringify({ amount: '0.001', metadata: { orderId: 'SAME' } }) });
    const theirs = ((await res.json()) as { id: string }).id;
    expect(await ids(await list(h, '?orderId=SAME'))).toEqual([mine]);
    expect(await ids(await h.api('/api/v1/stores/s2/invoices?orderId=SAME', { key: 'other-store-key' }))).toEqual([theirs]);
  });

  it('combines with status, dates, take and skip (all must hold; paging counts the filtered rows)', async () => {
    const a1 = await make({ orderId: 'A' });
    const a2 = await make({ orderId: 'A' });
    const a3 = await make({ orderId: 'A' });
    await make({ orderId: 'B' });
    expect(await ids(await list(h, '?orderId=A&take=2'))).toEqual([a3, a2]);
    expect(await ids(await list(h, '?orderId=A&take=2&skip=2'))).toEqual([a1]);
    expect(await ids(await list(h, '?orderId=A&status=Settled'))).toEqual([]);
    expect(await ids(await list(h, '?orderId=A&status=New'))).toEqual([a3, a2, a1]);
    const secs = Math.floor((T0 + 60_000) / 1000);
    expect(await ids(await list(h, `?orderId=A&startDate=${secs}&endDate=${secs}`))).toEqual([a2]);
  });

  it('returns the same objects as GET by id', async () => {
    const id = await make({ orderId: 'A-1', itemDesc: 'chip' });
    const [item] = (await (await list(h, '?orderId=A-1')).json()) as Array<Record<string, unknown>>;
    expect(item).toEqual(await (await h.api(`/api/v1/stores/${STORE}/invoices/${id}`)).json());
  });

  it('refuses a malformed value with 422 and reads nothing', async () => {
    await make({ orderId: 'A' });
    const tooLong = 'x'.repeat(INVOICE_LIST_MAX_ORDER_ID_LENGTH + 1);
    const many = Array.from({ length: INVOICE_LIST_MAX_ORDER_IDS + 1 }, (_, i) => `orderId=o${i}`).join('&');
    for (const q of ['?orderId=', `?orderId=${tooLong}`, `?${many}`, '?orderId=A&orderId=']) {
      const res = await list(h, q);
      expect(res.status, q.slice(0, 40)).toBe(422);
      expect(await res.json()).toMatchObject({ code: 'validation-error' });
    }
    // The limit is on the values given, repeats included, and the longest allowed one is accepted.
    expect((await list(h, `?${'orderId=A&'.repeat(INVOICE_LIST_MAX_ORDER_IDS + 1)}`)).status).toBe(422);
    expect((await list(h, `?orderId=${'x'.repeat(INVOICE_LIST_MAX_ORDER_ID_LENGTH)}`)).status).toBe(200);
    expect((await list(h, `?${many.split('&').slice(0, INVOICE_LIST_MAX_ORDER_IDS).join('&')}`)).status).toBe(200);
  });

  it('keeps the list route\'s own rules: a key and canviewinvoices', async () => {
    expect((await h.request(`/api/v1/stores/${STORE}/invoices?orderId=A`)).status).toBe(401);
    const createOnly = await createHarness({ permissions: ['btcpay.store.cancreateinvoice'] });
    expect((await createOnly.api(`/api/v1/stores/${STORE}/invoices?orderId=A`)).status).toBe(403);
  });
});

describe('migration 0016 (invoices_store_order_id)', () => {
  const query = () => invoiceListQuery(STORE, { statuses: [], orderIds: ['A', 'B'], take: 50, skip: 0 });
  const plan = (db: Harness['db']) => {
    const { sql, binds } = query();
    return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...binds) as Array<{ detail: string }>).map((r) => r.detail).join('\n');
  };

  it('is the index the order id query uses, with the store id and the order ids as its keys', () => {
    const detail = plan(h.db);
    expect(detail).toMatch(/SEARCH invoices USING INDEX invoices_store_order_id \(store_id=\? AND <expr>=\?\)/);
    expect(detail).not.toMatch(/SCAN invoices/);
  });

  it('is still the index with a status and a date range, and the list without an order id still walks invoices_store', () => {
    const planOf = (o: Parameters<typeof invoiceListQuery>[1]) => {
      const { sql, binds } = invoiceListQuery(STORE, o);
      return (h.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...binds) as Array<{ detail: string }>).map((r) => r.detail).join('\n');
    };
    expect(planOf({ statuses: ['New', 'Underpaid'], orderIds: ['A'], fromMs: 0, untilMs: 1e13, take: 50, skip: 0 })).toMatch(/INDEX invoices_store_order_id/);
    const plain = planOf({ statuses: [], orderIds: [], take: 50, skip: 0 });
    expect(plain).toMatch(/INDEX invoices_store \(store_id=\?\)/);
    expect(plain).not.toMatch(/invoices_store_order_id/);
  });

  it('is only a speed-up: without it the same query still answers correctly (code before or after the migration)', async () => {
    const a = await make({ orderId: 'A' });
    await make({ orderId: 'C' });
    h.db.exec('DROP INDEX invoices_store_order_id');
    expect(plan(h.db)).not.toMatch(/invoices_store_order_id/);
    expect(await ids(await list(h, '?orderId=A'))).toEqual([a]);
  });
});
