// Manual approval (ADR 0013) in the pure state machine and the event mapping.
import { describe, expect, it } from 'vitest';
import { nextCheckAt, webhookEventsFor } from '../src/invoice-events';
import { approvalStatus, DECLINED_REASON, EXPIRY_GRACE_MS, manualMarkingOptions, newInvoice, toGreenfield, transition, type InvoiceState } from '../src/invoice-state';

const T0 = 1_700_000_000_000;
const HOLD_END = T0 + 72 * 3_600_000;
const held = (): InvoiceState => newInvoice({ amountSats: 100_000, expiresAt: HOLD_END, awaitingApproval: true });
const plain = (): InvoiceState => newInvoice({ amountSats: 100_000, expiresAt: HOLD_END });
const approve = (s: InvoiceState, o: Partial<{ amountSats: number; expiresAt: number; at: number }> = {}) =>
  transition(s, { type: 'approve', amountSats: 120_000, expiresAt: T0 + 3_600_000 + 15 * 60_000, at: T0 + 3_600_000, ...o });
const obs = (totalSats: number, confirmations: number, final: boolean, at: number) => ({ type: 'onchain_observed', totalSats, confirmations, final, at }) as const;

describe('a held invoice', () => {
  it('is New, pending, and looks like any New invoice to a Greenfield client', () => {
    const s = held();
    expect(s).toMatchObject({ status: 'New', approval: 'pending', expiresAt: HOLD_END });
    expect(approvalStatus(s)).toBe('pending');
    expect(toGreenfield(s)).toEqual({ status: 'New', additionalStatus: 'None' });
    expect(plain()).not.toHaveProperty('approval');
    expect(approvalStatus(plain())).toBeUndefined();
  });

  it('accepts no payment, however it is observed, and nothing else moves it', () => {
    const s = held();
    for (const e of [obs(100_000, 0, false, T0 + 1000), obs(100_000, 3, true, T0 + 1000), { type: 'lightning_paid', amountSats: 100_000, at: T0 + 1000 }, { type: 'onchain_dropped', at: T0 + 1000 }, { type: 'reorged', at: T0 + 1000 }, { type: 'mark', status: 'Settled', at: T0 + 1000 }] as const) {
      expect(transition(s, e, { lightning: true }), e.type).toEqual(s);
    }
  });

  it('expires at the end of the hold, with nothing paid, and then reports as expired', () => {
    expect(transition(held(), { type: 'expire', at: HOLD_END + EXPIRY_GRACE_MS - 1 })).toEqual(held());
    const expired = transition(held(), { type: 'expire', at: HOLD_END + EXPIRY_GRACE_MS });
    expect(expired).toMatchObject({ status: 'Expired', paidSats: 0 });
    expect(approvalStatus(expired)).toBe('expired');
    expect(toGreenfield(expired)).toEqual({ status: 'Expired', additionalStatus: 'None' });
    // an expired hold can no longer be approved or declined, marked, or paid late: it never had an address
    expect(manualMarkingOptions(expired)).toEqual([]);
    for (const status of ['Settled', 'Invalid'] as const) expect(transition(expired, { type: 'mark', status, at: HOLD_END + 1 })).toEqual(expired);
    expect(transition(expired, obs(100_000, 3, true, HOLD_END + 1000))).toEqual(expired);
    expect(transition(expired, obs(100_000, 0, false, HOLD_END + 1000))).toEqual(expired);
    expect(approve(expired, { at: HOLD_END + 1 })).toEqual(expired);
    expect(transition(expired, { type: 'decline', at: HOLD_END + 1 })).toEqual(expired);
  });

  it('is polled only for its expiry, not for payments (it has no address)', () => {
    const at = nextCheckAt({ now: T0, state: held(), hasAddress: false, outboxPending: false, failures: 0 });
    expect(at).toBe(HOLD_END + EXPIRY_GRACE_MS);
  });
});

describe('approving', () => {
  it('sets the amount and a fresh expiry at that moment and makes it an ordinary invoice', () => {
    const s = approve(held());
    expect(s).toMatchObject({ status: 'New', approval: 'approved', amountSats: 120_000, expiresAt: T0 + 3_600_000 + 15 * 60_000 });
    expect(approvalStatus(s)).toBe('approved');
    expect(toGreenfield(s)).toEqual({ status: 'New', additionalStatus: 'None' });
    // from here it settles like any invoice
    const paid = transition(transition(s, obs(120_000, 0, false, T0 + 3_700_000)), obs(120_000, 2, true, T0 + 3_800_000));
    expect(paid.status).toBe('Settled');
  });

  it('only works once, only while pending, only inside the hold and with a sane amount and expiry', () => {
    const approved = approve(held());
    expect(approve(approved, { amountSats: 1_000 })).toEqual(approved);
    expect(approve(plain())).toEqual(plain()); // nothing to approve
    expect(approve(held(), { at: HOLD_END })).toEqual(held()); // hold is over
    for (const amountSats of [0, -5, 1.5, Number.NaN]) expect(approve(held(), { amountSats })).toEqual(held());
    for (const expiresAt of [T0 + 3_600_000, T0, Number.NaN, 1.5e15]) expect(approve(held(), { expiresAt })).toEqual(held());
  });

  it('is announced once, with whether the price changed', () => {
    expect(webhookEventsFor(held(), approve(held()))).toEqual([{ type: 'InvoiceApproved', data: { amountChanged: true } }]);
    expect(webhookEventsFor(held(), approve(held(), { amountSats: 100_000 }))).toEqual([{ type: 'InvoiceApproved', data: { amountChanged: false } }]);
    const a = approve(held());
    expect(webhookEventsFor(a, approve(a))).toEqual([]);
    expect(webhookEventsFor(plain(), plain())).toEqual([]);
  });
});

describe('declining', () => {
  it('makes the invoice Invalid, marked, with its own reason, and says so in the one InvoiceInvalid event', () => {
    const s = transition(held(), { type: 'decline', at: T0 + 1000 });
    expect(s).toMatchObject({ status: 'Invalid', invalidReason: DECLINED_REASON, manuallyMarked: true });
    expect(approvalStatus(s)).toBe('declined');
    expect(toGreenfield(s)).toEqual({ status: 'Invalid', additionalStatus: 'Marked' });
    expect(webhookEventsFor(held(), s)).toEqual([{ type: 'InvoiceInvalid', data: { manuallyMarked: true, declined: true } }]);
    expect(manualMarkingOptions(s)).toEqual([]);
  });

  it('is final: nothing approves, pays or changes a declined invoice', () => {
    const s = transition(held(), { type: 'decline', at: T0 + 1000 });
    expect(approve(s)).toEqual(s);
    expect(transition(s, obs(100_000, 3, true, T0 + 2000))).toEqual(s);
    expect(transition(s, { type: 'decline', at: T0 + 3000 })).toEqual(s);
  });

  it('cannot decline an invoice that is not held (an approved or ordinary one)', () => {
    expect(transition(approve(held()), { type: 'decline', at: T0 + 4_000_000 })).toEqual(approve(held()));
    expect(transition(plain(), { type: 'decline', at: T0 + 1000 })).toEqual(plain());
  });

  it('an ordinary invalidation still has no declined flag', () => {
    const s = transition(plain(), { type: 'invalidate', reason: 'x' });
    expect(webhookEventsFor(plain(), s)).toEqual([{ type: 'InvoiceInvalid', data: { manuallyMarked: false } }]);
  });
});
