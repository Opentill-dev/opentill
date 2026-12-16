// Pure view logic for the merchant dashboard (unit tested; the DOM code only places the results).
import type { Delivery, GapLimitResponse, GreenfieldStatus, Invoice, MerchantError, RunLevel, StoreLimits } from './api';

export type Tone = 'neutral' | 'progress' | 'success' | 'warning' | 'danger' | 'outline';

// --- Invoices ------------------------------------------------------------------------------------------------

export interface Pill {
  label: string;
  tone: Tone;
}

/** One status pill per Greenfield status and additional status, so every state reads at a glance. */
export function invoicePill(inv: Pick<Invoice, 'status' | 'additionalStatus'> & Pick<Partial<Invoice>, 'approval'>): Pill {
  const extra = inv.additionalStatus;
  // Manual approval (ADR 0013) reads before the Greenfield status, which shows a held invoice as plain New.
  if (inv.approval?.status === 'pending' && inv.status === 'New') return { label: 'Awaiting approval', tone: 'warning' };
  if (inv.approval?.status === 'declined') return { label: 'Declined', tone: 'danger' };
  if (inv.approval?.status === 'expired') return { label: 'Expired · not decided', tone: 'outline' };
  switch (inv.status) {
    case 'New':
      return extra === 'PaidPartial' ? { label: 'Underpaid', tone: 'warning' } : { label: 'New', tone: 'neutral' };
    case 'Processing':
      return { label: extra === 'PaidLate' ? 'Processing · late' : 'Processing', tone: 'progress' };
    case 'Settled':
      if (extra === 'Marked') return { label: 'Settled · marked', tone: 'success' };
      if (extra === 'PaidLate') return { label: 'Settled · paid late', tone: 'success' };
      if (extra === 'PaidOver') return { label: 'Settled · overpaid', tone: 'success' };
      return { label: 'Settled', tone: 'success' };
    case 'Expired':
      if (extra === 'PaymentReorged') return { label: 'Reorged · review', tone: 'warning' };
      if (extra === 'PaidLate') return { label: 'Paid late · review', tone: 'warning' };
      if (extra === 'PaidPartial') return { label: 'Partial · review', tone: 'warning' };
      return { label: 'Expired', tone: 'outline' };
    case 'Invalid':
      return { label: extra === 'Marked' ? 'Invalid · marked' : 'Invalid', tone: 'danger' };
    default:
      return { label: String(inv.status), tone: 'neutral' };
  }
}

/** An expired invoice that received money (late, partial, reorged) or carries a verification note waits for the merchant. */
export function needsReview(inv: Pick<Invoice, 'status' | 'additionalStatus' | 'availableStatusesForManualMarking' | 'verificationNote'>): boolean {
  if (inv.availableStatusesForManualMarking.length === 0) return false;
  return ['PaidLate', 'PaidPartial', 'PaymentReorged'].includes(inv.additionalStatus) || Boolean(inv.verificationNote);
}

export interface MarkingView {
  needsReview: boolean;
  options: Array<'Settled' | 'Invalid'>;
  /** Plain explanation of why this invoice waits for a decision, from the Greenfield statuses. */
  reason: string;
}

export function markingView(inv: Pick<Invoice, 'status' | 'additionalStatus' | 'availableStatusesForManualMarking'>): MarkingView {
  const options = inv.availableStatusesForManualMarking;
  if (options.length === 0) return { needsReview: false, options, reason: 'No decision is needed for this invoice.' };
  const reason =
    inv.additionalStatus === 'PaymentReorged'
      ? 'A settled payment is no longer in the best chain. Check your wallet and the chain before deciding.'
      : inv.additionalStatus === 'PaidLate'
        ? 'A payment arrived after the invoice expired (or did not confirm in time). The price lock may be stale.'
        : inv.additionalStatus === 'PaidPartial'
          ? 'The invoice expired with a partial payment.'
          : 'The invoice expired. Mark it only if you know a payment arrived.';
  return { needsReview: true, options, reason };
}

/** Filter values of the status select: a Greenfield status, "review" (expired with money, client-side), or all. */
export type StatusFilter = '' | GreenfieldStatus | 'review' | 'approval';
export const STATUS_FILTERS: ReadonlyArray<{ value: StatusFilter; label: string }> = [
  { value: '', label: 'Status: All' },
  { value: 'New', label: 'New' },
  { value: 'Processing', label: 'Processing' },
  { value: 'Settled', label: 'Settled' },
  { value: 'Expired', label: 'Expired' },
  { value: 'Invalid', label: 'Invalid' },
  { value: 'review', label: 'Needs review' },
  { value: 'approval', label: 'Awaiting approval' },
];
export const statusQuery = (f: StatusFilter): GreenfieldStatus[] => (f === '' || f === 'approval' ? [] : f === 'review' ? ['Expired'] : [f]);
/** The server-side filter for invoices waiting for the owner's decision. */
export const approvalQuery = (f: StatusFilter): 'pending' | undefined => (f === 'approval' ? 'pending' : undefined);

/** An invoice the owner may decide now: held, and its hold has not run out. */
export const awaitsApproval = (inv: Pick<Invoice, 'status'> & Pick<Partial<Invoice>, 'approval'>): boolean => inv.approval?.status === 'pending' && inv.status === 'New';

export type DateRange = 'all' | 'today' | '7d' | '30d';
/** Unix-seconds start of a creation-date range in the browser's time zone; undefined for all time. */
export function rangeStart(range: DateRange, nowMs: number): number | undefined {
  if (range === 'all') return undefined;
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  if (range === '7d') d.setDate(d.getDate() - 6);
  if (range === '30d') d.setDate(d.getDate() - 29);
  return Math.floor(d.getTime() / 1000);
}

/** The order reference a shop usually puts in the metadata, if it is a short plain string. */
export function orderIdOf(inv: Pick<Invoice, 'metadata'>): string | undefined {
  const v = inv.metadata?.orderId;
  return typeof v === 'string' && v.length > 0 && v.length <= 64 ? v : typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : undefined;
}

/** Client-side search over the loaded page: id, order id, amount and currency, case-insensitive. */
export function matchesSearch(inv: Pick<Invoice, 'id' | 'amount' | 'currency' | 'metadata'>, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [inv.id, orderIdOf(inv) ?? '', inv.amount, `${inv.amount} ${inv.currency}`].some((s) => s.toLowerCase().includes(q));
}

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const shortId = (id: string): string => id.slice(0, 8);

/** "€42.50" for fiat, "0.0015 BTC", "1,500 sats". */
export function formatAmount(amount: string, currency: string, locale?: string): string {
  const n = Number(amount);
  if (!Number.isFinite(n)) return `${amount} ${currency}`;
  if (currency === 'BTC') return `${amount} BTC`;
  if (currency === 'SATS') return `${new Intl.NumberFormat(locale).format(n)} sats`;
  try {
    return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(n);
  } catch {
    return `${amount} ${currency}`;
  }
}

/** The second line of the amount cell: what was paid, in BTC, once anything was. */
export const paidLine = (inv: Pick<Invoice, 'paidAmount'>): string | undefined =>
  Number(inv.paidAmount) > 0 ? `${inv.paidAmount} BTC paid` : undefined;

// --- Wallet gap limit -------------------------------------------------------------------------------------

export interface GapLimitView {
  level: RunLevel | 'none';
  tone: Tone;
  headline: string;
  /** 0..100 for the meter (a run over the limit shows full). */
  percent: number;
  stats: Array<{ label: string; value: string; hint: string }>;
  advice?: string;
  warning?: string;
}

const LEVEL_TONE: Record<RunLevel, Tone> = { ok: 'success', notice: 'neutral', warning: 'warning', exhausted: 'danger' };

/** What the gap-limit answer means for the merchant. Addresses are never reused (ADR 0005): abandoned ones keep counting. */
export function gapLimitView(g: GapLimitResponse): GapLimitView {
  if (!g.wallet) {
    return {
      level: 'none',
      tone: 'neutral',
      headline: 'No address has been issued yet.',
      percent: 0,
      stats: [{ label: 'Gap limit', value: String(g.walletGapLimit), hint: 'Must equal the gap limit set in your wallet.' }],
    };
  }
  const headline =
    g.level === 'exhausted' || !g.canIssue
      ? 'Shoppers cannot get a new address until a payment confirms or the limit is raised.'
      : g.level === 'warning'
        ? 'Most of the gap limit is in use. Raise it soon.'
        : g.level === 'notice'
          ? 'Half of the gap limit is in use.'
          : 'New invoices can get an address.';
  const view: GapLimitView = {
    level: g.level,
    tone: LEVEL_TONE[g.level],
    headline,
    percent: Math.max(0, Math.min(100, g.usedPercent)),
    stats: [
      { label: 'Gap limit', value: String(g.walletGapLimit), hint: 'Must equal the gap limit set in your wallet.' },
      { label: 'In use', value: `${g.run} (${g.usedPercent}%)`, hint: 'Addresses issued since the last confirmed payment.' },
      { label: 'Abandoned', value: String(g.abandoned), hint: 'Never paid. Never reused, so they keep counting.' },
      { label: 'Headroom', value: String(g.headroom), hint: 'New addresses left before the limit.' },
      { label: 'Suggested limit', value: String(g.suggestedLimit), hint: 'Set it in your wallet first, then here.' },
    ],
  };
  if (g.advice) view.advice = g.advice;
  if (g.warning) view.warning = g.warning;
  return view;
}

/** Parse a whole number field; undefined unless it is an integer in range. */
export function parseIntInput(raw: string, min: number, max: number): number | undefined {
  const s = raw.trim().replace(/[,_\s]/g, '');
  if (!/^\d{1,16}$/.test(s)) return undefined;
  const n = Number(s);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : undefined;
}
export const parseGapLimitInput = (raw: string, min = 1, max = 1000): number | undefined => parseIntInput(raw, min, max);

// --- Wallet onboarding -------------------------------------------------------------------------------------

const SCRIPT_TYPE_NAMES: Record<string, string> = {
  p2wpkh: 'Native SegWit (BIP84, bc1q…)',
  'p2sh-p2wpkh': 'Nested SegWit (BIP49, 3…)',
  p2tr: 'Taproot (BIP86, bc1p…)',
};
export const scriptTypeName = (t: string): string => SCRIPT_TYPE_NAMES[t] ?? t;

/** Split an address for display: the first and last 4 characters are what people compare. */
export function addressParts(a: string): { head: string; middle: string; tail: string } {
  if (a.length <= 12) return { head: a, middle: '', tail: '' };
  return { head: a.slice(0, 4), middle: a.slice(4, -4), tail: a.slice(-4) };
}

/** Quote a value for a POSIX shell (single quotes; an embedded ' closes, escapes and reopens). */
export const shellQuote = (v: string): string => `'${v.replace(/'/g, `'\\''`)}'`;

/**
 * The operator's command that connects this wallet (scripts/provision.mjs) for a store that exists and has
 * no wallet yet. Saving from the dashboard needs merchant sign-in (CODE-02), so this is how it is done today.
 */
export function provisionCommand(o: { storeId: string; descriptor?: string; scriptType?: string }): string {
  const lines = [
    'WALLET_ENC_KEY=<the Worker secret, base64> \\',
    '  node scripts/provision.mjs --user-id <owner user id> \\',
    `  --store-id ${shellQuote(o.storeId || '<store id>')} --no-api-key \\`,
    `  --wallet ${o.descriptor ? shellQuote(o.descriptor) : "'<xpub, zpub or descriptor>'"}${o.scriptType ? ' \\' : ' > wallet.sql'}`,
  ];
  if (o.scriptType) lines.push(`  --script-type ${o.scriptType} > wallet.sql`);
  lines.push('npx wrangler d1 execute opentill --remote --file wallet.sql   # from apps/worker');
  return lines.join('\n');
}

// --- Store limits --------------------------------------------------------------------------------------------

export function formatSats(sats: number, locale?: string): string {
  return `${new Intl.NumberFormat(locale).format(sats)} sats`;
}
export const satsToBtc = (sats: number): string => `${Math.floor(sats / 1e8)}.${String(sats % 1e8).padStart(8, '0')}`;

export function limitsRows(l: StoreLimits): Array<{ label: string; value: string; hint?: string }> {
  return [
    { label: 'Largest invoice', value: `${formatSats(l.maxInvoiceSats)} (${satsToBtc(l.maxInvoiceSats)} BTC)`, hint: 'Bigger invoices are refused when they are created; shoppers never see them.' },
    { label: 'Ceiling', value: `${formatSats(l.maxInvoiceSatsCeiling)}`, hint: 'Set by the operator; an API key cannot go above it.' },
    { label: 'Confirmations', value: String(l.requiredConfirmations), hint: 'The store setting. Larger amounts may need more (below).' },
  ];
}

// --- Webhooks ---------------------------------------------------------------------------------------------------

export const WEBHOOK_EVENTS = [
  'InvoiceReceivedPayment',
  'InvoiceProcessing',
  'InvoiceSettled',
  'InvoiceExpired',
  'InvoicePaymentReorged',
  'InvoiceInvalid',
  'InvoiceApproved',
  // Store events (ADR 0011): security alerts about the wallet.
  'StoreWalletConnected',
  'StoreWalletChangeRequested',
  'StoreWalletChangeApproved',
  'StoreWalletChangeCancelled',
  'StoreWalletChangeApplied',
] as const;
export const eventsSummary = (events: string[]): string => (events.includes('*') ? 'All events' : events.join(', '));

export const isRedeliverable = (d: Pick<Delivery, 'status'>): boolean => d.status !== 'delivered';

export const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

// --- Time and errors ---------------------------------------------------------------------------------------

export const formatTime = (ms: number | null, locale?: string): string =>
  ms === null || !Number.isFinite(ms) ? 'never' : new Date(ms).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });

/** `unix seconds` fields of the Greenfield invoice. */
export const formatUnixSeconds = (s: number, locale?: string): string => formatTime(s * 1000, locale);

/** "Thu 3 Dec, 14:21" in the table. */
export const formatShortDate = (s: number, locale?: string): string =>
  new Date(s * 1000).toLocaleString(locale, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** Merchant-facing text for a failed call. The server's own message is shown when it has one. */
export function describeError(e: MerchantError): string {
  switch (e.status) {
    case 0: return 'Could not reach the service. Check your connection.';
    case 401: return 'The API key is missing. Connect again.';
    case 403:
      if (e.code === 'unauthorized') return 'This API key is not valid for this store ID.';
      if (e.code === 'missing-permission') return `This API key does not have the permission for this: ${e.message}`;
      return `Not allowed: ${e.message}`;
    case 404: return e.code === 'store-not-found' ? 'Store not found.' : e.message;
    case 429: return `Too many requests${e.retryAfterSeconds ? `; try again in ${e.retryAfterSeconds} s` : ''}.`;
    default: return e.message;
  }
}

/** The route exists but is switched off until merchant sign-in ships (501). */
export const isNotEnabled = (e: MerchantError): boolean => e.status === 501;

// --- New invoice form and invoice timeline --------------------------------------------------------------------

export interface NewInvoiceForm {
  amount: string;
  currency: string;
  orderId: string;
  itemDesc: string;
  buyerEmail: string;
  expirationMinutes: string;
  /** Where to send the shopper after paying (https, a site the store allows in Settings). Optional. */
  redirectUrl?: string;
  redirectAutomatically?: boolean;
}

/** The Greenfield request for the form, or the first thing the merchant must fix. Order id, item and buyer email go in `metadata` (BTCPay's names). */
export function buildInvoiceRequest(f: NewInvoiceForm): { ok: true; body: Record<string, unknown> } | { ok: false; message: string; field: Exclude<keyof NewInvoiceForm, 'redirectAutomatically'> } {
  const amount = f.amount.trim();
  if (!/^\d{1,15}(\.\d{1,8})?$/.test(amount) || Number(amount) <= 0) return { ok: false, field: 'amount', message: 'Enter an amount above zero, for example 25 or 0.0015.' };
  const currency = f.currency.trim().toUpperCase();
  if (!/^[A-Z]{3,5}$/.test(currency)) return { ok: false, field: 'currency', message: 'Enter a currency code such as USD, EUR, BTC or SATS.' };
  const minutes = f.expirationMinutes.trim();
  if (minutes !== '' && (!/^\d+$/.test(minutes) || Number(minutes) < 1 || Number(minutes) > 1440)) return { ok: false, field: 'expirationMinutes', message: 'Minutes to pay must be a whole number from 1 to 1440.' };
  const email = f.buyerEmail.trim();
  if (email !== '' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, field: 'buyerEmail', message: 'That email address does not look right.' };
  const redirect = (f.redirectUrl ?? '').trim();
  if (redirect !== '') {
    try {
      const u = new URL(redirect);
      if (u.protocol !== 'https:') throw new Error('scheme');
    } catch {
      return { ok: false, field: 'redirectUrl', message: 'The return address must be a full https address, for example https://shop.example.com/thanks.' };
    }
  }
  const metadata: Record<string, string> = {};
  if (f.orderId.trim()) metadata.orderId = f.orderId.trim();
  if (f.itemDesc.trim()) metadata.itemDesc = f.itemDesc.trim();
  if (email) metadata.buyerEmail = email;
  return {
    ok: true,
    body: { amount, currency, ...(Object.keys(metadata).length > 0 ? { metadata } : {}), ...(minutes !== '' || redirect !== '' ? { checkout: { ...(minutes !== '' ? { expirationMinutes: Number(minutes) } : {}), ...(redirect !== '' ? { redirectURL: redirect, ...(f.redirectAutomatically ? { redirectAutomatically: true } : {}) } : {}) } } : {}) },
  };
}

export interface TimelineStep {
  label: string;
  detail?: string;
  state: 'done' | 'current' | 'todo' | 'bad';
}

/** Where an invoice is in its life, from what the API tells us (no separate event log is kept). `payments` are the on-chain payments, if loaded. */
export function invoiceTimeline(inv: Invoice, payments: Array<{ receivedDate: number; status: string }> = []): TimelineStep[] {
  const steps: TimelineStep[] = [{ label: 'Invoice created', detail: formatUnixSeconds(inv.createdTime), state: 'done' }];
  if (awaitsApproval(inv)) {
    steps.push({ label: 'Waiting for your approval', state: 'current' });
    return steps;
  }
  const revealed = inv.derivationIndex !== null || payments.length > 0;
  const first = payments.length > 0 ? Math.min(...payments.map((p) => p.receivedDate)) : undefined;
  const settled = inv.status === 'Settled';
  const dead = inv.status === 'Expired' || inv.status === 'Invalid';
  steps.push({ label: 'Payment address shown to the shopper', state: revealed ? 'done' : dead ? 'todo' : 'current' });
  steps.push({
    label: 'Payment seen on the network',
    ...(first !== undefined ? { detail: formatUnixSeconds(first) } : settled ? { detail: 'No payment recorded: marked settled by hand' } : {}),
    state: first !== undefined ? 'done' : revealed && !dead ? 'current' : 'todo',
  });
  if (inv.status === 'Expired') steps.push({ label: 'Expired', detail: formatUnixSeconds(inv.expirationTime), state: 'bad' });
  else if (inv.status === 'Invalid') steps.push({ label: 'Marked invalid', state: 'bad' });
  else steps.push({ label: 'Confirmed and settled', state: settled ? 'done' : first !== undefined ? 'current' : 'todo' });
  return steps;
}

/** A block explorer link for an on-chain transaction or address. Mainnet unless the address is a test-network one. */
export function explorerUrl(kind: 'tx' | 'address', value: string, addressHint?: string | null): string {
  const probe = addressHint ?? (kind === 'address' ? value : '');
  const base = /^(tb1|bcrt1|[mn2])/i.test(probe) && !/^(bc1|[13])/i.test(probe) ? 'https://mempool.space/signet' : 'https://mempool.space';
  return `${base}/${kind}/${encodeURIComponent(value)}`;
}

/** One CSV cell: quoted, and a leading = + - @ is defused so a spreadsheet never runs it as a formula. */
const csvCell = (v: unknown): string => {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};

/** The invoices as CSV (header row first), for a spreadsheet or the bookkeeper. */
export function invoicesToCsv(rows: Invoice[]): string {
  const head = ['Invoice ID', 'Created (UTC)', 'Status', 'Detail', 'Amount', 'Currency', 'Paid (BTC)', 'Order ID', 'Item', 'Buyer email', 'Checkout link'];
  const lines = [head.map(csvCell).join(',')];
  for (const i of rows) {
    const m = i.metadata ?? {};
    const text = (k: string) => (typeof m[k] === 'string' ? (m[k] as string) : '');
    lines.push(
      [i.id, new Date(i.createdTime * 1000).toISOString(), i.status, i.additionalStatus, i.amount, i.currency, i.paidAmount, orderIdOf(i) ?? '', text('itemDesc'), text('buyerEmail'), i.checkoutLink].map(csvCell).join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}
