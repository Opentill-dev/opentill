import { describe, expect, it } from 'vitest';
import { formatCountdown, formatPrice, formatSats, isFiatCurrency } from '../src/shared/format';

describe('formatting', () => {
  it('formats sats with grouping', () => {
    expect(formatSats(150_000, 'en-US')).toBe('150,000');
    expect(formatSats(0, 'en-US')).toBe('0');
    expect(formatSats(21_000_000_00000000, 'en-US')).toBe('2,100,000,000,000,000');
  });
  it('formats fiat prices by currency and locale', () => {
    expect(formatPrice('12.5', 'USD', 'en-US')).toBe('$12.50');
    expect(formatPrice('12.50', 'EUR', 'de-DE')).toBe('12,50 €');
    expect(formatPrice('1000', 'JPY', 'en-US')).toBe('¥1,000');
  });
  it('shows BTC and SATS quotes as such, and unknown codes plainly', () => {
    expect(formatPrice('0.0015', 'BTC')).toBe('0.0015 BTC');
    expect(formatPrice('150000', 'SATS', 'en-US')).toBe('150,000 sats');
    expect(formatPrice('5', 'ZZZ_X')).toBe('5 ZZZ_X');
    expect(formatPrice('abc', 'USD')).toBe('abc USD');
  });
  it('knows which quotes are fiat', () => {
    expect(isFiatCurrency('USD')).toBe(true);
    expect(isFiatCurrency('BTC')).toBe(false);
    expect(isFiatCurrency('SATS')).toBe(false);
  });
  it('formats the countdown, never negative', () => {
    expect(formatCountdown(899)).toBe('14:59');
    expect(formatCountdown(59.9)).toBe('0:59');
    expect(formatCountdown(0)).toBe('0:00');
    expect(formatCountdown(-5)).toBe('0:00');
    expect(formatCountdown(3723)).toBe('1:02:03');
  });
});
