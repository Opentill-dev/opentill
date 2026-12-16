// Shared verified header chain and reorg handling (REV-04, ADR 0010).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HeaderChain, parseHeader, type Checkpoint } from '@opentill/core';
import { HeaderChainObject, SYNC_STALE_AFTER_MS } from '../src/header-chain-object';
import type { Env } from '../src/env';
import {
  EASY_BITS,
  EASY_RULES,
  FakeHeaderSource,
  hashOf,
  mineHeader,
  mineRun,
  rawHeader,
  sourceFrom,
  steady,
  syntheticCheckpoint,
  T0 as CHAIN_T0,
} from '../../../packages/core/test/chain-fixtures';
import { ADDR0, createHarness, createInvoice, FakeStorage, HEALTH_TOKEN, revealAddress, STORE, type Harness } from './harness';
import { resetHealthCache } from '../src/health';

const cp = syntheticCheckpoint(EASY_BITS, 100); // height 10180
const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const TX = 'a'.repeat(64);

/** A header-chain DO on a synthetic anchor, fed by in-memory sources. */
class TestChainObject extends HeaderChainObject {
  static sources: FakeHeaderSource[] = [];
  static network: 'mainnet' | 'testnet' = 'mainnet';
  static checkpoint: Checkpoint = cp;
  protected override sources() {
    return TestChainObject.sources;
  }
  protected override anchor() {
    return TestChainObject.network === 'mainnet' ? { rules: EASY_RULES, checkpoint: TestChainObject.checkpoint } : undefined;
  }
}

function chainObject(storage = new FakeStorage(), extraEnv: Record<string, string> = {}) {
  const env = { NETWORK: TestChainObject.network, MEMPOOL_URL: 'm', BLOCKSTREAM_URL: 'b', ...extraEnv } as unknown as Env;
  return { storage, obj: new TestChainObject({ storage } as never, env) };
}

beforeEach(() => {
  TestChainObject.network = 'mainnet';
  TestChainObject.checkpoint = cp;
});

describe('HeaderChainObject (shared verified chain)', () => {
  it('advances over agreed blocks, persists them, and a restarted object re-validates and resumes', async () => {
    const run = mineRun(cp.headerHex, cp.height, 5, steady(1));
    TestChainObject.sources = [sourceFrom(cp, run), sourceFrom(cp, run)];
    const { storage, obj } = chainObject();
    expect(await obj.sync()).toMatchObject({ status: 'advanced', added: 5 });
    expect(await obj.lookup(10183)).toEqual({ tipHeight: 10185, header: { hash: hashOf(run[2]!), merkleRoot: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    expect((await obj.lookup(10186)).header).toBeUndefined();
    expect(storage.alarm).not.toBeNull(); // lookups keep the sync alarm armed

    const restarted = chainObject(storage).obj;
    expect((await restarted.lookup(10185)).tipHeight).toBe(10185);
  });

  it('disagreeing sources put the chain on hold; it recovers when they agree again', async () => {
    const run = mineRun(cp.headerHex, cp.height, 3, steady(1));
    const other = mineRun(cp.headerHex, cp.height, 3, steady(2));
    const a = sourceFrom(cp, run);
    const b = sourceFrom(cp, other);
    TestChainObject.sources = [a, b];
    const { obj } = chainObject();
    expect(await obj.sync()).toMatchObject({ status: 'disagree', height: 10181 });
    expect((await obj.lookup(10181)).holding).toMatch(/different blocks at 10181/);
    b.setBranch(10181, run);
    expect(await obj.sync()).toMatchObject({ status: 'advanced', added: 3 });
    expect((await obj.lookup(10181)).holding).toBeUndefined();
  });

  it('REV-17: a corrupted store is repaired (valid prefix kept, loud log), never a permanent failure', async () => {
    const run = mineRun(cp.headerHex, cp.height, 3, steady(1));
    const storage = new FakeStorage();
    await storage.put('chunk:0', [run[0], run[2], run[1]]);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { obj } = chainObject(storage);
    expect((await obj.lookup(10181)).tipHeight).toBe(10181);
    expect(err).toHaveBeenCalledWith('stored header chain was repaired', expect.objectContaining({ kind: 'truncated', kept: 1, discarded: 2 }));
    err.mockRestore();
    expect(storage.data.get('chunk:0')).toEqual([run[0]]); // rewritten
    expect((await obj.status()).lastLoad).toMatchObject({ kind: 'truncated', kept: 1 });
    // ...and it re-syncs the rest from the sources.
    TestChainObject.sources = [sourceFrom(cp, run), sourceFrom(cp, run)];
    expect(await obj.sync()).toMatchObject({ status: 'advanced', added: 2 });
  });

  it('REV-13: networks without a checkpoint have no chain and say so', async () => {
    TestChainObject.network = 'testnet';
    const { obj } = chainObject();
    expect(await obj.lookup(1)).toMatchObject({ tipHeight: 0, holding: expect.stringMatching(/no verified header chain/) });
    expect(await obj.sync()).toMatchObject({ status: 'unavailable' });
  });
});

describe('REV-17: a checkpoint refresh over a populated store', () => {
  const run = mineRun(cp.headerHex, cp.height, 60, steady(1));
  const refreshed = (n: number, from = run): Checkpoint => ({ ...cp, height: cp.height + n, headerHex: from[n - 1]! });

  async function populated() {
    TestChainObject.sources = [sourceFrom(cp, run), sourceFrom(cp, run)];
    const first = chainObject(new FakeStorage(), { HEADER_SYNC_BATCH: '100' });
    expect(await first.obj.sync()).toMatchObject({ status: 'advanced', added: 60 });
    return first.storage;
  }

  it('re-anchors on the stored chain: lookup and sync keep working, headers below the new checkpoint are dropped', async () => {
    const storage = await populated();
    TestChainObject.checkpoint = refreshed(25);
    const { obj } = chainObject(storage);
    // This used to throw "stored header chain is invalid" on every call, forever.
    expect(await obj.lookup(10240)).toMatchObject({ tipHeight: 10240, header: { hash: hashOf(run[59]!) } });
    expect(await obj.lookup(10204)).toMatchObject({ unverifiable: expect.stringMatching(/below the checkpoint/) }); // below the new checkpoint (REV-28 fetches such headers on demand)
    expect(storage.data.get('chunk:0')).toEqual(run.slice(25));
    expect((await obj.status()).lastLoad).toMatchObject({ kind: 'rebased', kept: 35, discarded: 25 });
    const more = mineRun(run[59]!, 10240, 2, steady(1));
    TestChainObject.sources = [sourceFrom(cp, run, more), sourceFrom(cp, run, more)];
    expect(await obj.sync()).toMatchObject({ status: 'advanced', added: 2, tipHeight: 10242 });
  });

  it('a checkpoint that is not on the stored chain resets it and re-syncs from the sources', async () => {
    const storage = await populated();
    const other = mineRun(cp.headerHex, cp.height, 60, steady(2));
    TestChainObject.checkpoint = refreshed(30, other);
    const { obj } = chainObject(storage, { HEADER_SYNC_BATCH: '100' });
    expect((await obj.lookup(10210)).tipHeight).toBe(10210);
    expect((await obj.status()).lastLoad).toMatchObject({ kind: 'reset', discarded: 60 });
    expect(storage.data.has('chunk:0')).toBe(false);
    const sources = [sourceFrom(cp, other), sourceFrom(cp, other)];
    TestChainObject.sources = sources;
    expect(await obj.sync()).toMatchObject({ status: 'advanced', added: 30, tipHeight: 10240 });
  });

  it('a stale hold does not survive a re-anchor', async () => {
    const storage = await populated();
    await storage.put('hold', { kind: 'disagree', reason: 'x', since: 1 });
    TestChainObject.checkpoint = refreshed(25);
    const { obj } = chainObject(storage);
    expect((await obj.lookup(10240)).holding).toBeUndefined();
  });
});

describe('REV-18: a long stored chain loads', () => {
  it('130,000 stored headers (the old load threw RangeError above ~125,000)', { timeout: 120_000 }, async () => {
    const N = 130_000;
    const hexes: string[] = [];
    let prev = cp.headerHex;
    let time = parseHeader(prev).time;
    for (let i = 1; i <= N; i++) {
      time += 1200; // slow enough that every retarget stays at the easy limit
      prev = mineHeader(parseHeader(prev).hash, EASY_BITS, time, i);
      hexes.push(prev);
    }
    const storage = new FakeStorage();
    for (let i = 0; i * 500 < N; i++) await storage.put(`chunk:${i}`, hexes.slice(i * 500, (i + 1) * 500));
    const { obj } = chainObject(storage);
    expect((await obj.lookup(cp.height + N)).tipHeight).toBe(cp.height + N);
    expect((await obj.status()).headerCount).toBe(N);
    expect(HeaderChain.restore(EASY_RULES, cp, hexes).report.kind).toBe('ok');
    // One new block rewrites only the last chunk (headers hash-link, so the last header identifies a chunk).
    const more = mineHeader(parseHeader(prev).hash, EASY_BITS, time + 1200, N + 1);
    const m = new Map<number, string>([[cp.height + N, prev], [cp.height + N + 1, more]]);
    TestChainObject.sources = [new FakeHeaderSource(new Map(m)), new FakeHeaderSource(new Map(m))];
    const before = new Map(storage.data);
    expect(await obj.sync()).toMatchObject({ status: 'advanced', added: 1 });
    const changed = [...storage.data].filter(([k, v]) => before.get(k) !== v && JSON.stringify(before.get(k)) !== JSON.stringify(v)).map(([k]) => k);
    expect(changed.filter((k) => k.startsWith('chunk:'))).toEqual([`chunk:${Math.floor(N / 500)}`]);
  });
});

describe('REV-19 / REV-21: stale sources, sticky holds, deep reorgs, recovery', () => {
  const run = mineRun(cp.headerHex, cp.height, 60, steady(1));

  it('sources that lag far behind do not put the shared chain on hold', async () => {
    TestChainObject.sources = [sourceFrom(cp, run), sourceFrom(cp, run)];
    const { obj } = chainObject(new FakeStorage(), { HEADER_SYNC_BATCH: '100' });
    await obj.sync();
    TestChainObject.sources = [sourceFrom(cp, run.slice(0, 20)), sourceFrom(cp, run.slice(0, 5))];
    expect(await obj.sync()).toMatchObject({ status: 'stale' });
    expect((await obj.lookup(10240)).holding).toBeUndefined();
    expect((await obj.status()).alert).toBe(false);
  });

  it('REV-21: a hold survives unavailable and stale runs and ends only when the sources agree with the chain at our tip', async () => {
    const a = sourceFrom(cp, run);
    const b = sourceFrom(cp, mineRun(cp.headerHex, cp.height, 60, steady(2)));
    TestChainObject.sources = [a, b];
    const { obj } = chainObject(new FakeStorage(), { HEADER_SYNC_BATCH: '100' });
    expect(await obj.sync()).toMatchObject({ status: 'disagree' });
    expect((await obj.lookup(10181)).holding).toBeDefined();
    b.down = true;
    expect(await obj.sync()).toMatchObject({ status: 'unavailable' });
    expect((await obj.lookup(10181)).holding).toBeDefined(); // used to be cleared here
    b.down = false;
    b.setBranch(10181, run.slice(0, 5)); // b is behind but on our chain
    expect(await obj.sync()).toMatchObject({ status: 'advanced', added: 5 });
    expect((await obj.lookup(10181)).holding).toBeUndefined();
  });

  it('REV-21: advancing over an agreed prefix while the sources still differ above it keeps the hold', async () => {
    const other = [...run.slice(0, 4), ...mineRun(run[3]!, 10184, 10, steady(7))];
    TestChainObject.sources = [sourceFrom(cp, run), sourceFrom(cp, other)];
    const { obj } = chainObject(new FakeStorage(), { HEADER_SYNC_BATCH: '100' });
    expect(await obj.sync()).toMatchObject({ status: 'advanced', added: 4, disagreedAt: 10185 });
    expect(await obj.sync()).toMatchObject({ status: 'disagree', height: 10185 });
    expect((await obj.lookup(10181)).holding).toMatch(/different blocks at 10185/);
  });

  describe('a reorg deeper than the fork cap', () => {
    const heavier = mineRun(cp.headerHex, cp.height, 70, steady(4));
    async function stuck() {
      TestChainObject.sources = [sourceFrom(cp, run), sourceFrom(cp, run)];
      const storage = new FakeStorage();
      const { obj } = chainObject(storage, { HEADER_SYNC_BATCH: '100' });
      await obj.sync();
      TestChainObject.sources = [sourceFrom(cp, heavier), sourceFrom(cp, heavier)];
      return { storage, obj };
    }

    it('is a hold with an alert and a status, repeated runs do not change the chain', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { obj } = await stuck();
      expect(await obj.sync()).toMatchObject({ status: 'deep-reorg' });
      expect(await obj.sync()).toMatchObject({ status: 'deep-reorg' });
      expect(err).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(err.mock.calls[0]![0]))).toMatchObject({ level: 'alert', event: 'header_chain.deep_reorg', message: expect.stringMatching(/^ALERT header chain: deep reorg/) });
      expect(err.mock.calls.filter((c) => /deep reorg/.test(String(c[0])))).toHaveLength(1); // once, not every minute
      err.mockRestore();
      warn.mockRestore();
      const st = await obj.status();
      expect(st).toMatchObject({ alert: true, tipHeight: 10240, hold: { kind: 'deep-reorg' } });
      expect((await obj.lookup(10240)).holding).toMatch(/forks more than 20 blocks/);
    });

    it('an unavailable source, a single source or a disagreement cannot reset it', async () => {
      const { obj } = await stuck();
      await obj.sync();
      const [good] = TestChainObject.sources;
      const b = sourceFrom(cp, run);
      b.down = true;
      TestChainObject.sources = [good!, b];
      expect((await obj.sync()).status).toBe('unavailable');
      TestChainObject.sources = [good!, sourceFrom(cp, mineRun(cp.headerHex, cp.height, 70, steady(5)))];
      expect((await obj.sync()).status).toBe('disagree');
      expect((await obj.status()).tipHeight).toBe(10240);
      expect((await obj.lookup(10240)).holding).toBeDefined();
    });

    it('recovery: the operator changes HEADER_CHAIN_RESET and deploys; the chain restarts at the checkpoint and follows the heavier chain', async () => {
      const { storage } = await stuck();
      const restarted = chainObject(storage, { HEADER_SYNC_BATCH: '100', HEADER_CHAIN_RESET: '2026-12-04' }).obj;
      expect((await restarted.lookup(10240)).holding).toBeUndefined();
      expect((await restarted.status()).lastLoad).toMatchObject({ kind: 'reset', reason: expect.stringMatching(/operator reset/) });
      expect(await restarted.sync()).toMatchObject({ status: 'advanced', added: 70, tipHeight: 10250 });
      expect((await restarted.lookup(10250)).header?.hash).toBe(hashOf(heavier[69]!));
      // The same value on the next restart does nothing more.
      const again = chainObject(storage, { HEADER_SYNC_BATCH: '100', HEADER_CHAIN_RESET: '2026-12-04' }).obj;
      expect((await again.lookup(10250)).tipHeight).toBe(10250);
    });
  });

  it('REV-27: the batch per run is configurable and clamped', async () => {
    TestChainObject.sources = [sourceFrom(cp, run), sourceFrom(cp, run)];
    expect(await chainObject(new FakeStorage()).obj.sync()).toMatchObject({ added: 20, behind: true }); // default
    expect(await chainObject(new FakeStorage(), { HEADER_SYNC_BATCH: '7' }).obj.sync()).toMatchObject({ added: 7 });
    expect(await chainObject(new FakeStorage(), { HEADER_SYNC_BATCH: '9999' }).obj.sync()).toMatchObject({ added: 60 });
    expect(await chainObject(new FakeStorage(), { HEADER_SYNC_BATCH: 'nope' }).obj.sync()).toMatchObject({ added: 20 });
  });
});

describe('REV-28: blocks below the checkpoint', () => {
  // 100 real-looking blocks before the checkpoint, so headers below it can be fetched by hash.
  const epoch = rawHeader('00'.repeat(32), EASY_BITS, CHAIN_T0 + 1, 1);
  const pre = mineRun(epoch, 10080, 100, steady(1)); // heights 10081..10180
  const cp2: Checkpoint = { network: 'mainnet', height: 10180, headerHex: pre[99]!, epochStartHeight: 10080, epochStartHeaderHex: epoch };
  const after = mineRun(pre[99]!, 10180, 3, steady(1));
  const sourceAll = () => new FakeHeaderSource(new Map<number, string>([[10080, epoch], ...pre.map((h, i) => [10081 + i, h] as [number, string]), ...after.map((h, i) => [10181 + i, h] as [number, string])]));

  async function chain() {
    TestChainObject.checkpoint = cp2;
    TestChainObject.sources = [sourceAll(), sourceAll()];
    const c = chainObject();
    await c.obj.sync();
    return c;
  }

  it('is fetched on demand by hash-linking back from the checkpoint, then verifies like any block', async () => {
    const { obj, storage } = await chain();
    const first = await obj.lookup(10175);
    expect(first.header).toBeUndefined();
    expect(first.unverifiable).toMatch(/below the checkpoint; its headers are being fetched/);
    await obj.alarm(); // sync is idle: the alarm runs a backfill step
    const second = await obj.lookup(10175);
    expect(second.header).toEqual({ hash: hashOf(pre[94]!), merkleRoot: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(storage.data.get('b:10175')).toBe(pre[94]);
    expect(storage.data.get('b:10181')).toBeUndefined();
    expect((await obj.lookup(10170)).header).toBeUndefined(); // not asked for yet
  });

  it('only accepts a header that hashes to the committed hash (a source cannot invent history)', async () => {
    const { obj, storage } = await chain();
    await obj.lookup(10178);
    const liar = sourceAll();
    liar.blockHeader = async () => mineHeader('11'.repeat(32), EASY_BITS, 5);
    TestChainObject.sources = [liar, liar];
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await obj.alarm();
    err.mockRestore();
    expect(storage.data.has('b:10179')).toBe(false);
    expect((await obj.lookup(10178)).header).toBeUndefined();
  });

  it('a block older than the limit says so (the invoice shows the reason; the merchant reviews)', async () => {
    const { obj } = await chain();
    const r = await obj.lookup(10180 - 1009);
    expect(r.header).toBeUndefined();
    expect(r.unverifiable).toMatch(/1009 blocks below the checkpoint \(limit 1008\).*merchant must review/);
  });

  it('a refreshed checkpoint drops the below-checkpoint cache of the old one', async () => {
    const { obj, storage } = await chain();
    await obj.lookup(10175);
    await obj.alarm();
    expect(storage.data.has('b:10175')).toBe(true);
    TestChainObject.checkpoint = { ...cp2, height: 10181, headerHex: after[0]! };
    const next = chainObject(storage).obj;
    await next.lookup(10181);
    expect(storage.data.has('b:10175')).toBe(false);
    expect(storage.data.has('backLow')).toBe(false);
  });
});

describe('a paid invoice whose block leaves the best chain goes to merchant review (REV-04)', () => {
  let h: Harness;
  let id: string;
  let chain: TestChainObject;
  let chainStorage: FakeStorage;
  let a: FakeHeaderSource;
  let b: FakeHeaderSource;
  let blockA: string[];
  const at = (ms: number) => vi.setSystemTime(T0 + ms);
  const d1 = () => h.db.prepare('SELECT status, additional_status, paid_sats, review_reason FROM invoices WHERE id = ?').get(id) as Record<string, unknown>;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at(0);
    h = await createHarness();
    blockA = mineRun(cp.headerHex, cp.height, 3, steady(1));
    a = sourceFrom(cp, blockA);
    b = sourceFrom(cp, blockA);
    TestChainObject.sources = [a, b];
    const made = chainObject();
    chain = made.obj;
    chainStorage = made.storage;
    h.env.HEADER_CHAIN = { idFromName: (n: string) => n, get: () => chain } as unknown as Env['HEADER_CHAIN'];
    await chain.sync();

    id = await createInvoice(h);
    expect((await revealAddress(h, id)).status).toBe(200);
    // Paid in block 10181 (the first block of chain A), 3 deep.
    for (const s of [h.mempool, h.blockstream]) {
      s.pay(ADDR0, TX, 150_000, 10181, hashOf(blockA[0]!));
      s.tip = 10183;
    }
    at(MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Settled' });
  });
  afterEach(() => vi.useRealTimers());

  it('stays Settled while its block is in the best chain', async () => {
    at(2 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Settled', review_reason: null });
  });

  it('a heavier branch without the block: the invoice goes to review, the merchant decides', async () => {
    const heavier = mineRun(cp.headerHex, cp.height, 4, steady(2));
    a.setBranch(10181, heavier);
    b.setBranch(10181, heavier);
    expect(await chain.sync()).toMatchObject({ status: 'reorg', added: 4 });
    // The payment is gone from both sources' address history too (not re-mined).
    for (const s of [h.mempool, h.blockstream]) {
      s.clear(ADDR0);
      s.tip = 10184;
    }
    at(2 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Expired', paid_sats: 150_000, review_reason: 'block-reorged' });
    expect((await h.record(id))!.state).toMatchObject({ status: 'Expired', reviewReason: 'block-reorged' });
    // REV-22: never "Settled, then Expired": a distinct event, and the REST status says why.
    expect(h.queue.map((j) => j.type)).toEqual(['InvoiceReceivedPayment', 'InvoiceSettled', 'InvoicePaymentReorged']);
    expect(h.queue.at(-1)).toMatchObject({ data: { reviewRequired: true } });
    expect(d1()).toMatchObject({ additional_status: 'PaymentReorged' });

    // Later checks do not fire again or clear the review.
    at(3 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Expired', review_reason: 'block-reorged' });

    const res = await h.api(`/api/v1/stores/${STORE}/invoices/${id}/status`, { method: 'POST', body: JSON.stringify({ status: 'Invalid' }) });
    expect(res.status).toBe(200);
    expect(d1()).toMatchObject({ status: 'Invalid', review_reason: null });
  });

  it('review even if the same payment was re-mined in the new chain (the merchant sees it happened)', async () => {
    const heavier = mineRun(cp.headerHex, cp.height, 4, steady(2));
    a.setBranch(10181, heavier);
    b.setBranch(10181, heavier);
    await chain.sync();
    for (const s of [h.mempool, h.blockstream]) {
      s.pay(ADDR0, TX, 150_000, 10182, hashOf(heavier[1]!));
      s.tip = 10184;
    }
    at(2 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ review_reason: 'block-reorged', paid_sats: 150_000 });
  });

  it('a branch with less work is not adopted: the invoice stays Settled, no hold (the sources are behind us)', async () => {
    const lighter = mineRun(cp.headerHex, cp.height, 2, steady(3));
    a.setBranch(10181, lighter);
    b.setBranch(10181, lighter);
    expect(await chain.sync()).toMatchObject({ status: 'stale' });
    expect((await chain.lookup(10181)).holding).toBeUndefined();
    at(2 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Settled', review_reason: null });
  });

  it('a chain that has not reached the payment height gives no evidence (no review), and the watch stays open (REV-21)', async () => {
    h.env.HEADER_CHAIN = { idFromName: (n: string) => n, get: () => chainObject().obj } as unknown as Env['HEADER_CHAIN'];
    for (const s of [h.mempool, h.blockstream]) s.tip = 10190; // far past finality depth
    at(2 * MIN);
    await h.alarm(id);
    expect(d1()).toMatchObject({ status: 'Settled', review_reason: null });
    expect((await h.record(id))!.watching).not.toBe(false);
    const rec = (await h.record(id))!;
    expect(rec.reorgWatch).toMatchObject({ reason: expect.stringMatching(/not in the verified header chain yet/) });
    expect(rec.finalized).not.toBe(true);
  });

  describe('REV-20: reorg detection does not depend on who sees it first', () => {
    const flipSources = (heavier: string[], reMined: boolean) => {
      for (const s of [h.mempool, h.blockstream]) {
        s.tip = 10184;
        if (reMined) s.pay(ADDR0, TX, 150_000, 10182, hashOf(heavier[1]!));
        else s.pay(ADDR0, TX, 150_000); // back in the mempool, unconfirmed
      }
    };

    it('the sources flip first: the invoice goes to review at once, not Settled with an unconfirmed payment', async () => {
      flipSources(mineRun(cp.headerHex, cp.height, 4, steady(2)), false);
      at(2 * MIN);
      await h.alarm(id); // the shared chain has NOT adopted the heavier branch yet
      expect(d1()).toMatchObject({ status: 'Expired', paid_sats: 150_000, review_reason: 'block-reorged' });
    });

    it('the sources flip first and the payment is re-mined elsewhere: review as well (a reorg the merchant should see)', async () => {
      flipSources(mineRun(cp.headerHex, cp.height, 4, steady(2)), true);
      at(2 * MIN);
      await h.alarm(id);
      expect(d1()).toMatchObject({ status: 'Expired', review_reason: 'block-reorged' });
    });

    it('the chain adopts after the sources flipped: the review stays, nothing fires twice', async () => {
      const heavier = mineRun(cp.headerHex, cp.height, 4, steady(2));
      flipSources(heavier, false);
      at(2 * MIN);
      await h.alarm(id);
      const events = h.queue.length;
      a.setBranch(10181, heavier);
      b.setBranch(10181, heavier);
      await chain.sync();
      at(3 * MIN);
      await h.alarm(id);
      expect(d1()).toMatchObject({ status: 'Expired', review_reason: 'block-reorged' });
      expect(h.queue).toHaveLength(events);
    });

    it('the ledger being overwritten by the sources\' latest view cannot hide a reorg the chain adopts later', async () => {
      // The rolling ledger no longer names the settled block (as after a check between the flips)...
      const storage = h.invoices.storage(id);
      const rec = (await storage.get<{ ledger: Array<Record<string, unknown>> }>('record'))!;
      rec.ledger = rec.ledger.map(({ blockHash: _b, height: _h, ...e }) => ({ ...e, state: 'mempool' }));
      await storage.put('record', rec);
      // ...and the chain adopts the heavier branch while the sources still show the old one.
      const heavier = mineRun(cp.headerHex, cp.height, 4, steady(2));
      a.setBranch(10181, heavier);
      b.setBranch(10181, heavier);
      await chain.sync();
      at(2 * MIN);
      await h.alarm(id);
      expect(d1()).toMatchObject({ status: 'Expired', review_reason: 'block-reorged' });
    });

    it('settlement records the verified blocks, and the rolling ledger does not replace them', async () => {
      const rec = (await h.record(id))!;
      expect(rec.settledBlocks).toEqual({ [`${TX}:0`]: { hash: hashOf(blockA[0]!), height: 10181 } });
    });
  });

  describe('REV-17 / REV-21: the reorg watch with an unreadable or held chain', () => {
    it('a failing chain read never freezes the invoice check (lastCheck advances, the unknown is recorded)', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      h.env.HEADER_CHAIN = { idFromName: (n: string) => n, get: () => ({ lookup: async () => { throw new Error('stored header chain is invalid'); } }) } as unknown as Env['HEADER_CHAIN'];
      at(2 * MIN);
      await h.alarm(id);
      err.mockRestore();
      const rec = (await h.record(id))!;
      expect(rec.lastCheck?.at).toBe(T0 + 2 * MIN);
      expect(rec.reorgWatch).toMatchObject({ reason: expect.stringMatching(/unreadable.*stored header chain is invalid/) });
      expect(d1()).toMatchObject({ status: 'Settled' });
      expect(((await h.invoices.storage(id).get('failures')) as number) ?? 0).toBe(0); // the alarm did not fail
    });

    it('while the chain is on hold a matching header proves nothing: still Settled, but not finalized and marked unknown', async () => {
      a.setBranch(10181, mineRun(cp.headerHex, cp.height, 3, steady(8))); // sources disagree: hold
      expect(await chain.sync()).toMatchObject({ status: 'disagree' });
      for (const s of [h.mempool, h.blockstream]) s.tip = 10190; // past finality depth
      at(2 * MIN);
      await h.alarm(id);
      expect(d1()).toMatchObject({ status: 'Settled' });
      expect((await h.record(id))!.watching).not.toBe(false);
      const rec = (await h.record(id))!;
      expect(rec.reorgWatch).toMatchObject({ reason: expect.stringMatching(/header chain on hold/) });
      expect(rec.finalized).not.toBe(true);
      // When the sources agree again the watch decides and the invoice finalizes.
      a.setBranch(10181, blockA);
      await chain.sync();
      at(3 * MIN);
      await h.alarm(id);
      const done = (await h.record(id))!;
      expect(done.reorgWatch).toBeUndefined();
      expect(done.finalized).toBe(true);
    });

    it('evidence of a reorg counts even during a hold: a different block at the height is a reorg', async () => {
      const heavier = mineRun(cp.headerHex, cp.height, 4, steady(2));
      a.setBranch(10181, heavier);
      b.setBranch(10181, heavier);
      await chain.sync(); // adopted
      await chainStorage.put('hold', { kind: 'disagree', reason: 'sources report different blocks at 10190', since: 1 });
      at(2 * MIN);
      await h.alarm(id);
      expect(d1()).toMatchObject({ status: 'Expired', review_reason: 'block-reorged' });
    });
  });
});

describe('REV-19: /health/chain surfaces the hold for monitoring', () => {
  it('200 with the chain state; 503 once an alert is open (a deep reorg, or a hold older than 15 minutes)', async () => {
    const h = await createHarness();
    // The detail needs the operator token (REV-42); the answer is cached, so forget it between reads.
    const detail = async () => {
      resetHealthCache();
      return h.request('/health/chain', { headers: { authorization: `Bearer ${HEALTH_TOKEN}` } });
    };
    const ok = await detail();
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, anchored: true, checkpointHeight: 978400, tipHeight: 978400, alert: false });

    const ns = h.env.HEADER_CHAIN as unknown as { storage(id: string): FakeStorage };
    await ns.storage('mainnet').put('hold', { kind: 'disagree', reason: 'sources report different blocks at 978401', since: Date.now() - 5 * MIN });
    const held = await detail();
    expect(held.status).toBe(200); // a short hold is normal (a source hiccup)
    expect(await held.json()).toMatchObject({ ok: true, alert: false, hold: { kind: 'disagree' } });

    await ns.storage('mainnet').put('hold', { kind: 'disagree', reason: 'x', since: Date.now() - 20 * MIN });
    const long = await detail();
    expect(long.status).toBe(503);
    expect(await long.json()).toMatchObject({ ok: false, alert: true });

    await ns.storage('mainnet').put('hold', { kind: 'deep-reorg', reason: 'forks deeper than we follow', since: Date.now() });
    expect((await detail()).status).toBe(503);
  });
});

describe('O-06: no agreed sync for a long time is an alert', () => {
  const run = mineRun(cp.headerHex, cp.height, 3, steady(1));
  let alerts: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    alerts = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const at = (ms: number) => vi.setSystemTime(T0 + ms);
  const staleLines = () => alerts.mock.calls.filter((c) => String(c[0]).includes('header_chain.sync_stale'));

  for (const network of ['mainnet', 'testnet'] as const) {
    describe(network, () => {
      let a: FakeHeaderSource;
      let b: FakeHeaderSource;
      beforeEach(() => {
        TestChainObject.network = network;
        a = sourceFrom(cp, run);
        b = sourceFrom(cp, run);
        TestChainObject.sources = [a, b];
      });
      const down = (isDown: boolean) => {
        for (const s of [a, b]) {
          if (isDown) vi.spyOn(s, 'tipHeight').mockRejectedValue(new Error('down'));
          else vi.mocked(s.tipHeight).mockRestore();
        }
      };

      it('a new deployment has the whole window to sync, then alerts if it never did', async () => {
        down(true);
        const { obj } = chainObject();
        expect((await obj.status()).alert).toBe(false);
        at(SYNC_STALE_AFTER_MS - 1);
        await obj.alarm();
        expect((await obj.status()).alert).toBe(false);
        expect(staleLines()).toHaveLength(0);
        at(SYNC_STALE_AFTER_MS);
        await obj.alarm();
        expect((await obj.status()).alert).toBe(true);
        expect(JSON.parse(String(staleLines()[0]![0]))).toMatchObject({ level: 'alert', event: 'header_chain.sync_stale', network, minutes: 30 });
      });

      it('alerts after both sources are down that long, repeats every 10 minutes, and clears on the next agreement', async () => {
        const { obj } = chainObject();
        await obj.alarm();
        down(true);
        at(29 * MIN);
        await obj.alarm();
        expect((await obj.status()).alert).toBe(false);
        for (const m of [30, 31, 39, 40]) {
          at(m * MIN);
          await obj.alarm();
        }
        expect(await obj.status()).toMatchObject({ alert: true, lastAgreedAt: T0 });
        expect(staleLines()).toHaveLength(2);
        down(false);
        at(41 * MIN);
        await obj.alarm();
        expect((await obj.status()).alert).toBe(false);
      });

      it('no new block is not an alert: the sources still agree', async () => {
        const { obj } = chainObject();
        for (let m = 0; m <= 180; m += 10) {
          at(m * MIN);
          await obj.alarm();
        }
        expect(await obj.status()).toMatchObject({ alert: false, lastAgreedAt: T0 + 180 * MIN, lastSync: { status: 'unchanged' } });
      });

      it('a dead alarm (no runs at all) alerts too', async () => {
        const { obj } = chainObject();
        await obj.alarm();
        at(SYNC_STALE_AFTER_MS);
        expect((await obj.status()).alert).toBe(true);
      });
    });
  }

  it('the public answer keeps its shape on both networks', async () => {
    for (const network of ['mainnet', 'testnet'] as const) {
      at(0);
      const h = await createHarness();
      h.env.NETWORK = network;
      const read = async () => {
        resetHealthCache();
        const res = await h.request('/health/chain');
        return [res.status, await res.json()];
      };
      expect(await read()).toEqual([200, { ok: true, alert: false }]);
      at(SYNC_STALE_AFTER_MS);
      expect(await read()).toEqual([503, { ok: false, alert: true }]);
    }
  });
});
