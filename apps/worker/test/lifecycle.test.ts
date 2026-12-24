// Invoice Durable Object lifecycle: outbox, alarms, confirmations, reorgs and
// late payments (CODE-03, CODE-06, CODE-07, CODE-11, CODE-12, CODE-16).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADDR0, createHarness, createInvoice, revealAddress, STORE, type Harness } from './harness';

const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const MIN = 60_000;
const DAY = 86_400_000;
const TX = 'a'.repeat(64);
const TX2 = 'c'.repeat(64);

let h: Harness;
let id: string;

const at = (ms: number) => vi.setSystemTime(T0 + ms);
const both = (f: (s: Harness['mempool']) => void) => {
  f(h.mempool);
  f(h.blockstream);
};
const d1 = (cols = 'status, additional_status, paid_sats, seen_on_chain, watching, review_reason, address_released_at') =>
  h.db.prepare(`SELECT ${cols} FROM invoices WHERE id = ?`).get(id) as Record<string, unknown>;
const allocator = async () => h.allocators.storage(STORE).get<{ state: { nextIndex: number; lastUsedIndex: number; released?: number[] } }>('allocator');
const events = () => h.queue.map((j) => j.type);
const gf = async () => (await (await h.api(`/api/v1/stores/${STORE}/invoices/${id}`)).json()) as Record<string, unknown>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
  h = await createHarness();
  id = await createInvoice(h); // 150,000 sats, expires at T0 + 15 min
  expect((await revealAddress(h, id)).status).toBe(200);
});
afterEach(() => vi.useRealTimers());

describe('happy path through the outbox', () => {
  it('Seen -> Confirming -> Settled, D1 mirrors the state, one webhook per event', async () => {
    both((s) => s.pay(ADDR0, TX, 150_000));
    at(MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Seen', paid_sats: 150_000, seen_on_chain: 0 });
    expect(events()).toEqual(['InvoiceReceivedPayment', 'InvoiceProcessing']);

    both((s) => s.pay(ADDR0, TX, 150_000, 100));
    at(3 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Confirming', seen_on_chain: 0 }); // REV-26: not yet proven at the required depth

    both((s) => (s.tip = 101));
    at(5 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Settled', additional_status: 'None', seen_on_chain: 1 });
    expect(events()).toEqual(['InvoiceReceivedPayment', 'InvoiceProcessing', 'InvoiceSettled']);
    expect(new Set(h.queue.map((j) => j.eventId)).size).toBe(3);
    expect(await gf()).toMatchObject({ status: 'Settled', derivationIndex: 0 });
  });
});

describe('CODE-07: only confirmed payments move the gap window', () => {
  it('CODE-07: a 0-conf payment that is then replaced never marks the index used', async () => {
    both((s) => s.pay(ADDR0, TX, 150_000));
    at(MIN);
    await h.alarm(id);
    expect((await allocator())!.state.lastUsedIndex).toBe(-1);
    both((s) => s.clear(ADDR0)); // RBF-replaced to another address
    both((s) => s.conflict(TX, TX2, 101)); // ...and the replacement confirmed (CHAIN-06)
    at(2 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'New', paid_sats: 0, seen_on_chain: 0 });
    expect((await allocator())!.state.lastUsedIndex).toBe(-1);
  });

  it('CODE-07, REV-26: an agreed payment marks the index used once it is verified at the required depth, not at one confirmation', async () => {
    both((s) => s.pay(ADDR0, TX, 150_000, 100)); // one confirmation of the two required
    at(MIN);
    await h.alarm(id);
    expect((await allocator())!.state.lastUsedIndex).toBe(-1);
    both((s) => (s.tip = 101));
    at(2 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Settled', seen_on_chain: 1 });
    expect((await allocator())!.state.lastUsedIndex).toBe(0);
  });

  it('REV-26: an agreed confirmation whose local proof fails does not move the bound', async () => {
    h.verifyResult = { ok: false, reason: 'merkle proof does not match' };
    both((s) => s.pay(ADDR0, TX, 150_000, 100));
    both((s) => (s.tip = 101)); // both sources agree on two confirmations
    at(MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Confirming', seen_on_chain: 0 });
    expect((await allocator())!.state.lastUsedIndex).toBe(-1);
    // Once the proof checks out it advances.
    h.verifyResult = { ok: true };
    at(2 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Settled', seen_on_chain: 1 });
    expect((await allocator())!.state.lastUsedIndex).toBe(0);
  });

  it('REV-26: a single-source claim of a confirmation never moves the bound (default policy)', async () => {
    h.mempool.pay(ADDR0, TX, 150_000, 100);
    h.mempool.tip = 105; // a lying source: deep confirmations, the other source has nothing
    at(MIN);
    await h.alarm(id);
    expect((await allocator())!.state.lastUsedIndex).toBe(-1);
    expect(d1()).toMatchObject({ seen_on_chain: 0 });
  });
});

describe('CODE-03: alarms always re-arm; outbox retries until delivered', () => {
  it('CODE-03: a failing D1 update keeps the transition in the outbox and re-arms with backoff', async () => {
    both((s) => s.pay(ADDR0, TX, 150_000));
    at(MIN);
    h.d1.failNext = /^\s*UPDATE invoices SET status/;
    await h.alarm(id);
    // The state advanced in the DO, D1 did not, nothing was lost:
    expect((await h.record(id))!.state.status).toBe('Seen');
    expect(d1()).toMatchObject({ status: 'New' });
    expect(events()).toEqual([]);
    const storage = h.invoices.storage(id);
    expect((await storage.get<unknown[]>('outbox'))!.length).toBeGreaterThan(0);
    expect(await storage.get('failures')).toBe(1);
    expect(storage.alarm).toBe(T0 + MIN + 10_000); // backoff 5 s * 2^1

    // Before the fix the retry saw before === after and skipped D1 and the webhook.
    at(2 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Seen', paid_sats: 150_000 });
    expect(events()).toEqual(['InvoiceReceivedPayment', 'InvoiceProcessing']);
    expect(await storage.get('outbox')).toEqual([]);
    expect(await storage.get('failures')).toBe(0);
  });

  it('CODE-03: a failing queue send is retried without duplicating the D1 write', async () => {
    both((s) => s.pay(ADDR0, TX, 150_000));
    const send = h.env.WEBHOOKS.send;
    let fail = true;
    (h.env.WEBHOOKS as { send: unknown }).send = async (job: unknown) => {
      if (fail) throw new Error('queue down');
      return send.call(h.env.WEBHOOKS, job as never);
    };
    at(MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Seen' });
    expect(events()).toEqual([]);
    fail = false;
    at(2 * MIN);
    await h.alarm(id);
    expect(events()).toEqual(['InvoiceReceivedPayment', 'InvoiceProcessing']);
  });

  it('CODE-03: an exception in the check itself still re-arms the alarm', async () => {
    const storage = h.invoices.storage(id);
    const rec = (await storage.get<Record<string, unknown>>('record'))!;
    await storage.put('record', { ...rec, requiredConfirmations: 0 }); // agree() throws
    at(MIN);
    await h.alarm(id);
    expect(await storage.get('failures')).toBe(1);
    expect(storage.alarm).not.toBeNull();
  });
});

describe('CODE-16: no stale record write-back', () => {
  it('CODE-16: a merchant decision made during the chain I/O is not overwritten', async () => {
    at(16 * MIN);
    await h.alarm(id); // Expired
    both((s) => s.pay(ADDR0, TX, 150_000)); // late payment
    at(17 * MIN);
    await h.alarm(id);
    expect(await gf()).toMatchObject({ status: 'Expired', additionalStatus: 'PaidLate' });

    // While the next alarm awaits the chain sources, the merchant marks it Invalid.
    const realFetch = globalThis.fetch;
    let marked = false;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!marked && String(input).includes('/address/')) {
        marked = true;
        await h.invoices.get(id).mark('Invalid');
      }
      return realFetch(input, init);
    }) as typeof fetch;
    both((s) => s.pay(ADDR0, TX2, 1_000));
    at(18 * MIN);
    await h.alarm(id);
    globalThis.fetch = realFetch;
    expect((await h.record(id))!.state).toMatchObject({ status: 'Invalid', manuallyMarked: true });
    expect(d1()).toMatchObject({ status: 'Invalid', additional_status: 'Marked' });
  });
});

describe('CODE-06: Seen deadline', () => {
  it('CODE-06: an unconfirmed payment expires 2 h after expiry, waits for review, and polling ends', async () => {
    both((s) => s.pay(ADDR0, TX, 150_000));
    at(MIN);
    await h.alarm(id);
    at(15 * MIN + 2 * 60 * MIN + 1);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Expired', additional_status: 'PaidLate', review_reason: 'unconfirmed-at-deadline' });
    expect(events()).toContain('InvoiceExpired');
    expect(await gf()).toMatchObject({ availableStatusesForManualMarking: ['Settled', 'Invalid'] });

    at(15 * MIN + 8 * DAY);
    await h.alarm(id);
    expect(h.invoices.storage(id).alarm).toBeNull();
    expect(d1()).toMatchObject({ watching: 0 });
  });
});

describe('CODE-11: reorg watch and late-payment review', () => {
  async function settle() {
    both((s) => {
      s.pay(ADDR0, TX, 150_000, 100);
      s.tip = 101;
    });
    at(MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Settled' });
  }

  it('CODE-11: a Settled invoice whose payment disappears on both sources becomes Invalid', async () => {
    await settle();
    expect(h.invoices.storage(id).alarm).not.toBeNull(); // still watched
    both((s) => s.clear(ADDR0));
    at(11 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Settled' }); // one strike
    at(21 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Invalid' });
    expect((await h.record(id))!.state.invalidReason).toBe('settlement-reversed');
    expect(events().at(-1)).toBe('InvoiceInvalid');
  });

  it('CODE-11: watching stops at finality depth', async () => {
    await settle();
    both((s) => (s.tip = 105));
    at(11 * MIN);
    await h.alarm(id);
    expect(h.invoices.storage(id).alarm).toBeNull();
    expect(d1()).toMatchObject({ status: 'Settled', watching: 0 });
  });

  it('CODE-11: a late payment is not auto-settled; the merchant marks it via the Greenfield status route', async () => {
    at(16 * MIN);
    await h.alarm(id);
    both((s) => {
      s.pay(ADDR0, TX, 150_000, 100);
      s.tip = 105;
    });
    at(20 * MIN);
    await h.alarm(id);
    expect(await gf()).toMatchObject({ status: 'Expired', additionalStatus: 'PaidLate' });
    expect(d1()).toMatchObject({ review_reason: 'paid-late' });

    const res = await h.api(`/api/v1/stores/${STORE}/invoices/${id}/status`, { method: 'POST', body: JSON.stringify({ status: 'Settled' }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'Settled', additionalStatus: 'Marked' });
    expect(h.queue.at(-1)).toMatchObject({ type: 'InvoiceSettled', data: { manuallyMarked: true } });
    expect(d1()).toMatchObject({ status: 'Settled', review_reason: null });
  });

  it('marking a non-expired invoice is refused', async () => {
    const res = await h.api(`/api/v1/stores/${STORE}/invoices/${id}/status`, { method: 'POST', body: JSON.stringify({ status: 'Settled' }) });
    expect(res.status).toBe(422);
  });
});

describe('CODE-12: settlement needs a verified proof', () => {
  it('CODE-12: agreed at depth but proof fails -> Confirming, not Settled', async () => {
    h.verifyResult = { ok: false, reason: 'merkle proof does not match header' };
    both((s) => {
      s.pay(ADDR0, TX, 150_000, 100);
      s.tip = 101;
    });
    at(MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Confirming' });
    expect((await h.record(id))!.verification).toMatchObject({ reason: 'merkle proof does not match header' });
    h.verifyResult = { ok: true };
    at(3 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Settled' });
  });
});

describe('CODE-04 end to end', () => {
  it('CODE-04: a source listing the payment twice does not settle a double amount', async () => {
    h.mempool.pay(ADDR0, TX, 75_000, 100);
    h.mempool.txs.set(ADDR0, [...h.mempool.txs.get(ADDR0)!, ...h.mempool.txs.get(ADDR0)!]);
    h.blockstream.pay(ADDR0, TX, 75_000, 100);
    h.blockstream.pay(ADDR0, TX2, 1_000, 100);
    both((s) => (s.tip = 101));
    at(MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'New', paid_sats: 0 });
    expect((await h.record(id))!.lastCheck?.status).toBe('disagree');
  });
});

describe('CHAIN-06: a payment is dropped only when a conflicting transaction confirms', () => {
  const ledgerStates = async () =>
    ((await h.invoices.storage(id).get<{ ledger: { state?: string }[] }>('record'))!.ledger).map((e) => e.state);

  beforeEach(async () => {
    both((s) => s.pay(ADDR0, TX, 150_000));
    at(MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Seen', paid_sats: 150_000 });
    both((s) => s.clear(ADDR0)); // gone from both mempools
  });

  it('absence from both sources alone holds the payment', async () => {
    at(2 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Seen', paid_sats: 150_000 });
  });

  it('a conflicting spend still in the mempool holds the payment', async () => {
    both((s) => s.conflict(TX, TX2));
    at(2 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Seen', paid_sats: 150_000 });
  });

  it('a confirmed conflict reported by one source only holds the payment', async () => {
    h.mempool.conflict(TX, TX2, 101);
    at(2 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Seen', paid_sats: 150_000 });
  });

  it('a confirmed conflict on both sources drops it and marks the ledger conflicted', async () => {
    both((s) => s.conflict(TX, TX2, 101));
    at(2 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'New', paid_sats: 0 });
    expect(await ledgerStates()).toEqual(['conflicted']);
  });

  it('a payment that never returns and never conflicts goes to review at the Seen deadline', async () => {
    at(3 * 60 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Expired', paid_sats: 150_000, review_reason: 'unconfirmed-at-deadline' });
  });
});

describe('a payment that confirmed once and then vanished', () => {
  const HOUR = 60 * MIN;
  const confirmOnceThenClear = async () => {
    both((s) => s.pay(ADDR0, TX, 150_000, 100)); // one of the two confirmations
    at(MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Confirming' });
    both((s) => s.clear(ADDR0)); // reorged out and in no mempool, with no confirmed conflict
  };

  it('goes to merchant review after the deadline, on two agreed checks, and can be marked', async () => {
    await confirmOnceThenClear();
    at(HOUR);
    await h.alarm(id);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Confirming' }); // it may still come back
    both((s) => s.pay(ADDR0, TX, 150_000, 100));
    await h.alarm(id); // seen again: the count starts over
    both((s) => s.clear(ADDR0));
    at(3 * HOUR);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Confirming' });
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Expired', additional_status: 'PaidLate', review_reason: 'unconfirmed-at-deadline' });
    expect(await gf()).toMatchObject({ availableStatusesForManualMarking: ['Settled', 'Invalid'] });
  });

  it('does not count a check that only one source answered', async () => {
    await confirmOnceThenClear();
    h.blockstream.down = true;
    at(3 * HOUR);
    for (let i = 0; i < 4; i++) await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Confirming' });
  });
});
