import { describe, expect, it } from 'vitest';
import { newInvoice, toGreenfield, transition, type InvoiceState } from '@opentill/core';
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
    const s = (status: string) => saleStatus({ status, additionalStatus: 'None' });
    expect(s('New')).toEqual({ text: 'Waiting for payment', tone: 'waiting' });
    expect(s('Processing').tone).toBe('seen');
    expect(s('Settled')).toEqual({ text: 'Paid', tone: 'paid' });
    expect(s('Invalid').tone).toBe('bad');
  });
  // The states come from the core, not typed by hand: the screen once looked for a name the server never sends.
  it('never says nothing was paid when money arrived', () => {
    const now = Date.UTC(2026, 11, 24);
    const open = newInvoice({ amountSats: 100_000, expiresAt: now + 900_000 });
    const pay = (s: InvoiceState, totalSats: number, at: number, final = false) =>
      transition(s, { type: 'onchain_observed', totalSats, confirmations: final ? 2 : 0, final, at });
    const expire = (s: InvoiceState) => transition(s, { type: 'expire', at: now + 1_000_000 });
    const text = (s: InvoiceState) => saleStatus(toGreenfield(s)).text;

    expect(text(pay(open, 50_000, now))).toMatch(/^Partial payment received/);
    expect(text(expire(pay(open, 50_000, now)))).toMatch(/^Expired after a partial payment/);
    expect(text(pay(expire(open), 100_000, now + 1_100_000, true))).toMatch(/^Payment seen, but too late/);
    expect(text(transition(pay(open, 100_000, now, true), { type: 'reorged', at: now }))).toMatch(/^The payment was undone/);
    expect(text(expire(open))).toMatch(/^Expired, no payment seen/);
    expect(saleStatus({ ...toGreenfield(expire(open)), verificationNote: 'sources down' }).text).toMatch(/could not be checked/);
  });
});
