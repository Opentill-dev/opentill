// ADR 0005 (final rule): an address is NEVER issued to a second invoice.
//
// REV-30  quarantine lockout: the quarantine concept is gone; the lockout that
//         remains (the hard ceiling) is bounded by reveal budgets, alerts and a
//         clear remediation, and is documented as residual risk.
// REV-31  a late payment to a released address is never credited to another invoice.
// REV-32  a 0-conf observation on a skipped address does not advance lastUsedIndex.
// REV-33  release is idempotent, monotonic and bookkeeping only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveAddress, parseWallet } from '@opentill/core';
import { BIP84_ZPUB_KEY, createHarness, createInvoice, revealAddress, STORE, type Harness } from './harness';

const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const AFTER_WATCH = 15 * MIN + DAY + 1;
const at = (ms: number) => vi.setSystemTime(T0 + ms);
const addr = (i: number) => deriveAddress(parseWallet(BIP84_ZPUB_KEY), i);
const row = (h: Harness, id: string) =>
  h.db.prepare('SELECT address, derivation_index, address_released_at, watching, status, seen_on_chain, paid_sats FROM invoices WHERE id = ?').get(id) as Record<string, unknown>;
type State = { nextIndex: number; lastUsedIndex: number; released?: number[]; free?: number[] };
const allocatorState = async (h: Harness) => (await h.allocators.storage(STORE).get<{ state: State }>('allocator'))!.state;
const view = async (h: Harness) => (await (await h.api(`/api/v1/stores/${STORE}/wallet-gap-limit`)).json()) as Record<string, unknown>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
});
afterEach(() => vi.useRealTimers());

async function reveal(h: Harness): Promise<string> {
  const id = await createInvoice(h);
  const res = await revealAddress(h, id);
  expect(res.status).toBe(200);
  return id;
}
async function revealN(h: Harness, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(await reveal(h));
  return ids;
}
/** Run the alarms of the given invoices past the expiry and the late-payment watch. */
async function abandon(h: Harness, ids: string[]): Promise<void> {
  at(16 * MIN);
  for (const id of ids) await h.alarm(id);
  at(AFTER_WATCH);
  for (const id of ids) await h.alarm(id);
}
const payConfirmed = (h: Harness, address: string, txid: string, sats = 150_000) => {
  h.mempool.pay(address, txid, sats, 100);
  h.blockstream.pay(address, txid, sats, 100);
  h.mempool.tip = h.blockstream.tip = 101; // two confirmations
};

describe('REV-31: a late payment is never credited to another invoice', () => {
  it('REV-31: audit reproduction. After A is released, B never receives A\'s address and A\'s late payment does not touch B', async () => {
    const h = await createHarness({ walletGapLimit: 4 });
    const a = await reveal(h);
    const aAddress = row(h, a).address as string;
    await abandon(h, [a]);
    expect(row(h, a).address_released_at).not.toBeNull();

    const b = await reveal(h);
    // Before the fix: index 0 again, the same address.
    expect(row(h, b).address).not.toBe(aAddress);
    expect(row(h, b).derivation_index).toBe(1);
    expect(h.db.prepare('SELECT id FROM invoices WHERE address = ?').all(aAddress)).toEqual([{ id: a }]);

    // The delayed payment arrives, 2 deep, after B exists.
    at(AFTER_WATCH + 2 * MIN);
    payConfirmed(h, aAddress, '1'.repeat(64));
    await h.alarm(b);
    expect(row(h, b)).toMatchObject({ status: 'New', paid_sats: 0, seen_on_chain: 0 });
    await h.alarm(a); // A no longer watches: nothing changes, and certainly not B
    expect(row(h, a)).toMatchObject({ status: 'Expired', paid_sats: 0 });
    expect(row(h, b)).toMatchObject({ status: 'New', paid_sats: 0 });
    // A third invoice is not handed the address either.
    const c = await reveal(h);
    expect(row(h, c).derivation_index).toBe(2);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM invoices WHERE address = ?').get(aAddress)).toEqual({ n: 1 });
  });

  it('REV-31: inside the late-payment watch the payment is attributed to the original invoice only (PaidLate, review)', async () => {
    const h = await createHarness({ walletGapLimit: 4 });
    const a = await reveal(h);
    const aAddress = row(h, a).address as string;
    at(16 * MIN);
    await h.alarm(a); // expired, watched
    const b = await reveal(h);
    expect(row(h, b).address).not.toBe(aAddress);
    at(3 * HOUR);
    payConfirmed(h, aAddress, '2'.repeat(64));
    await h.alarm(a);
    await h.alarm(b);
    const rec = (await h.record(a))!;
    expect(rec.state.status).toBe('Expired');
    expect(rec.state.reviewReason).toBe('paid-late');
    expect(rec.state.paidSats).toBe(150_000);
    expect(h.db.prepare('SELECT paid_sats, review_reason FROM invoices WHERE id = ?').get(b)).toEqual({ paid_sats: 0, review_reason: null });
  });

  it('REV-31: the allocator never returns an index twice, even if its state is lost and rebuilt from D1', async () => {
    const h = await createHarness({ walletGapLimit: 6 });
    const ids = await revealN(h, 3);
    await abandon(h, ids);
    h.allocators.storage(STORE).data.clear();
    const seen = new Set(ids.map((id) => row(h, id).address));
    for (let i = 0; i < 3; i++) {
      const id = await reveal(h);
      expect(seen.has(row(h, id).address as string)).toBe(false);
      seen.add(row(h, id).address as string);
    }
    expect([...ids, ...[]].map((id) => row(h, id).derivation_index)).toEqual([0, 1, 2]);
    expect((await allocatorState(h)).nextIndex).toBe(6);
  });
});

describe('REV-30: the lockout is bounded, visible and fixable (never reuse)', () => {
  it('REV-30: replaced 0-conf payments on every address: nothing is reissued, the store is at its ceiling, the view says what to do, raising the limit fixes it', async () => {
    const h = await createHarness({ walletGapLimit: 5 });
    const ids = await revealN(h, 5);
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
    await abandon(h, ids);
    for (const id of ids) expect(row(h, id).address_released_at).not.toBeNull();
    expect(await allocatorState(h)).toMatchObject({ nextIndex: 5, lastUsedIndex: -1 });
    expect((await allocatorState(h)).free).toBeUndefined();
    expect((await revealAddress(h, await createInvoice(h))).status).toBe(429);

    const v = await view(h);
    expect(v).toMatchObject({ walletGapLimit: 5, run: 5, headroom: 0, canIssue: false, level: 'exhausted', suggestedLimit: 100 });
    expect(String(v.advice)).toMatch(/raise .*gap limit in your wallet.*wallet_gap_limit/i);
    expect(v).not.toHaveProperty('freeSlots');
    expect(v).not.toHaveProperty('quarantined');

    // Remedy: raise the limit in the wallet, then the store setting.
    expect((await h.api(`/api/v1/stores/${STORE}/wallet-gap-limit`, { method: 'PUT', body: JSON.stringify({ walletGapLimit: 100 }) })).status).toBe(200);
    const id = await reveal(h);
    expect(row(h, id).derivation_index).toBe(5); // a fresh index, never one of the burned five
  });

  it('REV-30: one shopper (IP) gets only a few reveals per hour; the 6th is refused and spends no index', async () => {
    const h = await createHarness({ walletGapLimit: 20, revealBudget: { shopper: 5, store: 50 } });
    const ip = '203.0.113.9';
    for (let i = 0; i < 5; i++) expect((await revealAddress(h, await createInvoice(h), { ip })).status).toBe(200);
    const blocked = await revealAddress(h, await createInvoice(h), { ip });
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ code: 'rate-limited' });
    expect(Number(blocked.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await allocatorState(h)).nextIndex).toBe(5); // 20 reveals from one IP cannot burn 20 slots
    // Another shopper is unaffected, and the window slides.
    expect((await revealAddress(h, await createInvoice(h), { ip: '203.0.113.10' })).status).toBe(200);
    at(HOUR + MIN);
    expect((await revealAddress(h, await createInvoice(h), { ip })).status).toBe(200);
  });

  it('REV-30: the store budget caps reveals across many IPs (default: half the limit per hour, at least 10)', async () => {
    const h = await createHarness({ walletGapLimit: 20, revealBudget: { store: 10 } });
    for (let i = 0; i < 10; i++) expect((await revealAddress(h, await createInvoice(h), { ip: `192.0.2.${i + 1}` })).status).toBe(200);
    expect((await revealAddress(h, await createInvoice(h), { ip: '192.0.2.99' })).status).toBe(429);
    expect((await allocatorState(h)).nextIndex).toBe(10);
    at(HOUR + MIN);
    expect((await revealAddress(h, await createInvoice(h), { ip: '192.0.2.99' })).status).toBe(200);
  });

  it('REV-30: the same invoice never gets a second reveal and a repeat is not charged to the budget', async () => {
    const h = await createHarness({ revealBudget: { shopper: 2, store: 50 } });
    const ip = '203.0.113.9';
    const id = await createInvoice(h);
    const first = (await (await revealAddress(h, id, { ip })).json()) as { address: string };
    for (let i = 0; i < 6; i++) {
      const again = await revealAddress(h, id, { ip });
      expect(again.status).toBe(200);
      expect(((await again.json()) as { address: string }).address).toBe(first.address);
    }
    expect((await allocatorState(h)).nextIndex).toBe(1);
    expect((await revealAddress(h, await createInvoice(h), { ip })).status).toBe(200); // second of two
    expect((await revealAddress(h, await createInvoice(h), { ip })).status).toBe(429);
  });

  it('REV-30: an invoice that cannot be paid gets no address and spends no budget', async () => {
    const h = await createHarness({ revealBudget: { shopper: 1, store: 50 } });
    const ip = '203.0.113.9';
    const id = await createInvoice(h);
    at(16 * MIN);
    await h.alarm(id); // expired without an address
    const res = await revealAddress(h, id, { ip });
    expect(res.status).toBe(409);
    expect((await allocatorState(h).catch(() => undefined))?.nextIndex ?? 0).toBe(0);
    expect((await revealAddress(h, await createInvoice(h), { ip })).status).toBe(200); // budget untouched
  });

  it('REV-30: the reveal budget is enforced fail closed: a failing store binding refuses (503) and issues nothing', async () => {
    const h = await createHarness();
    (h.env as unknown as { CHECKOUT_REVEAL_RATE_LIMIT_PER_STORE: unknown }).CHECKOUT_REVEAL_RATE_LIMIT_PER_STORE = {
      limit: async () => {
        throw new Error('binding down');
      },
    };
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const id = await createInvoice(h);
    const res = await revealAddress(h, id);
    err.mockRestore();
    expect(res.status).toBe(503);
    expect(row(h, id).address).toBeNull();
    // A missing binding is a failure too, not "no limit".
    delete (h.env as unknown as Record<string, unknown>).CHECKOUT_REVEAL_RATE_LIMIT_PER_STORE;
    const err2 = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await revealAddress(h, id)).status).toBe(503);
    err2.mockRestore();
  });

  it('REV-30: the per-store burst brake (binding 1005) limits per store, not globally', async () => {
    const h = await createHarness();
    const seen: string[] = [];
    (h.env as unknown as { CHECKOUT_REVEAL_RATE_LIMIT_PER_STORE: unknown }).CHECKOUT_REVEAL_RATE_LIMIT_PER_STORE = {
      limit: async ({ key }: { key: string }) => {
        seen.push(key);
        return { success: seen.length <= 2 };
      },
    };
    expect((await revealAddress(h, await createInvoice(h))).status).toBe(200);
    expect((await revealAddress(h, await createInvoice(h))).status).toBe(200);
    const third = await revealAddress(h, await createInvoice(h));
    expect(third.status).toBe(429);
    expect(seen).toEqual([`reveal:${STORE}`, `reveal:${STORE}`, `reveal:${STORE}`]);
  });
});

describe('REV-30 (c): headroom alerts and the merchant view', () => {
  const alerts = (spy: ReturnType<typeof vi.spyOn>) =>
    spy.mock.calls.flatMap((c) => {
      try {
        const o = JSON.parse(String(c[0])) as Record<string, unknown>;
        return typeof o.event === 'string' && o.event.startsWith('wallet_gap_') ? [o] : [];
      } catch {
        return [];
      }
    });

  it('logs one structured line each when the run reaches 50%, 80% and 100% of the limit; and one per refusal', async () => {
    const h = await createHarness({ walletGapLimit: 10 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await revealN(h, 4);
    expect(alerts(warn)).toHaveLength(0);
    await revealN(h, 1); // run 5
    expect(alerts(warn)).toMatchObject([{ level: 'warn', event: 'wallet_gap_headroom', percent: 50, run: 5, limit: 10, storeId: STORE }]);
    await revealN(h, 2);
    expect(alerts(warn)).toHaveLength(1);
    await revealN(h, 1); // run 8
    expect(alerts(warn).map((a) => a.percent)).toEqual([50, 80]);
    await revealN(h, 2); // run 10
    const all = [...alerts(warn), ...alerts(error)];
    expect(all.map((a) => [a.level, a.event, a.percent])).toEqual([
      ['warn', 'wallet_gap_headroom', 50],
      ['warn', 'wallet_gap_headroom', 80],
      ['error', 'wallet_gap_headroom', 100],
    ]);
    expect((await revealAddress(h, await createInvoice(h))).status).toBe(429);
    expect(alerts(error).at(-1)).toMatchObject({ level: 'error', event: 'wallet_gap_limit_reached', run: 10, limit: 10 });
    warn.mockRestore();
    error.mockRestore();
  });

  it('after a confirmed payment moves the run back, the thresholds can fire again', async () => {
    const h = await createHarness({ walletGapLimit: 4 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ids = await revealN(h, 2); // 50%
    expect(alerts(warn).map((a) => a.percent)).toEqual([50]);
    at(MIN);
    payConfirmed(h, row(h, ids[1]!).address as string, '3'.repeat(64));
    await h.alarm(ids[1]!); // lastUsedIndex 1: run is 0 again
    await revealN(h, 2); // run 2 -> 50% again
    expect(alerts(warn).map((a) => a.percent)).toEqual([50, 50]);
    warn.mockRestore();
    error.mockRestore();
  });

  it('the view reports headroom, a level and a suggested limit; the suggestion never exceeds the maximum', async () => {
    const h = await createHarness({ walletGapLimit: 20 });
    expect(await view(h)).toMatchObject({ walletGapLimit: 20, run: 0, headroom: 20, level: 'ok', suggestedLimit: 100, usedPercent: 0 });
    expect(await view(h)).not.toHaveProperty('advice');
    await revealN(h, 10);
    const half = await view(h);
    expect(half).toMatchObject({ run: 10, headroom: 10, level: 'notice', usedPercent: 50, canIssue: true });
    expect(String(half.advice)).toMatch(/raise .*gap limit in your wallet.*wallet_gap_limit.*100/i);
    await revealN(h, 6);
    expect(await view(h)).toMatchObject({ run: 16, level: 'warning', usedPercent: 80 });
    await revealN(h, 4);
    expect(await view(h)).toMatchObject({ run: 20, headroom: 0, level: 'exhausted', canIssue: false });
    await h.api(`/api/v1/stores/${STORE}/wallet-gap-limit`, { method: 'PUT', body: JSON.stringify({ walletGapLimit: 600 }) });
    expect(await view(h)).toMatchObject({ walletGapLimit: 600, suggestedLimit: 1000 });
  });
});

describe('REV-32: unconfirmed history on a skipped address does not move the wallet-gap bound', () => {
  it('REV-32: audit reproduction. 0-conf dust on index 1 (both sources): index 1 is skipped, lastUsedIndex stays -1, the ceiling holds', async () => {
    const h = await createHarness({ walletGapLimit: 5 });
    h.mempool.pay(addr(1), '4'.repeat(64), 600);
    h.blockstream.pay(addr(1), '4'.repeat(64), 600);
    const got: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      const id = await reveal(h);
      got.push(row(h, id).derivation_index);
    }
    expect(got).toEqual([0, 2, 3, 4]);
    // Before the fix: lastUsedIndex 1 here, and a reveal could go on to index 6 with nothing confirmed.
    expect(await allocatorState(h)).toMatchObject({ nextIndex: 5, lastUsedIndex: -1 });
    expect((await revealAddress(h, await createInvoice(h))).status).toBe(429);
    // The dust is replaced and the dust address is not issued later either.
    h.mempool.clear(addr(1));
    h.blockstream.clear(addr(1));
    expect((await revealAddress(h, await createInvoice(h))).status).toBe(429);
    expect((await allocatorState(h)).lastUsedIndex).toBe(-1);
  });

  it('REV-32: 0-conf history on one source only also does not move it', async () => {
    const h = await createHarness({ walletGapLimit: 5 });
    h.blockstream.pay(addr(0), '5'.repeat(64), 600);
    expect(row(h, await reveal(h)).derivation_index).toBe(1);
    expect((await allocatorState(h)).lastUsedIndex).toBe(-1);
  });

  it('REV-32: confirmed on one source only is not agreed: does not move it', async () => {
    const h = await createHarness({ walletGapLimit: 5 });
    h.blockstream.pay(addr(0), '6'.repeat(64), 600, 50);
    expect(row(h, await reveal(h)).derivation_index).toBe(1);
    expect((await allocatorState(h)).lastUsedIndex).toBe(-1);
  });

  it('REV-32: agreed, confirmed and locally verified history (the account was used elsewhere) does move it', async () => {
    const h = await createHarness({ walletGapLimit: 5 });
    h.mempool.pay(addr(0), '7'.repeat(64), 600, 50);
    h.blockstream.pay(addr(0), '7'.repeat(64), 600, 50);
    h.mempool.tip = h.blockstream.tip = 100;
    expect(row(h, await reveal(h)).derivation_index).toBe(1);
    expect((await allocatorState(h)).lastUsedIndex).toBe(0);
  });

  it('REV-32: agreed and confirmed but the local proof fails: does not move it', async () => {
    const h = await createHarness({ walletGapLimit: 5 });
    h.verifyResult = { ok: false, reason: 'bad merkle proof' };
    h.mempool.pay(addr(0), '8'.repeat(64), 600, 50);
    h.blockstream.pay(addr(0), '8'.repeat(64), 600, 50);
    expect(row(h, await reveal(h)).derivation_index).toBe(1);
    expect((await allocatorState(h)).lastUsedIndex).toBe(-1);
  });
});

describe('REV-33: release is idempotent, monotonic and bookkeeping only', () => {
  const alloc = (h: Harness) => h.allocators.get(STORE);

  it('REV-33: audit reproduction. A re-delivered release never changes the accounting of an address a live invoice holds', async () => {
    const h = await createHarness({ walletGapLimit: 5 });
    const a = await reveal(h);
    await abandon(h, [a]);
    const b = await reveal(h); // never gets A's index
    const live = row(h, b).derivation_index as number;
    const before = await allocatorState(h);
    // At-least-once outbox: A's release is delivered again, and a bogus one names B's live index.
    await alloc(h).release('w1', 0);
    await alloc(h).release('w1', 0);
    await alloc(h).release('w1', live); // B is live: refused
    const after = await allocatorState(h);
    expect(after.released).toEqual([0]);
    expect(after.free).toBeUndefined();
    expect(after).toMatchObject({ nextIndex: before.nextIndex, lastUsedIndex: -1 });
    const c = await reveal(h);
    expect(row(h, c).derivation_index).toBe(2);
    expect((await allocatorState(h)).lastUsedIndex).toBe(-1);
    expect(row(h, b).address).toBe(addr(live));
  });

  it('REV-33: a late release after a confirmed payment moved the bound changes nothing', async () => {
    const h = await createHarness({ walletGapLimit: 5 });
    const ids = await revealN(h, 3);
    at(MIN);
    payConfirmed(h, row(h, ids[2]!).address as string, '9'.repeat(64));
    await h.alarm(ids[2]!);
    const before = await allocatorState(h);
    expect(before.lastUsedIndex).toBe(2);
    await alloc(h).release('w1', 0);
    await alloc(h).release('w1', 2);
    expect(await allocatorState(h)).toEqual(before);
  });

  it('REV-33: the outbox entry delivered twice leaves the same state (duplicate delivery)', async () => {
    const h = await createHarness({ walletGapLimit: 5 });
    const ids = await revealN(h, 2);
    await abandon(h, ids);
    const once = await allocatorState(h);
    expect(once.released).toEqual([0, 1]);
    for (let i = 0; i < 3; i++) {
      await alloc(h).release('w1', 1);
      await alloc(h).release('w1', 0);
    }
    expect(await allocatorState(h)).toEqual(once);
  });
});
