import { describe, expect, it } from 'vitest';
import { messageForError, offersAnotherMethod } from '../src/shared/errors';
import { messageKeys, setLocale, t } from '../src/shared/i18n';
import { parseShopperStatus, secondsLeft, viewFor, type ShopperStatus } from '../src/shared/status';

export const base: ShopperStatus = {
  invoiceId: '11111111-1111-4111-8111-111111111111', status: 'New', amount: '12.50', currency: 'USD',
  amountSats: 150_000, amountBtc: '0.00150000', paidSats: 0, dueSats: 150_000, dueBtc: '0.00150000',
  confirmations: 0, requiredConfirmations: 3, expiresAt: 2_000, now: 1_000, addressAssigned: false,
  paidLate: false, paidPartial: false, paymentReorged: false,
};
const s = (o: Partial<ShopperStatus>): ShopperStatus => ({ ...base, ...o });
const LEFT = 600;

describe('viewFor: manual approval (ADR 0013)', () => {
  it('a held invoice is never payable: a waiting view with no payment, countdown or amounts', () => {
    expect(viewFor(s({ approval: 'pending', amountSats: 0, dueSats: 0 }), LEFT)).toMatchObject({ id: 'held', tone: 'progress', showPayment: false, showCountdown: false, payable: false });
  });
  it('a held invoice whose hold ran out is shown as expired at once', () => {
    expect(viewFor(s({ approval: 'pending' }), 0)).toMatchObject({ id: 'expired', payable: false });
  });
  it('a declined invoice says the shop did not accept it', () => {
    expect(viewFor(s({ status: 'Invalid', approval: 'declined' }), LEFT)).toMatchObject({ id: 'declined', tone: 'danger', payable: false });
    expect(viewFor(s({ status: 'Invalid' }), LEFT).id).toBe('invalid');
  });
  it('the status body carries approval only as pending or declined, and refuses a value it does not know', () => {
    const raw = { ...base };
    expect(parseShopperStatus({ ...raw, approval: 'pending' })).toMatchObject({ approval: 'pending' });
    expect(parseShopperStatus({ ...raw, status: 'Invalid', approval: 'declined' })).toMatchObject({ approval: 'declined' });
    expect(parseShopperStatus(raw)).not.toHaveProperty('approval');
    for (const approval of ['approved', 'PENDING', '', 1, null, true]) expect(parseShopperStatus({ ...raw, approval }), String(approval)).toBeUndefined();
  });
});

describe('viewFor: every state', () => {
  it('New shows how to pay, with the countdown', () => {
    expect(viewFor(s({}), LEFT)).toMatchObject({ id: 'pay', showPayment: true, showCountdown: true, payable: true });
  });
  it('New whose clock ran out is shown as expired at once (before the server alarm)', () => {
    expect(viewFor(s({}), 0)).toMatchObject({ id: 'expired', showPayment: false, payable: false });
    expect(viewFor(s({}), -30).id).toBe('expired');
  });
  it('Seen is "payment detected", no address, no countdown', () => {
    expect(viewFor(s({ status: 'Seen', paidSats: 150_000, dueSats: 0 }), LEFT)).toMatchObject({ id: 'detected', tone: 'progress', showPayment: false, showCountdown: false });
  });
  it('Confirming shows the confirmations progress', () => {
    expect(viewFor(s({ status: 'Confirming', confirmations: 1 }), LEFT)).toMatchObject({ id: 'confirming', showProgress: true, showPayment: false });
  });
  it('Settled is success', () => {
    expect(viewFor(s({ status: 'Settled', confirmations: 3 }), 0)).toMatchObject({ id: 'settled', tone: 'success' });
  });
  it('Underpaid shows the remaining amount and the address only while time is left', () => {
    expect(viewFor(s({ status: 'Underpaid', paidSats: 50_000, dueSats: 100_000 }), LEFT)).toMatchObject({ id: 'underpaid', showPayment: true, showRemaining: true, payable: true });
    expect(viewFor(s({ status: 'Underpaid', paidSats: 50_000, dueSats: 100_000 }), 0)).toMatchObject({ id: 'partial', showPayment: false, payable: false, showCountdown: false });
  });
  it('Expired with nothing received is plainly expired', () => {
    expect(viewFor(s({ status: 'Expired' }), 0)).toMatchObject({ id: 'expired', showPayment: false });
  });
  it('a payment after expiry says contact the merchant and is never settled', () => {
    const v = viewFor(s({ status: 'Expired', paidSats: 150_000, dueSats: 0, paidLate: true }), 0);
    expect(v).toMatchObject({ id: 'late', tone: 'warning', showPayment: false, payable: false });
    expect(t(v.body)).toMatch(/contact the shop/i);
    expect(t(v.body)).toMatch(/not settled/i);
    expect(`${t(v.title)} ${t(v.body)}`).not.toMatch(/confirmed|thank you|received and/i);
  });
  it('expired with a partial payment also says contact the merchant', () => {
    const v = viewFor(s({ status: 'Expired', paidSats: 50_000, dueSats: 100_000, paidPartial: true }), 0);
    expect(v.id).toBe('partial');
    expect(t(v.body)).toMatch(/contact the shop/i);
    expect(viewFor(s({ status: 'Expired', paidSats: 50_000 }), 0).id).toBe('partial'); // even without the flag
  });
  it('PaymentReorged uses neutral wording: reviewing, no panic, no "settled"', () => {
    const v = viewFor(s({ status: 'Expired', paidSats: 150_000, dueSats: 0, paymentReorged: true }), 0);
    expect(v).toMatchObject({ id: 'reorged', tone: 'neutral', payable: false, showPayment: false });
    const text = `${t(v.title)} ${t(v.body)}`;
    expect(text).toMatch(/reviewing/i);
    expect(text).toMatch(/do not need to pay again/i);
    expect(text).not.toMatch(/reorg|fraud|double|stolen|failed|invalid|error|lost/i);
  });
  it('paymentReorged wins over paidLate', () => {
    expect(viewFor(s({ status: 'Expired', paidSats: 1, paymentReorged: true, paidLate: true }), 0).id).toBe('reorged');
  });
  it('Invalid is final and asks to contact the merchant', () => {
    const v = viewFor(s({ status: 'Invalid' }), LEFT);
    expect(v).toMatchObject({ id: 'invalid', tone: 'danger', showPayment: false, payable: false });
    expect(t(v.body)).toMatch(/contact the shop/i);
  });
  it('only New and Underpaid (with time) ever show an address', () => {
    for (const status of ['Seen', 'Confirming', 'Settled', 'Expired', 'Invalid'] as const) {
      expect(viewFor(s({ status }), LEFT).showPayment, status).toBe(false);
    }
  });
});

describe('secondsLeft', () => {
  it('counts down on the server clock, not the shopper clock', () => {
    const st = { expiresAt: 2_000, now: 1_000 };
    expect(secondsLeft(st, 5_000_000, 5_000_000)).toBe(1_000);
    expect(secondsLeft(st, 5_000_000, 5_030_000)).toBe(970);
    expect(secondsLeft(st, 5_000_000, 6_100_000)).toBeLessThan(0);
  });
  it('a shopper clock that jumps back does not extend the time', () => {
    expect(secondsLeft({ expiresAt: 2_000, now: 1_000 }, 5_000_000, 1_000)).toBe(1_000);
  });
});

describe('parseShopperStatus', () => {
  it('accepts the contract', () => {
    expect(parseShopperStatus(base)).toEqual(base);
  });
  it('rejects unknown statuses, missing, mistyped and negative fields, and non-objects', () => {
    expect(parseShopperStatus({ ...base, status: 'Weird' })).toBeUndefined();
    expect(parseShopperStatus({ ...base, paidSats: undefined })).toBeUndefined();
    expect(parseShopperStatus({ ...base, paidSats: '5' })).toBeUndefined();
    expect(parseShopperStatus({ ...base, dueSats: -1 })).toBeUndefined();
    expect(parseShopperStatus({ ...base, expiresAt: 1.5 })).toBeUndefined();
    expect(parseShopperStatus(null)).toBeUndefined();
    expect(parseShopperStatus('x')).toBeUndefined();
  });
  it('drops fields it does not know (nothing extra reaches the page)', () => {
    const parsed = parseShopperStatus({ ...base, storeId: 's1', address: 'bc1q', secret: 1 }) as unknown as Record<string, unknown>;
    expect(parsed.storeId).toBeUndefined();
    expect(parsed.address).toBeUndefined();
  });
});

describe('error wording', () => {
  it('429 onchain-unavailable is generic and offers another method (REV-24)', () => {
    const e = { kind: 'onchain-unavailable' } as const;
    expect(offersAnotherMethod(e)).toBe(true);
    const text = `${t(messageForError(e))} ${t('error.anotherMethod')}`;
    expect(text).toMatch(/temporarily unavailable/i);
    expect(text).toMatch(/another payment method/i);
    expect(text).not.toMatch(/gap|limit|wallet|index|xpub|run/i);
  });
  it('maps every error kind to a message', () => {
    for (const kind of ['not-found', 'onchain-unavailable', 'no-payment-method', 'not-payable', 'turnstile-required', 'turnstile-failed', 'turnstile-unavailable', 'address-unavailable', 'network'] as const) {
      expect(t(messageForError({ kind } as never)).length).toBeGreaterThan(5);
    }
    expect(t(messageForError({ kind: 'rate-limited', retryAfterMs: 1 }))).toMatch(/too many/i);
    expect(t(messageForError({ kind: 'unexpected', status: 500 }))).toMatch(/went wrong/i);
  });
});

describe('i18n', () => {
  it('fills placeholders and leaves unknown ones visible', () => {
    setLocale('en-GB');
    expect(t('status.confirming.progress', { confirmations: 1, required: 3 })).toBe('1 of 3 confirmations');
    expect(t('status.confirming.progress')).toBe('{confirmations} of {required} confirmations');
  });
  it('has no empty messages and falls back to English for unknown locales', () => {
    setLocale('xx');
    for (const k of messageKeys) expect(t(k).length, k).toBeGreaterThan(0);
  });
});

describe('stepsFor (the four-step track)', () => {
  it('maps each happy-path view to its step and hides the track elsewhere', async () => {
    const { stepsFor } = await import('../src/shared/status');
    expect(stepsFor('pay')).toEqual({ current: 0 });
    expect(stepsFor('underpaid')).toEqual({ current: 0 });
    expect(stepsFor('detected')).toEqual({ current: 1 });
    expect(stepsFor('confirming')).toEqual({ current: 2 });
    expect(stepsFor('settled')).toEqual({ current: 3 });
    for (const v of ['expired', 'late', 'partial', 'reorged', 'invalid'] as const) expect(stepsFor(v)).toBeUndefined();
  });
});

describe('unavailableKind', () => {
  it('groups the kill switch, no address and no wallet into one generic card', async () => {
    const { unavailableKind, offersAnotherMethod } = await import('../src/shared/errors');
    expect(unavailableKind({ kind: 'service-unavailable' })).toEqual({ retry: true });
    expect(unavailableKind({ kind: 'onchain-unavailable' })).toEqual({ retry: true });
    expect(unavailableKind({ kind: 'no-payment-method' })).toEqual({ retry: false });
    for (const kind of ['address-unavailable', 'network', 'turnstile-failed', 'not-payable'] as const) expect(unavailableKind({ kind })).toBeUndefined();
    expect(offersAnotherMethod({ kind: 'service-unavailable' })).toBe(true);
  });
});

describe('returnTo in the shopper status', () => {
  const base = {
    invoiceId: 'i', status: 'Settled', amount: '1', currency: 'BTC', amountSats: 1000, amountBtc: '0.00001', paidSats: 1000, dueSats: 0, dueBtc: '0',
    confirmations: 3, requiredConfirmations: 3, expiresAt: 1, now: 1, addressAssigned: true, paidLate: false, paidPartial: false, paymentReorged: false,
  };
  const good = { url: 'https://shop.example.com/thanks?o=1', host: 'shop.example.com', automatically: true };

  it('keeps a well-formed https return address', () => {
    expect(parseShopperStatus({ ...base, returnTo: good })?.returnTo).toEqual(good);
    expect(parseShopperStatus(base)).not.toHaveProperty('returnTo');
  });

  it.each([
    ['http', { ...good, url: 'http://shop.example.com/x' }],
    ['javascript', { ...good, url: 'javascript:alert(1)' }],
    ['credentials', { ...good, url: 'https://u:p@shop.example.com/x' }],
    ['a host that is not the URL host', { ...good, host: 'other.example.com' }],
    ['a missing flag', { url: good.url, host: good.host }],
    ['a text', good.url],
    ['null', null],
    ['too long', { ...good, url: `https://shop.example.com/${'a'.repeat(2000)}` }],
  ])('drops %s but keeps the rest of the status', (_n, returnTo) => {
    const s = parseShopperStatus({ ...base, returnTo });
    expect(s).toBeDefined();
    expect(s).not.toHaveProperty('returnTo');
  });
});
