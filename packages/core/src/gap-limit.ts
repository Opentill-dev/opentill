/**
 * @deprecated Use `address-allocator.ts`. The old rule reused the index of an
 * expired, never-seen invoice; that credits one customer's late payment to
 * another's invoice (audit IDX-01) and is removed. This shim delegates to
 * `allocate` and never reuses an index.
 */
import { allocate, DEFAULT_WALLET_GAP_LIMIT } from './address-allocator';

/** @deprecated Use DEFAULT_WALLET_GAP_LIMIT. */
export const DEFAULT_GAP_LIMIT = DEFAULT_WALLET_GAP_LIMIT;

/** @deprecated Use AllocatorState. */
export interface IndexState {
  nextFreshIndex: number;
  lastUsedIndex: number;
  /** @deprecated Ignored: indexes are never reused. */
  reusable?: readonly number[];
  gapLimit?: number;
}

/** @deprecated */
export type IndexAllocation =
  | { ok: true; index: number; reused: false; nextFreshIndex: number }
  | { ok: false; reason: 'gap_limit'; unpaidAhead: number };

/** @deprecated Use `allocate` / `issueAddress`. */
export function nextIndex(state: IndexState): IndexAllocation {
  const r = allocate({
    nextIndex: state.nextFreshIndex,
    lastUsedIndex: state.lastUsedIndex,
    walletGapLimit: state.gapLimit ?? DEFAULT_WALLET_GAP_LIMIT,
  });
  if (!r.ok) return { ok: false, reason: 'gap_limit', unpaidAhead: r.error.unusedRun ?? 0 };
  return { ok: true, index: r.index, reused: false, nextFreshIndex: r.next.nextIndex };
}
