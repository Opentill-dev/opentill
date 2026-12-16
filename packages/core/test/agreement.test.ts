import { describe, expect, it } from 'vitest';
import { agree, observeAddress, type SourceObservation } from '../src/chain/agreement';
import { EsploraClient, type FetchLike } from '../src/chain/esplora';
import type { LedgerEntry } from '../src/chain/ledger';

const TX = 'a'.repeat(64);
const TX2 = 'b'.repeat(64);
const HASH_A = '0'.repeat(63) + '1';
const HASH_B = '0'.repeat(63) + '2';
const ADDR = 'bc1qinvoice';

const entry = (o: { txid?: string; vout?: number; value?: number; height?: number; hash?: string }): LedgerEntry => {
  const e: LedgerEntry = { txid: o.txid ?? TX, vout: o.vout ?? 0, value: o.value ?? 1000, address: ADDR, firstSeen: 0 };
  if (o.height !== undefined) {
    e.height = o.height;
    e.blockHash = o.hash ?? HASH_A;
    e.state = 'confirmed';
  } else e.state = 'mempool';
  return e;
};
const src = (tipHeight: number, ...entries: LedgerEntry[]): SourceObservation => ({ ok: true, tipHeight, entries });
const down: SourceObservation = { ok: false, error: 'timeout' };

describe('agree (per ledger entry)', () => {
  it('final only when both agree on block hash at required depth', () => {
    expect(agree(src(101, entry({ height: 100 })), src(101, entry({ height: 100 })), { requiredConfirmations: 2 })).toMatchObject({
      status: 'final', confirmations: 2, totalSats: 1000, degraded: false,
    });
    expect(agree(src(100, entry({ height: 100 })), src(101, entry({ height: 100 })), { requiredConfirmations: 2 }).status).toBe('confirming');
  });

  it('uses the lower tip of the two', () => {
    expect(agree(src(105, entry({ height: 100 })), src(101, entry({ height: 100 })), { requiredConfirmations: 6 }).confirmations).toBe(2);
  });

  it('sums split payments; depth is the minimum across entries', () => {
    const a = [entry({ value: 600, height: 100 }), entry({ txid: TX2, value: 400, height: 103 })];
    const r = agree(src(105, ...a), src(105, ...a), { requiredConfirmations: 2 });
    expect(r).toMatchObject({ status: 'final', totalSats: 1000, confirmations: 3 });
    expect(r.entries).toHaveLength(2);
  });

  it('different block hash -> disagree (hold)', () => {
    expect(agree(src(110, entry({ height: 100, hash: HASH_A })), src(110, entry({ height: 100, hash: HASH_B })), { requiredConfirmations: 2 }).status)
      .toBe('disagree');
  });

  it('one confirmed, the other not -> disagree', () => {
    expect(agree(src(110, entry({ height: 100 })), src(110, entry({})), { requiredConfirmations: 2 }).status).toBe('disagree');
  });

  it('one source missing an outpoint -> disagree', () => {
    expect(agree(src(110, entry({})), src(110), { requiredConfirmations: 2 }).status).toBe('disagree');
    expect(agree(src(110, entry({ vout: 0 })), src(110, entry({ vout: 1 })), { requiredConfirmations: 2 }).status).toBe('disagree');
  });

  it('value mismatch -> disagree', () => {
    expect(agree(src(110, entry({ value: 1000 })), src(110, entry({ value: 999 })), { requiredConfirmations: 2 }).status).toBe('disagree');
  });

  it('both unconfirmed -> seen; both empty -> unseen', () => {
    expect(agree(src(110, entry({})), src(110, entry({})), { requiredConfirmations: 2 }).status).toBe('seen');
    expect(agree(src(100), src(100), { requiredConfirmations: 2 }).status).toBe('unseen');
  });

  it('both down -> unavailable (either policy)', () => {
    expect(agree(down, down, { requiredConfirmations: 2 })).toMatchObject({ status: 'unavailable', entries: [] });
    expect(agree(down, down, { requiredConfirmations: 2, singleSource: 'allow' }).status).toBe('unavailable');
  });

  it('rejects invalid options', () => {
    expect(() => agree(down, down, { requiredConfirmations: 0 })).toThrow();
    expect(() => agree(down, down, { requiredConfirmations: 2, singleSource: 'yes' as never })).toThrow();
  });
});

describe('single-source policy (CHAIN-01)', () => {
  const deep = src(1_000_000, entry({ height: 100 }));

  it("defaults to 'deny'", () => {
    expect(agree(down, deep, { requiredConfirmations: 2 }).status).toBe('degraded-hold');
  });

  it('deny + one source up never finalizes, even with huge confirmations', () => {
    for (const [a, b] of [[down, deep], [deep, down]] as const) {
      const r = agree(a, b, { requiredConfirmations: 1, singleSource: 'deny' });
      expect(r).toMatchObject({ status: 'degraded-hold', degraded: true, entries: [] });
      // Informational only: what the one source claimed.
      expect(r.totalSats).toBe(1000);
      expect(r.confirmations).toBe(999_901);
    }
  });

  it('deny + one source up: mempool payment is not surfaced as seen', () => {
    expect(agree(src(110, entry({})), down, { requiredConfirmations: 2, singleSource: 'deny' }).status).toBe('degraded-hold');
    expect(agree(down, src(110), { requiredConfirmations: 2, singleSource: 'deny' }).status).toBe('degraded-hold');
  });

  it('deny + both up: unchanged behaviour', () => {
    const opts = { requiredConfirmations: 2, singleSource: 'deny' } as const;
    expect(agree(src(101, entry({ height: 100 })), src(101, entry({ height: 100 })), opts)).toMatchObject({
      status: 'final', confirmations: 2, degraded: false,
    });
    expect(agree(src(100, entry({ height: 100 })), src(101, entry({ height: 100 })), opts).status).toBe('confirming');
    expect(agree(src(110, entry({})), src(110, entry({})), opts).status).toBe('seen');
    expect(agree(src(100), src(100), opts).status).toBe('unseen');
  });

  it('allow + one source up: degraded and one extra confirmation required', () => {
    const opts = { requiredConfirmations: 2, singleSource: 'allow' } as const;
    expect(agree(down, src(101, entry({ height: 100 })), opts)).toMatchObject({ status: 'confirming', confirmations: 2, degraded: true });
    const r = agree(src(102, entry({ height: 100 })), down, opts);
    expect(r).toMatchObject({ status: 'final', confirmations: 3, degraded: true });
    expect(r.entries).toHaveLength(1);
    expect(agree(src(110, entry({})), down, opts).status).toBe('seen');
  });

  it('disagreement still holds under either policy', () => {
    for (const singleSource of ['deny', 'allow'] as const) {
      const r = agree(src(110, entry({ height: 100, hash: HASH_A })), src(110, entry({ height: 100, hash: HASH_B })), {
        requiredConfirmations: 2,
        singleSource,
      });
      expect(r).toMatchObject({ status: 'disagree', degraded: false });
    }
  });
});

describe('observeAddress with injected fetch', () => {
  const A = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';
  const fetchStub: FetchLike = async (url) => {
    if (url === 'https://example.test/api/blocks/tip/height') return new Response('101');
    if (url === `https://example.test/api/address/${A}/txs`) {
      return Response.json([
        {
          txid: TX,
          status: { confirmed: true, block_height: 100, block_hash: HASH_A },
          vout: [
            { scriptpubkey_address: A, value: 600 },
            { scriptpubkey_address: 'bc1qother', value: 5000 },
            { scriptpubkey_address: A, value: 400 },
          ],
        },
      ]);
    }
    return new Response('not found', { status: 404 });
  };

  it('returns one ledger entry per output to the address', async () => {
    const client = new EsploraClient({ baseUrl: 'https://example.test/', fetch: fetchStub });
    const o = await observeAddress(client, A, 42);
    expect(o).toEqual({
      ok: true,
      tipHeight: 101,
      entries: [
        { txid: TX, vout: 0, value: 600, address: A, firstSeen: 42, blockHash: HASH_A, height: 100, state: 'confirmed' },
        { txid: TX, vout: 2, value: 400, address: A, firstSeen: 42, blockHash: HASH_A, height: 100, state: 'confirmed' },
      ],
    });
  });

  it('turns HTTP errors into ok:false', async () => {
    const client = new EsploraClient({ baseUrl: 'https://example.test', fetch: fetchStub });
    expect((await observeAddress(client, 'bc1qunknown')).ok).toBe(false);
  });
});

describe('outpoint set equality (CODE-04)', () => {
  const X = entry({ txid: TX, value: 150_000, height: 100 });
  const Y = entry({ txid: TX2, value: 1_000, height: 100 });
  const opts = { requiredConfirmations: 2 };

  it('CODE-04: duplicate outpoint from one source is a disagreement (audit reproduction)', () => {
    // Before the fix: { status: 'final', totalSats: 300000 } (honest total 151,000).
    const r = agree(src(110, X, X), src(110, X, Y), opts);
    expect(r).toMatchObject({ status: 'disagree', totalSats: 0, entries: [] });
  });

  it('CODE-04: duplicate on the secondary side is also a disagreement', () => {
    expect(agree(src(110, X, Y), src(110, X, X), opts).status).toBe('disagree');
    expect(agree(src(110, X, X), src(110, X, X), opts).status).toBe('disagree');
  });

  it('CODE-04: a duplicate from the only source is a disagreement even with single-source allowed', () => {
    expect(agree(src(110, X, X), down, { ...opts, singleSource: 'allow' })).toMatchObject({ status: 'disagree', degraded: true });
  });

  it('CODE-04: the secondary must not report extra outpoints', () => {
    expect(agree(src(110, X), src(110, X, Y), opts).status).toBe('disagree');
  });

  it('CODE-04: same block hash but different height is a disagreement', () => {
    expect(agree(src(110, entry({ height: 100 })), src(110, entry({ height: 101 })), opts).status).toBe('disagree');
  });

  it('CODE-04: identical sets in a different order agree', () => {
    expect(agree(src(110, X, Y), src(110, Y, X), opts)).toMatchObject({ status: 'final', totalSats: 151_000 });
  });
});
