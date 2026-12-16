/**
 * Which Greenfield webhook events a committed state change produces, and when
 * an invoice should next be checked. Pure: the invoice Durable Object persists
 * the events in its outbox (ADR 0009) and arms its alarm from `nextCheckAt`.
 */
import { DECLINED_REASON, EXPIRY_GRACE_MS, lateWindowEnds, toGreenfield, type InvoiceState, type InvoiceStatus } from './invoice-state';

export type GreenfieldEventType =
  | 'InvoiceReceivedPayment'
  | 'InvoiceProcessing'
  | 'InvoiceSettled'
  | 'InvoiceExpired'
  /**
   * A Settled invoice's payment block left the best chain and the invoice is
   * waiting for merchant review (REV-22, ADR 0010). Sent INSTEAD of
   * InvoiceExpired: the invoice was paid and may have shipped, so it must not
   * look like a cancelled order. Resolved by InvoiceSettled (merchant marks it
   * Settled) or InvoiceInvalid.
   */
  | 'InvoicePaymentReorged'
  | 'InvoiceInvalid'
  /**
   * The merchant approved a held invoice (ADR 0013): it can now be paid, at the amount (in `amount` of the invoice,
   * read it back) and with the expiry set at that moment. `amountChanged` says whether the merchant changed the price.
   * A declined invoice sends InvoiceInvalid with `declined: true` instead.
   */
  | 'InvoiceApproved';

export interface InvoiceEventOut {
  type: GreenfieldEventType;
  /** Event-specific fields, as in BTCPay's webhook payloads. */
  data: Record<string, boolean>;
}

/** Events for one committed transition `before -> after`, in delivery order. */
export function webhookEventsFor(before: InvoiceState, after: InvoiceState): InvoiceEventOut[] {
  const out: InvoiceEventOut[] = [];
  if (after.paidSats > before.paidSats) {
    out.push({ type: 'InvoiceReceivedPayment', data: { afterExpiration: after.status === 'Expired' || after.paidLate } });
  }
  if (before.approval === 'pending' && after.approval === 'approved') {
    out.push({ type: 'InvoiceApproved', data: { amountChanged: before.amountSats !== after.amountSats } });
  }
  const gfBefore = toGreenfield(before).status;
  const gfAfter = toGreenfield(after).status;
  if (before.status === 'Settled' && after.status === 'Expired' && after.reviewReason === 'block-reorged') {
    // Never "Settled, then Expired": a distinct event with its own name (REV-22).
    out.push({ type: 'InvoicePaymentReorged', data: { reviewRequired: true, partiallyPaid: after.paidSats > 0 } });
  } else if (gfAfter !== gfBefore) {
    const overPaid = after.paidSats > after.amountSats;
    switch (gfAfter) {
      case 'Processing':
        out.push({ type: 'InvoiceProcessing', data: { overPaid } });
        break;
      case 'Settled':
        out.push({ type: 'InvoiceSettled', data: { manuallyMarked: Boolean(after.manuallyMarked), overPaid } });
        break;
      case 'Expired':
        out.push({ type: 'InvoiceExpired', data: { partiallyPaid: after.paidSats > 0 } });
        break;
      case 'Invalid':
        out.push({
          type: 'InvoiceInvalid',
          data: { manuallyMarked: Boolean(after.manuallyMarked), ...(after.invalidReason === DECLINED_REASON ? { declined: true } : {}) },
        });
        break;
      case 'New':
        break;
    }
  }
  return out;
}

// --- Scheduling ---------------------------------------------------------------

export const POLL_MS: Readonly<Partial<Record<InvoiceStatus, number>>> = Object.freeze({
  New: 30_000,
  Underpaid: 30_000,
  Seen: 60_000,
  Confirming: 120_000,
  Expired: 300_000, // late-payment watch
  Settled: 600_000, // reorg watch until finality depth
});
const HELD_AFTER_MS = 60 * 60_000;
export const HELD_POLL_MS = 10 * 60_000;
/** Outbox retries and failed checks back off up to this. */
export const MAX_BACKOFF_MS = 30 * 60_000;
/** A Settled invoice is watched at most this long, even if finality is never seen. */
export const MAX_SETTLED_WATCH_MS = 14 * 24 * 60 * 60_000;
/** An Expired invoice with a payment waiting for review is watched this long after expiry. */
export const MAX_REVIEW_WATCH_MS = 7 * 24 * 60 * 60_000;
/**
 * After the late-payment watch, an address that cannot be released yet (a
 * source errors or still lists a payment) is re-checked for at most this long.
 */
export const MAX_RELEASE_WATCH_MS = 30 * 24 * 60 * 60_000;

export interface ScheduleInput {
  now: number;
  state: InvoiceState;
  /** False until an address is assigned (lazy assignment, ADR 0008). */
  hasAddress: boolean;
  /** Outbox entries waiting to be delivered (D1 update, webhook, allocator). */
  outboxPending: boolean;
  /** Consecutive failed alarm runs. */
  failures: number;
  /** When the invoice became Settled. */
  settledAt?: number;
  /** Settled and every payment is at finality depth: nothing left to watch. */
  finalized?: boolean;
  /** The address still waits to be released (`releasePending`): keep checking until it is. */
  releasePending?: boolean;
}

/** Exponential backoff from `base`: base * 2^failures, capped. */
export function backoffMs(base: number, failures: number): number {
  return Math.min(MAX_BACKOFF_MS, base * 2 ** Math.min(Math.max(failures, 0), 16));
}

/**
 * When the invoice should next run, or undefined when nothing is left to do.
 * Computed from stored state only (never incrementally), so any code path can
 * re-arm the alarm safely (CODE-03).
 */
export function nextCheckAt(i: ScheduleInput): number | undefined {
  const watch = watchInterval(i);
  if (i.outboxPending) {
    const retry = i.now + backoffMs(5_000, i.failures);
    return watch === undefined ? retry : Math.min(retry, watch);
  }
  return watch;
}

function watchInterval(i: ScheduleInput): number | undefined {
  const s = i.state;
  if (s.status === 'Invalid') return releaseWatch(i);
  if (!i.hasAddress) {
    // Nothing to poll; only expiry is pending.
    return s.status === 'New' ? Math.max(s.expiresAt + EXPIRY_GRACE_MS, i.now + 1_000) : undefined; // M-07: expiry waits out the grace
  }
  if (s.status === 'Settled') {
    if (i.finalized || s.method !== 'onchain' || s.manuallyMarked) return undefined;
    if (i.settledAt !== undefined && i.now > i.settledAt + MAX_SETTLED_WATCH_MS) return undefined;
  }
  if (s.status === 'Expired') {
    const watchEnds = s.paidSats > 0 || s.reviewReason ? s.expiresAt + MAX_REVIEW_WATCH_MS : lateWindowEnds(s);
    if (i.now > watchEnds) return releaseWatch(i);
  }
  let base = POLL_MS[s.status];
  if (base === undefined) return undefined;
  // An invoice held open past expiry because the sources fail or disagree (M-04) is polled slowly.
  if ((s.status === 'New' || s.status === 'Underpaid') && i.now > s.expiresAt + HELD_AFTER_MS) base = HELD_POLL_MS;
  let at = i.now + backoffMs(base, i.failures);
  // Do not sleep past the expiry of a New invoice (which waits out the grace, M-07).
  const expiryAt = s.expiresAt + EXPIRY_GRACE_MS;
  if ((s.status === 'New' || s.status === 'Underpaid') && i.now < expiryAt) at = Math.min(at, expiryAt);
  return at;
}

/** Re-check an address that is past its late-payment watch until it can be released (REV-01). */
function releaseWatch(i: ScheduleInput): number | undefined {
  if (!i.releasePending) return undefined;
  const end = lateWindowEnds(i.state);
  if (i.now > end + MAX_RELEASE_WATCH_MS) return undefined;
  return Math.max(i.now + backoffMs(POLL_MS.Expired!, i.failures), end + 1_000);
}

/** What the invoice record knows that decides whether its address can be released. */
export interface ReleaseFacts {
  /** A payment to the address has an agreed confirmation. */
  confirmedPayment: boolean;
  /** The result of the latest chain check, if any. */
  lastCheck?: { at: number; status: string; degraded: boolean };
}

/**
 * Whether an invoice's address may be released
 * (REV-01, ADR 0005). All of these must hold:
 * - the invoice is in a final state without payment (Expired or Invalid, no sats paid);
 * - it is past the late-payment watch;
 * - it has no confirmed payment;
 * - BOTH chain sources currently report the address empty: the latest check
 *   ran after the watch ended, both sources answered and agreed on "unseen".
 *   An error from either source, a disagreement, or a single-source answer
 *   keeps the slot taken.
 * The address is never reissued; only the window arithmetic changes. A 0-conf
 * payment that was replaced leaves no history, so it does not block release.
 */
export function mayReleaseAddress(s: InvoiceState, facts: ReleaseFacts, now: number): boolean {
  if (s.status !== 'Expired' && s.status !== 'Invalid') return false;
  if (s.paidSats !== 0 || facts.confirmedPayment) return false;
  const watchEnd = lateWindowEnds(s);
  if (now <= watchEnd) return false;
  const c = facts.lastCheck;
  return c !== undefined && c.status === 'unseen' && !c.degraded && c.at > watchEnd;
}

/** Whether `mayReleaseAddress` could still become true: the invoice keeps being checked until then. */
export function releasePending(s: InvoiceState, facts: { confirmedPayment?: boolean; released?: boolean; hasAddress: boolean }): boolean {
  return (
    facts.hasAddress &&
    !facts.released &&
    !facts.confirmedPayment &&
    (s.status === 'Expired' || s.status === 'Invalid') &&
    s.paidSats === 0
  );
}
