import { describe, expect, it } from 'vitest';
import { DEFAULT_HEADERS_PER_SYNC, HeaderChain, isHold, MAINNET_CHECKPOINT, MAINNET_RULES, parseHeader, resumesAgreement, syncHeaderChain, MAX_REORG_DEPTH, type HeaderSource } from '../src';
import { EASY_BITS, EASY_RULES, FakeHeaderSource, hashOf, mineHeader, mineRun, rawHeader, sourceFrom, steady, syntheticCheckpoint } from './chain-fixtures';

const cp = syntheticCheckpoint(EASY_BITS, 100); // 10180, no retarget nearby
const fresh = () => new HeaderChain(EASY_RULES, cp);
const main = (n: number, salt = 1) => mineRun(cp.headerHex, cp.height, n, steady(salt));

describe('syncHeaderChain: both sources must agree (REV-04)', () => {
  it('advances over blocks both sources have, then reports unchanged', async () => {
    const chain = fresh();
    const run = main(5);
    const a = sourceFrom(cp, run);
    const b = sourceFrom(cp, run);
    expect(await syncHeaderChain(chain, a, b)).toEqual({ status: 'advanced', added: 5, tipHeight: 10185, behind: false });
    expect(chain.tip.hash).toBe(hashOf(run[4]!));
    expect(await syncHeaderChain(chain, a, b)).toEqual({ status: 'unchanged', tipHeight: 10185 });
  });

  it('only follows the shorter source (the lagging one limits what is agreed)', async () => {
    const chain = fresh();
    const run = main(5);
    const a = sourceFrom(cp, run);
    const b = sourceFrom(cp, run.slice(0, 2));
    expect(await syncHeaderChain(chain, a, b)).toMatchObject({ status: 'advanced', added: 2, tipHeight: 10182 });
  });

  it('source disagreement on a block: the agreed prefix is kept, then the chain holds', async () => {
    const chain = fresh();
    const run = main(5);
    const other = [...run.slice(0, 2), ...mineRun(run[1]!, 10182, 3, steady(77))];
    const a = sourceFrom(cp, run);
    const b = sourceFrom(cp, other);
    // The clean prefix is followed, but the run is not a clean one (it cannot end a hold).
    const first = await syncHeaderChain(chain, a, b);
    expect(first).toMatchObject({ status: 'advanced', added: 2, tipHeight: 10182, disagreedAt: 10183 });
    expect(resumesAgreement(first)).toBe(false);
    expect(await syncHeaderChain(chain, a, b)).toEqual({ status: 'disagree', height: 10183, reason: 'sources report different blocks at 10183' });
    expect(chain.tipHeight).toBe(10182);
  });

  it('sources that disagree about our own tip hold, even if both chains are valid', async () => {
    const chain = fresh();
    const run = main(3);
    chain.extend(run);
    const a = sourceFrom(cp, run);
    const b = sourceFrom(cp, main(3, 99));
    expect(await syncHeaderChain(chain, a, b)).toMatchObject({ status: 'disagree', height: 10181 });
    expect(chain.tip.hash).toBe(hashOf(run[2]!));
  });

  it('a source that is down or answers nonsense holds: nothing moves on one source alone', async () => {
    const chain = fresh();
    const run = main(3);
    const a = sourceFrom(cp, run);
    const b = sourceFrom(cp, run);
    b.down = true;
    expect(await syncHeaderChain(chain, a, b)).toMatchObject({ status: 'unavailable' });
    expect(chain.tipHeight).toBe(cp.height);
    b.down = false;
    b.blockHeader = async () => 'zz';
    a.blockHeader = async () => 'zz';
    expect(await syncHeaderChain(chain, a, b)).toMatchObject({ status: 'unavailable' });
    expect(chain.tipHeight).toBe(cp.height);
  });

  it('a header that does not hash to the agreed block hash is rejected', async () => {
    const chain = fresh();
    const run = main(2);
    const a = sourceFrom(cp, run);
    const b = sourceFrom(cp, run);
    const wrong = mineHeader(cp.headerHex.slice(0, 64), EASY_BITS, 5);
    a.blockHeader = async () => wrong;
    b.blockHeader = async () => wrong;
    expect(await syncHeaderChain(chain, a, b)).toMatchObject({ status: 'rejected', reason: expect.stringMatching(/does not hash to the agreed block hash/) });
  });

  it('REV-04: two lying sources agreeing on a forged low-difficulty chain cannot move the real-checkpoint chain', async () => {
    const chain = new HeaderChain(MAINNET_RULES, MAINNET_CHECKPOINT);
    const forged = mineRun(MAINNET_CHECKPOINT.headerHex, MAINNET_CHECKPOINT.height, 4, steady(5));
    const mk = () => new FakeHeaderSource(new Map([[978400, MAINNET_CHECKPOINT.headerHex], ...forged.map((h, i) => [978401 + i, h] as [number, string])]));
    const r = await syncHeaderChain(chain, mk(), mk());
    expect(r).toMatchObject({ status: 'rejected', reason: expect.stringMatching(/difficulty rules require 1701f0a3/) });
    expect(chain.tipHeight).toBe(978400);
  });

  it('syncs in bounded steps and says when it is behind', async () => {
    const chain = fresh();
    const run = main(45);
    const r = await syncHeaderChain(chain, sourceFrom(cp, run), sourceFrom(cp, run));
    expect(r).toEqual({ status: 'advanced', added: DEFAULT_HEADERS_PER_SYNC, tipHeight: 10180 + DEFAULT_HEADERS_PER_SYNC, behind: true });
    const r2 = await syncHeaderChain(chain, sourceFrom(cp, run), sourceFrom(cp, run), { maxHeaders: 40 });
    expect(r2).toMatchObject({ status: 'advanced', added: 25, behind: false });
  });
});

describe('syncHeaderChain: reorgs need strictly more work (REV-04)', () => {
  it('adopts a heavier branch both sources now report', async () => {
    const chain = fresh();
    const old = main(3, 1);
    chain.extend(old);
    const heavier = mineRun(cp.headerHex, cp.height, 4, steady(2));
    const r = await syncHeaderChain(chain, sourceFrom(cp, heavier), sourceFrom(cp, heavier));
    expect(r).toMatchObject({ status: 'reorg', added: 4, tipHeight: 10184 });
    expect((r as { dropped: unknown[] }).dropped).toHaveLength(3);
    expect(chain.contains(10181, hashOf(heavier[0]!))).toBe(true);
    expect(chain.contains(10181, hashOf(old[0]!))).toBe(false);
  });

  it('keeps the current chain when both sources report a branch with less work', async () => {
    const chain = fresh();
    const old = main(3, 1);
    chain.extend(old);
    const lighter = mineRun(cp.headerHex, cp.height, 2, steady(2));
    const r = await syncHeaderChain(chain, sourceFrom(cp, lighter), sourceFrom(cp, lighter));
    // Sources on a lighter branch are behind us, not a conflict: no hold (REV-19).
    expect(r).toMatchObject({ status: 'stale', reason: expect.stringMatching(/less work/) });
    expect(isHold(r)).toBe(false);
    expect(chain.tip.hash).toBe(hashOf(old[2]!));
  });

  it('a one-block reorg at the tip with equal work does not flip the chain', async () => {
    const chain = fresh();
    const old = main(3, 1);
    chain.extend(old);
    const sibling = [...old.slice(0, 2), mineHeader(hashOf(old[1]!), EASY_BITS, parseHeader(old[1]!).time + 600, 999)];
    const r = await syncHeaderChain(chain, sourceFrom(cp, sibling), sourceFrom(cp, sibling));
    expect(r).toMatchObject({ status: 'stale' });
    expect(chain.tip.hash).toBe(hashOf(old[2]!));
  });

  it('refuses a fork deeper than the limit', async () => {
    const chain = fresh();
    chain.extend(main(MAX_REORG_DEPTH + 5, 1));
    const other = mineRun(cp.headerHex, cp.height, MAX_REORG_DEPTH + 10, steady(2));
    const r = await syncHeaderChain(chain, sourceFrom(cp, other), sourceFrom(cp, other));
    expect(r).toMatchObject({ status: 'deep-reorg', reason: expect.stringMatching(/more than 20 blocks below our tip/) });
    expect(isHold(r)).toBe(true);
    expect(chain.tipHeight).toBe(cp.height + MAX_REORG_DEPTH + 5);
  });

  it('raw forged headers are never adopted (no work)', async () => {
    const chain = fresh();
    chain.extend(main(2, 1));
    const junk = [rawHeader(hashOf(cp.headerHex), EASY_BITS, 1, 5), rawHeader('11'.repeat(32), EASY_BITS, 2, 6), rawHeader('22'.repeat(32), EASY_BITS, 3, 7)];
    const r = await syncHeaderChain(chain, sourceFrom(cp, junk), sourceFrom(cp, junk));
    expect(r.status).toMatch(/rejected|disagree|unavailable/);
    expect(chain.tipHeight).toBe(10182);
  });
});

describe('syncHeaderChain: stale sources are not conflicts (REV-19)', () => {
  const lagging = (n: number, ...more: string[][]) => sourceFrom(cp, main(n), ...more);

  it('both sources more than the fork cap behind: no hold, chain unchanged', async () => {
    const chain = fresh();
    const run = main(60);
    chain.extend(run);
    const r = await syncHeaderChain(chain, lagging(30), lagging(30));
    expect(r).toMatchObject({ status: 'stale', tipHeight: 10240, sourceTip: 10210 });
    expect(isHold(r)).toBe(false);
    expect(chain.tipHeight).toBe(10240);
  });

  it('one source stale, one current: no hold; the chain waits for the shorter source', async () => {
    const chain = fresh();
    chain.extend(main(60));
    const r = await syncHeaderChain(chain, lagging(60), lagging(5));
    expect(r.status).toBe('stale');
    expect(isHold(r)).toBe(false);
  });

  it('a source behind on another branch (further back than the cap) does not hold either', async () => {
    const chain = fresh();
    chain.extend(main(60));
    const other = mineRun(cp.headerHex, cp.height, 30, steady(9));
    const r = await syncHeaderChain(chain, sourceFrom(cp, other), sourceFrom(cp, other));
    expect(r).toMatchObject({ status: 'stale', reason: expect.stringMatching(/behind/) });
    expect(chain.tipHeight).toBe(10240);
  });

  it('a source that catches up is followed over the agreed prefix', async () => {
    const chain = fresh();
    const run = main(30);
    const a = sourceFrom(cp, run);
    const b = sourceFrom(cp, run.slice(0, 10));
    expect(await syncHeaderChain(chain, a, b)).toMatchObject({ status: 'advanced', added: 10 });
    expect(await syncHeaderChain(chain, a, b)).toMatchObject({ status: 'unchanged', tipHeight: 10190 }); // b is at our tip
    b.setBranch(10181, run);
    expect(await syncHeaderChain(chain, a, b)).toMatchObject({ status: 'advanced', added: 20, behind: false });
    expect(resumesAgreement(await syncHeaderChain(chain, a, b))).toBe(true);
  });

  it('agreed deep reorg with more work than we can follow is its own status', async () => {
    const chain = fresh();
    chain.extend(main(30));
    const heavier = mineRun(cp.headerHex, cp.height, 45, steady(4));
    const r = await syncHeaderChain(chain, sourceFrom(cp, heavier), sourceFrom(cp, heavier));
    expect(r.status).toBe('deep-reorg');
    expect(chain.tipHeight).toBe(10210);
  });

  it('an unavailable source is not a hold and does not resume agreement', async () => {
    const chain = fresh();
    const a = sourceFrom(cp, main(3));
    const b = sourceFrom(cp, main(3));
    b.down = true;
    const r = await syncHeaderChain(chain, a, b);
    expect(r.status).toBe('unavailable');
    expect(isHold(r)).toBe(false);
    expect(resumesAgreement(r)).toBe(false);
  });
});

/** Counts every request a sync run makes, as Workers would count subrequests. */
function counted(src: HeaderSource, counter: { n: number }): HeaderSource {
  return {
    tipHeight: async () => (counter.n++, src.tipHeight()),
    blockHashAtHeight: async (h) => (counter.n++, src.blockHashAtHeight(h)),
    blockHeader: async (h) => (counter.n++, src.blockHeader(h)),
  };
}

describe('syncHeaderChain: request count (REV-27)', () => {
  it('a default catch-up run fits the 50-subrequest free-plan limit with room to spare', async () => {
    const chain = fresh();
    const run = main(60);
    const n = { n: 0 };
    const r = await syncHeaderChain(chain, counted(sourceFrom(cp, run), n), counted(sourceFrom(cp, run), n));
    expect(r).toMatchObject({ status: 'advanced', added: DEFAULT_HEADERS_PER_SYNC });
    expect(n.n).toBe(4 + DEFAULT_HEADERS_PER_SYNC); // 2 tips + 2 hashes at the top + 1 request per header
    expect(n.n).toBeLessThanOrEqual(25);
  });

  it('even the old maximum of 40 headers is 44 requests (it was 124)', async () => {
    const chain = fresh();
    const run = main(60);
    const n = { n: 0 };
    await syncHeaderChain(chain, counted(sourceFrom(cp, run), n), counted(sourceFrom(cp, run), n), { maxHeaders: 40 });
    expect(n.n).toBe(44);
  });

  it('an idle poll is 4 requests', async () => {
    const chain = fresh();
    const run = main(3);
    chain.extend(run);
    const n = { n: 0 };
    expect(await syncHeaderChain(chain, counted(sourceFrom(cp, run), n), counted(sourceFrom(cp, run), n))).toMatchObject({ status: 'unchanged' });
    expect(n.n).toBe(4);
  });

  it('a 3-deep reorg costs the branch length plus the bookkeeping, not three requests per header', async () => {
    const chain = fresh();
    chain.extend(main(10, 1));
    const heavier = [...main(7, 1), ...mineRun(hashOfRun(main(7, 1)), 10187, 5, steady(2))];
    const n = { n: 0 };
    const r = await syncHeaderChain(chain, counted(sourceFrom(cp, heavier), n), counted(sourceFrom(cp, heavier), n));
    expect(r).toMatchObject({ status: 'reorg', added: 5 });
    expect(n.n).toBeLessThanOrEqual(4 + 5 + 1);
  });

  it('while sources disagree the bisection stays logarithmic', async () => {
    const chain = fresh();
    const run = main(40);
    const other = [...run.slice(0, 10), ...mineRun(run[9]!, 10190, 30, steady(77))];
    const n = { n: 0 };
    const r = await syncHeaderChain(chain, counted(sourceFrom(cp, run), n), counted(sourceFrom(cp, other), n), { maxHeaders: 40 });
    expect(r).toMatchObject({ status: 'advanced', added: 10, disagreedAt: 10191 });
    expect(n.n).toBeLessThanOrEqual(4 + 2 * 6 + 10);
  });
});

function hashOfRun(run: string[]): string {
  return run[run.length - 1]!;
}
