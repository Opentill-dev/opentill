/**
 * Derivation index allocation for on-chain invoices (audit IDX-01..04,
 * CODE-01, REV-02, REV-30..33, ADR 0005 and 0008).
 *
 * Rules:
 * 1. NEVER REUSE. An index, and so an address, goes to exactly one invoice,
 *    once. Every invoice that reveals an on-chain address gets a fresh index.
 *    A released address is bookkeeping only: it is never reissued, so a late or
 *    delayed payment to it can never be credited to another invoice (REV-31).
 * 2. Wallet gap limit (REV-02). The store declares the gap limit of the
 *    merchant's wallet (`walletGapLimit`, default 20, 1..1000). A new index may
 *    never sit further than that limit past the last index with a CONFIRMED
 *    payment, counting released, abandoned and skipped addresses too, so every
 *    payment lands where the merchant's wallet still scans. At the limit the
 *    allocator refuses until a payment confirms or the merchant raises the
 *    limit in their wallet and in the store settings.
 * 3. Release (REV-01, REV-33) is bookkeeping: an index whose invoice is final,
 *    past its 24 h late-payment watch, without a confirmed payment and reported
 *    empty by both chain sources is "released". It stays in the run of rule 2
 *    and is never reissued. `release` is idempotent and strictly monotonic: it
 *    only ever adds an index that is issued and above the last used index.
 * 4. Before issuing, confirm the address has no prior on-chain history (the
 *    merchant may use the account elsewhere). An index with history is
 *    skipped, never issued, and counted in the run. It moves `lastUsedIndex`
 *    ONLY if the history is a confirmed payment that both sources agree on and
 *    that passed local proof (REV-32); unconfirmed history burns the index but
 *    does not move the bound. If the check cannot be made, fail closed.
 *
 * The caller must run this from a single writer (one allocator per store).
 */

export const DEFAULT_WALLET_GAP_LIMIT = 20;
export const MIN_WALLET_GAP_LIMIT = 1;
export const MAX_WALLET_GAP_LIMIT = 1000;
/** Used addresses skipped per issue call, so one call stays short (CODE-14). */
export const MAX_SKIPS_PER_CALL = 5;

export interface AllocatorState {
  /** Next never-issued derivation index. */
  nextIndex: number;
  /** Highest index known to have received a confirmed payment, or -1 if none. */
  lastUsedIndex: number;
  /** The merchant wallet's gap limit (rule 2). Default 20. */
  walletGapLimit?: number;
  /**
   * Released indexes above `lastUsedIndex`, ascending (rule 3). Bookkeeping
   * only: they are never reissued and still count toward the run.
   */
  released?: number[];
}

export type AllocationErrorCode = 'GAP_LIMIT_REACHED' | 'HISTORY_CHECK_FAILED';

export class AllocationError extends Error {
  override name = 'AllocationError';
  constructor(
    readonly code: AllocationErrorCode,
    message: string,
    /** Consecutive unused indexes after the last confirmed payment, when the limit was hit. */
    readonly unusedRun?: number,
  ) {
    super(message);
  }
}

export type AllocateResult =
  | { ok: true; index: number; next: AllocatorState }
  | { ok: false; error: AllocationError };

/** A valid wallet gap limit, or the default for missing or out-of-range values. */
export function normalizeWalletGapLimit(value: unknown): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_WALLET_GAP_LIMIT &&
    value <= MAX_WALLET_GAP_LIMIT
    ? value
    : DEFAULT_WALLET_GAP_LIMIT;
}

/**
 * The limit to recommend to a merchant who is running out of room: at least
 * 100 (the value most wallets that allow raising it accept without a
 * performance cost), twice the current limit above that, never above the
 * maximum the store setting accepts.
 */
export function suggestedWalletGapLimit(limit: number): number {
  return Math.min(MAX_WALLET_GAP_LIMIT, Math.max(100, normalizeWalletGapLimit(limit) * 2));
}

/** How to raise the limit; the wallet comes first or payments become invisible in it. */
export function raiseLimitInstruction(limit: number): string {
  const to = suggestedWalletGapLimit(limit);
  return (
    `Raise the gap limit in your wallet (for example to ${to}; Sparrow, Electrum and other BIP44/BIP84 wallets allow this) ` +
    `and then set this store's wallet_gap_limit to the same value (PUT .../wallet-gap-limit, up to ${MAX_WALLET_GAP_LIMIT}). ` +
    'Do the wallet first: raising only the store setting makes payments invisible in the wallet.'
  );
}

export function gapLimitMessage(limit: number, run: number): string {
  return (
    `${run} on-chain addresses have been handed out since this store's last confirmed payment, which is the ` +
    `store's wallet gap limit (${limit}). No new address is issued: a wallet only scans ${limit} unused addresses ` +
    'past its last payment, so a payment beyond that would not show up in it. Addresses are never reused, so ' +
    'abandoned and expired addresses keep counting until a payment confirms past them. ' +
    raiseLimitInstruction(limit)
  );
}

/** Issued indexes after the last confirmed payment: what the merchant's wallet has to scan, released or not. */
export function unusedRun(state: AllocatorState): number {
  return Math.max(0, state.nextIndex - (state.lastUsedIndex + 1));
}

/** Issued indexes above the last used one that were never released (informational). */
export function unpaidAhead(state: AllocatorState): number {
  return unusedRun(state) - releasedAhead(state).length;
}

function releasedAhead(state: AllocatorState): number[] {
  return (state.released ?? []).filter((i) => i > state.lastUsedIndex && i < state.nextIndex);
}

/** Headroom alert thresholds, in percent of the limit (REV-30). */
export const HEADROOM_ALERT_PERCENTS = [50, 80, 100] as const;

/** `run` is at or past `percent` of `limit` (integer arithmetic). */
export const runReaches = (run: number, limit: number, percent: number): boolean => run * 100 >= percent * limit;

/** The alert thresholds crossed upward when the run grows from `before` to `after`. */
export function headroomCrossings(before: number, after: number, limit: number): number[] {
  return HEADROOM_ALERT_PERCENTS.filter((p) => !runReaches(before, limit, p) && runReaches(after, limit, p));
}

/**
 * Pure: the next index, or a typed refusal at the wallet gap limit. The fresh
 * index `nextIndex` may be issued only while it is at most `limit` past the
 * last confirmed payment: `nextIndex <= lastUsedIndex + limit`. Nothing is ever
 * reissued.
 */
export function allocate(state: AllocatorState): AllocateResult {
  const limit = normalizeWalletGapLimit(state.walletGapLimit ?? DEFAULT_WALLET_GAP_LIMIT);
  if (!Number.isInteger(state.nextIndex) || state.nextIndex < 0) throw new Error('invalid nextIndex');
  if (!Number.isInteger(state.lastUsedIndex) || state.lastUsedIndex < -1) {
    throw new Error('invalid lastUsedIndex');
  }
  const run = unusedRun(state);
  if (run >= limit) {
    return { ok: false, error: new AllocationError('GAP_LIMIT_REACHED', gapLimitMessage(limit, run), run) };
  }
  return { ok: true, index: state.nextIndex, next: { ...state, nextIndex: state.nextIndex + 1 } };
}

export type RunLevel = 'ok' | 'notice' | 'warning' | 'exhausted';

/** What a merchant sees about the current run (REV-16, REV-30). */
export interface RunSummary {
  walletGapLimit: number;
  /** Indexes issued since the last confirmed payment: what the wallet has to scan. */
  run: number;
  nextIndex: number;
  lastUsedIndex: number;
  /** Issued and neither paid nor released. */
  outstanding: number;
  /** Released (abandoned, expired, never paid) addresses in the run. They are never reissued. */
  abandoned: number;
  /** Fresh addresses that can still be issued before the limit. */
  headroom: number;
  /** New invoices can get an address right now. */
  canIssue: boolean;
  /** The run is above the limit (a store that was over it before the limit was enforced): nothing is issued. */
  overLimit: boolean;
  /** run / limit, in whole percent (may exceed 100 when over the limit). */
  usedPercent: number;
  /** ok below 50%, notice from 50%, warning from 80%, exhausted at the limit. */
  level: RunLevel;
  /** What to raise the limit to (wallet first, then the store setting). */
  suggestedLimit: number;
}

export function summarizeRun(state: AllocatorState): RunSummary {
  const limit = normalizeWalletGapLimit(state.walletGapLimit ?? DEFAULT_WALLET_GAP_LIMIT);
  const run = unusedRun(state);
  const abandoned = releasedAhead(state).length;
  const headroom = Math.max(0, limit - run);
  return {
    walletGapLimit: limit,
    run,
    nextIndex: state.nextIndex,
    lastUsedIndex: state.lastUsedIndex,
    outstanding: run - abandoned,
    abandoned,
    headroom,
    canIssue: headroom > 0,
    overLimit: run > limit,
    usedPercent: Math.floor((run * 100) / limit),
    level: runReaches(run, limit, 100) ? 'exhausted' : runReaches(run, limit, 80) ? 'warning' : runReaches(run, limit, 50) ? 'notice' : 'ok',
    suggestedLimit: suggestedWalletGapLimit(limit),
  };
}

/** Record that `index` received a confirmed payment (moves the wallet gap limit forward). */
export function markUsed(state: AllocatorState, index: number): AllocatorState {
  if (index <= state.lastUsedIndex) return state;
  const next: AllocatorState = { ...state, lastUsedIndex: index };
  if (state.released) next.released = state.released.filter((i) => i > index);
  return next;
}

/**
 * Record that an issued, never-paid index was released (rule 3). The caller
 * guarantees the invoice is final, past its late-payment watch, unpaid and
 * empty on both sources. Bookkeeping only: the index still counts toward the
 * wallet's gap (rule 2) and is never reissued.
 *
 * Idempotent and strictly monotonic (REV-33): the only change it can make is
 * adding an issued index above the last used one to `released`. It never
 * removes anything, never moves `lastUsedIndex` or `nextIndex`, and a
 * re-delivered, late or out-of-order call returns the state unchanged.
 */
export function release(state: AllocatorState, index: number): AllocatorState {
  if (!Number.isInteger(index) || index <= state.lastUsedIndex || index >= state.nextIndex) return state;
  const released = state.released ?? [];
  if (released.includes(index)) return state;
  return { ...state, released: [...released, index].sort((a, b) => a - b) };
}

/**
 * What the chain sources say about an address (REV-32).
 * - `unused`: no history on any answering source.
 * - `unconfirmed`: some history, but not a confirmed payment that both sources
 *   agree on and that passed local proof (mempool-only, a single source's
 *   claim, a disagreement, or a proof that failed).
 * - `confirmed`: a confirmed payment both sources agree on, verified locally.
 */
export type AddressUse = 'unused' | 'unconfirmed' | 'confirmed';

/** Answers whether an address has ever appeared on chain or in the mempool. */
export interface AddressHistory {
  addressUse(address: string): Promise<AddressUse>;
}

export type IssueResult =
  | { ok: true; index: number; address: string; next: AllocatorState; skipped: number[] }
  | { ok: false; error: AllocationError; next: AllocatorState };

/**
 * Allocate an index, derive its address and confirm it has no history.
 * Indexes with history are skipped for good (never issued) and stay in the
 * run; only a confirmed, agreed, verified payment also marks the index used
 * (REV-32). At most MAX_SKIPS_PER_CALL per call; `onSkip` lets the caller
 * persist progress after each skip (CODE-14). Returns the new state to persist
 * in every case.
 */
export async function issueAddress(
  state: AllocatorState,
  derive: (index: number) => string,
  history: AddressHistory,
  onSkip?: (next: AllocatorState) => Promise<void>,
): Promise<IssueResult> {
  let current = state;
  const skipped: number[] = [];
  for (;;) {
    const r = allocate(current);
    if (!r.ok) return { ok: false, error: r.error, next: current };
    const address = derive(r.index);
    let use: AddressUse;
    try {
      use = await history.addressUse(address);
    } catch {
      return {
        ok: false,
        error: new AllocationError('HISTORY_CHECK_FAILED', 'Could not confirm the address is unused; try again shortly.'),
        next: current,
      };
    }
    if (use === 'unused') return { ok: true, index: r.index, address, next: r.next, skipped };
    skipped.push(r.index);
    current = use === 'confirmed' ? markUsed(r.next, r.index) : r.next;
    await onSkip?.(current);
    if (skipped.length >= MAX_SKIPS_PER_CALL) {
      return {
        ok: false,
        error: new AllocationError(
          'HISTORY_CHECK_FAILED',
          `Skipped ${skipped.length} addresses that were already used elsewhere; try again to continue.`,
        ),
        next: current,
      };
    }
  }
}
