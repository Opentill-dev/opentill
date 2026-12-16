// Polling schedule: fast while a shopper is waiting to pay, slower once a payment is
// seen, slow for end states (they can still change: a late payment, a reorg review),
// exponential backoff with jitter on errors, slower in a hidden tab, and a hard stop.
import type { InvoiceStatus } from './status';

export const BASE_DELAY_MS: Readonly<Record<InvoiceStatus, number>> = {
  New: 5_000,
  Underpaid: 5_000,
  Seen: 10_000,
  Confirming: 20_000,
  Settled: 60_000,
  Expired: 60_000,
  Invalid: 120_000,
};
/** Poll interval while an invoice waits for the shop's decision. */
export const HELD_DELAY_MS = 15_000;
export const MAX_ERROR_DELAY_MS = 120_000;
/** A status request with no answer after this long counts as a failed poll (audit W-07). */
export const STATUS_TIMEOUT_MS = 15_000;
export const HIDDEN_MIN_DELAY_MS = 30_000;
/** Stop polling a page left open this long (the shopper can reload). */
export const MAX_POLL_AGE_MS = 12 * 60 * 60 * 1000;

export interface DelayInput {
  /** Last known status; undefined before the first answer. */
  status: InvoiceStatus | undefined;
  /** Consecutive failed polls (0 after a success). */
  failures: number;
  hidden: boolean;
  /** The invoice is held for the shop's approval (ADR 0013): it can wait for days, so it is polled less often. */
  held?: boolean;
  /** Server's Retry-After for a 429, in ms. */
  retryAfterMs?: number | undefined;
  /** 0..1, injectable for tests. */
  random?: number;
}

/** Delay before the next poll, in ms. */
export function nextDelay(i: DelayInput): number {
  const random = i.random ?? Math.random();
  let delay: number;
  if (i.failures > 0) {
    // 2s, 4s, 8s ... capped, plus up to 25% jitter so tabs do not retry in lockstep.
    delay = Math.min(MAX_ERROR_DELAY_MS, 2_000 * 2 ** (i.failures - 1));
    delay += delay * 0.25 * random;
  } else {
    delay = i.held ? HELD_DELAY_MS : BASE_DELAY_MS[i.status ?? 'New'];
    delay += delay * 0.1 * random;
  }
  if (i.retryAfterMs !== undefined) delay = Math.max(delay, i.retryAfterMs);
  if (i.hidden) delay = Math.max(delay, HIDDEN_MIN_DELAY_MS);
  return Math.round(delay);
}
