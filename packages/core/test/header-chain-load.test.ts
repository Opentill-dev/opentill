// Loading a stored header chain: REV-17 (checkpoint refresh, corruption) and REV-18 (size).
import { describe, expect, it } from 'vitest';
import { HeaderChain, parseHeader, type Checkpoint } from '../src';
import { EASY_BITS, EASY_RULES, hashOf, mineHeader, mineRun, steady, syntheticCheckpoint } from './chain-fixtures';

const cp = syntheticCheckpoint(EASY_BITS, 100); // 10180, epoch start 10080
const run = mineRun(cp.headerHex, cp.height, 100, steady(1));
/** A refreshed checkpoint: block `n` of `run` (same epoch, so the same epoch-start header). */
const refreshedTo = (n: number, from: string[] = run): Checkpoint => ({ ...cp, height: cp.height + n, headerHex: from[n - 1]! });

describe('REV-17: HeaderChain.restore never throws on stored data', () => {
  it('an untouched store loads as it is', () => {
    const { chain, report } = HeaderChain.restore(EASY_RULES, cp, run);
    expect(report).toEqual({ kind: 'ok', kept: 100, discarded: 0 });
    expect(chain.tipHeight).toBe(10280);
  });

  it('a refreshed checkpoint on the stored chain re-anchors: older headers are dropped, newer ones re-validated and kept', () => {
    const cp2 = refreshedTo(30);
    const { chain, report } = HeaderChain.restore(EASY_RULES, cp2, run);
    expect(report).toEqual({ kind: 'rebased', kept: 70, discarded: 30 });
    expect(chain.checkpoint.height).toBe(10210);
    expect(chain.tipHeight).toBe(10280);
    expect(chain.tip.hash).toBe(hashOf(run[99]!));
    expect(chain.entryAt(10210)?.hash).toBe(hashOf(run[29]!));
    expect(chain.entryAt(10209)).toBeUndefined(); // below the checkpoint now
    expect(chain.headerHexes()).toEqual(run.slice(30));
    // and the rebuilt chain keeps working: it extends and takes forks like any other
    const more = mineRun(run[99]!, 10280, 3, steady(1));
    expect(chain.extend(more)).toEqual({ ok: true, added: 3 });
  });

  it('a checkpoint exactly at the stored tip leaves an empty chain on the new checkpoint', () => {
    const { chain, report } = HeaderChain.restore(EASY_RULES, refreshedTo(100), run);
    expect(report).toEqual({ kind: 'rebased', kept: 0, discarded: 100 });
    expect(chain.tipHeight).toBe(10280);
  });

  it('a checkpoint that is not on the stored chain (another branch, or beyond it) resets to the checkpoint', () => {
    const other = mineRun(cp.headerHex, cp.height, 100, steady(2));
    const onOther = HeaderChain.restore(EASY_RULES, refreshedTo(30, other), run);
    expect(onOther.report).toMatchObject({ kind: 'reset', kept: 0, discarded: 100 });
    expect(onOther.chain.tipHeight).toBe(10210);
    const beyond = HeaderChain.restore(EASY_RULES, refreshedTo(100, mineRun(cp.headerHex, cp.height, 100, steady(3))), run.slice(0, 50));
    expect(beyond.report).toMatchObject({ kind: 'reset', discarded: 50 });
    expect(beyond.chain.tipHeight).toBe(10280);
  });

  it('a checkpoint older than the stored base cannot be used: reset (the sources re-supply the headers)', () => {
    const cp2 = refreshedTo(30);
    const { chain, report } = HeaderChain.restore(EASY_RULES, cp, run.slice(30));
    expect(report.kind).toBe('reset');
    expect(chain.tipHeight).toBe(cp.height);
    expect(cp2.height).toBeGreaterThan(cp.height);
  });

  it('a corrupted header keeps the valid prefix and reports why', () => {
    const bad = [...run];
    bad[40] = mineHeader('11'.repeat(32), EASY_BITS, 5);
    const { chain, report } = HeaderChain.restore(EASY_RULES, cp, bad);
    expect(report).toMatchObject({ kind: 'truncated', kept: 40, discarded: 60, reason: expect.stringMatching(/does not link/) });
    expect(chain.tipHeight).toBe(10220);
  });

  it('garbage, wrong order and a non-hex entry never throw', () => {
    expect(HeaderChain.restore(EASY_RULES, cp, [run[1]!, run[0]!]).report.kind).toBe('reset');
    expect(HeaderChain.restore(EASY_RULES, cp, ['zz', 'not hex']).report.kind).toBe('reset');
    expect(HeaderChain.restore(EASY_RULES, cp, [run[0]!, 'zz', run[2]!]).report).toMatchObject({ kind: 'truncated', kept: 1 });
  });

  it('the strict constructor still refuses a bad store (callers that want that)', () => {
    expect(() => new HeaderChain(EASY_RULES, refreshedTo(30), run)).toThrow(/stored header chain is invalid/);
  });
});

describe('REV-18: a long chain loads (no argument spreading)', () => {
  // 300,000 headers is about 5.7 years of mainnet. Mining at the regtest limit costs ~2 hashes each;
  // 1200 s spacing keeps every retarget capped at the limit, so nBits never changes.
  it('loads and re-anchors 300,000 headers', { timeout: 120_000 }, () => {
    const N = 300_000;
    const hexes: string[] = [];
    let prev = cp.headerHex;
    let time = parseHeader(prev).time;
    for (let i = 1; i <= N; i++) {
      time += 1200;
      prev = mineHeader(parseHeader(prev).hash, EASY_BITS, time, i);
      hexes.push(prev);
    }
    const strict = new HeaderChain(EASY_RULES, cp, hexes); // the old constructor path threw RangeError above ~125k
    expect(strict.tipHeight).toBe(cp.height + N);
    expect(strict.headerCount).toBe(N);
    expect(strict.headerHexes()).toHaveLength(N);

    // `restore` loads in batches too: a 300k store re-anchored to a much newer checkpoint keeps the rest.
    const at = 250_000;
    const cp2: Checkpoint = { ...cp, height: cp.height + at, headerHex: hexes[at - 1]!, epochStartHeight: cp.height + at - ((cp.height + at) % 2016) };
    // The epoch start header is only needed at the next retarget; use the real one from the chain.
    const epochIdx = cp2.epochStartHeight - cp.height;
    cp2.epochStartHeaderHex = hexes[epochIdx - 1]!;
    const rebased = HeaderChain.restore(EASY_RULES, cp2, hexes);
    expect(rebased.report).toEqual({ kind: 'rebased', kept: N - at, discarded: at });
    expect(rebased.chain.tipHeight).toBe(cp.height + N);
  });
});
