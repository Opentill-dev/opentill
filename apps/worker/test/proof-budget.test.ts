// REV-38: the cost of proving a payment is bounded; an invoice is never left unsettleable without a reason.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PROOF_TX_BUDGET, MAX_LEDGER_ENTRIES } from '../src/invoice-object';
import { ADDR0, createHarness, createInvoice, revealAddress, STORE, type Harness } from './harness';

const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const MIN = 60_000;
const HOUR = 3_600_000;
const txid = (n: number) => n.toString(16).padStart(64, '0');

let h: Harness;
let id: string;
const at = (ms: number) => vi.setSystemTime(T0 + ms);
const both = (f: (s: Harness['mempool']) => void) => {
  f(h.mempool);
  f(h.blockstream);
};
const d1 = () => h.db.prepare('SELECT status, paid_sats, seen_on_chain, review_reason FROM invoices WHERE id = ?').get(id) as Record<string, unknown>;
const note = async () => ((await (await h.api(`/api/v1/stores/${STORE}/invoices/${id}`)).json()) as { verificationNote: string | null }).verificationNote;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  h = await createHarness();
  id = await createInvoice(h, { amount: '150000', currency: 'SATS' });
  expect((await revealAddress(h, id)).status).toBe(200);
  both((s) => (s.tip = 110));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('REV-38: local proof cost', () => {
  it('a payment of many outputs in ONE transaction is proven with one call and settles', async () => {
    both((s) => s.payMany(ADDR0, txid(1), Array.from({ length: MAX_LEDGER_ENTRIES }, () => 1_500), 100));
    at(MIN);
    await h.alarm(id);
    expect(h.verifyCalls).toHaveLength(1);
    expect(h.verifyCalls[0]).toHaveLength(MAX_LEDGER_ENTRIES);
    expect(d1()).toMatchObject({ status: 'Settled', paid_sats: 150_000, seen_on_chain: 1 });
    expect(await note()).toBeNull();
  });

  it('more outputs than the limit is not examined: no proof calls, no ledger, a reason, and review at the deadline', async () => {
    const values = Array.from({ length: MAX_LEDGER_ENTRIES + 1 }, () => 1_500);
    both((s) => s.payMany(ADDR0, txid(1), values, 100));
    at(MIN);
    await h.alarm(id);
    expect(h.verifyCalls).toHaveLength(0);
    expect((await h.record(id))!.ledger).toHaveLength(0); // not stored
    expect(d1()).toMatchObject({ status: 'Seen', seen_on_chain: 0 });
    expect(await note()).toMatch(/too many outputs pay this address \(101, the limit is 100\).*merchant review/);
    const lines = (console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('"event":"invoice.too_many_outputs"'))).toBe(true);

    // It does not wait for ever: past the Seen deadline it is Expired and waits for the merchant, reason on the record.
    at(15 * MIN + 3 * HOUR);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Expired', review_reason: 'unconfirmed-at-deadline' });
    expect(await note()).toMatch(/too many outputs/);
  });

  it('a payment over many transactions is proven a budget at a time and settles at a later check', async () => {
    h.env.PROOF_TX_BUDGET = '2';
    for (let i = 1; i <= 5; i++) both((s) => s.pay(ADDR0, txid(i), 30_000, 100 + i));
    at(MIN);
    await h.alarm(id);
    expect(h.verifyCalls).toHaveLength(2);
    expect(d1()).toMatchObject({ status: 'Confirming', seen_on_chain: 0 });
    expect(await note()).toMatch(/proof budget for one check used \(2 transactions\)/);

    at(2 * MIN);
    await h.alarm(id);
    expect(h.verifyCalls).toHaveLength(4); // the two proven before are not proven again
    expect(d1()).toMatchObject({ status: 'Confirming' });

    at(3 * MIN);
    await h.alarm(id);
    expect(h.verifyCalls).toHaveLength(5);
    expect(d1()).toMatchObject({ status: 'Settled', paid_sats: 150_000, seen_on_chain: 1 });
    expect(await note()).toBeNull();
    const calls = h.verifyCalls.flat().map((e) => e.txid);
    expect(new Set(calls).size).toBe(5);
  });

  it('the default budget is 10 transactions per check; the variable is clamped', async () => {
    expect(DEFAULT_PROOF_TX_BUDGET).toBe(10);
    for (let i = 1; i <= 12; i++) both((s) => s.pay(ADDR0, txid(i), 12_500, 100 + (i % 3)));
    at(MIN);
    await h.alarm(id);
    expect(h.verifyCalls).toHaveLength(10);
    h.env.PROOF_TX_BUDGET = '9999';
    at(2 * MIN);
    await h.alarm(id);
    expect(h.verifyCalls).toHaveLength(12);
    expect(d1()).toMatchObject({ status: 'Settled' });
  });

  it('a failed proof still holds with its reason, and the reason is cleared once the proof passes', async () => {
    both((s) => s.pay(ADDR0, txid(1), 150_000, 100));
    h.verifyResult = { ok: false, reason: 'block is not in the verified header chain yet' };
    at(MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Confirming', seen_on_chain: 0 });
    expect(await note()).toBe('block is not in the verified header chain yet');
    h.verifyResult = { ok: true };
    at(2 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Settled' });
    expect(await note()).toBeNull();
  });

  it('REV-26 is intact: nothing marks the address used or moves the gap bound until every output is proven', async () => {
    h.env.PROOF_TX_BUDGET = '1';
    both((s) => s.pay(ADDR0, txid(1), 75_000, 100));
    both((s) => s.pay(ADDR0, txid(2), 75_000, 101));
    at(MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ seen_on_chain: 0 });
    at(2 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Settled', seen_on_chain: 1 });
  });
});
