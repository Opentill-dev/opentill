import { describe, expect, it } from 'vitest';
import {
  EXPIRY_GRACE_MS,
  manualMarkingOptions,
  newInvoice,
  seenDeadline,
  toGreenfield,
  transition,
  type InvoiceState,
} from '../src/invoice-state';

const T0 = 1_700_000_000_000;
const EXP = T0 + 15 * 60_000;
const DAY = 24 * 60 * 60_000;
const inv = (): InvoiceState => newInvoice({ amountSats: 100_000, expiresAt: EXP });

const obs = (totalSats: number, confirmations: number, final: boolean, at = T0 + 1000) =>
  ({ type: 'onchain_observed', totalSats, confirmations, final, at }) as const;

describe('on-chain happy path', () => {
  it('New -> Seen -> Confirming -> Settled', () => {
    let s = transition(inv(), obs(100_000, 0, false));
    expect(s.status).toBe('Seen');
    expect(toGreenfield(s)).toEqual({ status: 'Processing', additionalStatus: 'None' });
    s = transition(s, obs(100_000, 1, false));
    expect(s.status).toBe('Confirming');
    s = transition(s, obs(100_000, 2, true));
    expect(s.status).toBe('Settled');
    expect(toGreenfield(s)).toEqual({ status: 'Settled', additionalStatus: 'None' });
  });

  it('settled is terminal', () => {
    const s = transition(inv(), obs(100_000, 6, true));
    expect(transition(s, { type: 'invalidate', reason: 'x' })).toBe(s);
    expect(transition(s, { type: 'expire', at: EXP + 1 })).toBe(s);
  });

  it('overpayment settles as PaidOver', () => {
    const s = transition(inv(), obs(120_000, 6, true));
    expect(toGreenfield(s)).toEqual({ status: 'Settled', additionalStatus: 'PaidOver' });
  });
});

describe('underpayment', () => {
  it('within 0.5% tolerance counts as paid', () => {
    expect(transition(inv(), obs(99_500, 0, false)).status).toBe('Seen');
  });

  it('below tolerance is Underpaid -> Greenfield New + PaidPartial', () => {
    const s = transition(inv(), obs(99_499, 0, false));
    expect(s.status).toBe('Underpaid');
    expect(toGreenfield(s)).toEqual({ status: 'New', additionalStatus: 'PaidPartial' });
  });

  it('topping up an Underpaid invoice completes it', () => {
    let s = transition(inv(), obs(50_000, 0, false));
    s = transition(s, obs(100_000, 0, false));
    expect(s.status).toBe('Seen');
  });

  it('Underpaid expires as Expired + PaidPartial', () => {
    let s = transition(inv(), obs(50_000, 0, false));
    s = transition(s, { type: 'expire', at: EXP + EXPIRY_GRACE_MS });
    expect(toGreenfield(s)).toEqual({ status: 'Expired', additionalStatus: 'PaidPartial' });
  });
});

describe('expiry and late payments', () => {
  it('M-06: a late payment under review that is double-spent leaves the review with nothing paid', () => {
    let s = transition(inv(), { type: 'expire', at: EXP + EXPIRY_GRACE_MS });
    s = transition(s, obs(100_000, 0, false, EXP + 10 * 60_000));
    expect(s).toMatchObject({ status: 'Expired', paidSats: 100_000, paidLate: true, reviewReason: 'paid-late' });
    s = transition(s, { type: 'onchain_dropped', at: EXP + 20 * 60_000 });
    expect(s).toMatchObject({ status: 'Expired', paidSats: 0, paidLate: false, paidPartial: false });
    expect(s.reviewReason).toBeUndefined();
    expect(toGreenfield(s)).toEqual({ status: 'Expired', additionalStatus: 'None' });
  });

  it('M-07: a payment first seen within the 60 s grace after expiry is on time (the cron checked in between)', () => {
    let s = transition(inv(), { type: 'expire', at: EXP + 30_000 }); // a check between expiry and the end of the grace
    expect(s.status).toBe('New');
    s = transition(s, { type: 'onchain_observed', totalSats: 150_000, confirmations: 0, final: false, at: EXP + 59_000 });
    expect(s.status).toBe('Seen');
    expect(s.reviewReason).toBeUndefined();
    // seen after the grace: late, review
    const late = transition(transition(inv(), { type: 'expire', at: EXP + EXPIRY_GRACE_MS }), { type: 'onchain_observed', totalSats: 150_000, confirmations: 0, final: false, at: EXP + 61_000 });
    expect(late).toMatchObject({ status: 'Expired', paidLate: true, reviewReason: 'paid-late' });
  });

  it('expire before expiresAt is ignored; after, New -> Expired', () => {
    expect(transition(inv(), { type: 'expire', at: EXP + EXPIRY_GRACE_MS - 1 }).status).toBe('New');
    expect(transition(inv(), { type: 'expire', at: EXP + EXPIRY_GRACE_MS }).status).toBe('Expired');
  });

  it('a payment in flight does not expire before the Seen deadline', () => {
    const s = transition(inv(), obs(100_000, 0, false));
    expect(transition(s, { type: 'expire', at: EXP + 1 }).status).toBe('Seen');
    expect(transition(s, { type: 'expire', at: EXP + 2 * 60 * 60_000 - 1 }).status).toBe('Seen');
  });

  it('CODE-06: a Seen invoice expires at the Seen deadline and waits for review (audit reproduction)', () => {
    const s = transition(inv(), obs(100_000, 0, false));
    // Before the fix: expire at +115 days left the invoice Seen.
    const late = transition(s, { type: 'expire', at: EXP + 115 * DAY });
    expect(toGreenfield(late)).toEqual({ status: 'Expired', additionalStatus: 'PaidLate' });
    expect(late.reviewReason).toBe('unconfirmed-at-deadline');
    const atDeadline = transition(s, { type: 'expire', at: seenDeadline(s) });
    expect(atDeadline.status).toBe('Expired');
    // If it then confirms it still does not auto-settle.
    expect(transition(atDeadline, obs(100_000, 6, true, seenDeadline(s) + 1)).status).toBe('Expired');
  });

  it('CODE-06: Confirming may still complete after the deadline', () => {
    const s = transition(inv(), obs(100_000, 1, false));
    expect(transition(s, { type: 'expire', at: EXP + 3 * DAY }).status).toBe('Confirming');
  });

  it('CODE-06: a Confirming payment that is gone goes to review at the deadline, not before, and never settles by itself', () => {
    const s = transition(inv(), obs(100_000, 1, false));
    expect(transition(s, { type: 'expire', at: seenDeadline(s) - 1, paymentGone: true }).status).toBe('Confirming');
    const gone = transition(s, { type: 'expire', at: seenDeadline(s), paymentGone: true });
    expect(gone).toMatchObject({ status: 'Expired', paidLate: true, reviewReason: 'unconfirmed-at-deadline' });
    expect(transition(gone, obs(100_000, 6, true, seenDeadline(s) + 1)).status).toBe('Expired');
  });

  it('CODE-11: payment within 24h after expiry is Expired + PaidLate and waits for review', () => {
    let s = transition(inv(), { type: 'expire', at: EXP + EXPIRY_GRACE_MS });
    s = transition(s, obs(100_000, 0, false, EXP + DAY - 1));
    expect(toGreenfield(s)).toEqual({ status: 'Expired', additionalStatus: 'PaidLate' });
    expect(s.reviewReason).toBe('paid-late');
    s = transition(s, obs(100_000, 2, true, EXP + DAY - 1));
    // Even final, a late payment never settles on its own.
    expect(toGreenfield(s)).toEqual({ status: 'Expired', additionalStatus: 'PaidLate' });
    expect(manualMarkingOptions(s)).toEqual(['Settled', 'Invalid']);
    const marked = transition(s, { type: 'mark', status: 'Settled', at: EXP + DAY });
    expect(toGreenfield(marked)).toEqual({ status: 'Settled', additionalStatus: 'Marked' });
    expect(marked.reviewReason).toBeUndefined();
    expect(toGreenfield(transition(s, { type: 'mark', status: 'Invalid', at: EXP + DAY }))).toEqual({
      status: 'Invalid', additionalStatus: 'Marked',
    });
  });

  it('CODE-11: a payment first seen after expiry is late even if the expire event has not run yet', () => {
    const s = transition(inv(), { ...obs(100_000, 0, false, EXP + 5 * 60_000), paymentSeenAt: EXP + 5 * 60_000 });
    expect(toGreenfield(s)).toEqual({ status: 'Expired', additionalStatus: 'PaidLate' });
    // Within the poll grace it still counts as on time.
    expect(transition(inv(), { ...obs(100_000, 0, false, EXP + 30_000), paymentSeenAt: EXP + 30_000 }).status).toBe('Seen');
  });

  it('CODE-11: a late partial payment is PaidPartial without review', () => {
    let s = transition(inv(), { type: 'expire', at: EXP + EXPIRY_GRACE_MS });
    s = transition(s, obs(10_000, 0, false, EXP + 1000));
    expect(toGreenfield(s)).toEqual({ status: 'Expired', additionalStatus: 'PaidPartial' });
    expect(s.reviewReason).toBeUndefined();
  });

  it('mark only applies to Expired invoices', () => {
    expect(transition(inv(), { type: 'mark', status: 'Settled', at: T0 }).status).toBe('New');
  });

  it('payment after the late window is ignored', () => {
    const s = transition(inv(), { type: 'expire', at: EXP + EXPIRY_GRACE_MS });
    expect(transition(s, obs(100_000, 0, false, EXP + DAY + 1)).status).toBe('Expired');
  });

  it('dropped payment returns to New (or Expired after expiry)', () => {
    const seen = transition(inv(), obs(100_000, 0, false));
    expect(transition(seen, { type: 'onchain_dropped', at: T0 + 2000 }).status).toBe('New');
    expect(transition(seen, { type: 'onchain_dropped', at: EXP + 1 }).status).toBe('New'); // M-07: within the grace
    expect(transition(seen, { type: 'onchain_dropped', at: EXP + EXPIRY_GRACE_MS + 1 }).status).toBe('Expired');
  });
});

describe('lightning (feature-flagged, off in v0)', () => {
  const LN = { lightning: true };

  it('is ignored by default', () => {
    const s = transition(inv(), { type: 'lightning_paid', amountSats: 100_000, at: T0 + 1 });
    expect(s.status).toBe('New');
  });

  it('New -> Settled when paid and enabled', () => {
    const s = transition(inv(), { type: 'lightning_paid', amountSats: 100_000, at: T0 + 1 }, LN);
    expect(s.status).toBe('Settled');
    expect(s.method).toBe('lightning');
  });

  it('late lightning payment is PaidLate and waits for review', () => {
    let s = transition(inv(), { type: 'expire', at: EXP + EXPIRY_GRACE_MS });
    s = transition(s, { type: 'lightning_paid', amountSats: 100_000, at: EXP + 60_000 }, LN);
    expect(toGreenfield(s)).toEqual({ status: 'Expired', additionalStatus: 'PaidLate' });
  });
});

describe('reorg after settlement (CODE-11)', () => {
  const settled = () => transition(inv(), obs(100_000, 2, true));

  it('CODE-11: Settled + payment gone (agreed by both sources) -> Invalid settlement-reversed', () => {
    const s = transition(settled(), { type: 'onchain_dropped', at: T0 + 5000 });
    expect(s).toMatchObject({ status: 'Invalid', invalidReason: 'settlement-reversed' });
    expect(toGreenfield(s)).toEqual({ status: 'Invalid', additionalStatus: 'None' });
  });

  it('CODE-11: Settled + now paying less than the minimum -> reversed', () => {
    expect(transition(settled(), obs(50_000, 1, false)).status).toBe('Invalid');
  });

  it('CODE-11: a reorg that keeps the payment (back to 0-conf) keeps Settled', () => {
    expect(transition(settled(), obs(100_000, 0, false)).status).toBe('Settled');
  });

  it('a merchant-marked settlement is not reversed by chain events', () => {
    let s = transition(inv(), { type: 'expire', at: EXP + EXPIRY_GRACE_MS });
    s = transition(transition(s, obs(100_000, 1, false, EXP + 1)), { type: 'mark', status: 'Settled', at: EXP + 2 });
    expect(transition(s, { type: 'onchain_dropped', at: EXP + 3 }).status).toBe('Settled');
  });
});

describe('invalid', () => {
  it('any non-terminal state can be invalidated', () => {
    const s = transition(inv(), { type: 'invalidate', reason: 'merchant' });
    expect(toGreenfield(s)).toEqual({ status: 'Invalid', additionalStatus: 'None' });
    expect(s.invalidReason).toBe('merchant');
  });
});

describe('reorged: a settled payment whose block left the best chain (REV-04)', () => {
  const settled = () => {
    let s = newInvoice({ amountSats: 150_000, expiresAt: 1_000_000 });
    s = transition(s, { type: 'onchain_observed', totalSats: 150_000, confirmations: 2, final: true, at: 10 });
    expect(s.status).toBe('Settled');
    return s;
  };

  it('moves a Settled invoice to Expired + review, keeping the amount', () => {
    const s = transition(settled(), { type: 'reorged', at: 20 });
    expect(s).toMatchObject({ status: 'Expired', reviewReason: 'block-reorged', paidSats: 150_000 });
    expect(toGreenfield(s)).toEqual({ status: 'Expired', additionalStatus: 'PaymentReorged' });
    expect(manualMarkingOptions(s)).toEqual(['Settled', 'Invalid']);
  });

  it('a dropped payment does not clear the review; only the merchant does', () => {
    let s = transition(settled(), { type: 'reorged', at: 20 });
    s = transition(s, { type: 'onchain_dropped', at: 30 });
    expect(s).toMatchObject({ status: 'Expired', reviewReason: 'block-reorged', paidSats: 150_000 });
    expect(transition(s, { type: 'mark', status: 'Invalid', at: 40 }).status).toBe('Invalid');
    expect(transition(s, { type: 'mark', status: 'Settled', at: 40 })).toMatchObject({ status: 'Settled', manuallyMarked: true });
  });

  it('is ignored by every state that has not settled, and by manually marked invoices', () => {
    const fresh = newInvoice({ amountSats: 150_000, expiresAt: 1_000_000 });
    expect(transition(fresh, { type: 'reorged', at: 5 })).toEqual(fresh);
    const marked = { ...settled(), manuallyMarked: true };
    expect(transition(marked, { type: 'reorged', at: 5 })).toEqual(marked);
  });
});
