// REV-01: an address frees its gap-window slot only when the invoice is in a
// final state, past the late-payment watch, has no confirmed payment, and BOTH
// chain sources currently report the address empty.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveAddress, parseWallet } from '@opentill/core';
import { BIP84_ZPUB_KEY, createHarness, createInvoice, revealAddress, STORE, type Harness } from './harness';

const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const MIN = 60_000;
const DAY = 86_400_000;
const AFTER_WATCH = 15 * MIN + DAY + 1;
const at = (ms: number) => vi.setSystemTime(T0 + ms);
const row = (h: Harness, id: string) =>
  h.db.prepare('SELECT address, derivation_index, address_released_at, watching, status, seen_on_chain FROM invoices WHERE id = ?').get(id) as Record<string, unknown>;
const allocatorState = async (h: Harness) =>
  (await h.allocators.storage(STORE).get<{ state: { nextIndex: number; lastUsedIndex: number; released?: number[] } }>('allocator'))!.state;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
});
afterEach(() => vi.useRealTimers());

async function revealN(h: Harness, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = await createInvoice(h);
    expect((await revealAddress(h, id)).status).toBe(200);
    ids.push(id);
  }
  return ids;
}

describe('REV-01: replaced 0-conf payments must not pin gap-window slots', () => {
  it('REV-01: audit reproduction. A 0-conf payment seen by one source, then replaced, frees the slot', async () => {
    const h = await createHarness({ walletGapLimit: 4 });
    const ids = await revealN(h, 2);
    const addr = (id: string) => row(h, id).address as string;

    // Attacker pays 0-conf (one source sees it), then replaces it with a payment to self.
    at(MIN);
    h.mempool.pay(addr(ids[0]!), 'a'.repeat(64), 150_000);
    await h.alarm(ids[0]!);
    h.mempool.clear(addr(ids[0]!));
    // Both agree on a 0-conf payment to the second address, which is also replaced.
    h.mempool.pay(addr(ids[1]!), 'b'.repeat(64), 150_000);
    h.blockstream.pay(addr(ids[1]!), 'b'.repeat(64), 150_000);
    await h.alarm(ids[1]!);
    h.mempool.clear(addr(ids[1]!));
    h.blockstream.clear(addr(ids[1]!));
    // The replacement confirmed (CHAIN-06).
    h.mempool.conflict('b'.repeat(64), 'e'.repeat(64), 101);
    h.blockstream.conflict('b'.repeat(64), 'e'.repeat(64), 101);

    at(16 * MIN);
    for (const id of ids) await h.alarm(id);
    at(AFTER_WATCH);
    for (const id of ids) await h.alarm(id);

    for (const id of ids) {
      expect(row(h, id)).toMatchObject({ status: 'Expired', seen_on_chain: 0, watching: 0 });
      expect(row(h, id).address_released_at).toBe(T0 + AFTER_WATCH); // NULL before the fix: locked out for good
    }
    expect((await allocatorState(h)).released).toEqual([0, 1]);
    // ADR 0005: released is bookkeeping. Neither address is ever reissued; both still count in the run.
    expect((await allocatorState(h)).free).toBeUndefined();
    const next = await createInvoice(h);
    expect((await revealAddress(h, next)).status).toBe(200);
    expect(row(h, next).derivation_index).toBe(2);
    expect([addr(ids[0]!), addr(ids[1]!)]).not.toContain(row(h, next).address);
  });

  it('REV-01: a payment still visible on either source keeps the slot', async () => {
    const h = await createHarness();
    const [id] = await revealN(h, 1);
    const address = row(h, id!).address as string;
    at(MIN);
    h.blockstream.pay(address, 'c'.repeat(64), 150_000); // stuck 0-conf on one source
    at(16 * MIN);
    await h.alarm(id!);
    at(AFTER_WATCH);
    await h.alarm(id!);
    expect(row(h, id!).address_released_at).toBeNull();
    // It is still polled, so it is released once the source drops it.
    expect(h.invoices.storage(id!).alarm).not.toBeNull();
    h.blockstream.clear(address);
    at(AFTER_WATCH + 6 * MIN);
    await h.alarm(id!);
    expect(row(h, id!).address_released_at).toBe(T0 + AFTER_WATCH + 6 * MIN);
  });

  it('REV-01: if either source errors, the slot stays taken; the invoice keeps being checked', async () => {
    const h = await createHarness();
    const [id] = await revealN(h, 1);
    at(16 * MIN);
    await h.alarm(id!);
    h.blockstream.down = true;
    at(AFTER_WATCH);
    await h.alarm(id!);
    expect(row(h, id!)).toMatchObject({ address_released_at: null, watching: 1 });
    expect(h.invoices.storage(id!).alarm).not.toBeNull();
    h.blockstream.down = false;
    at(AFTER_WATCH + 31 * MIN);
    await h.alarm(id!);
    expect(row(h, id!)).toMatchObject({ address_released_at: T0 + AFTER_WATCH + 31 * MIN, watching: 0 });
  });

  it('REV-01: a single-source (degraded) empty answer does not release, even when the store allows single-source mode', async () => {
    const h = await createHarness({ allowSingleSource: true });
    const [id] = await revealN(h, 1);
    at(16 * MIN);
    await h.alarm(id!);
    h.blockstream.down = true;
    at(AFTER_WATCH);
    await h.alarm(id!);
    expect(row(h, id!).address_released_at).toBeNull();
  });

  it('REV-01: a confirmed payment never releases', async () => {
    const h = await createHarness();
    const [id] = await revealN(h, 1);
    const address = row(h, id!).address as string;
    at(MIN);
    h.mempool.pay(address, 'd'.repeat(64), 150_000, 100);
    h.blockstream.pay(address, 'd'.repeat(64), 150_000, 100);
    h.mempool.tip = h.blockstream.tip = 101; // two confirmations: verified, final
    await h.alarm(id!);
    at(AFTER_WATCH + DAY);
    await h.alarm(id!);
    expect(row(h, id!)).toMatchObject({ address_released_at: null, seen_on_chain: 1 });
  });

  it('REV-01: everSeen is set only from agreed observations', async () => {
    const h = await createHarness();
    const [a, b] = await revealN(h, 2);
    at(MIN);
    h.mempool.pay(row(h, a!).address as string, 'e'.repeat(64), 150_000); // one source only: not agreed
    await h.alarm(a!);
    expect((await h.record(a!))!.everSeen).toBeUndefined();
    h.mempool.pay(row(h, b!).address as string, 'f'.repeat(64), 150_000);
    h.blockstream.pay(row(h, b!).address as string, 'f'.repeat(64), 150_000);
    await h.alarm(b!);
    expect((await h.record(b!))!.everSeen).toBe(true);
  });

  it('REV-01: a merchant-marked Invalid invoice with no payment is released after its watch', async () => {
    const h = await createHarness();
    const [id] = await revealN(h, 1);
    at(16 * MIN);
    await h.alarm(id!);
    expect(await h.invoices.get(id!).mark('Invalid')).toBeDefined();
    expect(row(h, id!).address_released_at).toBeNull(); // still inside the late watch
    at(AFTER_WATCH + 6 * MIN);
    await h.alarm(id!);
    expect(row(h, id!).address_released_at).toBe(T0 + AFTER_WATCH + 6 * MIN);
  });
});

// REV-16, REV-30, ADR 0005: released addresses are NEVER reissued. An abandoned
// reveal keeps its slot in the wallet gap limit until a payment confirms past it
// or the merchant raises the limit; reveal budgets and alerts bound how fast that
// can happen (no-reuse.test.ts). These tests pin the accounting.
describe('REV-16: released addresses count, and are never reissued', () => {
  const view = async (h: Harness) => (await (await h.api(`/api/v1/stores/${STORE}/wallet-gap-limit`)).json()) as Record<string, unknown>;
  async function abandon(h: Harness, ids: string[]): Promise<void> {
    at(16 * MIN);
    for (const id of ids) await h.alarm(id);
    at(AFTER_WATCH);
    for (const id of ids) await h.alarm(id);
  }

  it('REV-16: 20 abandoned reveals, all released, still stop checkout; none is reissued; raising the limit continues at index 20', async () => {
    const h = await createHarness();
    const ids = await revealN(h, 20);
    expect((await revealAddress(h, await createInvoice(h))).status).toBe(429);
    await abandon(h, ids);
    for (const id of ids) expect(row(h, id).address_released_at).not.toBeNull();
    expect(await view(h)).toMatchObject({ run: 20, abandoned: 20, outstanding: 0, headroom: 0, canIssue: false });
    const blocked = await revealAddress(h, await createInvoice(h));
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ code: 'onchain-unavailable' }); // generic for the shopper (REV-24)
    expect((await h.api(`/api/v1/stores/${STORE}/wallet-gap-limit`, { method: 'PUT', body: JSON.stringify({ walletGapLimit: 100 }) })).status).toBe(200);
    const id = await createInvoice(h);
    expect((await revealAddress(h, id)).status).toBe(200);
    expect(row(h, id).derivation_index).toBe(20);
    expect(h.db.prepare('SELECT COUNT(DISTINCT address) AS n, COUNT(*) AS c FROM invoices WHERE address IS NOT NULL').get()).toEqual({ n: 21, c: 21 });
  });

  it('REV-16: a confirmed payment past abandoned addresses frees the room they held', async () => {
    const h = await createHarness({ walletGapLimit: 4 });
    const ids = await revealN(h, 4);
    at(MIN);
    const address = row(h, ids[3]!).address as string;
    h.mempool.pay(address, 'a'.repeat(64), 150_000, 100);
    h.blockstream.pay(address, 'a'.repeat(64), 150_000, 100);
    h.mempool.tip = h.blockstream.tip = 101;
    await h.alarm(ids[3]!);
    expect((await allocatorState(h)).lastUsedIndex).toBe(3);
    const id = await createInvoice(h);
    expect((await revealAddress(h, id)).status).toBe(200);
    expect(row(h, id).derivation_index).toBe(4);
  });

  it('REV-16: the released set is rebuilt from D1 if the allocator storage is lost, and nothing is reissued', async () => {
    const h = await createHarness({ walletGapLimit: 6 });
    const ids = await revealN(h, 4);
    await abandon(h, ids);
    h.allocators.storage(STORE).data.clear();
    const id = await createInvoice(h);
    expect((await revealAddress(h, id)).status).toBe(200);
    expect(row(h, id).derivation_index).toBe(4);
    const state = await allocatorState(h);
    expect(state.released).toEqual([0, 1, 2, 3]);
    expect(state.nextIndex).toBe(5);
    expect(state.free).toBeUndefined();
    h.allocators.storage(STORE).data.clear();
    expect(await view(h)).toMatchObject({ run: 5, abandoned: 4, outstanding: 1 });
  });

  it('REV-16: allocator state written under the short-lived reuse rule (a free list) is accepted and the list is ignored', async () => {
    const h = await createHarness({ walletGapLimit: 3 });
    const ids = await revealN(h, 3);
    await abandon(h, ids);
    const storage = h.allocators.storage(STORE);
    const stored = (await storage.get<{ walletId: string; state: Record<string, unknown> }>('allocator'))!;
    stored.state.free = [0, 1, 2];
    await storage.put('allocator', stored);
    expect(await view(h)).toMatchObject({ run: 3, abandoned: 3, canIssue: false });
    expect(await view(h)).not.toHaveProperty('freeSlots');
    expect((await revealAddress(h, await createInvoice(h))).status).toBe(429);
  });

  it('REV-16: the merchant view shows the current run', async () => {
    const h = await createHarness({ walletGapLimit: 5 });
    expect(await view(h)).toMatchObject({ walletGapLimit: 5, wallet: true, run: 0, nextIndex: 0, lastUsedIndex: -1, abandoned: 0, headroom: 5, canIssue: true, overLimit: false, level: 'ok' });
    const ids = await revealN(h, 3);
    expect(await view(h)).toMatchObject({ run: 3, nextIndex: 3, outstanding: 3, abandoned: 0, headroom: 2, canIssue: true, level: 'notice' });
    await abandon(h, ids);
    expect(await view(h)).toMatchObject({ run: 3, outstanding: 0, abandoned: 3, headroom: 2 });
    // Needs the view-settings permission only.
    const viewer = await createHarness({ permissions: ['btcpay.store.canviewstoresettings'] });
    expect((await viewer.api(`/api/v1/stores/${STORE}/wallet-gap-limit`)).status).toBe(200);
    const none = await createHarness({ permissions: ['btcpay.store.canviewinvoices'] });
    expect((await none.api(`/api/v1/stores/${STORE}/wallet-gap-limit`)).status).toBe(403);
  });
});

// REV-25: a store that was over its limit under the old semantics (gap_window
// counted unpaid, unreleased addresses) is not silently locked out by the upgrade.
describe('REV-25: upgrade of a populated pre-0007 store', () => {
  const view = async (h: Harness) => (await (await h.api(`/api/v1/stores/${STORE}/wallet-gap-limit`)).json()) as Record<string, unknown>;
  const legacy = () => ({
    seed(db: import('node:sqlite').DatabaseSync) {
      const cfg = parseWallet(BIP84_ZPUB_KEY);
      // Indexes 0..59 issued; 5..44 released under the old rule; limit 20 (the old gap_window).
      for (let i = 0; i < 60; i++) {
        const released = i >= 5 && i <= 44;
        db.prepare(`INSERT INTO invoices (id, store_id, wallet_id, status, amount, currency, amount_sats, derivation_index, address,
                      address_released_at, watching, created_at, expires_at, updated_at)
                    VALUES (?, ?, 'w1', 'Expired', '0.001', 'BTC', 100000, ?, ?, ?, ?, 0, 1, 0)`)
          .run(`old${i}`, STORE, i, deriveAddress(cfg, i), released ? 1000 : null, released ? 0 : 1);
      }
      db.prepare("UPDATE wallets SET next_index = 60 WHERE id = 'w1'").run();
    },
  });

  it('REV-25: the upgraded store is over its limit: nothing is issued, the merchant sees why and what to do, released rows still count', async () => {
    const h = await createHarness({ legacy: legacy() });
    expect(h.db.prepare("SELECT wallet_gap_limit FROM stores WHERE id = 's1'").get()).toEqual({ wallet_gap_limit: 20 });
    const v = await view(h);
    expect(v).toMatchObject({ run: 60, nextIndex: 60, lastUsedIndex: -1, outstanding: 20, abandoned: 40, headroom: 0, overLimit: true, canIssue: false, level: 'exhausted', suggestedLimit: 100 });
    expect(String(v.warning)).toMatch(/more than the wallet gap limit \(20\)/);
    expect(String(v.warning)).toMatch(/Raise the gap limit in your wallet/);
    // Released addresses are never reissued, however many there are.
    const blocked = await revealAddress(h, await createInvoice(h));
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ code: 'onchain-unavailable' });
    expect((await allocatorState(h)).nextIndex).toBe(60);
    // The merchant raises the limit, wallet first, then the store: fresh index 60, never a released one.
    expect((await h.api(`/api/v1/stores/${STORE}/wallet-gap-limit`, { method: 'PUT', body: JSON.stringify({ walletGapLimit: 100 }) })).status).toBe(200);
    const id = await createInvoice(h);
    expect((await revealAddress(h, id)).status).toBe(200);
    expect(row(h, id).derivation_index).toBe(60);
  });

  it('REV-25: with nothing released the upgrade stays flagged, not silent', async () => {
    const h = await createHarness({
      legacy: {
        seed(db) {
          legacy().seed(db);
          db.exec('UPDATE invoices SET address_released_at = NULL');
        },
      },
    });
    const v = await view(h);
    expect(v).toMatchObject({ run: 60, overLimit: true, canIssue: false, abandoned: 0 });
    expect(String(v.warning)).toMatch(/wallet_gap_limit/);
    expect((await revealAddress(h, await createInvoice(h))).status).toBe(429);
    // Raising the limit (wallet first) clears it.
    expect((await h.api(`/api/v1/stores/${STORE}/wallet-gap-limit`, { method: 'PUT', body: JSON.stringify({ walletGapLimit: 100 }) })).status).toBe(200);
    expect(await view(h)).toMatchObject({ overLimit: false, canIssue: true, headroom: 40 });
    expect((await revealAddress(h, await createInvoice(h))).status).toBe(200);
  });
});
