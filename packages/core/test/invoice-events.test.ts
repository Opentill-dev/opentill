import { describe, expect, it } from 'vitest';
import { mayReleaseAddress, nextCheckAt, releasePending, MAX_BACKOFF_MS, webhookEventsFor } from '../src/invoice-events';
import { EXPIRY_GRACE_MS, newInvoice, toGreenfield, transition, type InvoiceState } from '../src/invoice-state';

const T0 = 1_700_000_000_000;
const EXP = T0 + 15 * 60_000;
const DAY = 86_400_000;
const inv = () => newInvoice({ amountSats: 100_000, expiresAt: EXP });
const obs = (totalSats: number, confirmations: number, final: boolean, at = T0 + 1000) =>
  ({ type: 'onchain_observed', totalSats, confirmations, final, at }) as const;

describe('webhookEventsFor', () => {
  it('emits ReceivedPayment then Processing, then Settled', () => {
    const seen = transition(inv(), obs(100_000, 0, false));
    expect(webhookEventsFor(inv(), seen).map((e) => e.type)).toEqual(['InvoiceReceivedPayment', 'InvoiceProcessing']);
    const settled = transition(seen, obs(100_000, 2, true));
    expect(webhookEventsFor(seen, settled)).toEqual([{ type: 'InvoiceSettled', data: { manuallyMarked: false, overPaid: false } }]);
  });

  it('a late payment is ReceivedPayment afterExpiration; expiry with nothing paid is Expired', () => {
    const expired = transition(inv(), { type: 'expire', at: EXP + EXPIRY_GRACE_MS });
    expect(webhookEventsFor(inv(), expired)).toEqual([{ type: 'InvoiceExpired', data: { partiallyPaid: false } }]);
    const late = transition(expired, obs(100_000, 0, false, EXP + 1000));
    expect(webhookEventsFor(expired, late)).toEqual([{ type: 'InvoiceReceivedPayment', data: { afterExpiration: true } }]);
  });

  it('CODE-11: settlement reversal emits InvoiceInvalid', () => {
    const settled = transition(inv(), obs(100_000, 2, true));
    const reversed = transition(settled, { type: 'onchain_dropped', at: T0 + 5000 });
    expect(webhookEventsFor(settled, reversed)).toEqual([{ type: 'InvoiceInvalid', data: { manuallyMarked: false } }]);
  });

  it('REV-22: a reorged settlement is InvoicePaymentReorged, never Settled-then-Expired', () => {
    const settled = transition(inv(), obs(100_000, 2, true));
    const reorged = transition(settled, { type: 'reorged', at: T0 + 5000 });
    expect(reorged).toMatchObject({ status: 'Expired', reviewReason: 'block-reorged' });
    expect(toGreenfield(reorged)).toEqual({ status: 'Expired', additionalStatus: 'PaymentReorged' });
    expect(webhookEventsFor(settled, reorged)).toEqual([{ type: 'InvoicePaymentReorged', data: { reviewRequired: true, partiallyPaid: true } }]);
    // The merchant's decision then reads as an ordinary Settled / Invalid event.
    const marked = transition(reorged, { type: 'mark', status: 'Settled', at: T0 + 9000 });
    expect(webhookEventsFor(reorged, marked)).toEqual([{ type: 'InvoiceSettled', data: { manuallyMarked: true, overPaid: false } }]);
    expect(webhookEventsFor(reorged, transition(reorged, { type: 'mark', status: 'Invalid', at: T0 + 9000 })).map((e) => e.type)).toEqual(['InvoiceInvalid']);
  });

  it('no change, no events', () => {
    expect(webhookEventsFor(inv(), inv())).toEqual([]);
  });
});

describe('nextCheckAt (CODE-03)', () => {
  const base = (state: InvoiceState, over: object = {}) => ({ now: T0, state, hasAddress: true, outboxPending: false, failures: 0, ...over });

  it('polls by status, never past the expiry of a New invoice', () => {
    expect(nextCheckAt(base(inv()))).toBe(T0 + 30_000);
    expect(nextCheckAt(base(inv(), { now: EXP + EXPIRY_GRACE_MS - 1000 }))).toBe(EXP + EXPIRY_GRACE_MS); // M-07: expiry waits out the grace
  });

  it('ADR 0008: without an address only expiry is scheduled, then nothing', () => {
    expect(nextCheckAt(base(inv(), { hasAddress: false }))).toBe(EXP + EXPIRY_GRACE_MS);
    const expired = transition(inv(), { type: 'expire', at: EXP + EXPIRY_GRACE_MS });
    expect(nextCheckAt(base(expired, { hasAddress: false, now: EXP }))).toBeUndefined();
  });

  it('CODE-03: failures back off exponentially, capped', () => {
    expect(nextCheckAt(base(inv(), { failures: 2 }))).toBe(Math.min(T0 + 120_000, EXP));
    const seen = transition(inv(), obs(100_000, 0, false));
    expect(nextCheckAt(base(seen, { failures: 30 }))).toBe(T0 + MAX_BACKOFF_MS);
  });

  it('CODE-03: a pending outbox is retried even when nothing else is watched', () => {
    const invalid = transition(inv(), { type: 'invalidate', reason: 'x' });
    expect(nextCheckAt(base(invalid))).toBeUndefined();
    expect(nextCheckAt(base(invalid, { outboxPending: true }))).toBe(T0 + 5_000);
    expect(nextCheckAt(base(invalid, { outboxPending: true, failures: 3 }))).toBe(T0 + 40_000);
  });

  it('CODE-11: Settled is watched until finalized', () => {
    const settled = transition(inv(), obs(100_000, 2, true));
    expect(nextCheckAt(base(settled, { settledAt: T0 }))).toBe(T0 + 600_000);
    expect(nextCheckAt(base(settled, { finalized: true }))).toBeUndefined();
    expect(nextCheckAt(base(settled, { settledAt: T0 - 15 * DAY }))).toBeUndefined();
  });

  it('CODE-06: Expired watch ends with the late window, or after 7 days with a payment under review', () => {
    const expired = transition(inv(), { type: 'expire', at: EXP + EXPIRY_GRACE_MS });
    expect(nextCheckAt(base(expired, { now: EXP + DAY - 1 }))).toBeDefined();
    expect(nextCheckAt(base(expired, { now: EXP + DAY + 1 }))).toBeUndefined();
    const late = transition(expired, obs(100_000, 0, false, EXP + 1000));
    expect(nextCheckAt(base(late, { now: EXP + 3 * DAY }))).toBeDefined();
    expect(nextCheckAt(base(late, { now: EXP + 8 * DAY }))).toBeUndefined();
  });
});

describe('mayReleaseAddress (REV-01)', () => {
  const expired = transition(inv(), { type: 'expire', at: EXP + EXPIRY_GRACE_MS });
  const invalid = transition(expired, { type: 'mark', status: 'Invalid', at: EXP + 1 });
  const END = EXP + DAY;
  const empty = (at: number) => ({ confirmedPayment: false, lastCheck: { at, status: 'unseen', degraded: false } });

  it('needs a final state, past the late watch, no confirmed payment and a fresh two-source "empty" check', () => {
    expect(mayReleaseAddress(expired, empty(END + 1), END + 1)).toBe(true);
    expect(mayReleaseAddress(invalid, empty(END + 1), END + 1)).toBe(true);
    expect(mayReleaseAddress(expired, empty(END), END)).toBe(false); // not past the watch
    expect(mayReleaseAddress(inv(), empty(END + 1), END + 1)).toBe(false); // not final
    expect(mayReleaseAddress(expired, { ...empty(END + 1), confirmedPayment: true }, END + 1)).toBe(false);
  });

  it('an old, errored, disagreeing, seen or single-source check never releases', () => {
    const f = (status: string, degraded = false, at = END + 1) => ({ confirmedPayment: false, lastCheck: { at, status, degraded } });
    expect(mayReleaseAddress(expired, { confirmedPayment: false }, END + 1)).toBe(false);
    expect(mayReleaseAddress(expired, f('unseen', false, END - 1), END + 1)).toBe(false); // checked inside the watch
    for (const status of ['unavailable', 'degraded-hold', 'disagree', 'seen', 'confirming', 'final']) {
      expect(mayReleaseAddress(expired, f(status), END + 1)).toBe(false);
    }
    expect(mayReleaseAddress(expired, f('unseen', true), END + 1)).toBe(false);
  });

  it('a payment seen but not confirmed (paidSats > 0) is never released', () => {
    const late = transition(expired, obs(100_000, 0, false, EXP + 1000));
    expect(mayReleaseAddress(late, empty(END + 1), END + 1)).toBe(false);
  });
});

describe('releasePending / nextCheckAt (REV-01)', () => {
  const expired = transition(inv(), { type: 'expire', at: EXP + EXPIRY_GRACE_MS });
  const END = EXP + DAY;
  const base = (over: object = {}) => ({ now: END + 10, state: expired, hasAddress: true, outboxPending: false, failures: 0, ...over });

  it('keeps checking after the watch only while the release is pending', () => {
    expect(nextCheckAt(base())).toBeUndefined();
    expect(nextCheckAt(base({ releasePending: true }))).toBe(END + 10 + 300_000);
    expect(nextCheckAt(base({ releasePending: true, now: END + 31 * DAY }))).toBeUndefined();
  });

  it('waits out the late watch for an Invalid invoice', () => {
    const invalid = transition(expired, { type: 'mark', status: 'Invalid', at: EXP + 1 });
    expect(nextCheckAt(base({ state: invalid, now: EXP + 5, releasePending: true }))).toBe(END + 1_000);
    expect(nextCheckAt(base({ state: invalid, now: EXP + 5 }))).toBeUndefined();
  });

  it('is pending only for an unpaid, unreleased, assigned, final invoice', () => {
    const f = { hasAddress: true };
    expect(releasePending(expired, f)).toBe(true);
    expect(releasePending(expired, { hasAddress: false })).toBe(false);
    expect(releasePending(expired, { ...f, released: true })).toBe(false);
    expect(releasePending(expired, { ...f, confirmedPayment: true })).toBe(false);
    expect(releasePending(inv(), f)).toBe(false);
  });
});
