import { describe, expect, it } from 'vitest';
import { BASE_DELAY_MS, HIDDEN_MIN_DELAY_MS, MAX_ERROR_DELAY_MS, nextDelay } from '../src/shared/poll';

describe('nextDelay', () => {
  it('polls fast while waiting for payment and slower as things settle', () => {
    const d = (status: Parameters<typeof nextDelay>[0]['status']) => nextDelay({ status, failures: 0, hidden: false, random: 0 });
    expect(d('New')).toBe(5_000);
    expect(d('Underpaid')).toBe(5_000);
    expect(d('Seen')).toBeGreaterThan(d('New'));
    expect(d('Confirming')).toBeGreaterThan(d('Seen'));
    expect(d('Settled')).toBe(60_000);
    expect(d('Expired')).toBe(60_000);
    expect(d('Invalid')).toBe(120_000);
    expect(d(undefined)).toBe(BASE_DELAY_MS.New);
  });
  it('backs off exponentially on errors, capped, with jitter', () => {
    const e = (failures: number, random = 0) => nextDelay({ status: 'New', failures, hidden: false, random });
    expect([1, 2, 3, 4].map((n) => e(n))).toEqual([2_000, 4_000, 8_000, 16_000]);
    expect(e(20)).toBe(MAX_ERROR_DELAY_MS);
    expect(e(3, 1)).toBe(10_000); // +25%
    expect(e(3, 0.5)).toBeGreaterThan(e(3, 0));
  });
  it('never polls a hidden tab faster than the floor', () => {
    expect(nextDelay({ status: 'New', failures: 0, hidden: true, random: 0 })).toBe(HIDDEN_MIN_DELAY_MS);
    expect(nextDelay({ status: 'Invalid', failures: 0, hidden: true, random: 0 })).toBe(120_000);
  });
  it('honours Retry-After', () => {
    expect(nextDelay({ status: 'New', failures: 1, hidden: false, retryAfterMs: 45_000, random: 0 })).toBe(45_000);
    expect(nextDelay({ status: 'New', failures: 1, hidden: false, retryAfterMs: 500, random: 0 })).toBe(2_000);
  });
  it('stays under the status rate limit of 120 requests per minute with one tab by a wide margin', () => {
    expect(60_000 / nextDelay({ status: 'New', failures: 0, hidden: false, random: 0 })).toBeLessThanOrEqual(12);
  });
});
