// Final audit M-03: money already confirmed at depth settles even when something else pays the address.
import { describe, expect, it } from 'vitest';
import { agree, type LedgerEntry, type SourceObservation } from '../src';

const paid: LedgerEntry = { txid: 'a'.repeat(64), vout: 0, value: 150_000, address: 'x', firstSeen: 1, state: 'confirmed', blockHash: 'b'.repeat(64), height: 100 };
const dust: LedgerEntry = { txid: 'd'.repeat(64), vout: 0, value: 330, address: 'x', firstSeen: 2, state: 'mempool' };
const confirmedDust: LedgerEntry = { ...dust, state: 'confirmed', blockHash: 'c'.repeat(64), height: 101 };
const src = (...entries: LedgerEntry[]): SourceObservation => ({ ok: true, tipHeight: 105, entries });
const opts = { requiredConfirmations: 2, settleAtSats: 150_000 };

describe('agree with settleAtSats', () => {
  it('unconfirmed dust seen by both, or by one source only, does not hold a confirmed payment', () => {
    for (const second of [src(paid, dust), src(paid)]) {
      const r = agree(src(paid, dust), second, opts);
      expect(r).toMatchObject({ status: 'final', totalSats: 150_000, confirmations: 6 });
      expect(r.entries).toEqual([paid]);
    }
  });
  it('without settleAtSats the whole set is judged, as before', () => {
    expect(agree(src(paid, dust), src(paid, dust), { requiredConfirmations: 2 }).status).toBe('seen');
    expect(agree(src(paid, dust), src(paid), { requiredConfirmations: 2 }).status).toBe('disagree');
  });
  it('a difference about anything confirmed still holds', () => {
    expect(agree(src(paid, confirmedDust), src(paid), opts).status).toBe('disagree');
    expect(agree(src(paid), src({ ...paid, value: 150_001 }), opts).status).toBe('disagree');
  });
  it('a payment that is not deep enough, or not enough, is not settled', () => {
    expect(agree(src(paid, dust), src(paid, dust), { ...opts, requiredConfirmations: 10 }).status).toBe('seen');
    expect(agree(src(paid, dust), src(paid, dust), { ...opts, settleAtSats: 150_001 }).status).toBe('seen');
  });
});
