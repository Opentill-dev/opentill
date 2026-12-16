// The shopper status contract (GET /checkout/:invoiceId/status) and the pure mapping from
// it to what the page shows. No DOM here, so every state is unit tested.
import type { MessageKey } from './i18n';
import { isHexColor } from './brandcolor';

export type InvoiceStatus = 'New' | 'Seen' | 'Confirming' | 'Settled' | 'Underpaid' | 'Expired' | 'Invalid';

/** Mirrors apps/worker/src/checkout-status.ts (ShopperStatus). */
export interface ShopperStatus {
  invoiceId: string;
  status: InvoiceStatus;
  amount: string;
  currency: string;
  amountSats: number;
  amountBtc: string;
  paidSats: number;
  dueSats: number;
  dueBtc: string;
  confirmations: number;
  requiredConfirmations: number;
  expiresAt: number;
  now: number;
  addressAssigned: boolean;
  paidLate: boolean;
  paidPartial: boolean;
  paymentReorged: boolean;
  /** Where the shop asked the shopper to be sent back to; only a well-formed https address is kept (`safeReturnTo`). */
  returnTo?: { url: string; host: string; automatically: boolean };
  /**
   * Manual approval (ADR 0013): `pending` while the shop has not accepted the order (nothing can be paid, the
   * amounts are 0), `declined` when it turned the order down. Absent for every other invoice.
   */
  approval?: 'pending' | 'declined';
  /** The store lets the page start the bot check by itself (ADR 0005 addendum). Absent when off. */
  autoReveal?: true;
  /** The store's name and, when set, its brand colour and whether /i/:id/logo has a logo. */
  branding?: { name: string; color?: string; logo?: true };
}

/**
 * The return address from an untrusted status body, or undefined. The worker only sends one while the store still
 * allows its site; this is the page's own check before it ever links or navigates to it: https, no credentials,
 * and a `host` that really is the URL's host (the page shows it as the name of the place the shopper is going to).
 */
export function safeReturnTo(v: unknown): ShopperStatus['returnTo'] {
  if (typeof v !== 'object' || v === null) return undefined;
  const r = v as Record<string, unknown>;
  if (typeof r.url !== 'string' || typeof r.host !== 'string' || typeof r.automatically !== 'boolean') return undefined;
  try {
    const u = new URL(r.url);
    if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.host !== r.host || r.url.length > 2000) return undefined;
    return { url: u.href, host: u.host, automatically: r.automatically };
  } catch {
    return undefined;
  }
}

const STATUSES: readonly string[] = ['New', 'Seen', 'Confirming', 'Settled', 'Underpaid', 'Expired', 'Invalid'];

/** Validate an untrusted JSON body into a ShopperStatus, or undefined. */
export function parseShopperStatus(body: unknown): ShopperStatus | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const b = body as Record<string, unknown>;
  const int = (k: string) => (typeof b[k] === 'number' && Number.isSafeInteger(b[k]) && (b[k] as number) >= 0 ? (b[k] as number) : undefined);
  const str = (k: string) => (typeof b[k] === 'string' ? (b[k] as string) : undefined);
  const bool = (k: string) => (typeof b[k] === 'boolean' ? (b[k] as boolean) : undefined);
  const status = str('status');
  const out = {
    invoiceId: str('invoiceId'), status, amount: str('amount'), currency: str('currency'),
    amountSats: int('amountSats'), amountBtc: str('amountBtc'), paidSats: int('paidSats'), dueSats: int('dueSats'), dueBtc: str('dueBtc'),
    confirmations: int('confirmations'), requiredConfirmations: int('requiredConfirmations'), expiresAt: int('expiresAt'), now: int('now'),
    addressAssigned: bool('addressAssigned'), paidLate: bool('paidLate'), paidPartial: bool('paidPartial'), paymentReorged: bool('paymentReorged'),
  };
  if (!status || !STATUSES.includes(status)) return undefined;
  if (Object.values(out).some((v) => v === undefined)) return undefined;
  const returnTo = safeReturnTo(b.returnTo);
  const br = b.branding as Record<string, unknown> | undefined;
  const branding: ShopperStatus['branding'] =
    br && typeof br === 'object' && typeof br.name === 'string' && br.name.length <= 100
      ? { name: br.name, ...(isHexColor(br.color) ? { color: br.color } : {}), ...(br.logo === true ? { logo: true as const } : {}) }
      : undefined;
  // A value this page does not know is not ignored: "pending" shown as a payable invoice would invite a payment
  // the shop has not accepted. The answer is refused and the page keeps retrying.
  if (b.approval !== undefined && b.approval !== 'pending' && b.approval !== 'declined') return undefined;
  return { ...(out as ShopperStatus), ...(returnTo ? { returnTo } : {}), ...(b.approval ? { approval: b.approval } : {}), ...(b.autoReveal === true ? { autoReveal: true as const } : {}), ...(branding ? { branding } : {}) };
}

export type ViewId =
  | 'pay' // New: show how to pay
  | 'detected' // Seen
  | 'confirming'
  | 'settled'
  | 'underpaid'
  | 'expired'
  | 'late' // paid after expiry, merchant decides
  | 'partial' // expired with a partial payment
  | 'reorged' // settled payment's block left the chain, merchant reviewing
  | 'held' // the shop has not accepted the order yet (manual approval)
  | 'declined' // the shop turned the order down
  | 'invalid';

export type Tone = 'neutral' | 'progress' | 'success' | 'warning' | 'danger';

export interface View {
  id: ViewId;
  tone: Tone;
  title: MessageKey;
  body: MessageKey;
  /** Show the address, QR code and amount to pay. */
  showPayment: boolean;
  /** Show the expiry countdown. */
  showCountdown: boolean;
  /** Show a confirmations progress bar. */
  showProgress: boolean;
  /** Show "received so far / remaining". */
  showRemaining: boolean;
  /** The shopper may still need to pay: gives the "pay again would be wrong" states false. */
  payable: boolean;
}

const base = { showPayment: false, showCountdown: false, showProgress: false, showRemaining: false, payable: false };

/**
 * State to view. `secondsLeft` is the countdown against the server clock: a New invoice
 * whose time ran out is shown as expired at once, before the server's alarm marks it.
 * Anything with money received after expiry says "contact the merchant" and never
 * "settled" (late payments wait for the merchant, CODE-11).
 */
export function viewFor(s: ShopperStatus, secondsLeft: number): View {
  switch (s.status) {
    case 'New':
      // Held for the shop's approval (ADR 0013): never a payable view, whatever else the status says.
      if (s.approval === 'pending' && secondsLeft > 0) return { ...base, id: 'held', tone: 'progress', title: 'status.held.title', body: 'status.held.body' };
      if (secondsLeft <= 0) return { ...base, id: 'expired', tone: 'warning', title: 'status.expired.title', body: 'status.expired.body' };
      return { ...base, id: 'pay', tone: 'neutral', title: 'status.new.title', body: 'status.new.body', showPayment: true, showCountdown: true, payable: true };
    case 'Seen':
      return { ...base, id: 'detected', tone: 'progress', title: 'status.seen.title', body: 'status.seen.body' };
    case 'Confirming':
      return { ...base, id: 'confirming', tone: 'progress', title: 'status.confirming.title', body: 'status.confirming.body', showProgress: true };
    case 'Settled':
      return { ...base, id: 'settled', tone: 'success', title: 'status.settled.title', body: 'status.settled.body' };
    case 'Underpaid':
      // Out of time: stop asking for money, even before the server has marked it (it holds during a chain outage).
      if (secondsLeft <= 0) return { ...base, id: 'partial', tone: 'warning', title: 'status.partial.title', body: 'status.partial.body' };
      return {
        ...base, id: 'underpaid', tone: 'warning', title: 'status.underpaid.title', body: 'status.underpaid.body',
        showPayment: true, showCountdown: true, showRemaining: true, payable: true,
      };
    case 'Expired':
      if (s.paymentReorged) return { ...base, id: 'reorged', tone: 'neutral', title: 'status.reorged.title', body: 'status.reorged.body' };
      if (s.paidLate) return { ...base, id: 'late', tone: 'warning', title: 'status.late.title', body: 'status.late.body' };
      if (s.paidPartial || s.paidSats > 0) return { ...base, id: 'partial', tone: 'warning', title: 'status.partial.title', body: 'status.partial.body' };
      return { ...base, id: 'expired', tone: 'warning', title: 'status.expired.title', body: 'status.expired.body' };
    case 'Invalid':
      if (s.approval === 'declined') return { ...base, id: 'declined', tone: 'danger', title: 'status.declined.title', body: 'status.declined.body' };
      return { ...base, id: 'invalid', tone: 'danger', title: 'status.invalid.title', body: 'status.invalid.body' };
  }
}

/** Seconds until expiry on the server's clock, given when we received `s` (client ms). */
export function secondsLeft(s: Pick<ShopperStatus, 'expiresAt' | 'now'>, receivedAtMs: number, nowMs: number): number {
  const elapsed = Math.max(0, (nowMs - receivedAtMs) / 1000);
  return s.expiresAt - (s.now + elapsed);
}

/**
 * The four-step track under the status line (Waiting, In mempool, Confirming n/m, Paid): the index of the
 * current step, or undefined for the states that leave the happy path (expired, late, partial, review,
 * invalid), which show a notice instead.
 */
export function stepsFor(view: ViewId): { current: 0 | 1 | 2 | 3 } | undefined {
  switch (view) {
    case 'pay':
    case 'underpaid':
      return { current: 0 };
    case 'detected':
      return { current: 1 };
    case 'confirming':
      return { current: 2 };
    case 'settled':
      return { current: 3 };
    default:
      return undefined;
  }
}
