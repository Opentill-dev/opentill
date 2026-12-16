import { describe, expect, it } from 'vitest';
import {
  checkRevealBudget,
  defaultStoreRevealBudget,
  DEFAULT_REVEAL_BUDGET_PER_SHOPPER,
  parseBudget,
  recordReveal,
  REVEAL_BUDGET_WINDOW_MS,
  type RevealRecord,
} from '../src/reveal-budget';

const HOUR = REVEAL_BUDGET_WINDOW_MS;
const budget = { perStore: 10, perShopper: 3 };

describe('reveal budgets (REV-30)', () => {
  it('defaults: half the wallet gap limit per store (at least 10), 5 per shopper', () => {
    expect(defaultStoreRevealBudget(20)).toBe(10);
    expect(defaultStoreRevealBudget(5)).toBe(10);
    expect(defaultStoreRevealBudget(100)).toBe(50);
    expect(defaultStoreRevealBudget(1000)).toBe(500);
    expect(DEFAULT_REVEAL_BUDGET_PER_SHOPPER).toBe(5);
  });

  it('a shopper is refused after perShopper reveals in the hour, with the time until the oldest expires', () => {
    let records: RevealRecord[] = [];
    for (const at of [0, 10 * 60_000, 20 * 60_000]) records = recordReveal(records, at, 'a');
    expect(checkRevealBudget(records, 30 * 60_000, 'a', budget)).toEqual({ ok: false, scope: 'shopper', retryAfterSeconds: 30 * 60 });
    expect(checkRevealBudget(records, 30 * 60_000, 'b', budget)).toEqual({ ok: true });
    // The oldest leaves the window.
    expect(checkRevealBudget(records, HOUR + 1, 'a', budget)).toEqual({ ok: true });
  });

  it('the store budget counts every shopper', () => {
    let records: RevealRecord[] = [];
    for (let i = 0; i < 10; i++) records = recordReveal(records, i * 1000, `s${i}`);
    expect(checkRevealBudget(records, 20_000, 'new', budget)).toMatchObject({ ok: false, scope: 'store' });
    expect(checkRevealBudget(records, HOUR + 5_000, 'new', budget)).toEqual({ ok: true });
  });

  it('records outside the window are dropped, so storage stays bounded by the store budget', () => {
    let records: RevealRecord[] = [];
    for (let i = 0; i < 50; i++) records = recordReveal(records, i * HOUR, 'a');
    expect(records).toHaveLength(1);
  });

  it('parseBudget accepts positive integers only', () => {
    expect(parseBudget('7', 3)).toBe(7);
    for (const bad of [undefined, '', '0', '-1', '1.5', 'abc']) expect(parseBudget(bad, 3)).toBe(3);
  });
});
