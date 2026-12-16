import { bip21 as coreBip21, satsToBtc as coreSatsToBtc } from '@opentill/core';
import { describe, expect, it } from 'vitest';
import { bip21Amount, buildBip21, satsToBtc } from '../src/shared/bip21';

describe('satsToBtc', () => {
  it('uses integer arithmetic with 8 decimals', () => {
    expect(satsToBtc(0)).toBe('0.00000000');
    expect(satsToBtc(1)).toBe('0.00000001');
    expect(satsToBtc(150_000)).toBe('0.00150000');
    expect(satsToBtc(100_000_000)).toBe('1.00000000');
    expect(satsToBtc(2_100_000_000_000_000)).toBe('21000000.00000000');
  });
  it('refuses non-integers and negatives', () => {
    expect(() => satsToBtc(1.5)).toThrow(RangeError);
    expect(() => satsToBtc(-1)).toThrow(RangeError);
    expect(() => satsToBtc(Number.NaN)).toThrow(RangeError);
  });
});

describe('buildBip21', () => {
  const addr = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';
  it('puts the amount in BTC without trailing zeros', () => {
    expect(buildBip21(addr, 150_000)).toBe(`bitcoin:${addr}?amount=0.0015`);
    expect(buildBip21(addr, 100_000_000)).toBe(`bitcoin:${addr}?amount=1`);
    expect(buildBip21(addr, 12_345)).toBe(`bitcoin:${addr}?amount=0.00012345`);
    expect(buildBip21(addr, 1)).toBe(`bitcoin:${addr}?amount=0.00000001`);
    expect(bip21Amount(1_000_000_000)).toBe('10');
  });
  it('omits the amount for zero', () => {
    expect(buildBip21(addr, 0)).toBe(`bitcoin:${addr}`);
  });
  it('refuses an address that would need escaping (no URI injection)', () => {
    expect(() => buildBip21('bc1q?amount=99&label=x', 1000)).toThrow(RangeError);
    expect(() => buildBip21('bc1q xyz', 1000)).toThrow(RangeError);
    expect(() => buildBip21('', 1000)).toThrow(RangeError);
  });
  it('is identical to what the worker builds (core bip21 / satsToBtc) over many amounts', () => {
    const amounts = [1, 9, 10, 99, 546, 1000, 10_000, 99_999, 150_000, 1_000_000, 12_345_678, 100_000_000, 100_000_001, 250_000_000, 2_100_000_000_000_000];
    for (const sats of amounts) {
      expect(buildBip21(addr, sats), String(sats)).toBe(coreBip21(addr, sats));
      expect(satsToBtc(sats)).toBe(coreSatsToBtc(sats));
    }
  });
});
