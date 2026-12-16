import { describe, expect, it } from 'vitest';
import { bip21, MAX_METADATA_BYTES, parseInvoiceRequest, priceInSats, satsToBtc } from '../src/invoice-request';

const defaults = { currency: 'BTC', expirationMinutes: 15 };
const parse = (body: unknown) => parseInvoiceRequest(body, defaults);
const err = (body: unknown) => {
  const r = parse(body);
  return r.ok ? undefined : r.message;
};

describe('parseInvoiceRequest (CODE-05)', () => {
  it('accepts a minimal BTC request with store defaults', () => {
    expect(parse({ amount: '0.0015' })).toEqual({
      ok: true,
      value: { amount: '0.0015', currency: 'BTC', expirationMinutes: 15, metadata: {}, metadataJson: '{}' },
    });
    expect(parse({ amount: 12.5, currency: 'usd', checkout: { expirationMinutes: 60 }, metadata: { orderId: 'A1' } })).toMatchObject({
      ok: true, value: { amount: '12.5', currency: 'USD', expirationMinutes: 60, metadataJson: '{"orderId":"A1"}' },
    });
  });

  it.each([
    ['"abc"', 'abc'],
    ['negative', -5],
    ['zero', 0],
    ['1e9 (never expires)', 1e9],
    ['fractional', 1.5],
    ['1441', 1441],
  ])('CODE-05: rejects expirationMinutes %s', (_n, minutes) => {
    expect(err({ amount: '1', checkout: { expirationMinutes: minutes } })).toMatch(/expirationMinutes/);
  });

  it('CODE-05: rejects oversized metadata and non-object metadata', () => {
    expect(err({ amount: '1', metadata: { blob: 'x'.repeat(MAX_METADATA_BYTES) } })).toMatch(/metadata must be at most/);
    expect(err({ amount: '1', metadata: [1, 2] })).toMatch(/metadata must be an object/);
    expect(err({ amount: '1', metadata: 'str' })).toMatch(/metadata must be an object/);
  });

  it('CODE-05: rejects a 400-digit amount and amounts above 21e14 sats', () => {
    expect(err({ amount: '9'.repeat(400) })).toMatch(/plain decimal/);
    expect(err({ amount: '21000001' })).toMatch(/21 million/);
    expect(err({ amount: '2100000000000001', currency: 'SATS' })).toMatch(/21 million/);
  });

  it('CODE-05: rejects dust amounts', () => {
    expect(err({ amount: '545', currency: 'SATS' })).toMatch(/at least 546/);
    expect(parse({ amount: '546', currency: 'SATS' }).ok).toBe(true);
  });

  it('CODE-05: rejects a non-string currency (was a TypeError -> 500)', () => {
    expect(err({ amount: '1', currency: 42 })).toMatch(/currency/);
    expect(err({ amount: '1', currency: 'DOLLARS' })).toMatch(/currency/);
  });

  it('CODE-22: rejects hex, exponent and other non-decimal fiat amounts', () => {
    for (const amount of ['0x10', '1e3', ' ', '1.123456789', '01', '-1', 'Infinity']) {
      expect(err({ amount, currency: 'USD' })).toBeDefined();
    }
  });

  it('rejects a missing amount and a non-object body', () => {
    expect(err({})).toMatch(/amount is required/);
    expect(err(null)).toMatch(/JSON object/);
  });

  it('CODE-17: clamps an out-of-range store default expiration', () => {
    const r = parseInvoiceRequest({ amount: '1' }, { currency: 'BTC', expirationMinutes: -5 });
    expect(r.ok && r.value.expirationMinutes).toBe(15);
  });
});

describe('pricing', () => {
  it('converts BTC, SATS and fiat with a rate', () => {
    expect(priceInSats('0.0015', 'BTC')).toEqual({ ok: true, value: 150_000 });
    expect(priceInSats('1000', 'SATS')).toEqual({ ok: true, value: 1000 });
    expect(priceInSats('50', 'USD', 100_000)).toEqual({ ok: true, value: 50_000 });
    expect(priceInSats('50', 'USD')).toMatchObject({ ok: false, message: 'no rate for USD' });
    expect(priceInSats('0.01', 'USD', 100_000)).toMatchObject({ ok: false });
  });

  it('formats BTC and BIP21', () => {
    expect(satsToBtc(150_000)).toBe('0.00150000');
    expect(bip21('bc1qx', 150_000)).toBe('bitcoin:bc1qx?amount=0.0015');
    expect(bip21('bc1qx', 1_000_000_000)).toBe('bitcoin:bc1qx?amount=10');
  });
});
