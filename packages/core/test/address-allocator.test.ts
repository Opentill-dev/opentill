import { describe, expect, it } from 'vitest';
import {
  allocate,
  AllocationError,
  DEFAULT_WALLET_GAP_LIMIT,
  issueAddress,
  markUsed,
  MAX_SKIPS_PER_CALL,
  MAX_WALLET_GAP_LIMIT,
  normalizeWalletGapLimit,
  headroomCrossings,
  release,
  suggestedWalletGapLimit,
  summarizeRun,
  unpaidAhead,
  unusedRun,
  type AddressHistory,
  type AllocatorState,
} from '../src/address-allocator';

const derive = (i: number) => `addr${i}`;
/** `used`: addresses with unconfirmed history; `confirmed`: addresses with agreed, verified confirmed history. */
const historyOf = (used: string[], confirmed: string[] = []): AddressHistory => ({
  addressUse: async (a) => (confirmed.includes(a) ? 'confirmed' : used.includes(a) ? 'unconfirmed' : 'unused'),
});

describe('allocate', () => {
  it('issues fresh, strictly increasing indexes', () => {
    let state = { nextIndex: 0, lastUsedIndex: -1 };
    const issued: number[] = [];
    for (let i = 0; i < 5; i++) {
      const r = allocate(state);
      if (!r.ok) throw r.error;
      issued.push(r.index);
      state = r.next;
    }
    expect(issued).toEqual([0, 1, 2, 3, 4]);
  });

  it('REV-02: refuses with a typed GAP_LIMIT_REACHED error at the wallet gap limit (boundary 19 / 20)', () => {
    expect(allocate({ nextIndex: 19, lastUsedIndex: -1 }).ok).toBe(true);
    const r = allocate({ nextIndex: 20, lastUsedIndex: -1 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBeInstanceOf(AllocationError);
    expect(r.error.code).toBe('GAP_LIMIT_REACHED');
    expect(r.error.unusedRun).toBe(20);
    expect(r.error.message).toMatch(/gap limit/);
  });

  it('a payment moves the window forward', () => {
    const s = markUsed({ nextIndex: 20, lastUsedIndex: -1 }, 4);
    expect(allocate(s)).toMatchObject({ ok: true, index: 20 });
    expect(markUsed(s, 2)).toBe(s);
  });

  it('respects a custom wallet gap limit', () => {
    expect(allocate({ nextIndex: 5, lastUsedIndex: -1, walletGapLimit: 5 }).ok).toBe(false);
    expect(allocate({ nextIndex: 4, lastUsedIndex: -1, walletGapLimit: 5 }).ok).toBe(true);
  });
});

describe('issueAddress', () => {
  it('issues the next index when the address has no history', async () => {
    const r = await issueAddress({ nextIndex: 3, lastUsedIndex: 1 }, derive, historyOf([]));
    expect(r).toEqual({ ok: true, index: 3, address: 'addr3', next: { nextIndex: 4, lastUsedIndex: 1 }, skipped: [] });
  });

  it('skips addresses with prior confirmed (agreed, verified) history and marks them used', async () => {
    const r = await issueAddress({ nextIndex: 0, lastUsedIndex: -1 }, derive, historyOf([], ['addr0', 'addr1']));
    expect(r).toMatchObject({ ok: true, index: 2, address: 'addr2', skipped: [0, 1] });
    if (r.ok) expect(r.next).toEqual({ nextIndex: 3, lastUsedIndex: 1 });
  });

  it('REV-32: unconfirmed history burns the index but never moves lastUsedIndex', async () => {
    const r = await issueAddress({ nextIndex: 0, lastUsedIndex: -1, walletGapLimit: 5 }, derive, historyOf(['addr0', 'addr1']));
    expect(r).toMatchObject({ ok: true, index: 2, skipped: [0, 1] });
    if (r.ok) expect(r.next).toEqual({ nextIndex: 3, lastUsedIndex: -1, walletGapLimit: 5 });
    // The skipped indexes stay in the run: the ceiling still holds (index 6 can never be issued with nothing confirmed).
    let state: AllocatorState = { nextIndex: 0, lastUsedIndex: -1, walletGapLimit: 5 };
    const issued: number[] = [];
    for (let i = 0; i < 10; i++) {
      const x = await issueAddress(state, derive, historyOf(['addr1']));
      if (!x.ok) break;
      issued.push(x.index);
      state = x.next;
    }
    expect(issued).toEqual([0, 2, 3, 4]);
    expect(state.lastUsedIndex).toBe(-1);
  });

  it('fails closed when the history check errors', async () => {
    const broken: AddressHistory = { addressUse: async () => { throw new Error('down'); } };
    const r = await issueAddress({ nextIndex: 0, lastUsedIndex: -1 }, derive, broken);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('HISTORY_CHECK_FAILED');
      expect(r.next).toEqual({ nextIndex: 0, lastUsedIndex: -1 });
    }
  });

  it('refuses when the window is full, returning state to persist', async () => {
    const r = await issueAddress({ nextIndex: 20, lastUsedIndex: -1 }, derive, historyOf([]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('GAP_LIMIT_REACHED');
  });
});

describe('wallet gap limit (REV-02)', () => {
  const fill = (n: number, walletGapLimit?: number, lastUsedIndex = -1) => {
    let state: AllocatorState = { nextIndex: lastUsedIndex + 1, lastUsedIndex, ...(walletGapLimit ? { walletGapLimit } : {}) };
    for (let i = 0; i < n; i++) {
      const r = allocate(state);
      if (!r.ok) throw r.error;
      state = r.next;
    }
    return state;
  };
  const refused = (s: AllocatorState) => {
    const r = allocate(s);
    return !r.ok && r.error.code === 'GAP_LIMIT_REACHED';
  };

  it('REV-02: a new index never sits further than the limit past the last confirmed payment', () => {
    for (const limit of [1, 5, 20, 100]) {
      const s = fill(limit, limit); // exactly `limit` issued after index -1: indexes 0..limit-1
      expect(s.nextIndex).toBe(limit);
      expect(refused(s)).toBe(true);
      expect(refused(fill(limit - 1, limit))).toBe(false);
    }
    // With a payment at index 7, index 7 + limit is the last one the wallet scans.
    const s = fill(19, 20, 7);
    expect(allocate(s)).toMatchObject({ ok: true, index: 7 + 20 });
    expect(refused(fill(20, 20, 7))).toBe(true);
  });

  it('REV-02: the error names the run, the wallet and the store setting, and does not tell the merchant to wait', () => {
    const r = allocate(fill(20));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.message).toMatch(/wallet_gap_limit/);
    expect(r.error.message).toMatch(/gap limit in your wallet/);
    expect(r.error.message).toMatch(/20 on-chain addresses/);
    expect(r.error.message).not.toMatch(/try again shortly|24 hours/i);
  });

  it('REV-02: released addresses count toward the limit (audit reproduction: index 60 with no payment)', () => {
    let s: AllocatorState = { nextIndex: 0, lastUsedIndex: -1 };
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 20; i++) {
        const r = allocate(s);
        if (!r.ok) {
          // Before the fix, releasing the whole round let the run grow without bound.
          expect(round).toBeGreaterThan(0);
          expect(s.nextIndex).toBe(20);
          return;
        }
        s = r.next;
      }
      for (let i = round * 20; i < (round + 1) * 20; i++) s = release(s, i);
      expect(unusedRun(s)).toBe(20 * (round + 1));
    }
    throw new Error('the allocator issued index 20+ without a confirmed payment');
  });

  it('REV-02: a confirmed payment moves the limit forward; skipping to it frees room', () => {
    const full = fill(20);
    expect(refused(full)).toBe(true);
    expect(allocate(markUsed(full, 4))).toMatchObject({ ok: true, index: 20 });
    expect(refused(markUsed(full, 4))).toBe(false);
  });

  it('REV-02: a merchant who raises the limit gets more room at once', () => {
    const full = fill(20);
    expect(refused({ ...full, walletGapLimit: 21 })).toBe(false);
    expect(refused({ ...full, walletGapLimit: 1000 })).toBe(false);
  });

  it('REV-02: the limit is clamped to 1..1000, bad values fall back to 20', () => {
    expect(normalizeWalletGapLimit(1)).toBe(1);
    expect(normalizeWalletGapLimit(1000)).toBe(MAX_WALLET_GAP_LIMIT);
    for (const bad of [0, -1, 1001, 5000, 1.5, NaN, '20', null, undefined]) {
      expect(normalizeWalletGapLimit(bad)).toBe(DEFAULT_WALLET_GAP_LIMIT);
    }
    expect(refused(fill(1, 1))).toBe(true);
    expect(allocate(fill(999, 1000)).ok).toBe(true);
    expect(refused(fill(1000, 1000))).toBe(true);
  });

  it('CODE-01: release is idempotent and ignores indexes not outstanding', () => {
    const s = fill(5);
    expect(release(release(s, 2), 2).released).toEqual([2]);
    expect(release(release(s, 2), 2)).toEqual(release(s, 2));
    expect(release(s, 5)).toBe(s); // never issued
    expect(release(markUsed(s, 3), 1)).toEqual(markUsed(s, 3)); // at or below the last used index
    expect(unpaidAhead(release(s, 2))).toBe(4);
    expect(unusedRun(release(s, 2))).toBe(5);
  });

  it('CODE-01: a confirmed payment prunes released indexes below it', () => {
    const s = markUsed(release(release(fill(10), 2), 8), 5);
    expect(s.released).toEqual([8]);
    expect(unpaidAhead(s)).toBe(3); // 6, 7, 9
  });
});

describe('issueAddress bounds (CODE-14)', () => {
  it('CODE-14: skips at most MAX_SKIPS_PER_CALL used addresses per call and reports progress', async () => {
    const used = Array.from({ length: 30 }, (_, i) => `addr${i}`);
    const progress: number[] = [];
    const r = await issueAddress({ nextIndex: 0, lastUsedIndex: -1 }, derive, historyOf([], used), async (s) => {
      progress.push(s.nextIndex);
    });
    expect(r.ok).toBe(false);
    expect(progress).toHaveLength(MAX_SKIPS_PER_CALL);
    expect(r.next).toMatchObject({ nextIndex: MAX_SKIPS_PER_CALL, lastUsedIndex: MAX_SKIPS_PER_CALL - 1 });
  });
});

describe('never reuse (ADR 0005, REV-30, REV-31)', () => {
  const issueN = async (s: AllocatorState, n: number, history = historyOf([])) => {
    const out: number[] = [];
    let state = s;
    for (let i = 0; i < n; i++) {
      const r = await issueAddress(state, derive, history);
      if (!r.ok) throw r.error;
      out.push(r.index);
      state = r.next;
    }
    return { out, state };
  };

  it('REV-31: a released index is never issued again: 20 released reveals leave the store at its ceiling', async () => {
    let { state } = await issueN({ nextIndex: 0, lastUsedIndex: -1 }, 20);
    for (let i = 0; i < 20; i++) state = release(state, i);
    expect(summarizeRun(state)).toMatchObject({ run: 20, abandoned: 20, outstanding: 0, headroom: 0, canIssue: false, level: 'exhausted' });
    const r = await issueAddress(state, derive, historyOf([]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('GAP_LIMIT_REACHED');
  });

  it('REV-31: with room left, a released index is skipped over: the next index is always fresh and strictly increasing', async () => {
    const full = (await issueN({ nextIndex: 0, lastUsedIndex: -1, walletGapLimit: 50 }, 5)).state;
    const s = release(release(full, 3), 1);
    const { out, state } = await issueN(s, 3);
    expect(out).toEqual([5, 6, 7]);
    expect(state.released).toEqual([1, 3]);
  });

  it('REV-33: release is monotonic: it never removes, never moves the bounds, and a repeat or late call is a no-op', () => {
    const base: AllocatorState = { nextIndex: 10, lastUsedIndex: 2, walletGapLimit: 20 };
    const once = release(release(base, 7), 4);
    expect(once).toEqual({ ...base, released: [4, 7] });
    expect(release(once, 4)).toBe(once);
    expect(release(once, 7)).toBe(once);
    expect(release(once, 2)).toBe(once); // at the last used index
    expect(release(once, 0)).toBe(once); // below it
    expect(release(once, 10)).toBe(once); // never issued
    expect(release(once, -1)).toBe(once);
    expect(release(once, 1.5)).toBe(once);
    // Any order, any number of deliveries: the same set.
    let s = base;
    for (const i of [7, 4, 4, 7, 9, 4, 9, 7]) s = release(s, i);
    expect(s.released).toEqual([4, 7, 9]);
    // A payment prunes released indexes below it; a release delivered after that is ignored.
    const paid = markUsed(s, 8);
    expect(paid.released).toEqual([9]);
    expect(release(paid, 4)).toBe(paid);
    expect(release(paid, 7)).toBe(paid);
  });

  it('REV-30: the summary reports headroom, level and a suggested limit', () => {
    expect(summarizeRun({ nextIndex: 0, lastUsedIndex: -1 })).toMatchObject({ level: 'ok', usedPercent: 0, headroom: 20, suggestedLimit: 100 });
    expect(summarizeRun({ nextIndex: 10, lastUsedIndex: -1 })).toMatchObject({ level: 'notice', usedPercent: 50 });
    expect(summarizeRun({ nextIndex: 16, lastUsedIndex: -1 })).toMatchObject({ level: 'warning', usedPercent: 80 });
    expect(summarizeRun({ nextIndex: 20, lastUsedIndex: -1 })).toMatchObject({ level: 'exhausted', canIssue: false });
    expect(summarizeRun({ nextIndex: 15, lastUsedIndex: 4 })).toMatchObject({ run: 10, level: 'notice' });
    expect(suggestedWalletGapLimit(20)).toBe(100);
    expect(suggestedWalletGapLimit(100)).toBe(200);
    expect(suggestedWalletGapLimit(600)).toBe(1000);
    expect(suggestedWalletGapLimit(1000)).toBe(1000);
  });

  it('REV-30: headroom crossings fire once per threshold, upward only', () => {
    expect(headroomCrossings(0, 4, 10)).toEqual([]);
    expect(headroomCrossings(4, 5, 10)).toEqual([50]);
    expect(headroomCrossings(5, 6, 10)).toEqual([]);
    expect(headroomCrossings(7, 8, 10)).toEqual([80]);
    expect(headroomCrossings(9, 10, 10)).toEqual([100]);
    expect(headroomCrossings(0, 10, 10)).toEqual([50, 80, 100]); // a skip burst can cross several
    expect(headroomCrossings(10, 5, 10)).toEqual([]);
    expect(headroomCrossings(0, 1, 1)).toEqual([50, 80, 100]);
  });

  it('REV-25: a store above its limit issues nothing and reports it is over the limit', async () => {
    const s: AllocatorState = { nextIndex: 60, lastUsedIndex: -1, walletGapLimit: 20 };
    expect(summarizeRun(s)).toMatchObject({ run: 60, overLimit: true, canIssue: false, usedPercent: 300, level: 'exhausted' });
    expect((await issueAddress(s, derive, historyOf([]))).ok).toBe(false);
  });
});
