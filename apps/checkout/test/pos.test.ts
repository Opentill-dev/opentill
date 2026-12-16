import { describe, expect, it } from 'vitest';
import { decimalsFor, pressKey, saleStatus } from '../src/dashboard/pos';

const type = (keys: string, d = 2) => [...keys].reduce((a, k) => pressKey(a, k === '<' ? 'back' : k, d), '');

describe('keypad', () => {
  it('builds amounts and limits decimals', () => {
    expect(type('450')).toBe('450');
    expect(type('4.507')).toBe('4.50');
    expect(type('.5')).toBe('0.5');
    expect(type('007')).toBe('7');
    expect(type('1.2.3')).toBe('1.23');
    expect(type('12<<')).toBe('');
    expect(type('1.5', 0)).toBe('15');
    expect(type('0.12345678912', 8)).toBe('0.12345678');
    expect(type('1234567890123')).toBe('123456789');
  });
  it('knows the decimals per currency', () => {
    expect([decimalsFor('USD'), decimalsFor('BTC'), decimalsFor('SATS')]).toEqual([2, 8, 0]);
  });
});

describe('sale status', () => {
  it('reads plainly for the cashier', () => {
    const s = (status: string, additionalStatus = 'None') => saleStatus({ status, additionalStatus });
    expect(s('New')).toEqual({ text: 'Waiting for payment', tone: 'waiting' });
    expect(s('Processing').tone).toBe('seen');
    expect(s('Settled')).toEqual({ text: 'Paid', tone: 'paid' });
    expect(s('Expired').text).toBe('Expired, nothing was paid');
    expect(s('Expired', 'PaidPartially').text).toContain('partial payment');
    expect(s('Invalid').tone).toBe('bad');
  });
});
