// Public, shopper-safe view of an invoice for the hosted checkout (GET /checkout/:invoiceId/status).
//
// This is an ALLOW-LIST: each field below is something the shopper needs to pay or to
// understand what happened. It never carries the store id, the address, the derivation
// index or wallet, the ledger (txids), the review reason, metadata, the gap limit run
// or anything about other invoices (REV-24). Add a field only after asking whether a
// stranger holding the invoice link may see it. The invoice id (a random UUIDv4,
// 122 bits) is the capability: there is no listing route and an unknown id answers 404.
import { approvalStatus, parseRedirectUrl, redirectOriginAllowed, satsToBtc } from '@opentill/core';
import type { InvoiceRecord } from './invoice-outbox';

/** `crypto.randomUUID()` output, the only shape an invoice id has. */
export const INVOICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface ShopperStatus {
  invoiceId: string;
  status: 'New' | 'Seen' | 'Confirming' | 'Settled' | 'Underpaid' | 'Expired' | 'Invalid';
  /** The price the shopper was quoted, in the invoice currency (decimal string). */
  amount: string;
  currency: string;
  amountSats: number;
  amountBtc: string;
  paidSats: number;
  /** Still to pay, in sats (0 once paid). */
  dueSats: number;
  dueBtc: string;
  /** Agreed confirmations while Confirming, the required count once Settled, else 0. */
  confirmations: number;
  requiredConfirmations: number;
  /** Unix seconds. */
  expiresAt: number;
  /** Server clock, unix seconds, so the countdown does not trust the shopper's clock. */
  now: number;
  /** An address has been issued (the shopper may need to reveal it again after a reload). The address itself is never in this response. */
  addressAssigned: boolean;
  /** A payment arrived after the invoice expired or too late to confirm; the merchant decides. */
  paidLate: boolean;
  /** The invoice ended with less than the amount paid. */
  paidPartial: boolean;
  /** A settled payment's block left the chain; the merchant is reviewing. */
  paymentReorged: boolean;
  /**
   * Where the merchant asked the shopper to be sent back to (`checkout.redirectURL`). Present only while the
   * URL's site is still one the store allows, so removing a site in the dashboard stops the return at once for
   * invoices already created. The merchant chose this address for the shopper, who holds the invoice link, so it
   * is as visible as the link; a shop should not put anything in it that the link's holder must not see.
   */
  returnTo?: { url: string; host: string; automatically: boolean };
  /**
   * Manual approval (ADR 0013), present only while the shop has not accepted the order (`pending`: nothing can be
   * paid yet, the satoshi amounts are 0 and the checkout shows a waiting message) or has turned it down
   * (`declined`). An approved invoice and one that never needed approval carry nothing here.
   */
  approval?: 'pending' | 'declined';
  /** The store lets the page start the bot check by itself (ADR 0005 addendum). Absent when off. */
  autoReveal?: true;
  /** The store's name and, when set, brand colour (`#rrggbb`) and whether a logo is served at /i/:id/logo. */
  branding?: { name: string; color?: string; logo?: true };
}

/** The `returnTo` of a stored invoice row, or nothing when it has none or its site is no longer allowed. */
export function returnFor(row: { redirect_url: string | null; redirect_automatically: number; redirect_origins: string }): Pick<ShopperStatus, 'returnTo'> {
  if (row.redirect_url === null) return {};
  const r = parseRedirectUrl(row.redirect_url);
  if (!r.ok || !redirectOriginAllowed(row.redirect_origins, r.value.origin)) return {};
  return { returnTo: { url: r.value.url, host: new URL(r.value.url).host, automatically: row.redirect_automatically === 1 } };
}

export function shopperStatus(rec: InvoiceRecord, price: { amount: string; currency: string; autoReveal?: boolean; branding?: ShopperStatus['branding'] } & Pick<ShopperStatus, 'returnTo'>, nowMs: number): ShopperStatus {
  const s = rec.state;
  const due = Math.max(0, s.amountSats - s.paidSats);
  const required = Math.max(1, rec.requiredConfirmations);
  let confirmations = 0;
  if (s.status === 'Settled') confirmations = required;
  else if (s.status === 'Confirming') confirmations = Math.max(1, Math.min(rec.lastCheck?.confirmations ?? 1, required));
  const held = approvalStatus(s);
  const pending = held === 'pending';
  return {
    invoiceId: rec.invoiceId,
    status: s.status,
    // The amount the owner approved, which may differ from the one the shop asked for (ADR 0013).
    amount: rec.approval?.approvedAmount ?? price.amount,
    currency: price.currency,
    // While the invoice is held its satoshi amount is only an estimate and nothing can be paid: not shown.
    amountSats: pending ? 0 : s.amountSats,
    amountBtc: satsToBtc(pending ? 0 : s.amountSats),
    paidSats: s.paidSats,
    dueSats: pending ? 0 : due,
    dueBtc: satsToBtc(pending ? 0 : due),
    confirmations,
    requiredConfirmations: required,
    expiresAt: Math.floor(s.expiresAt / 1000),
    now: Math.floor(nowMs / 1000),
    addressAssigned: rec.address !== undefined,
    paidLate: s.paidLate,
    paidPartial: s.paidPartial,
    paymentReorged: s.status === 'Expired' && s.reviewReason === 'block-reorged',
    ...(price.returnTo ? { returnTo: price.returnTo } : {}),
    ...(price.autoReveal ? { autoReveal: true as const } : {}),
    ...(price.branding ? { branding: price.branding } : {}),
    ...(held === 'pending' || held === 'declined' ? { approval: held } : {}),
  };
}
