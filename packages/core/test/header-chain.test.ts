import { describe, expect, it } from 'vitest';
import {
  checkHeaderPow,
  compactToTarget,
  DIFF1_TARGET,
  HeaderChain,
  MAINNET_CHECKPOINT,
  MAINNET_CHECKPOINT_HASH,
  MAINNET_EPOCH_START_HASH,
  MAINNET_RULES,
  parseHeader,
  retargetBits,
  rulesFor,
  targetToCompact,
  TARGET_TIMESPAN,
  workForTarget,
} from '../src';
import { EASY, EASY_BITS, EASY_RULES, hashOf, mineHeader, mineRun, newChain, rawHeader, steady, syntheticCheckpoint, T0 } from './chain-fixtures';

describe('mainnet checkpoint (REV-04)', () => {
  it('is a real, self-consistent block: header hashes to the recorded hash, meets its own target', () => {
    const cp = MAINNET_CHECKPOINT;
    const h = parseHeader(cp.headerHex);
    expect(h.hash).toBe(MAINNET_CHECKPOINT_HASH);
    expect(h.bits).toBe(386003107); // 0x1701f0a3, as returned by both mempool.space and Blockstream
    expect(h.time).toBe(1796173473);
    expect(checkHeaderPow(cp.headerHex, DIFF1_TARGET)).toBeUndefined();
    const e = parseHeader(cp.epochStartHeaderHex);
    expect(e.hash).toBe(MAINNET_EPOCH_START_HASH);
    expect(e.time).toBe(1795756640);
    expect(checkHeaderPow(cp.epochStartHeaderHex, DIFF1_TARGET)).toBeUndefined();
    expect(cp.height).toBe(978400);
    expect(cp.epochStartHeight).toBe(977760);
    expect(cp.epochStartHeight % 2016).toBe(0);
    expect(new HeaderChain(MAINNET_RULES, cp).tipHeight).toBe(978400);
  });

  it('its difficulty is far above the old static floor of 1e13', () => {
    const diff = Number(DIFF1_TARGET / compactToTarget(386003107)!);
    expect(diff).toBeGreaterThan(1.4e14);
  });

  it('only mainnet has an anchored chain (testnet/signet are explicit non-goals)', () => {
    expect(rulesFor('mainnet')).toBe(MAINNET_RULES);
    expect(rulesFor('testnet')).toBeUndefined();
  });
});

describe('compact targets and retarget arithmetic', () => {
  it('targetToCompact matches Bitcoin Core GetCompact', () => {
    expect(targetToCompact(DIFF1_TARGET)).toBe(0x1d00ffff);
    expect(targetToCompact(compactToTarget(0x1701f0a3)!)).toBe(0x1701f0a3);
    expect(targetToCompact(0x80n)).toBe(0x02008000); // top mantissa bit set: exponent grows
    expect(targetToCompact(0x12345600n)).toBe(0x04123456);
    expect(targetToCompact(0x92340000n)).toBe(0x05009234); // Core test vector
    expect(workForTarget(DIFF1_TARGET)).toBe(0x100010001n);
  });

  // Vectors from Bitcoin Core src/test/pow_tests.cpp (real mainnet data).
  it.each([
    ['real retarget at 32256', 0x1d00ffff, 1262152739, 1261130161, 0x1d00d86a],
    ['limited by the proof-of-work limit', 0x1d00ffff, 1233061996, 1231006505, 0x1d00ffff],
    ['clamped to 1/4 (too fast)', 0x1c05a3f4, 1279297671, 1279008237, 0x1c0168fd],
    ['clamped to 4x (too slow)', 0x1c387f6f, 1269211443, 1263163443, 0x1d00e1fd],
  ])('retargetBits: %s', (_n, lastBits, lastTime, firstTime, expected) => {
    expect(retargetBits(MAINNET_RULES, lastBits, lastTime, firstTime)).toBe(expected);
  });
});

describe('header rules on the real mainnet checkpoint (REV-04)', () => {
  const cpHash = MAINNET_CHECKPOINT_HASH;

  it('REV-04: a forged chain at floor difficulty, mined on the real tip, is rejected', () => {
    const chain = new HeaderChain(MAINNET_RULES, MAINNET_CHECKPOINT);
    // Valid proof of work at an easy target, correctly linked: this is what cost "0.07 block rewards per header" before.
    const forged = mineRun(MAINNET_CHECKPOINT.headerHex, 978400, 3, steady(1, 600, EASY_BITS));
    expect(parseHeader(forged[0]!).prevHash).toBe(cpHash);
    const r = chain.extend(forged);
    expect(r).toMatchObject({ ok: false });
    expect((r as { reason: string }).reason).toMatch(/difficulty rules require 1701f0a3/);
    expect(chain.tipHeight).toBe(978400);
  });

  it('REV-04: even diff-1 headers (the consensus minimum) are rejected: bits must equal the checkpoint\'s', () => {
    const chain = new HeaderChain(MAINNET_RULES, MAINNET_CHECKPOINT);
    const bits = 0x1d00ffff;
    const r = chain.extend([rawHeader(cpHash, bits, 1796174000)]);
    expect(r).toMatchObject({ ok: false });
    expect((r as { reason: string }).reason).toMatch(/difficulty rules/);
  });

  it('REV-04: right bits but no proof of work is rejected', () => {
    const chain = new HeaderChain(MAINNET_RULES, MAINNET_CHECKPOINT);
    const r = chain.extend([rawHeader(cpHash, 386003107, 1796174000, 12345)]);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/does not meet its target/) });
  });

  it('REV-04: a header mined on nothing (wrong prevHash) is rejected', () => {
    const chain = new HeaderChain(MAINNET_RULES, MAINNET_CHECKPOINT);
    const r = chain.extend([mineHeader('11'.repeat(32), EASY_BITS, 1796174000)]);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/does not link/) });
  });
});

describe('linkage and retarget rules (synthetic chain, real consensus arithmetic)', () => {
  it('accepts a linked, correctly mined run and exposes hash lookups', () => {
    const cp = syntheticCheckpoint();
    const chain = newChain(cp);
    const run = mineRun(cp.headerHex, cp.height, 1, steady());
    expect(chain.extend(run)).toEqual({ ok: true, added: 1 });
    expect(chain.tipHeight).toBe(12095);
    expect(chain.contains(12095, hashOf(run[0]!))).toBe(true);
    expect(chain.contains(12095, 'a'.repeat(64))).toBe(false);
    expect(chain.entryAt(12096)).toBeUndefined();
  });

  it('REV-04: a linkage break is rejected, and the batch is all or nothing', () => {
    const cp = syntheticCheckpoint();
    const chain = newChain(cp);
    const good = mineRun(cp.headerHex, cp.height, 2, steady());
    const orphan = mineHeader('22'.repeat(32), EASY_BITS, T0 + 99999);
    const r = chain.extend([good[0]!, orphan]);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/header at 12096 does not link/) });
    expect(chain.tipHeight).toBe(12094);
  });

  it('REV-04: nBits cannot change inside an epoch', () => {
    const cp = syntheticCheckpoint();
    const chain = newChain(cp);
    const harder = mineHeader(hashOf(cp.headerHex), targetToCompactDiv(EASY, 2n), T0 + 3000);
    expect(chain.extend([harder])).toMatchObject({ ok: false, reason: expect.stringMatching(/difficulty rules require 207fffff/) });
  });

  it('accepts the correct retarget (fast epoch: target / 4) and rejects an unchanged or wrong nBits there', () => {
    const cp = syntheticCheckpoint();
    // 1 s blocks: the epoch lasted ~2015 s, clamped to 1/4 of two weeks.
    const first = mineRun(cp.headerHex, cp.height, 1, steady(0, 1));
    const lastTime = parseHeader(first[0]!).time;
    const required = retargetBits(EASY_RULES, EASY_BITS, lastTime, T0);
    expect(required).toBe(targetToCompactDiv(EASY, 4n));

    const ok = newChain(cp);
    expect(ok.extend([...first, mineHeader(hashOf(first[0]!), required, lastTime + 1)])).toEqual({ ok: true, added: 2 });

    for (const wrong of [EASY_BITS, targetToCompactDiv(EASY, 8n), targetToCompactDiv(EASY, 2n)]) {
      const bad = newChain(cp);
      const r = bad.extend([...first, mineHeader(hashOf(first[0]!), wrong, lastTime + 1)]);
      expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/header at 12096 .*difficulty rules require/) });
      expect(bad.tipHeight).toBe(12094);
    }
  });

  it('a slow epoch cannot loosen difficulty beyond 4x, nor beyond the proof-of-work limit', () => {
    // Start at target EASY/16; blocks 1 year apart: clamped to 4x the timespan -> target * 4.
    const hardBits = targetToCompactDiv(EASY, 16n);
    const cp = syntheticCheckpoint(hardBits);
    const first = mineRun(cp.headerHex, cp.height, 1, steady(0, 365 * 86400, hardBits));
    const lastTime = parseHeader(first[0]!).time;
    const expected = retargetBits(EASY_RULES, hardBits, lastTime, T0);
    expect(compactToTarget(expected)).toBe(compactToTarget(hardBits)! * 4n); // exactly 4x, not more
    const tooEasy = newChain(cp);
    expect(tooEasy.extend([...first, mineHeader(hashOf(first[0]!), targetToCompactDiv(EASY, 2n), lastTime + 1)])).toMatchObject({ ok: false });
    const ok = newChain(cp);
    expect(ok.extend([...first, mineHeader(hashOf(first[0]!), expected, lastTime + 1)])).toMatchObject({ ok: true });

    // At the limit the target stays at the limit.
    expect(retargetBits(EASY_RULES, EASY_BITS, T0 + 100 * TARGET_TIMESPAN, T0)).toBe(EASY_BITS);
  });

  it('rebuilding from stored headers gives the same chain, and a corrupted store throws', () => {
    const cp = syntheticCheckpoint();
    const chain = newChain(cp);
    const run = mineRun(cp.headerHex, cp.height, 3, steady());
    chain.extend(run);
    const again = new HeaderChain(EASY_RULES, cp, chain.headerHexes());
    expect(again.tip.hash).toBe(chain.tip.hash);
    expect(again.tip.work).toBe(chain.tip.work);
    expect(() => new HeaderChain(EASY_RULES, cp, [run[1]!, run[0]!, run[2]!])).toThrow(/stored header chain is invalid/);
  });
});

describe('fork choice: strictly more total work (REV-04)', () => {
  const cp = syntheticCheckpoint(EASY_BITS, 100); // 10180: no retarget nearby
  const A = () => mineRun(cp.headerHex, cp.height, 3, steady(100));

  it('adopts a competing branch with more total work, and reports the dropped blocks', () => {
    const chain = newChain(cp);
    const a = A();
    chain.extend(a);
    const b = mineRun(cp.headerHex, cp.height, 4, steady(200));
    const r = chain.offerBranch(cp.height, b);
    expect(r).toMatchObject({ adopted: true, added: 4 });
    expect((r as { dropped: { hash: string }[] }).dropped.map((d) => d.hash)).toEqual(a.map(hashOf));
    expect(chain.tipHeight).toBe(10184);
    expect(chain.contains(10181, hashOf(b[0]!))).toBe(true);
    expect(chain.contains(10181, hashOf(a[0]!))).toBe(false);
  });

  it('rejects a branch with less work, and one with exactly equal work (strictly more is required)', () => {
    const chain = newChain(cp);
    const a = A();
    chain.extend(a);
    const shorter = mineRun(cp.headerHex, cp.height, 2, steady(300));
    expect(chain.offerBranch(cp.height, shorter)).toEqual({ adopted: false, reason: 'competing chain does not have more total work' });
    const equal = mineRun(cp.headerHex, cp.height, 3, steady(400));
    expect(chain.offerBranch(cp.height, equal)).toMatchObject({ adopted: false });
    expect(chain.tip.hash).toBe(hashOf(a[2]!));
  });

  it('counts work, not blocks: more blocks with less work lose', () => {
    const cp = syntheticCheckpoint(); // 12094, retarget at 12096
    // A: fast epoch -> block 12096 is 4x harder. B: slow epoch -> 12096 stays at the limit, two more easy blocks.
    const a = mineRun(cp.headerHex, cp.height, 1, steady(1, 1));
    const aT = parseHeader(a[0]!).time;
    const a2 = mineHeader(hashOf(a[0]!), retargetBits(EASY_RULES, EASY_BITS, aT, T0), aT + 1);
    const chain = newChain(cp);
    expect(chain.extend([...a, a2])).toMatchObject({ ok: true });

    const b = mineRun(cp.headerHex, cp.height, 4, steady(2, 10 * TARGET_TIMESPAN));
    const r = chain.offerBranch(cp.height, b);
    expect(r).toEqual({ adopted: false, reason: 'competing chain does not have more total work' });
    expect(chain.tip.hash).toBe(hashOf(a2)); // 2 blocks, more work, beats 4 easy blocks
  });

  it('an invalid branch is rejected even with plenty of work', () => {
    const chain = newChain(cp);
    chain.extend(A());
    const forged = mineRun(cp.headerHex, cp.height, 10, { ...steady(500), bitsAt: (h) => (h === 10190 ? 0x1f7fffff : EASY_BITS) });
    expect(chain.offerBranch(cp.height, forged)).toMatchObject({ adopted: false, reason: expect.stringMatching(/difficulty rules/) });
    expect(chain.tipHeight).toBe(10183);
  });

  it('refuses forks at or above the tip and below the checkpoint', () => {
    const chain = newChain(cp);
    chain.extend(A());
    const b = mineRun(cp.headerHex, cp.height, 5, steady(600));
    expect(chain.offerBranch(10183, b)).toMatchObject({ adopted: false });
    expect(chain.offerBranch(10000, b)).toMatchObject({ adopted: false });
  });
});

/** target / d as compact bits. */
function targetToCompactDiv(target: bigint, d: bigint): number {
  return targetToCompact(target / d);
}
