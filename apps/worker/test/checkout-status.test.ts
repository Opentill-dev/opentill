// Public shopper routes: GET /checkout/:invoiceId/status (shopper-safe, rate limited, no enumeration)
// and the hosted pages /i/:invoiceId and /dashboard (CSP, config injection).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAGE_CSP } from '../src/pages';
import { ADDR0, createHarness, createInvoice, revealAddress, STORE, type Harness } from './harness';

const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const MIN = 60_000;
const TX = 'a'.repeat(64);
const at = (ms: number) => vi.setSystemTime(T0 + ms);

let h: Harness;
let id: string;
const status = async (invoiceId = id, init?: RequestInit) => h.request(`/checkout/${invoiceId}/status`, init);
const body = async (invoiceId = id) => (await (await status(invoiceId)).json()) as Record<string, unknown>;
const both = (f: (s: Harness['mempool']) => void) => {
  f(h.mempool);
  f(h.blockstream);
};
/** Edit the stored invoice state (for end states that need long chain scenarios; those are covered in lifecycle tests). */
async function patchState(patch: Record<string, unknown>) {
  const storage = h.invoices.storage(id);
  const rec = (await storage.get<{ state: Record<string, unknown> }>('record'))!;
  Object.assign(rec.state, patch);
  await storage.put('record', rec);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
  h = await createHarness();
  id = await createInvoice(h, { amount: '0.0015' });
});
afterEach(() => vi.useRealTimers());

const ALLOWED = [
  'addressAssigned', 'amount', 'amountBtc', 'amountSats', 'branding', 'confirmations', 'currency', 'dueBtc', 'dueSats', 'expiresAt', 'invoiceId',
  'now', 'paidLate', 'paidPartial', 'paidSats', 'paymentReorged', 'requiredConfirmations', 'status',
];

describe('GET /checkout/:invoiceId/status', () => {
  it('returns exactly the allow-listed shopper fields for a fresh invoice, uncached, without an API key', async () => {
    const res = await status();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const b = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(b).sort()).toEqual(ALLOWED);
    expect(b).toEqual({
      invoiceId: id, status: 'New', amount: '0.0015', currency: 'BTC', amountSats: 150_000, amountBtc: '0.00150000',
      paidSats: 0, dueSats: 150_000, dueBtc: '0.00150000', confirmations: 0, requiredConfirmations: 2,
      expiresAt: Math.floor((T0 + 15 * MIN) / 1000), now: Math.floor(T0 / 1000), addressAssigned: false,
      paidLate: false, paidPartial: false, paymentReorged: false, branding: { name: expect.any(String) }, // ADR 0015: the store's name, and a colour or logo only when set
    });
  });

  it('never assigns an address (a poller cannot spend derivation indexes)', async () => {
    for (let i = 0; i < 5; i++) await status();
    expect(await h.allocators.storage(STORE).get('allocator')).toBeUndefined();
    expect(h.db.prepare('SELECT address, derivation_index FROM invoices WHERE id = ?').get(id)).toEqual({ address: null, derivation_index: null });
    expect((await body()).addressAssigned).toBe(false);
  });

  it('LEAKS NOTHING else: not the address, store, wallet, index, ledger, metadata, gap-limit run or review reason', async () => {
    expect((await revealAddress(h, id)).status).toBe(200);
    both((s) => s.pay(ADDR0, TX, 150_000));
    at(MIN);
    await h.alarm(id);
    await h.api(`/api/v1/stores/${STORE}/invoices`, { method: 'POST', body: JSON.stringify({ amount: '0.002', metadata: { orderId: 'SECRET-ORDER', buyerEmail: 'x@y.z' } }) });
    await patchState({ status: 'Expired', reviewReason: 'block-reorged', invalidReason: 'internal-detail' });
    const res = await status();
    const raw = await res.text();
    expect(Object.keys(JSON.parse(raw) as object).sort()).toEqual(ALLOWED);
    for (const secret of [ADDR0, TX, STORE, 'w1', 'wallet', 'derivation', 'gap', 'ledger', 'txid', 'metadata', 'SECRET-ORDER', 'buyerEmail', 'block-reorged', 'internal-detail', 'reviewReason', 'quarantine', 'headroom', 'freeSlots', 'allocator', 'webhook', 'apiKey']) {
      expect(raw, secret).not.toContain(secret);
    }
  });

  it('returns nothing about other invoices: each id answers for itself only', async () => {
    const other = await createInvoice(h, { amount: '0.005' });
    expect((await body(other)).amountSats).toBe(500_000);
    expect((await body()).amountSats).toBe(150_000);
    expect((await body(other)).invoiceId).toBe(other);
  });

  it('is not an enumeration oracle: malformed, unknown and guessed ids all get the same 404', async () => {
    const answers = new Set<string>();
    for (const bad of ['abc', '1', 'x'.repeat(36), '00000000-0000-4000-8000-000000000000', id.replace(/.$/, id.endsWith('0') ? '1' : '0'), id.toUpperCase(), `${id}%20`, "'%20OR%201=1%20--"]) {
      const res = await status(bad);
      expect([res.status, res.headers.get('cache-control')]).toEqual([404, 'no-store']);
      answers.add(await res.text());
    }
    expect([...answers]).toEqual(['{"code":"invoice-not-found","message":"Invoice not found"}']);
    for (const odd of ['..%2F..', '%2e%2e', 'a/b']) expect((await status(odd)).status).toBe(404);
    expect(await status(id)).toMatchObject({ status: 200 });
  });

  it('invoice ids are unguessable random UUIDv4 (122 bits), and there is no listing route', async () => {
    const ids = await Promise.all(Array.from({ length: 20 }, () => createInvoice(h)));
    for (const i of ids) expect(i).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(new Set(ids).size).toBe(20);
    for (const path of ['/checkout', '/checkout/', '/checkout/status', '/i', '/i/']) expect((await h.request(path)).status).toBe(404);
  });

  it('does not accept a store API key as a way into other stores, and ignores credentials', async () => {
    const res = await status(id, { headers: { Authorization: 'token nonsense' } });
    expect(res.status).toBe(200);
  });

  it('is GET only', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) expect((await h.request(`/checkout/${id}/status`, { method })).status).toBe(404);
  });

  it('is rate limited per client IP with its own counter, answering 429 + Retry-After', async () => {
    const keys: string[] = [];
    let allow = true;
    h.env.CHECKOUT_STATUS_RATE_LIMIT_PER_IP = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: allow }) } as unknown as RateLimit;
    expect((await status(id, { headers: { 'CF-Connecting-IP': '203.0.113.9' } })).status).toBe(200);
    allow = false;
    const res = await status(id, { headers: { 'CF-Connecting-IP': '203.0.113.9' } });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toMatchObject({ code: 'rate-limited' });
    expect(keys).toEqual(['status-ip:203.0.113.9', 'status-ip:203.0.113.9']);
    // It runs before any lookup: a limited caller learns nothing, not even whether the id exists.
    expect((await status('abc', { headers: { 'CF-Connecting-IP': '203.0.113.9' } })).status).toBe(429);
  });

  it('polling does not use up the address reveal budget (separate counters)', async () => {
    const keys: string[] = [];
    h.env.CHECKOUT_RATE_LIMIT_PER_IP = { limit: async ({ key }: { key: string }) => (keys.push(`reveal:${key}`), { success: true }) } as unknown as RateLimit;
    h.env.CHECKOUT_STATUS_RATE_LIMIT_PER_IP = { limit: async ({ key }: { key: string }) => (keys.push(`status:${key}`), { success: true }) } as unknown as RateLimit;
    await status(id, { headers: { 'CF-Connecting-IP': '203.0.113.7' } });
    await revealAddress(h, id, { ip: '203.0.113.7' });
    expect(keys).toEqual(['status:status-ip:203.0.113.7', 'reveal:ip:203.0.113.7']);
  });

  it('fails open if the limiter binding is missing (like the other public route) and logs it', async () => {
    delete (h.env as { CHECKOUT_STATUS_RATE_LIMIT_PER_IP?: unknown }).CHECKOUT_STATUS_RATE_LIMIT_PER_IP;
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await status()).status).toBe(200);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});

describe('status per invoice state', () => {
  it('after the reveal: addressAssigned true, address still absent', async () => {
    await revealAddress(h, id);
    const b = await body();
    expect(b.addressAssigned).toBe(true);
    expect(b).not.toHaveProperty('address');
    // the invoice id is random and can contain "bc1" by chance: leave it out before looking for an address
    expect(JSON.stringify(b).split(id).join('')).not.toContain('bc1');
  });

  it('Seen, Confirming (with the agreed confirmations vs required) and Settled', async () => {
    await revealAddress(h, id);
    both((s) => s.pay(ADDR0, TX, 150_000));
    at(MIN);
    await h.alarm(id);
    expect(await body()).toMatchObject({ status: 'Seen', paidSats: 150_000, dueSats: 0, confirmations: 0 });
    // Raise the required confirmations to 3 for this invoice and confirm in a block.
    const storage = h.invoices.storage(id);
    const rec = (await storage.get<{ requiredConfirmations: number }>('record'))!;
    rec.requiredConfirmations = 3;
    await storage.put('record', rec);
    both((s) => s.pay(ADDR0, TX, 150_000, 100));
    at(2 * MIN);
    await h.alarm(id);
    expect(await body()).toMatchObject({ status: 'Confirming', confirmations: 1, requiredConfirmations: 3 });
    both((s) => (s.tip = 101));
    at(4 * MIN);
    await h.alarm(id);
    expect(await body()).toMatchObject({ status: 'Confirming', confirmations: 2, requiredConfirmations: 3 });
    both((s) => (s.tip = 102));
    at(6 * MIN);
    await h.alarm(id);
    expect(await body()).toMatchObject({ status: 'Settled', confirmations: 3, requiredConfirmations: 3, paidSats: 150_000, dueSats: 0 });
  });

  it('Underpaid reports what is left to pay', async () => {
    await revealAddress(h, id);
    both((s) => s.pay(ADDR0, TX, 50_000));
    at(MIN);
    await h.alarm(id);
    expect(await body()).toMatchObject({ status: 'Underpaid', paidSats: 50_000, dueSats: 100_000, dueBtc: '0.00100000', addressAssigned: true });
  });

  it('Expired, with nothing paid', async () => {
    at(16 * MIN);
    await h.alarm(id);
    expect(await body()).toMatchObject({ status: 'Expired', paidSats: 0, paidLate: false, paidPartial: false, paymentReorged: false });
  });

  it('a payment after expiry: Expired + paidLate (never Settled), no review reason exposed', async () => {
    await revealAddress(h, id);
    at(16 * MIN);
    await h.alarm(id);
    both((s) => s.pay(ADDR0, TX, 150_000));
    at(17 * MIN);
    await h.alarm(id);
    const b = await body();
    expect(b).toMatchObject({ status: 'Expired', paidLate: true, paymentReorged: false, paidSats: 150_000 });
    expect(Object.keys(b)).not.toContain('reviewReason');
  });

  it('PaymentReorged: Expired with the paymentReorged flag, paid amount kept', async () => {
    await revealAddress(h, id);
    await patchState({ status: 'Expired', paidSats: 150_000, reviewReason: 'block-reorged' });
    expect(await body()).toMatchObject({ status: 'Expired', paymentReorged: true, paidSats: 150_000, paidLate: false });
  });

  it('Invalid', async () => {
    await patchState({ status: 'Invalid', invalidReason: 'marked-by-merchant', manuallyMarked: true });
    const b = await body();
    expect(b.status).toBe('Invalid');
    expect(JSON.stringify(b)).not.toMatch(/marked|manually/);
  });

  it('shows the quote currency and amount as the shopper saw them', async () => {
    h.kv.set('rate:BTC_USD', JSON.stringify({ rate: 100_000, sources: ['a', 'b'], fetchedAt: Date.now() }));
    const usd = await createInvoice(h, { amount: '12.50', currency: 'USD' });
    expect(await body(usd)).toMatchObject({ amount: '12.50', currency: 'USD', amountSats: 12_500 });
  });
});

describe('hosted pages', () => {
  it('serves the checkout page at /i/:invoiceId with strict headers and the public config only', async () => {
    const res = await h.request(`/i/${id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
    expect(res.headers.get('content-security-policy')).toBe(PAGE_CSP);
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    const html = await res.text();
    expect(html).not.toContain('__OPENTILL_CONFIG__');
    const meta = /<meta name="opentill-config" content="([^"]*)"/.exec(html)![1]!.replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    expect(JSON.parse(meta)).toEqual({ network: 'mainnet', turnstileSiteKey: 'site' });
    for (const secret of ['secret', 'WALLET_ENC_KEY', id]) expect(html).not.toContain(secret);
  });

  it('serves the same page for an unknown id (no existence oracle) and the dashboard at /dashboard', async () => {
    const real = await (await h.request(`/i/${id}`)).text();
    const unknown = await (await h.request('/i/00000000-0000-4000-8000-000000000000')).text();
    expect(unknown).toBe(real);
    const dash = await h.request('/dashboard');
    expect(dash.status).toBe(200);
    expect(await dash.text()).toContain('id="invoices-view"');
    expect(dash.headers.get('content-security-policy')).toBe(PAGE_CSP);
  });

  it('escapes the config into the attribute (a hostile site key cannot break out)', async () => {
    h.env.TURNSTILE_SITE_KEY = '"><script>alert(1)</script>';
    const html = await (await h.request(`/i/${id}`)).text();
    expect(html).not.toContain('<script>alert(1)');
    expect(html.match(/<script/g)!.length).toBe(1); // only the page's own /static script tag
  });

  it('reports the testnet to the page when the deployment is testnet', async () => {
    h.env.NETWORK = 'testnet';
    const html = await (await h.request(`/i/${id}`)).text();
    expect(html).toContain('&quot;network&quot;:&quot;testnet&quot;');
  });

  it('answers 404 JSON when the assets are not bound (no half page)', async () => {
    delete (h.env as { ASSETS?: unknown }).ASSETS;
    const res = await h.request(`/i/${id}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'not-found' });
  });
});
