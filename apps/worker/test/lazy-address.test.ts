// Lazy address assignment (ADR 0008), wallet gap limit (REV-02, CODE-01),
// allocator history checks (CODE-10, CODE-15) and network pinning (CODE-09).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADDR0, ADDR1, createHarness, createInvoice, revealAddress, STORE, vpub, type Harness } from './harness';

const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const MIN = 60_000;
const DAY = 86_400_000;
const at = (ms: number) => vi.setSystemTime(T0 + ms);
const row = (h: Harness, id: string) =>
  h.db.prepare('SELECT wallet_id, derivation_index, address, address_released_at, watching, status FROM invoices WHERE id = ?').get(id) as Record<string, unknown>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
});
afterEach(() => vi.useRealTimers());

describe('creating an invoice allocates nothing (ADR 0008)', () => {
  it('CODE-01: 25 unpaid invoices no longer exhaust the gap window (audit reproduction)', async () => {
    const h = await createHarness();
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) ids.push(await createInvoice(h)); // the 21st failed before
    for (const id of ids) expect(row(h, id)).toMatchObject({ address: null, derivation_index: null, wallet_id: null });
    expect(await h.allocators.storage(STORE).get('allocator')).toBeUndefined();
    // An unassigned invoice only waits for its expiry: no chain polling.
    expect(h.invoices.storage(ids[0]!).alarm).toBe(T0 + 16 * MIN); // expiry plus the 60 s grace (M-07)
  });

  it('keeps the Greenfield invoice shape', async () => {
    const h = await createHarness();
    const res = await h.api(`/api/v1/stores/${STORE}/invoices`, { method: 'POST', body: JSON.stringify({ amount: '0.0015', metadata: { orderId: 'A1' } }) });
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      storeId: STORE, amount: '0.0015', currency: 'BTC', type: 'Standard', status: 'New', additionalStatus: 'None',
      checkoutLink: `https://pay.example.com/i/${body.id}`, metadata: { orderId: 'A1' }, derivationIndex: null,
      expirationTime: Math.floor((T0 + 15 * MIN) / 1000), availableStatusesForManualMarking: [],
    });
  });

  it('an unassigned invoice expires on schedule and never polls the chain', async () => {
    const h = await createHarness();
    const id = await createInvoice(h);
    let chainCalls = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (i: string | URL | Request, init?: RequestInit) => {
      if (String(i).includes('.test/api/')) chainCalls++;
      return realFetch(i, init);
    }) as typeof fetch;
    at(16 * MIN); // expiry plus the 60 s grace (M-07)
    await h.alarm(id);
    globalThis.fetch = realFetch;
    expect(chainCalls).toBe(0);
    expect(row(h, id)).toMatchObject({ status: 'Expired', watching: 0 });
    expect(h.queue.map((j) => j.type)).toEqual(['InvoiceExpired']);
    expect(h.invoices.storage(id).alarm).toBeNull();
    expect((await revealAddress(h, id)).status).toBe(409);
  });
});

describe('address assignment', () => {
  it('checkout reveal assigns once; payment-methods returns the same address', async () => {
    const h = await createHarness();
    const id = await createInvoice(h);
    const res = await revealAddress(h, id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      invoiceId: id, paymentMethodId: 'BTC-CHAIN', address: ADDR0, amountSats: 150_000, amountBtc: '0.00150000',
      dueSats: 150_000, dueBtc: '0.00150000', bip21: `bitcoin:${ADDR0}?amount=0.0015`, expiresAt: Math.floor((T0 + 15 * MIN) / 1000),
    });
    expect(((await (await revealAddress(h, id)).json()) as { address: string }).address).toBe(ADDR0);
    const pm = (await (await h.api(`/api/v1/stores/${STORE}/invoices/${id}/payment-methods`)).json()) as Array<Record<string, unknown>>;
    expect(pm).toEqual([expect.objectContaining({ paymentMethodId: 'BTC-CHAIN', destination: ADDR0, activated: true, amount: '0.00150000' })]);
    expect(row(h, id)).toMatchObject({ wallet_id: 'w1', derivation_index: 0, address: ADDR0 });
    expect((await h.allocators.storage(STORE).get<{ state: { nextIndex: number } }>('allocator'))!.state.nextIndex).toBe(1);
    // The DO starts polling only now.
    expect(h.invoices.storage(id).alarm).toBe(T0 + 5_000);
  });

  it('REV-07: the Greenfield payment-methods read never assigns an address; activate does', async () => {
    const h = await createHarness({ permissions: ['btcpay.store.canviewinvoices', 'btcpay.store.cancreateinvoice'] });
    const a = await createInvoice(h);
    const b = await createInvoice(h);
    const read = async (id: string) => (await (await h.api(`/api/v1/stores/${STORE}/invoices/${id}/payment-methods`)).json()) as Array<Record<string, unknown>>;
    // A view-only integration polling payment methods spends nothing.
    for (let i = 0; i < 3; i++) {
      expect(await read(b)).toEqual([expect.objectContaining({ paymentMethodId: 'BTC-CHAIN', destination: null, activated: false, paymentLink: null })]);
    }
    expect(row(h, b)).toMatchObject({ address: null, derivation_index: null });
    expect(await h.allocators.storage(STORE).get('allocator')).toBeUndefined();
    // The shopper's reveal assigns index 0; reading shows it afterwards.
    expect(((await (await revealAddress(h, a)).json()) as { address: string }).address).toBe(ADDR0);
    expect((await read(a))[0]).toMatchObject({ destination: ADDR0, activated: true });
    // Activating needs the permission to modify invoices (it spends an index).
    const denied = await h.api(`/api/v1/stores/${STORE}/invoices/${b}/payment-methods/BTC-CHAIN/activate`, { method: 'POST' });
    expect(denied.status).toBe(403);
    expect(row(h, b).address).toBeNull();
    const m = await createHarness();
    const c = await createInvoice(m);
    const activate = await m.api(`/api/v1/stores/${STORE}/invoices/${c}/payment-methods/BTC-CHAIN/activate`, { method: 'POST' });
    expect(activate.status).toBe(200);
    expect(((await activate.json()) as Array<{ destination: string }>)[0]!.destination).toBe(ADDR0);
    const other = await m.api(`/api/v1/stores/${STORE}/invoices/${c}/payment-methods/LTC/activate`, { method: 'POST' });
    expect(other.status).toBe(404);
  });

  it('REV-07: reading the payment methods of an expired invoice without an address stays read-only', async () => {
    const h = await createHarness();
    const id = await createInvoice(h);
    at(16 * MIN);
    const res = await h.api(`/api/v1/stores/${STORE}/invoices/${id}/payment-methods`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as Array<{ activated: boolean }>)[0]!.activated).toBe(false);
    expect(row(h, id).address).toBeNull();
  });

  it('REV-06: a reveal that races the expiry stores the assignment but is not shown an address', async () => {
    const h = await createHarness();
    const id = await createInvoice(h);
    const alloc = h.allocators.get(STORE);
    const real = alloc.issue.bind(alloc);
    // The invoice's alarm expires it while the allocator call is in flight.
    alloc.issue = async (storeId, invoiceId) => {
      const r = await real(storeId, invoiceId);
      at(16 * MIN);
      await h.alarm(id);
      return r;
    };
    const res = await revealAddress(h, id);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'invoice-not-payable' });
    // The index was spent and is on the row, so a payment to it is not lost track of:
    expect(row(h, id)).toMatchObject({ address: ADDR0, derivation_index: 0, status: 'Expired' });
    expect(await h.record(id)).toMatchObject({ address: ADDR0, watching: true }); // watched again (D1 flag follows from the outbox)
    alloc.issue = real;
    // A second reveal is also refused; the next payer gets the next index.
    expect((await revealAddress(h, id)).status).toBe(409);
    const next = await createInvoice(h);
    expect((await revealAddress(h, next)).status).toBe(200);
    expect(row(h, next).derivation_index).toBe(1);
    // The expired invoice is watched like any other and releases its address after the late window.
    at(16 * MIN + 15 * MIN + DAY + 1);
    await h.alarm(id);
    expect(row(h, id).address_released_at).not.toBeNull();
  });

  it('assignment is idempotent even if the DO lost track (allocator remembers the invoice)', async () => {
    const h = await createHarness();
    const id = await createInvoice(h);
    const first = await h.allocators.get(STORE).issue(STORE, id);
    const second = await h.allocators.get(STORE).issue(STORE, id);
    expect(first).toEqual(second);
    expect(((await (await revealAddress(h, id)).json()) as { address: string }).address).toBe(ADDR0);
  });

  it('checkout reveal: Turnstile required, unknown invoice 404, expired 409', async () => {
    const h = await createHarness();
    const id = await createInvoice(h);
    expect((await h.request(`/checkout/${id}/onchain`, { method: 'POST' })).status).toBe(403);
    h.turnstile.success = false;
    expect((await revealAddress(h, id)).status).toBe(403);
    h.turnstile.success = true;
    expect((await revealAddress(h, '00000000-0000-4000-8000-000000000000')).status).toBe(404);
    at(16 * MIN);
    expect((await revealAddress(h, id)).status).toBe(409);
    expect(row(h, id).address).toBeNull();
  });

  it('checkout reveal is rate-limited per IP before Turnstile runs', async () => {
    const h = await createHarness();
    const id = await createInvoice(h);
    (h.env as { CHECKOUT_RATE_LIMIT_PER_IP: unknown }).CHECKOUT_RATE_LIMIT_PER_IP = { limit: async () => ({ success: false }) };
    const res = await revealAddress(h, id);
    expect(res.status).toBe(429);
    expect(h.turnstile.calls).toBe(0);
  });
});

describe('wallet gap limit (REV-02, CODE-01)', () => {
  async function revealN(h: Harness, n: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const id = await createInvoice(h);
      expect((await revealAddress(h, id)).status).toBe(200);
      ids.push(id);
    }
    return ids;
  }

  it('REV-02: the default limit refuses the 21st address since the last confirmed payment, pointing at wallet and store setting', async () => {
    const h = await createHarness();
    await revealN(h, 20);
    // The merchant's API route says why, in detail.
    const inv = await createInvoice(h);
    const res = await h.api(`/api/v1/stores/${STORE}/invoices/${inv}/payment-methods/BTC-CHAIN/activate`, { method: 'POST' });
    expect(res.status).toBe(429);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe('gap-limit-reached');
    expect(body.message).toMatch(/wallet_gap_limit/);
    expect(body.message).toMatch(/gap limit in your wallet/);
    expect(body.message).not.toMatch(/24 hours/);
  });

  it('REV-24: the public checkout 429 does not leak the run, the limit or wallet advice', async () => {
    const h = await createHarness();
    await revealN(h, 20);
    const res = await revealAddress(h, await createInvoice(h));
    expect(res.status).toBe(429);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ code: 'onchain-unavailable' });
    expect(text).not.toMatch(/gap|wallet|\b20\b|Sparrow|Electrum|run|setting/i);
    // Other refusals are generic for the shopper too.
    const g = await createHarness();
    g.blockstream.down = true;
    const down = await revealAddress(g, await createInvoice(g));
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ code: 'address-unavailable', message: 'Could not issue an address right now; try again shortly.' });
  });

  it('REV-02: the per-store wallet_gap_limit setting is honoured (boundary)', async () => {
    const h = await createHarness({ walletGapLimit: 25 });
    await revealN(h, 25);
    expect((await revealAddress(h, await createInvoice(h))).status).toBe(429);
  });

  it('REV-02: a merchant raises the limit through the settings route and checkout works again', async () => {
    const h = await createHarness({ walletGapLimit: 3 });
    await revealN(h, 3);
    const blocked = await createInvoice(h);
    expect((await revealAddress(h, blocked)).status).toBe(429);
    const put = (n: unknown) => h.api(`/api/v1/stores/${STORE}/wallet-gap-limit`, { method: 'PUT', body: JSON.stringify({ walletGapLimit: n }) });
    for (const bad of [0, 1001, 2.5, '50', null]) expect((await put(bad)).status).toBe(422);
    expect((await put(1000)).status).toBe(200);
    expect(await (await h.api(`/api/v1/stores/${STORE}/wallet-gap-limit`)).json()).toMatchObject({ walletGapLimit: 1000, run: 3, headroom: 997 });
    expect((await revealAddress(h, blocked)).status).toBe(200);
    expect(row(h, blocked).derivation_index).toBe(3);
  });

  it('REV-29: a change of the wallet gap limit leaves an audit log line with the key and both values', async () => {
    const h = await createHarness({ walletGapLimit: 20 });
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    await h.api(`/api/v1/stores/${STORE}/wallet-gap-limit`, { method: 'PUT', body: JSON.stringify({ walletGapLimit: 500 }) });
    await h.api(`/api/v1/stores/${STORE}/wallet-gap-limit`, { method: 'PUT', body: JSON.stringify({ walletGapLimit: 0 }) }); // refused: not logged
    const lines = info.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l) => String(l.event).startsWith('audit.'));
    info.mockRestore();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'info', event: 'audit.wallet_gap_limit_changed', message: 'audit: wallet gap limit changed', storeId: STORE, apiKeyId: 'k1', from: 20, to: 500 });
  });

  it('REV-02: only a key that may modify store settings can change the limit', async () => {
    const h = await createHarness({ permissions: ['btcpay.store.canviewstoresettings'] });
    const res = await h.api(`/api/v1/stores/${STORE}/wallet-gap-limit`, { method: 'PUT', body: JSON.stringify({ walletGapLimit: 100 }) });
    expect(res.status).toBe(403);
    expect((await h.api(`/api/v1/stores/${STORE}/wallet-gap-limit`)).status).toBe(200);
  });

  it('REV-02: released addresses still count toward the limit (never reused); the allocator never runs past what the wallet scans', async () => {
    const h = await createHarness({ walletGapLimit: 3 });
    const ids = await revealN(h, 3);
    // Both sources agreed on a (later replaced) 0-conf payment to each: released, never reissued (ADR 0005).
    at(MIN);
    for (const [i, id] of ids.entries()) {
      const a = row(h, id).address as string;
      h.mempool.pay(a, `${i}`.repeat(64), 150_000);
      h.blockstream.pay(a, `${i}`.repeat(64), 150_000);
      await h.alarm(id);
      h.mempool.clear(a);
      h.blockstream.clear(a);
      // The replacement confirmed (CHAIN-06).
      h.mempool.conflict(`${i}`.repeat(64), 'e'.repeat(64), 101);
      h.blockstream.conflict(`${i}`.repeat(64), 'e'.repeat(64), 101);
    }
    at(16 * MIN);
    for (const id of ids) await h.alarm(id);
    at(15 * MIN + DAY + 1);
    for (const id of ids) await h.alarm(id);
    expect(row(h, ids[0]!)).toMatchObject({ address_released_at: T0 + 15 * MIN + DAY + 1, watching: 0 });
    // All 3 are released, but a wallet with gap limit 3 still stops scanning at index 2.
    const next = await createInvoice(h);
    expect((await revealAddress(h, next)).status).toBe(429);
    expect(row(h, next).address).toBeNull();
    const state = (await h.allocators.storage(STORE).get<{ state: { nextIndex: number; released: number[]; free?: number[] } }>('allocator'))!.state;
    expect(state).toMatchObject({ nextIndex: 3 });
    expect(state.free).toBeUndefined();
    expect(state.released).toHaveLength(3);
  });

  it('REV-02: a confirmed payment moves the limit; the next address lands exactly at last paid + limit', async () => {
    const h = await createHarness({ walletGapLimit: 5 });
    const ids = await revealN(h, 5);
    const address = row(h, ids[2]!).address as string;
    at(MIN);
    h.mempool.pay(address, 'a'.repeat(64), 150_000, 100);
    h.blockstream.pay(address, 'a'.repeat(64), 150_000, 100);
    h.mempool.tip = h.blockstream.tip = 101; // two confirmations: verified at the required depth (REV-26)
    await h.alarm(ids[2]!);
    const state = (await h.allocators.storage(STORE).get<{ state: { lastUsedIndex: number } }>('allocator'))!.state;
    expect(state.lastUsedIndex).toBe(2);
    // Indexes 5, 6 and 7 are within 5 of index 2; 8 is not.
    for (const want of [5, 6, 7]) {
      const id = await createInvoice(h);
      expect((await revealAddress(h, id)).status).toBe(200);
      expect(row(h, id).derivation_index).toBe(want);
    }
    expect((await revealAddress(h, await createInvoice(h))).status).toBe(429);
  });

  it('CODE-01: a released state is rebuilt from D1 if the allocator storage is lost', async () => {
    const h = await createHarness({ walletGapLimit: 25 });
    const ids = await revealN(h, 20);
    at(15 * MIN + DAY + 1);
    for (const id of ids) await h.alarm(id);
    h.allocators.storage(STORE).data.clear();
    expect((await revealAddress(h, await createInvoice(h))).status).toBe(200);
    const state = (await h.allocators.storage(STORE).get<{ state: { nextIndex: number; released: number[]; free?: number[] } }>('allocator'))!.state;
    // ADR 0005: nothing is reissued; the 20 released indexes still count and the new one is fresh.
    expect(state.nextIndex).toBe(21);
    expect(state.released).toHaveLength(20);
    expect(state.free).toBeUndefined();
  });
});

describe('allocator history check (CODE-10, CODE-15)', () => {
  it('CODE-10: one chain source down fails closed', async () => {
    const h = await createHarness();
    h.blockstream.down = true;
    const res = await revealAddress(h, await createInvoice(h));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'address-unavailable' });
  });

  /** The source fails its next `n` requests, then answers. Returns how many requests it got. */
  const failNext = (source: object, n: number) => {
    let asked = 0;
    Object.defineProperty(source, 'down', { get: () => ++asked <= n, configurable: true });
    return () => asked;
  };

  it('a source that fails once is asked again, so one slow answer does not stop the payment', async () => {
    const h = await createHarness();
    const id = await createInvoice(h);
    const asked = failNext(h.mempool, 1);
    expect((await revealAddress(h, id)).status).toBe(200);
    expect(asked()).toBe(2);
  });

  it('it is asked again only once, and the address still needs both sources', async () => {
    const h = await createHarness();
    const id = await createInvoice(h);
    const asked = failNext(h.mempool, 2);
    expect((await revealAddress(h, id)).status).toBe(503);
    expect(asked()).toBe(2);
  });

  it('CODE-10: ...unless the store opted in to single-source mode', async () => {
    const h = await createHarness({ allowSingleSource: true });
    h.blockstream.down = true;
    expect((await revealAddress(h, await createInvoice(h))).status).toBe(200);
  });

  it('CODE-10: a malformed 200 response is not "no history"', async () => {
    const h = await createHarness();
    h.mempool.txs.set(ADDR0, { error: 'rate limited' } as never);
    expect((await revealAddress(h, await createInvoice(h))).status).toBe(503);
  });

  it('IDX-04: an address with history on either source is skipped', async () => {
    const h = await createHarness();
    h.blockstream.pay(ADDR0, 'd'.repeat(64), 5_000, 50);
    expect(((await (await revealAddress(h, await createInvoice(h))).json()) as { address: string }).address).toBe(ADDR1);
  });

  it('CODE-15: an address already on an invoice row is skipped, not a 500', async () => {
    const h = await createHarness();
    h.db.prepare(`INSERT INTO wallets (id, store_id, kind, encrypted_config, created_at, retired_at) VALUES ('w0', ?, 'onchain', 'v1:x:y', 0, 1)`).run(STORE);
    h.db.prepare(`INSERT INTO invoices (id, store_id, wallet_id, amount, currency, amount_sats, derivation_index, address, created_at, expires_at, updated_at)
                  VALUES ('old', ?, 'w0', '1', 'BTC', 1000, 0, ?, 0, 0, 0)`).run(STORE, ADDR0);
    expect(((await (await revealAddress(h, await createInvoice(h))).json()) as { address: string }).address).toBe(ADDR1);
  });
});

describe('CODE-09: wallet network pinned to the deployment', () => {
  it('CODE-09: a testnet wallet on a mainnet deployment never yields an address', async () => {
    const h = await createHarness({ walletKey: vpub() });
    const res = await revealAddress(h, await createInvoice(h));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'wallet-network-mismatch' });
  });
});
