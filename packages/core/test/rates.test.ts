import { describe, expect, it } from 'vitest';
import { combineRates, parseCoinbaseRates, parseMempoolPrices, parseStoredRate } from '../src/rates';

const NOW = 1_700_000_000_000;

describe('stored rates (CODE-13, RATE-01)', () => {
  const stored = (over: object) => JSON.stringify({ rate: 100_000, sources: ['a', 'b'], fetchedAt: NOW - 60_000, ...over });

  it('accepts a fresh rate', () => {
    expect(parseStoredRate(stored({}), NOW)).toMatchObject({ ok: true, value: { rate: 100_000 } });
  });

  it('CODE-13: refuses a stale rate', () => {
    expect(parseStoredRate(stored({ fetchedAt: NOW - 11 * 60_000 }), NOW)).toEqual({ ok: false, message: 'rate is stale' });
  });

  it('CODE-13: refuses a bare number without a timestamp (the old format)', () => {
    expect(parseStoredRate('98000', NOW).ok).toBe(false);
    expect(parseStoredRate(null, NOW).ok).toBe(false);
    expect(parseStoredRate('{', NOW).ok).toBe(false);
    expect(parseStoredRate(stored({ rate: -1 }), NOW).ok).toBe(false);
    expect(parseStoredRate(stored({ fetchedAt: NOW + 3_600_000 }), NOW).ok).toBe(false);
  });
});

describe('combineRates', () => {
  it('needs two sources within 2%', () => {
    expect(combineRates([{ source: 'a', rate: 100 }, { source: 'b', rate: 101 }], NOW)).toEqual({
      rate: 100.5, sources: ['a', 'b'], fetchedAt: NOW,
    });
    expect(combineRates([{ source: 'a', rate: 100 }, { source: 'b', rate: undefined }], NOW)).toBeUndefined();
    expect(combineRates([{ source: 'a', rate: 100 }, { source: 'b', rate: 110 }], NOW)).toBeUndefined();
  });

  it('parses source formats defensively', () => {
    expect(parseMempoolPrices({ time: 1, USD: 98000, EUR: 'x', usd: 1 })).toEqual({ USD: 98000 });
    expect(parseCoinbaseRates({ data: { currency: 'BTC', rates: { USD: '98000.5', EUR: 'abc' } } })).toEqual({ USD: 98000.5 });
    expect(parseCoinbaseRates({ data: { currency: 'ETH', rates: { USD: '1' } } })).toEqual({});
    expect(parseMempoolPrices(null)).toEqual({});
  });
});
