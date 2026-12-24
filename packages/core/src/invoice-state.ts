/**
 * Pure invoice state machine. No I/O: callers feed events (chain observations,
 * Lightning lookups, timers) and persist the returned state.
 */

import { MAX_EXPIRATION_MINUTES } from './invoice-request';

export type InvoiceStatus =
  | 'New'
  | 'Seen' // on-chain payment in mempool (0 conf)
  | 'Confirming'
  | 'Settled'
  | 'Underpaid'
  | 'Expired'
  | 'Invalid';

export type PaymentMethod = 'onchain' | 'lightning';

/** Why an invoice waits for the merchant instead of settling on its own. */
export type ReviewReason =
  /** Paid (in full) after expiry: the price lock may be stale (CHAIN-07, CODE-11). */
  | 'paid-late'
  /** Paid before expiry but unconfirmed, or gone again after a reorg, at the Seen deadline (CODE-06). */
  | 'unconfirmed-at-deadline'
  /** The chain sources could not be read for the whole late window: nobody knows whether it was paid (M-04). */
  | 'chain-unreadable'
  /** A settled payment's block dropped out of the best header chain (REV-04, ADR 0010). */
  | 'block-reorged';

export interface InvoiceState {
  status: InvoiceStatus;
  amountSats: number;
  /** Total received so far (sum of outputs to the invoice address). */
  paidSats: number;
  /** Unix ms. */
  expiresAt: number;
  /** Underpay tolerance as a fraction, default 0.005 (0.5%). */
  underpayTolerance: number;
  /** How long after expiry a payment is still accepted as late (ms). */
  lateWindowMs: number;
  /**
   * How long after expiry a 0-conf (Seen) payment may stay unconfirmed before
   * the invoice expires anyway and waits for review (CODE-06). Missing on
   * states created before this field existed: DEFAULT_SEEN_GRACE_MS.
   */
  seenGraceMs?: number;
  method?: PaymentMethod;
  paidLate: boolean;
  /** Set when the invoice expired after receiving less than the amount. */
  paidPartial: boolean;
  /** Set while the invoice needs a merchant decision (mark Settled or Invalid). */
  reviewReason?: ReviewReason;
  /** Set when the merchant marked the invoice Settled or Invalid. */
  manuallyMarked?: boolean;
  invalidReason?: string;
  /**
   * Manual approval (ADR 0013). Absent for an invoice created without it. `pending`: the merchant has not decided;
   * the invoice is held, `expiresAt` is the end of the hold, `amountSats` only indicative, and no payment is
   * accepted. `approved`: the merchant approved it; `amountSats` and `expiresAt` were set at that moment and the
   * invoice is an ordinary one from then on. A decline is Invalid with `invalidReason: DECLINED_REASON`.
   */
  approval?: 'pending' | 'approved';
}

/** How long a held invoice waits for the merchant's decision, in hours (ADR 0013). */
export const APPROVAL_HOLD_HOURS = { min: 1, default: 72, max: 720 } as const;

/** `invalidReason` of an invoice the merchant declined (ADR 0013). */
export const DECLINED_REASON = 'declined-by-merchant';

/** Where an invoice stands in manual approval, or undefined when it never needed it. */
export function approvalStatus(s: InvoiceState): 'pending' | 'approved' | 'declined' | 'expired' | undefined {
  if (s.approval === undefined) return undefined;
  if (s.invalidReason === DECLINED_REASON) return 'declined';
  if (s.approval === 'approved') return 'approved';
  return s.status === 'New' ? 'pending' : 'expired';
}

export type InvoiceEvent =
  /**
   * Aggregated on-chain observation for the invoice address, after the
   * two-source agreement rule. `final` means agreed (and locally verified) at
   * required depth. `paymentSeenAt` is when the most recent contributing
   * payment was first observed (default `at`); it decides whether the payment
   * counts as on time or late.
   */
  | { type: 'onchain_observed'; totalSats: number; confirmations: number; final: boolean; at: number; paymentSeenAt?: number }
  /** The previously seen payment vanished (replaced, double-spent or reorged out). */
  | { type: 'onchain_dropped'; at: number }
  /**
   * The block that settled the invoice is no longer in the best verified
   * header chain. A settled invoice goes to merchant review (Expired +
   * `block-reorged`, payment amount kept); other states ignore it, since
   * their next observation re-evaluates the payment anyway.
   */
  | { type: 'reorged'; at: number }
  /** NWC lookup_invoice / payment_received reported the invoice paid. Ignored unless features.lightning. */
  | { type: 'lightning_paid'; amountSats: number; at: number }
  /**
   * `unread`: expired because the hold ran out, not because an agreed observation showed no payment.
   * `paymentGone`: both sources repeatedly agree that a payment seen before is no longer there (with no confirmed
   * conflict, which would be `onchain_dropped`). Only this lets a Confirming invoice pass its deadline.
   */
  | { type: 'expire'; at: number; unread?: boolean; paymentGone?: boolean }
  | { type: 'invalidate'; reason: string }
  /** Merchant decision on an Expired invoice (Greenfield POST .../status). */
  | { type: 'mark'; status: 'Settled' | 'Invalid'; at: number }
  /**
   * The merchant approved a held invoice (ADR 0013) at `at`, with the amount priced at that moment and a fresh
   * expiry. Ignored unless the invoice is still pending and its hold has not run out.
   */
  | { type: 'approve'; amountSats: number; expiresAt: number; at: number }
  /** The merchant declined a held invoice: Invalid, reason DECLINED_REASON. Ignored unless it is still pending. */
  | { type: 'decline'; at: number };

export const DEFAULT_UNDERPAY_TOLERANCE = 0.005;
export const DEFAULT_LATE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** 0-conf payments get two hours after expiry to confirm (CODE-06). */
export const DEFAULT_SEEN_GRACE_MS = 2 * 60 * 60 * 1000;
/**
 * A payment first observed at most this long after expiry still counts as on
 * time: invoices are polled every 30 s, so a payment broadcast just before
 * expiry is often first seen just after it.
 */
export const EXPIRY_GRACE_MS = 60_000;

export function newInvoice(params: {
  amountSats: number;
  expiresAt: number;
  underpayTolerance?: number;
  lateWindowMs?: number;
  seenGraceMs?: number;
  /** Hold the invoice for the merchant's approval (ADR 0013): `expiresAt` is then the end of the hold. */
  awaitingApproval?: boolean;
}): InvoiceState {
  if (!Number.isInteger(params.amountSats) || params.amountSats <= 0) {
    throw new Error('amountSats must be a positive integer');
  }
  if (!Number.isSafeInteger(params.expiresAt)) throw new Error('expiresAt must be an integer');
  return {
    status: 'New',
    amountSats: params.amountSats,
    paidSats: 0,
    expiresAt: params.expiresAt,
    underpayTolerance: params.underpayTolerance ?? DEFAULT_UNDERPAY_TOLERANCE,
    lateWindowMs: params.lateWindowMs ?? DEFAULT_LATE_WINDOW_MS,
    seenGraceMs: params.seenGraceMs ?? DEFAULT_SEEN_GRACE_MS,
    paidLate: false,
    paidPartial: false,
    ...(params.awaitingApproval ? { approval: 'pending' as const } : {}),
  };
}

/**
 * Feature flags. Lightning is out of scope for v0 (on-chain first, ADR 0006):
 * the branch is kept but ignored unless explicitly enabled.
 */
export interface Features {
  lightning: boolean;
}
export const DEFAULT_FEATURES: Readonly<Features> = Object.freeze({ lightning: false });

/**
 * States no event leaves. Settled is NOT terminal: a reorg or double-spend
 * after settlement still reverses it (CODE-11, CHAIN-05). Callers decide when
 * to stop watching a Settled invoice (finality depth).
 */
export const TERMINAL: ReadonlySet<InvoiceStatus> = new Set(['Invalid']);

/** Minimum sats that count as fully paid, given the tolerance. */
export function minAcceptable(s: InvoiceState): number {
  return Math.ceil(s.amountSats * (1 - s.underpayTolerance));
}

export function lateWindowEnds(s: InvoiceState): number {
  return s.expiresAt + s.lateWindowMs;
}

export function seenDeadline(s: InvoiceState): number {
  return s.expiresAt + (s.seenGraceMs ?? DEFAULT_SEEN_GRACE_MS);
}

/** States in which an incoming payment is evaluated. */
function acceptsPayment(s: InvoiceState, at: number): boolean {
  if (s.approval === 'pending') return false;
  switch (s.status) {
    case 'New':
    case 'Seen':
    case 'Confirming':
    case 'Underpaid':
      return true;
    case 'Expired':
      return at <= lateWindowEnds(s);
    default:
      return false;
  }
}

/**
 * A late payment never settles on its own (CODE-11, CHAIN-07): the invoice
 * stays Expired with PaidLate (as BTCPay reports it) and waits for the
 * merchant to mark it Settled or Invalid.
 */
function latePayment(s: InvoiceState, method: PaymentMethod, totalSats: number): InvoiceState {
  const full = totalSats >= minAcceptable(s);
  const next: InvoiceState = {
    ...s,
    status: 'Expired',
    method,
    paidSats: totalSats,
    paidLate: full,
    paidPartial: !full,
  };
  if (full) next.reviewReason = s.reviewReason ?? 'paid-late';
  // The review of a reorged settlement is cleared only by the merchant, whatever is observed later.
  else if (s.reviewReason !== 'block-reorged') delete next.reviewReason;
  return next;
}

export function transition(
  s: InvoiceState,
  e: InvoiceEvent,
  features: Readonly<Features> = DEFAULT_FEATURES,
): InvoiceState {
  if (TERMINAL.has(s.status)) return s;
  // An undecided hold (ADR 0013, also after its time ran out) never had an address: only its own events move it.
  // An allow-list, so no payment path added later can reach it, not even the late-payment path of an Expired invoice.
  if (s.approval === 'pending' && e.type !== 'expire' && e.type !== 'approve' && e.type !== 'decline' && e.type !== 'invalidate') return s;
  if (s.status === 'Settled') return settledTransition(s, e);

  switch (e.type) {
    case 'invalidate':
      return { ...s, status: 'Invalid', invalidReason: e.reason };

    case 'approve': {
      if (s.status !== 'New' || s.approval !== 'pending' || e.at >= s.expiresAt) return s;
      if (!Number.isInteger(e.amountSats) || e.amountSats <= 0 || !Number.isSafeInteger(e.expiresAt) || e.expiresAt <= e.at || e.expiresAt > e.at + MAX_EXPIRATION_MINUTES * 60_000) return s;
      return { ...s, amountSats: e.amountSats, expiresAt: e.expiresAt, approval: 'approved' };
    }

    case 'decline':
      if (s.status !== 'New' || s.approval !== 'pending') return s;
      return { ...s, status: 'Invalid', invalidReason: DECLINED_REASON, manuallyMarked: true };

    case 'mark': {
      // An undecided hold that ran out never had an address, so nothing was paid and there is nothing to review (ADR 0013).
      if (s.status !== 'Expired' || s.approval === 'pending') return s;
      const { reviewReason: _r, ...rest } = s;
      return e.status === 'Settled'
        ? { ...rest, status: 'Settled', manuallyMarked: true }
        : { ...rest, status: 'Invalid', manuallyMarked: true, invalidReason: 'marked-by-merchant' };
    }

    case 'expire': {
      // M-07 (final audit): the expiry itself waits out EXPIRY_GRACE_MS, or the grace below could never apply (the
      // invoice would already be Expired when a payment broadcast just before expiry is first seen).
      if (e.at < s.expiresAt + EXPIRY_GRACE_MS) return s;
      const unread = e.unread ? { reviewReason: 'chain-unreadable' as const } : {};
      if (s.status === 'New') return { ...s, status: 'Expired', ...unread };
      if (s.status === 'Underpaid') return { ...s, status: 'Expired', paidPartial: true, ...unread };
      // A 0-conf payment gets until the Seen deadline to confirm; after that it
      // is handled as late: Expired, PaidLate, merchant review (CODE-06).
      // The same for a payment that had a confirmation, lost it in a reorg and did not come back: without this the
      // invoice stayed Processing for ever and could not be marked by hand.
      if ((s.status === 'Seen' || (s.status === 'Confirming' && e.paymentGone)) && e.at >= seenDeadline(s)) {
        return { ...s, status: 'Expired', paidLate: true, reviewReason: 'unconfirmed-at-deadline' };
      }
      // Confirming otherwise has at least one agreed confirmation and may complete.
      return s;
    }

    case 'lightning_paid': {
      if (!features.lightning) return s;
      if (!acceptsPayment(s, e.at)) return s;
      if (s.status === 'Expired' || e.at > s.expiresAt + EXPIRY_GRACE_MS) return latePayment(s, 'lightning', e.amountSats);
      return { ...s, status: 'Settled', method: 'lightning', paidSats: e.amountSats };
    }

    case 'reorged':
      return s;

    case 'onchain_dropped': {
      if (s.status === 'Expired') {
        if (s.paidSats === 0) return s;
        // The invoice was Settled and the merchant was told: only the merchant clears this review.
        if (s.reviewReason === 'block-reorged') return s;
        const { reviewReason: _r, ...rest } = s;
        return { ...rest, paidSats: 0, paidLate: false, paidPartial: false };
      }
      if (s.status !== 'Seen' && s.status !== 'Confirming' && s.status !== 'Underpaid') return s;
      const status = e.at > s.expiresAt + EXPIRY_GRACE_MS ? 'Expired' : 'New'; // M-07: the same grace as `expire`
      return { ...s, status, paidSats: 0, paidLate: false };
    }

    case 'onchain_observed': {
      // A proven payment (`final`) that is still being watched is recorded however late it is learnt of: it
      // goes to merchant review rather than being dropped (final audit M-04).
      if (!acceptsPayment(s, e.at) && !(s.status === 'Expired' && e.final)) return s;
      if (e.totalSats <= 0) return s;
      // The Seen deadline holds however it is learnt of: after a source outage the first agreed observation
      // may arrive days later, already confirmed, and must not settle at the old price (CODE-06).
      if (s.status === 'Seen' && e.at >= seenDeadline(s)) {
        return latePayment({ ...s, reviewReason: 'unconfirmed-at-deadline' }, 'onchain', e.totalSats);
      }
      const seenAt = e.paymentSeenAt ?? e.at;
      const notYetPaid = s.status === 'New' || s.status === 'Underpaid';
      if (s.status === 'Expired' || (notYetPaid && seenAt > s.expiresAt + EXPIRY_GRACE_MS)) {
        // Keep the deadline reason if the payment was on time but unconfirmed.
        return latePayment(s, 'onchain', e.totalSats);
      }
      const base: InvoiceState = { ...s, method: 'onchain', paidSats: e.totalSats };
      if (e.totalSats < minAcceptable(s)) return { ...base, status: 'Underpaid' };
      if (e.final) return { ...base, status: 'Settled', paidPartial: false };
      return { ...base, status: e.confirmations > 0 ? 'Confirming' : 'Seen', paidPartial: false };
    }
  }
}

/**
 * Settled invoices are still watched until finality depth (CODE-11). If both
 * sources agree the payment is gone, or now pays less than the minimum, the
 * settlement is reversed: Invalid, reason `settlement-reversed`.
 */
function settledTransition(s: InvoiceState, e: InvoiceEvent): InvoiceState {
  if (s.method !== 'onchain' || s.manuallyMarked) return s;
  const reversed = (): InvoiceState => ({ ...s, status: 'Invalid', invalidReason: 'settlement-reversed' });
  if (e.type === 'onchain_dropped') return reversed();
  // Reorged out of the best chain: the merchant decides (mark Settled or Invalid).
  if (e.type === 'reorged') return { ...s, status: 'Expired', reviewReason: 'block-reorged' };
  if (e.type === 'onchain_observed' && e.totalSats < minAcceptable(s)) return reversed();
  return s;
}

export type GreenfieldStatus = 'New' | 'Processing' | 'Settled' | 'Expired' | 'Invalid';
export type GreenfieldAdditionalStatus =
  | 'None'
  | 'PaidLate'
  | 'PaidPartial'
  /** Was Settled, then its payment block left the best chain; the merchant decides (REV-22). */
  | 'PaymentReorged'
  | 'Marked'
  | 'Invalid'
  | 'PaidOver';

export function toGreenfield(s: InvoiceState): {
  status: GreenfieldStatus;
  additionalStatus: GreenfieldAdditionalStatus;
} {
  switch (s.status) {
    case 'New':
      return { status: 'New', additionalStatus: 'None' };
    case 'Seen':
    case 'Confirming':
      return { status: 'Processing', additionalStatus: s.paidLate ? 'PaidLate' : 'None' };
    case 'Underpaid':
      return { status: 'New', additionalStatus: 'PaidPartial' };
    case 'Settled':
      if (s.manuallyMarked) return { status: 'Settled', additionalStatus: 'Marked' };
      if (s.paidLate) return { status: 'Settled', additionalStatus: 'PaidLate' };
      if (s.paidSats > s.amountSats) return { status: 'Settled', additionalStatus: 'PaidOver' };
      return { status: 'Settled', additionalStatus: 'None' };
    case 'Expired':
      if (s.reviewReason === 'block-reorged') return { status: 'Expired', additionalStatus: 'PaymentReorged' };
      if (s.paidLate) return { status: 'Expired', additionalStatus: 'PaidLate' };
      return { status: 'Expired', additionalStatus: s.paidPartial ? 'PaidPartial' : 'None' };
    case 'Invalid':
      return { status: 'Invalid', additionalStatus: s.manuallyMarked ? 'Marked' : 'None' };
  }
}

/** Greenfield `availableStatusesForManualMarking`: only Expired invoices (review), never a hold nobody decided (ADR 0013). */
export function manualMarkingOptions(s: InvoiceState): Array<'Settled' | 'Invalid'> {
  return s.status === 'Expired' && s.approval !== 'pending' ? ['Settled', 'Invalid'] : [];
}
