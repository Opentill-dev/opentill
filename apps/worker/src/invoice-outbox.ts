// Invoice record and outbox (ADR 0009, audit CODE-03, DO-03).
//
// Durable Object storage is the source of truth. Every committed change is
// written together with the outbox entries that propagate it, in one storage
// put; the alarm drains the outbox in order and retries until it is empty.
// Every entry is idempotent:
// - d1: `UPDATE invoices ... WHERE state_version <= version` (monotonic).
// - webhook: queue message with a stable event id; the consumer derives a
//   stable delivery id per webhook and skips deliveries already made.
// - markUsed / release: the allocator operations are idempotent.
import {
  approvalStatus,
  toGreenfield,
  webhookEventsFor,
  type AgreementResult,
  type InvoiceState,
  type LedgerEntry,
  type Network,
  type SingleSourcePolicy,
} from '@opentill/core';
import type { WebhookJob } from './env';

/** A Settled invoice is watched until every payment has this many agreed confirmations (CODE-11). */
export const FINALITY_DEPTH = 6;

export interface InvoiceRecord {
  invoiceId: string;
  storeId: string;
  /** Set when the address is assigned (lazy, ADR 0008). */
  walletId?: string;
  derivationIndex?: number;
  address?: string;
  network?: Network;
  requiredConfirmations: number;
  /**
   * Store's single-source policy, snapshotted at creation (audit CHAIN-01).
   * Missing on records created before migration 0003: treated as 'deny'.
   */
  singleSource?: SingleSourcePolicy;
  state: InvoiceState;
  /** Incremented on every committed change; D1 `state_version` and event ids use it. */
  version: number;
  /** Agreed per-outpoint payment ledger (split payments are summed). */
  ledger: LedgerEntry[];
  lastCheck?: { at: number; status: AgreementResult['status']; degraded: boolean; /** Agreed confirmations at that check (shopper checkout display). */ confirmations?: number };
  /**
   * Checks that ran with only one chain source, so the merchant can see them.
   * `appliedSingleSource` is true if any such check was allowed to move the
   * invoice (policy 'allow'); under 'deny' those checks were held.
   */
  degradedChecks?: { count: number; firstAt: number; lastAt: number; appliedSingleSource: boolean };
  /** Both sources agreed at some point that a payment reached the address (informational). Release uses the latest check (REV-01). */
  everSeen?: boolean;
  /** A payment has an agreed confirmation (CODE-07). */
  confirmedPayment?: boolean;
  /** The allocator was told (markUsed queued). */
  confirmedMarked?: boolean;
  /** The address was released (REV-01). */
  released?: boolean;
  settledAt?: number;
  /** Settled and at finality depth: nothing left to watch. */
  finalized?: boolean;
  /** Outpoints whose proof checked out, with the block hash it was checked in. */
  verified?: Record<string, string>;
  /** The amount each of those proofs covered (outpoint -> sats). A different amount is proven again. */
  verifiedValues?: Record<string, number>;
  verification?: { at: number; reason: string };
  /**
   * The blocks the settling payments were verified in (outpoint -> block), recorded at
   * settlement and never overwritten by the rolling `ledger`, so a reorg is judged against
   * what the merchant was told, not against the sources' latest view (REV-20).
   */
  settledBlocks?: Record<string, { hash: string; height: number }>;
  /**
   * Set while the reorg watch of a Settled invoice could not decide (chain on hold, block not
   * in the chain yet, chain unreadable): "unknown", not "no reorg" (REV-21). Such an invoice
   * is not finalized.
   */
  reorgWatch?: { at: number; reason: string };
  /** Consecutive agreed "unseen" checks while Settled or Confirming. */
  unseenStrikes?: number;
  /** False once the invoice has nothing left to watch (D1 `watching`). */
  watching?: boolean;
  lastCheckedWrite?: number;
  /**
   * Manual approval (ADR 0013), present only on an invoice created while the store required it. `requestedAmount`
   * is the amount the shop asked for, in `currency`; `expirationMinutes` the time to pay once approved; the decision
   * fields are set once, by the owner who decided (`decidedBy` is a user id), with the amount actually approved.
   */
  /**
   * What D1 got at creation, kept so a row lost to a D1 restore can be rebuilt from this object (final audit O-05).
   * Missing on records created before it: a rebuild then uses the amount in BTC, empty metadata and no redirect.
   */
  creation?: { amount: string; currency: string; metadata: string; createdAt: number; redirectUrl: string | null; redirectAutomatically: boolean };
  approval?: {
    requestedAmount: string;
    currency: string;
    expirationMinutes: number;
    decidedAt?: number;
    decidedBy?: string;
    approvedAmount?: string;
  };
}

export type OutboxEntry =
  | { id: string; kind: 'd1'; version: number; set: Record<string, string | number | null> }
  | { id: string; kind: 'webhook'; job: WebhookJob }
  | { id: string; kind: 'markUsed'; walletId: string; index: number }
  // `reusable` was written by builds with the short-lived reuse rule (migration 0008); it is ignored.
  | { id: string; kind: 'release'; walletId: string; index: number; reusable?: boolean };

/** The D1 columns that mirror the state. */
export function d1Snapshot(rec: InvoiceRecord): Record<string, string | number | null> {
  const gf = toGreenfield(rec.state);
  return {
    status: rec.state.status,
    additional_status: gf.additionalStatus,
    paid_sats: rec.state.paidSats,
    seen_on_chain: rec.confirmedPayment ? 1 : 0,
    review_reason: rec.state.reviewReason ?? null,
    // Only an invoice that went through approval can have a price or an expiry that differs from what D1 got at
    // creation (ADR 0013); every other invoice keeps writing exactly the columns it always did.
    ...(rec.approval
      ? {
          amount_sats: rec.state.amountSats,
          expires_at: rec.state.expiresAt,
          approval: approvalStatus(rec.state) ?? null,
          ...(rec.approval.approvedAmount !== undefined ? { amount: rec.approval.approvedAmount } : {}),
        }
      : {}),
  };
}

/**
 * Build the next record and the outbox entries for `rec` moving to `after`.
 * Pure. The version moves only when something mirrored elsewhere changed.
 */
export function commitTransition(
  rec: InvoiceRecord,
  after: InvoiceState,
  now: number,
): { next: InvoiceRecord; outbox: OutboxEntry[] } {
  const before = rec.state;
  const markUsed = rec.confirmedPayment === true && !rec.confirmedMarked && rec.walletId !== undefined && rec.derivationIndex !== undefined;
  const stateChanged = JSON.stringify(before) !== JSON.stringify(after);
  if (!stateChanged && !markUsed) return { next: { ...rec, state: after }, outbox: [] };

  const version = rec.version + 1;
  const next: InvoiceRecord = { ...rec, state: after, version };
  if (after.status === 'Settled' && before.status !== 'Settled') next.settledAt = now;
  if (markUsed) next.confirmedMarked = true;

  const outbox: OutboxEntry[] = [{ id: `${rec.invoiceId}:${version}:d1`, kind: 'd1', version, set: d1Snapshot(next) }];
  // After D1 (seen_on_chain), so an allocator re-seeded from D1 agrees.
  if (markUsed) outbox.push({ id: `${rec.invoiceId}:${version}:used`, kind: 'markUsed', walletId: rec.walletId!, index: rec.derivationIndex! });
  for (const ev of webhookEventsFor(before, after)) {
    const eventId = `${rec.invoiceId}:${version}:${ev.type}`;
    outbox.push({
      id: eventId,
      kind: 'webhook',
      job: { eventId, storeId: rec.storeId, invoiceId: rec.invoiceId, type: ev.type, data: ev.data, version, timestamp: now },
    });
  }
  return { next, outbox };
}
