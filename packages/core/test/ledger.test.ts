import { describe, expect, it } from 'vitest';
import type { EsploraTx } from '../src/chain/esplora';
import { ledgerFromEsplora, minConfirmations, sumForInvoice, type LedgerEntry } from '../src/chain/ledger';

const ADDR = 'bc1qinvoice';
const tx = (txid: string, outs: Array<[string, number]>, height?: number): EsploraTx => ({
  txid,
  status: height === undefined
    ? { confirmed: false }
    : { confirmed: true, block_height: height, block_hash: `hash${height}` },
  vout: outs.map(([scriptpubkey_address, value]) => ({ scriptpubkey_address, value })),
});

describe('ledger', () => {
  it('creates one entry per output to the address, keyed by (txid, vout)', () => {
    const entries = ledgerFromEsplora(ADDR, [tx('t1', [['other', 9], [ADDR, 600], [ADDR, 400]], 100)], 1000);
    expect(entries.map((e) => [e.txid, e.vout, e.value])).toEqual([['t1', 1, 600], ['t1', 2, 400]]);
    expect(entries[0]).toMatchObject({ address: ADDR, firstSeen: 1000, blockHash: 'hash100', height: 100, state: 'confirmed' });
  });

  it('sums a split payment across several transactions', () => {
    const entries = ledgerFromEsplora(ADDR, [tx('t1', [[ADDR, 60_000]], 100), tx('t2', [[ADDR, 40_000]])], 1);
    expect(sumForInvoice(entries, ADDR)).toBe(100_000);
    expect(minConfirmations(entries, 105)).toBe(0); // t2 unconfirmed
  });

  it('keeps firstSeen for known outpoints', () => {
    const first = ledgerFromEsplora(ADDR, [tx('t1', [[ADDR, 5]])], 1000);
    const later = ledgerFromEsplora(ADDR, [tx('t1', [[ADDR, 5]], 200)], 9000, first);
    expect(later[0]!.firstSeen).toBe(1000);
  });

  it('excludes conflicted and replaced entries from the sum', () => {
    const e = (value: number, state: LedgerEntry['state']): LedgerEntry =>
      ({ txid: 'x', vout: value, value, address: ADDR, firstSeen: 0, state });
    expect(sumForInvoice([e(1, 'confirmed'), e(2, 'conflicted'), e(4, 'replaced'), e(8, 'mempool')], ADDR)).toBe(9);
  });

  it('min depth across entries', () => {
    const entries = ledgerFromEsplora(ADDR, [tx('t1', [[ADDR, 1]], 100), tx('t2', [[ADDR, 1]], 103)], 0);
    expect(minConfirmations(entries, 105)).toBe(3);
  });
});
