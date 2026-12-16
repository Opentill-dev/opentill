/**
 * Reveal budgets (REV-30, ADR 0005 "Residual risk").
 *
 * Addresses are never reused, so an abandoned reveal keeps its slot inside the
 * wallet gap limit until a payment confirms past it. A burst of reveals that
 * are never paid can therefore use up the limit (the lockout of REV-16/REV-30).
 * The limit itself stays a hard ceiling; these budgets make burning it slow and
 * visible. Both are sliding one-hour windows over the reveals actually issued:
 *
 * - per store: default half the wallet gap limit, at least 10 per hour, so
 *   burning the whole limit takes at least two hours of sustained abuse;
 * - per shopper (a hash of the client IP): default 5 per hour.
 *
 * Pure: the caller keeps the records (the store's allocator object) and
 * persists the result.
 */

export const REVEAL_BUDGET_WINDOW_MS = 60 * 60 * 1000;
export const DEFAULT_REVEAL_BUDGET_PER_SHOPPER = 5;
export const MIN_REVEAL_BUDGET_PER_STORE = 10;

export interface RevealRecord {
  at: number;
  /** Opaque shopper key (a hash of the client address), never the address itself. */
  shopper: string;
}

export interface RevealBudget {
  perStore: number;
  perShopper: number;
}

/** Store budget when none is configured: half the limit, at least 10, per hour. */
export const defaultStoreRevealBudget = (walletGapLimit: number): number =>
  Math.max(MIN_REVEAL_BUDGET_PER_STORE, Math.ceil(walletGapLimit / 2));

/** A positive integer from an env var, or the fallback. */
export function parseBudget(value: string | undefined, fallback: number): number {
  const n = value === undefined ? NaN : Number(value);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

export type RevealBudgetDecision =
  | { ok: true }
  | { ok: false; scope: 'store' | 'shopper'; retryAfterSeconds: number };

const inWindow = (records: readonly RevealRecord[], now: number): RevealRecord[] =>
  records.filter((r) => r.at > now - REVEAL_BUDGET_WINDOW_MS);

function retryAfter(matching: readonly RevealRecord[], budget: number, now: number): number {
  const sorted = [...matching].sort((a, b) => a.at - b.at);
  // The record whose expiry brings the count back under the budget.
  const gate = sorted[sorted.length - budget]!;
  return Math.max(1, Math.ceil((gate.at + REVEAL_BUDGET_WINDOW_MS - now) / 1000));
}

/** Whether one more reveal for `shopper` fits both budgets. */
export function checkRevealBudget(records: readonly RevealRecord[], now: number, shopper: string, budget: RevealBudget): RevealBudgetDecision {
  const live = inWindow(records, now);
  const mine = live.filter((r) => r.shopper === shopper);
  if (mine.length >= budget.perShopper) return { ok: false, scope: 'shopper', retryAfterSeconds: retryAfter(mine, budget.perShopper, now) };
  if (live.length >= budget.perStore) return { ok: false, scope: 'store', retryAfterSeconds: retryAfter(live, budget.perStore, now) };
  return { ok: true };
}

/** The records to keep after a reveal was issued: the window's, plus this one. */
export function recordReveal(records: readonly RevealRecord[], now: number, shopper: string): RevealRecord[] {
  return [...inWindow(records, now), { at: now, shopper }];
}
