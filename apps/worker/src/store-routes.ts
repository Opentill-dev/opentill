// Store routes shared by API keys and signed-in merchants (ADR 0011). Mounted by app.ts twice:
//   /api/v1/stores/:storeId/...     after apiKeyAuth (Greenfield `Authorization: token <key>`)
//   /session/v1/stores/:storeId/... after sessionStoreAuth (the user's membership: owner or viewer)
// The handlers only see `storeId`, `permissions` and `actor` (src/store-auth.ts), so a viewer gets exactly the
// read-only routes and nobody reaches another store. Session writes also pass the CSRF check, and the security
// settings among them (webhooks) need a fresh step-up.
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import {
  approvalStatus,
  bip21,
  gapLimitMessage,
  raiseLimitInstruction,
  MAX_WALLET_GAP_LIMIT,
  MIN_WALLET_GAP_LIMIT,
  normalizeWalletGapLimit,
  manualMarkingOptions,
  parseInvoiceRequest,
  parseStoredRate,
  priceInSats,
  satsToBtc,
  toGreenfield,
} from '@opentill/core';
import { audit } from './auth/audit';
import { alertOwners } from './auth/email';
import { requireStepUp, type AppEnv } from './auth/session';
import type { Env } from './env';
import { confirmationTiers, effectiveCap, requiredConfirmationsFor } from './launch-controls';
import type { InvoiceRecord } from './invoice-object';
import { Policies, requirePermission } from './permissions';
import { checkRateLimits, invoiceListRules, webhookRedeliverRules } from './rate-limit';
import { actorFields } from './store-auth';
import { storeAdmin } from './store-admin';
import { redeliver } from './webhook-consumer';
import { logEvent } from './log';

export const storeRoutes = new Hono<AppEnv>();

type ErrStatus = 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 501 | 503;
const greenfieldError = (c: Context<AppEnv>, status: ErrStatus, code: string, message: string) => c.json({ code, message }, status);

// Greenfield `GET /api/v1/stores/{storeId}`, the store read a shop's connection check makes. It returns the store's
// identity only (id, name, default currency): no setting, limit, wallet or webhook. So any key of the store that can
// view invoices may read it, which is less than BTCPay asks (its store object carries settings) because this one
// carries none. The route is also mounted under /session/v1 for the dashboard, where owners and viewers may read it.
storeRoutes.get('/stores/:storeId', requirePermission(Policies.CanViewInvoices), async (c) => {
  const row = await c.env.DB.prepare('SELECT id, name, default_currency FROM stores WHERE id = ?')
    .bind(c.get('storeId'))
    .first<{ id: string; name: string; default_currency: string }>();
  if (!row) return greenfieldError(c, 404, 'store-not-found', 'Store not found');
  c.header('Cache-Control', 'no-store');
  return c.json({ id: row.id, name: row.name, defaultCurrency: row.default_currency });
});

// --- Wallet gap limit (REV-02) ---------------------------------------------------
// The gap limit configured in the merchant's wallet. No address is issued more
// than this many indexes past the last confirmed payment, so every payment
// lands where the wallet scans. Addresses are never reused (ADR 0005), so
// released and abandoned addresses keep counting: GET reports the run, headroom,
// the abandoned count, a level (ok / notice from 50% / warning from 80% /
// exhausted), a suggestedLimit and, from 50%, an `advice` text. The remedy is to
// raise the gap limit in the wallet FIRST and then here (PUT). This is not wallet
// configuration: it never changes which keys are watched, only how far ahead
// addresses are handed out.
storeRoutes.get('/stores/:storeId/wallet-gap-limit', requirePermission(Policies.CanViewStoreSettings), async (c) => {
  const storeId = c.get('storeId');
  const row = await c.env.DB.prepare('SELECT wallet_gap_limit FROM stores WHERE id = ?').bind(storeId).first<{ wallet_gap_limit: number }>();
  if (!row) return greenfieldError(c, 404, 'store-not-found', 'Store not found');
  const walletGapLimit = normalizeWalletGapLimit(row.wallet_gap_limit);
  // The current run, for the merchant (REV-16): how much of the limit is in use,
  // what will be reissued, and whether new addresses can be issued right now.
  const run = await c.env.ALLOCATOR.get(c.env.ALLOCATOR.idFromName(storeId)).status(storeId);
  if (!run) return c.json({ walletGapLimit, wallet: false });
  // Addresses are never reused (ADR 0005): abandoned addresses keep counting until a payment confirms past
  // them, so the only remedies are a payment past them or a higher limit (wallet first, then this setting).
  const warning = run.overLimit
    ? `${run.run} addresses are issued since the last confirmed payment, more than the wallet gap limit (${run.walletGapLimit}). ` +
      `No new address is issued until a payment confirms past them or the limit is raised. ${raiseLimitInstruction(run.walletGapLimit)}`
    : !run.canIssue
      ? gapLimitMessage(run.walletGapLimit, run.run)
      : undefined;
  const advice =
    run.level === 'ok'
      ? undefined
      : `${run.usedPercent}% of the wallet gap limit is in use (${run.run} of ${run.walletGapLimit} addresses since the last confirmed payment, ` +
        `${run.abandoned} of them abandoned and never reused). ${raiseLimitInstruction(run.walletGapLimit)}`;
  return c.json({ ...run, wallet: true, ...(warning ? { warning } : {}), ...(advice ? { advice } : {}) });
});

storeRoutes.put('/stores/:storeId/wallet-gap-limit', requirePermission(Policies.CanModifyStoreSettings), requireStepUp('strong'), async (c) => {
  const body = await c.req.json<{ walletGapLimit?: unknown }>().catch(() => null);
  const v = body?.walletGapLimit;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < MIN_WALLET_GAP_LIMIT || v > MAX_WALLET_GAP_LIMIT) {
    return greenfieldError(c, 422, 'validation-error', `walletGapLimit must be an integer from ${MIN_WALLET_GAP_LIMIT} to ${MAX_WALLET_GAP_LIMIT}`);
  }
  const storeId = c.get('storeId');
  const before = await c.env.DB.prepare('SELECT wallet_gap_limit FROM stores WHERE id = ?').bind(storeId).first<{ wallet_gap_limit: number }>();
  const res = await c.env.DB.prepare('UPDATE stores SET wallet_gap_limit = ? WHERE id = ?').bind(v, storeId).run();
  if (res.meta.changes !== 1) return greenfieldError(c, 404, 'store-not-found', 'Store not found');
  // Audit trail (REV-29): a payment-safety setting.
  await audit(c.env, { action: 'wallet_gap_limit_changed', storeId, ...actorFields(c), ip: c.req.header('CF-Connecting-IP'), detail: { from: before?.wallet_gap_limit ?? null, to: v } });
  return c.json({ walletGapLimit: v });
});

export async function loadInvoiceRow(c: Context<AppEnv>) {
  return c.env.DB.prepare('SELECT amount, currency, created_at, metadata FROM invoices WHERE id = ? AND store_id = ?')
    .bind(c.req.param('invoiceId'), c.get('storeId'))
    .first<{ amount: string; currency: string; created_at: number; metadata: string }>();
}

storeRoutes.get('/stores/:storeId/invoices/:invoiceId', requirePermission(Policies.CanViewInvoices), async (c) => {
  let row = await loadInvoiceRow(c);
  if (!row && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(c.req.param('invoiceId') ?? '')) {
    // O-05: an invoice created after the point a D1 restore went back to still has its object; rebuild its row.
    // Only for a caller of this store with an invoice id it already knows; the object checks the store.
    // A failure (a foreign key the restore also took away, D1 down) answers the same 404 as before, never a 500.
    try {
      const restored = await c.env.INVOICE.get(c.env.INVOICE.idFromName(c.req.param('invoiceId')!)).restoreRow(c.get('storeId'));
      if (restored !== 'none') row = await loadInvoiceRow(c);
    } catch (err) {
      logEvent('error', 'invoice.row_restore_failed', { invoiceId: c.req.param('invoiceId'), storeId: c.get('storeId'), message: (err as Error).message });
    }
  }
  if (!row) return greenfieldError(c, 404, 'invoice-not-found', 'Invoice not found');
  const invoiceId = c.req.param('invoiceId');
  const record = await c.env.INVOICE.get(c.env.INVOICE.idFromName(invoiceId)).get();
  if (!record) return greenfieldError(c, 404, 'invoice-not-found', 'Invoice state not found');
  return c.json(
    greenfieldInvoice(c.env, record, {
      amount: row.amount,
      currency: row.currency,
      createdAt: row.created_at,
      metadata: JSON.parse(row.metadata) as Record<string, unknown>,
    }),
  );
});

// Invoice list (Greenfield `GET /api/v1/stores/{storeId}/invoices`), newest first, for the merchant dashboard
// and integrations. Store-scoped like every /api/v1 route (the key is bound to the store and the query filters on
// it), needs canviewinvoices, rate limited per API key (fails open). Each item is the same object as
// `GET .../invoices/:invoiceId`, read from the invoice's Durable Object; the status FILTER runs on the D1 copy
// of the status, which the outbox keeps in step (it can trail the object by a moment).
// Query: status (repeatable: New, Processing, Settled, Expired, Invalid), approval=pending (only invoices waiting for
// an owner's decision, ADR 0013), orderId (repeatable, up to 10: the
// shop's own id in metadata.orderId, exact match; a string or a whole number up to 9007199254740991), take (1..100, default 50), skip (0..10000), startDate / endDate
// (unix seconds, inclusive, on the creation time).
const LIST_STATUS: Readonly<Record<string, readonly string[]>> = {
  New: ['New', 'Underpaid'], // Greenfield shows an underpaid invoice as New + PaidPartial
  Processing: ['Seen', 'Confirming'],
  Settled: ['Settled'],
  Expired: ['Expired'],
  Invalid: ['Invalid'],
};
export const INVOICE_LIST_MAX_TAKE = 100;
export const INVOICE_LIST_MAX_SKIP = 10_000;
export const INVOICE_LIST_MAX_ORDER_IDS = 10;
export const INVOICE_LIST_MAX_ORDER_ID_LENGTH = 256;
/**
 * The order id of an invoice, as text: a string, or a whole number that SQLite holds exactly (a numeric `orderId` and
 * its decimal text are the same). Metadata reaches this Worker as JSON that JavaScript parsed into a double, so a
 * number above 2^53 - 1 is already rounded before it is stored: shops should send order ids as strings. A decimal, a boolean, null, an object, or a whole number beyond int64 (SQLite then
 * reads it as a REAL and its text would be `1.2345678901234567e+19`) has no order id and never matches. Migration
 * 0016 indexes exactly this expression with the store id: SQLite uses an expression index only for an identical one.
 */
export const ORDER_ID_SQL =
  "CASE WHEN json_type(metadata, '$.orderId') IN ('text', 'integer') AND typeof(json_extract(metadata, '$.orderId')) IN ('text', 'integer') " +
  "THEN CAST(json_extract(metadata, '$.orderId') AS TEXT) END";

export interface InvoiceListFilters {
  /** Internal statuses (already mapped from the Greenfield ones). */
  statuses: readonly string[];
  orderIds: readonly string[];
  /** Creation time bounds in ms: from inclusive, until exclusive. */
  fromMs?: number;
  untilMs?: number;
  /** Only invoices held for the owner's decision whose hold has not run out at this time (ms), ADR 0013. */
  pendingApprovalAt?: number;
  take: number;
  skip: number;
}

/** The list query, one place so that a test can ask SQLite which index it uses. */
export function invoiceListQuery(storeId: string, f: InvoiceListFilters): { sql: string; binds: Array<string | number> } {
  const where = ['store_id = ?'];
  const binds: Array<string | number> = [storeId];
  if (f.statuses.length > 0) {
    where.push(`status IN (${f.statuses.map(() => '?').join(', ')})`);
    binds.push(...f.statuses);
  }
  if (f.pendingApprovalAt !== undefined) {
    // The literal matches the partial index `invoices_approval`.
    where.push("approval = 'pending'", 'expires_at > ?');
    binds.push(f.pendingApprovalAt);
  }
  if (f.orderIds.length > 0) {
    where.push(`${ORDER_ID_SQL} IN (${f.orderIds.map(() => '?').join(', ')})`);
    binds.push(...f.orderIds);
  }
  // Next to an order id the dates only filter the few matches. `created_at + 0` keeps the planner from walking
  // `invoices_store` by date range instead of using the order id index (see the order by below).
  const created = f.orderIds.length > 0 ? 'created_at + 0' : 'created_at';
  if (f.fromMs !== undefined) {
    where.push(`${created} >= ?`);
    binds.push(f.fromMs);
  }
  if (f.untilMs !== undefined) {
    where.push(`${created} < ?`);
    binds.push(f.untilMs);
  }
  // With an order id the matches are few, but SQLite cannot know that without statistics and would walk the store's
  // invoices in `invoices_store` order to skip the sort. `created_at + 0` is the same order that no index can give,
  // so it picks the index with the order ids instead and sorts the few rows it finds. Both are the same values.
  const orderBy = f.orderIds.length > 0 ? 'created_at + 0 DESC, id DESC' : 'created_at DESC, id DESC';
  return {
    sql: `SELECT id, amount, currency, created_at, metadata FROM invoices WHERE ${where.join(' AND ')}
        ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
    binds: [...binds, f.take, f.skip],
  };
}

/** A whole number from the query in [min, max], the default when absent, or undefined when malformed. */
function queryInt(raw: string | undefined, min: number, max: number, dflt: number | undefined): number | undefined | null {
  if (raw === undefined || raw === '') return dflt;
  if (!/^\d{1,12}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= min && n <= max ? n : null;
}

storeRoutes.get(
  '/stores/:storeId/invoices',
  requirePermission(Policies.CanViewInvoices),
  async (c, next) => {
    const decision = await checkRateLimits(invoiceListRules(c.env.INVOICE_LIST_RATE_LIMIT_PER_KEY, c.get('apiKeyId') ?? `user:${c.get('userId')}`), {
      onError: 'open',
      log: (m) => console.error(m),
    });
    if (!decision.ok) {
      c.header('Retry-After', String(decision.retryAfterSeconds));
      return greenfieldError(c, 429, 'rate-limited', `Too many invoice list requests for this API key; retry after ${decision.retryAfterSeconds} seconds.`);
    }
    await next();
  },
  async (c) => {
    const storeId = c.get('storeId');
    const statuses = c.req.queries('status') ?? [];
    if (statuses.length > 5 || statuses.some((s) => !Object.hasOwn(LIST_STATUS, s))) {
      return greenfieldError(c, 422, 'validation-error', `status must be one or more of ${Object.keys(LIST_STATUS).join(', ')}`);
    }
    const givenOrderIds = c.req.queries('orderId') ?? [];
    const orderIds = [...new Set(givenOrderIds)];
    if (givenOrderIds.length > INVOICE_LIST_MAX_ORDER_IDS || orderIds.some((v) => v.length < 1 || v.length > INVOICE_LIST_MAX_ORDER_ID_LENGTH)) {
      return greenfieldError(c, 422, 'validation-error', `orderId may be given up to ${INVOICE_LIST_MAX_ORDER_IDS} times, each 1 to ${INVOICE_LIST_MAX_ORDER_ID_LENGTH} characters`);
    }
    const take = queryInt(c.req.query('take'), 1, INVOICE_LIST_MAX_TAKE, 50);
    const skip = queryInt(c.req.query('skip'), 0, INVOICE_LIST_MAX_SKIP, 0);
    const start = queryInt(c.req.query('startDate'), 0, 1e11, undefined);
    const end = queryInt(c.req.query('endDate'), 0, 1e11, undefined);
    if (take === null || take === undefined) return greenfieldError(c, 422, 'validation-error', `take must be a whole number from 1 to ${INVOICE_LIST_MAX_TAKE}`);
    if (skip === null || skip === undefined) {
      return greenfieldError(c, 422, 'validation-error', `skip must be a whole number from 0 to ${INVOICE_LIST_MAX_SKIP}; narrow the dates to go further back`);
    }
    if (start === null || end === null) return greenfieldError(c, 422, 'validation-error', 'startDate and endDate must be unix times in seconds');
    if (start !== undefined && end !== undefined && start > end) return greenfieldError(c, 422, 'validation-error', 'startDate is after endDate');

    const approval = c.req.query('approval');
    if (approval !== undefined && approval !== 'pending') return greenfieldError(c, 422, 'validation-error', 'approval must be "pending"');
    const internal = [...new Set(statuses.flatMap((s) => LIST_STATUS[s]!))];
    const { sql, binds } = invoiceListQuery(storeId, {
      statuses: internal,
      ...(approval === 'pending' ? { pendingApprovalAt: Date.now() } : {}),
      orderIds,
      fromMs: start !== undefined ? start * 1000 : undefined,
      untilMs: end !== undefined ? (end + 1) * 1000 : undefined,
      take,
      skip,
    });
    const rows = await c.env.DB.prepare(sql)
      .bind(...binds)
      .all<{ id: string; amount: string; currency: string; created_at: number; metadata: string }>();
    const items = await Promise.all(
      (rows.results ?? []).map(async (row) => {
        const record = await c.env.INVOICE.get(c.env.INVOICE.idFromName(row.id)).get();
        // Belt and braces: the object must agree that it belongs to this store.
        if (!record || record.storeId !== storeId) return undefined;
        return greenfieldInvoice(c.env, record, {
          amount: row.amount,
          currency: row.currency,
          createdAt: row.created_at,
          metadata: JSON.parse(row.metadata) as Record<string, unknown>,
        });
      }),
    );
    c.header('Cache-Control', 'no-store');
    return c.json(items.filter((i) => i !== undefined));
  },
);


/** BTCPay `InvoicePaymentMethodDataModel` for the on-chain method. */
export function paymentMethod(rec: InvoiceRecord) {
  const s = rec.state;
  const due = Math.max(0, s.amountSats - s.paidSats);
  return {
    paymentMethodId: 'BTC-CHAIN',
    currency: 'BTC',
    destination: rec.address ?? null,
    paymentLink: rec.address ? bip21(rec.address, due || s.amountSats) : null,
    rate: null,
    paymentMethodPaid: satsToBtc(s.paidSats),
    totalPaid: satsToBtc(s.paidSats),
    due: satsToBtc(due),
    amount: satsToBtc(s.amountSats),
    paymentMethodFee: '0.00000000',
    payments: rec.ledger.map((e) => ({
      id: `${e.txid}-${e.vout}`,
      receivedDate: Math.floor(e.firstSeen / 1000),
      value: satsToBtc(e.value),
      fee: '0.00000000',
      status: e.blockHash ? 'Settled' : 'Processing',
      destination: e.address,
    })),
    activated: rec.address !== undefined,
    additionalData: rec.derivationIndex !== undefined ? { keyPath: `0/${rec.derivationIndex}` } : {},
  };
}

// Greenfield payment methods. Reading them never assigns an address (REV-07):
// a key that may only view invoices (reports, dashboards) must not spend a
// derivation index. An invoice without an address shows `activated: false`
// until the checkout route or the activate call below assigns one (ADR 0008),
// like BTCPay's unactivated payment methods.
storeRoutes.get('/stores/:storeId/invoices/:invoiceId/payment-methods', requirePermission(Policies.CanViewInvoices), async (c) => {
  if (!(await loadInvoiceRow(c))) return greenfieldError(c, 404, 'invoice-not-found', 'Invoice not found');
  const rec = await c.env.INVOICE.get(c.env.INVOICE.idFromName(c.req.param('invoiceId')!)).get();
  if (!rec) return greenfieldError(c, 404, 'invoice-not-found', 'Invoice state not found');
  return c.json([paymentMethod(rec)]);
});

// Merchant review of late payments (CODE-11): Expired invoices only.
storeRoutes.post('/stores/:storeId/invoices/:invoiceId/status', requirePermission(Policies.CanManageInvoiceStatus), requireStepUp('strong'), async (c) => {
  if (!(await loadInvoiceRow(c))) return greenfieldError(c, 404, 'invoice-not-found', 'Invoice not found');
  const body = await c.req.json<{ status?: unknown }>().catch(() => null);
  const status = body?.status;
  if (status !== 'Settled' && status !== 'Invalid') {
    return greenfieldError(c, 422, 'validation-error', 'status must be "Settled" or "Invalid"');
  }
  const rec = await c.env.INVOICE.get(c.env.INVOICE.idFromName(c.req.param('invoiceId'))).mark(status);
  if (!rec) return greenfieldError(c, 422, 'invoice-not-markable', 'Only expired invoices can be marked.');
  await audit(c.env, { action: 'invoice_marked', storeId: c.get('storeId'), ...actorFields(c), ip: c.req.header('CF-Connecting-IP'), detail: { invoiceId: rec.invoiceId, status } });
  // A dashboard mark overrides what the chain showed, so owners hear of it (W-01). Plugins marking by API key do not mail.
  if (c.get('actor')?.kind === 'session') {
    await alertOwners(c.env, c.get('storeId'), `An invoice was marked ${status} by hand`, `Invoice ${rec.invoiceId} was marked ${status} in the dashboard. If this was not you or another owner, sign in, check the invoice and sign out everywhere.`);
  }
  const row = (await loadInvoiceRow(c))!;
  return c.json(greenfieldInvoice(c.env, rec, {
    amount: row.amount,
    currency: row.currency,
    createdAt: row.created_at,
    metadata: JSON.parse(row.metadata) as Record<string, unknown>,
  }));
});

// --- Manual approval (ADR 0013) -----------------------------------------------------------------------------
// A held invoice has no address and takes no payment until an owner decides. Deciding is a dashboard action: a
// signed-in owner with a STRONG step-up. An API key is refused, because a key that could approve would make the
// human gate pointless (a leaked key must not release held invoices). Both decisions are audit-logged.
const ownerOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get('actor')?.kind === 'api-key') {
    return c.json({ code: 'dashboard-required', message: 'An API key cannot approve or decline an invoice. Sign in to the dashboard (passkey or recovery code required) to do it.' }, 403);
  }
  await next();
};

async function decideInvoice(c: Context<AppEnv>, kind: 'approve' | 'decline') {
  const storeId = c.get('storeId');
  const invoiceId = c.req.param('invoiceId')!;
  const row = await loadInvoiceRow(c);
  if (!row) return greenfieldError(c, 404, 'invoice-not-found', 'Invoice not found');
  const stub = c.env.INVOICE.get(c.env.INVOICE.idFromName(invoiceId));
  const rec = await stub.get();
  if (!rec) return greenfieldError(c, 404, 'invoice-not-found', 'Invoice state not found');
  if (rec.state.approval !== 'pending' || !rec.approval) return greenfieldError(c, 409, 'invoice-not-pending', 'This invoice is not waiting for approval.');
  const actor = c.get('actor');
  const by = actor?.kind === 'session' ? actor.userId : 'unknown';

  let result;
  let amount = rec.approval.requestedAmount;
  if (kind === 'decline') {
    result = await stub.decide({ kind, by });
  } else {
    const body = await c.req.json<{ amount?: unknown }>().catch(() => ({}) as { amount?: unknown });
    // The shop asked for `requestedAmount`; the owner may change it (for instance to add shipping). Same rules as a new invoice.
    const parsed = parseInvoiceRequest(
      { amount: body.amount === undefined || body.amount === null ? rec.approval.requestedAmount : body.amount, currency: rec.approval.currency },
      { currency: rec.approval.currency, expirationMinutes: rec.approval.expirationMinutes },
    );
    if (!parsed.ok) return greenfieldError(c, 422, 'validation-error', parsed.message);
    amount = parsed.value.amount;
    const store = await c.env.DB.prepare('SELECT max_invoice_sats, required_confirmations FROM stores WHERE id = ?')
      .bind(storeId)
      .first<{ max_invoice_sats: number; required_confirmations: number }>();
    if (!store) return greenfieldError(c, 404, 'store-not-found', 'Store not found');
    let rate: number | undefined;
    if (parsed.value.currency !== 'BTC' && parsed.value.currency !== 'SATS') {
      const stored = parseStoredRate(await c.env.RATES.get(`rate:BTC_${parsed.value.currency}`), Date.now());
      if (!stored.ok) return greenfieldError(c, 422, 'rate-unavailable', `Cannot price in ${parsed.value.currency}: ${stored.message}.`);
      rate = stored.value.rate;
    }
    const sats = priceInSats(parsed.value.amount, parsed.value.currency, rate);
    if (!sats.ok) return greenfieldError(c, 422, 'validation-error', sats.message);
    const cap = effectiveCap(store.max_invoice_sats, c.env);
    if (sats.value > cap) return greenfieldError(c, 422, 'amount-too-large', `This invoice is above the store's limit of ${satsToBtc(cap)} BTC (${cap} sats).`);
    const tiers = confirmationTiers(c.env);
    result = await stub.decide({ kind, amountSats: sats.value, amount, requiredConfirmations: requiredConfirmationsFor(sats.value, store.required_confirmations, tiers.tiers), by });
  }
  if (!result.ok) {
    if (result.code === 'NOT_FOUND') return greenfieldError(c, 404, 'invoice-not-found', 'Invoice state not found');
    if (result.code === 'HOLD_OVER') return greenfieldError(c, 409, 'approval-expired', 'The hold on this invoice has run out; it can no longer be decided.');
    return greenfieldError(c, 409, 'invoice-not-pending', 'This invoice is not waiting for approval.');
  }
  await audit(c.env, {
    action: kind === 'approve' ? 'invoice_approved' : 'invoice_declined',
    storeId,
    ...actorFields(c),
    ip: c.req.header('CF-Connecting-IP'),
    detail: { invoiceId, requested: `${rec.approval.requestedAmount} ${rec.approval.currency}`, ...(kind === 'approve' ? { approved: `${amount} ${rec.approval.currency}` } : {}) },
  });
  return c.json(greenfieldInvoice(c.env, result.record, { amount: row.amount, currency: row.currency, createdAt: row.created_at, metadata: JSON.parse(row.metadata) as Record<string, unknown> }));
}

storeRoutes.post('/stores/:storeId/invoices/:invoiceId/approve', requirePermission(Policies.CanModifyStoreSettings), ownerOnly, requireStepUp('strong'), (c) => decideInvoice(c, 'approve'));
storeRoutes.post('/stores/:storeId/invoices/:invoiceId/decline', requirePermission(Policies.CanModifyStoreSettings), ownerOnly, requireStepUp('strong'), (c) => decideInvoice(c, 'decline'));

export function greenfieldInvoice(
  env: Env,
  rec: InvoiceRecord,
  extra: { amount: string; currency: string; createdAt: number; metadata: Record<string, unknown> },
) {
  const gf = toGreenfield(rec.state);
  const secs = (ms: number) => Math.floor(ms / 1000);
  return {
    id: rec.invoiceId,
    storeId: rec.storeId,
    // The approved amount is in the object at once; the D1 copy follows through the outbox (ADR 0013).
    amount: rec.approval?.approvedAmount ?? extra.amount,
    paidAmount: satsToBtc(rec.state.paidSats),
    currency: extra.currency,
    type: 'Standard',
    checkoutLink: `${env.PUBLIC_BASE_URL}/i/${rec.invoiceId}`,
    createdTime: secs(extra.createdAt),
    expirationTime: secs(rec.state.expiresAt),
    monitoringExpiration: secs(rec.state.expiresAt + rec.state.lateWindowMs),
    status: gf.status,
    additionalStatus: gf.additionalStatus,
    archived: false,
    metadata: extra.metadata,
    availableStatusesForManualMarking: manualMarkingOptions(rec.state),
    // Lets a plugin re-derive and check the address itself (audit ADDR-02).
    // Null until the address is assigned (ADR 0008).
    derivationIndex: rec.derivationIndex ?? null,
    // Why a paid invoice is held or needs review when it is not the chain's timing (REV-38): too many outputs
    // pay the address, the proof budget of a check ran out, or the local proof failed. Null once it settles.
    verificationNote: rec.state.status === 'Settled' ? null : (rec.verification?.reason ?? null),
    // Only on an invoice created while the store required approval (ADR 0013); a Greenfield client ignores it.
    ...(approvalStatus(rec.state) ? { approval: { status: approvalStatus(rec.state), requestedAmount: rec.approval?.requestedAmount ?? null, decidedTime: rec.approval?.decidedAt === undefined ? null : secs(rec.approval.decidedAt) } } : {}),
  };
}

// --- Webhook deliveries and redelivery (REV-08) --------------------------------
// Failed deliveries (after the last retry) stay listed here, newest first, with
// per-status counts; the merchant can re-send one. Store-scoped like every
// /api/v1 route: the webhook must belong to the key's store.
storeRoutes.get('/stores/:storeId/webhooks/:webhookId/deliveries', requirePermission(Policies.CanViewStoreSettings), async (c) => {
  const storeId = c.get('storeId');
  const webhookId = c.req.param('webhookId');
  const hook = await c.env.DB.prepare('SELECT id FROM webhooks WHERE id = ? AND store_id = ?').bind(webhookId, storeId).first();
  if (!hook) return greenfieldError(c, 404, 'webhook-not-found', 'Webhook not found');
  const status = c.req.query('status');
  const limit = Math.min(100, Math.max(1, Math.floor(Number(c.req.query('limit') ?? 50)) || 50));
  const rows = await c.env.DB.prepare(
    `SELECT id, invoice_id, event_type, event_id, event_version, status, attempts, http_status, last_error, created_at, delivered_at,
            (SELECT COUNT(*) FROM webhook_redeliveries r WHERE r.delivery_id = webhook_deliveries.id) AS redeliveries
       FROM webhook_deliveries WHERE webhook_id = ? AND (? IS NULL OR status = ?)
      ORDER BY created_at DESC, id LIMIT ?`,
  )
    .bind(webhookId, status ?? null, status ?? null, limit)
    .all<Record<string, unknown>>();
  const counts = await c.env.DB.prepare('SELECT status, COUNT(*) AS n FROM webhook_deliveries WHERE webhook_id = ? GROUP BY status')
    .bind(webhookId)
    .all<{ status: string; n: number }>();
  return c.json({
    counts: Object.fromEntries((counts.results ?? []).map((r) => [r.status, r.n])),
    deliveries: (rows.results ?? []).map((r) => ({
      id: r.id, invoiceId: r.invoice_id, type: r.event_type, eventId: r.event_id, sequence: r.event_version,
      status: r.status, attempts: r.attempts, httpStatus: r.http_status, lastError: r.last_error,
      createdAt: r.created_at, deliveredAt: r.delivered_at, redeliveries: r.redeliveries,
    })),
  });
});

storeRoutes.post(
  '/stores/:storeId/webhooks/:webhookId/deliveries/:deliveryId/redeliver',
  requirePermission(Policies.CanModifyStoreSettings),
  async (c) => {
    const storeId = c.get('storeId');
    const decision = await checkRateLimits(webhookRedeliverRules(c.env.WEBHOOK_REDELIVER_RATE_LIMIT_PER_STORE, storeId), {
      onError: 'closed',
      log: (m) => console.error(m),
    });
    if (!decision.ok) {
      c.header('Retry-After', String(decision.retryAfterSeconds));
      return decision.reason === 'unavailable'
        ? greenfieldError(c, 503, 'rate-limit-unavailable', 'Rate limiting is unavailable; try again later.')
        : greenfieldError(c, 429, 'rate-limited', `Too many redeliveries for this store; retry after ${decision.retryAfterSeconds} seconds.`);
    }
    const r = await redeliver(c.env, storeId, c.req.param('webhookId'), c.req.param('deliveryId'));
    if (!r.ok) {
      if (r.reason === 'not-found') return greenfieldError(c, 404, 'delivery-not-found', 'Delivery not found');
      if (r.reason === 'webhook-disabled') return greenfieldError(c, 409, 'webhook-disabled', 'The webhook is disabled');
      return greenfieldError(c, 409, 'delivery-not-redeliverable', 'This delivery predates payload retention and cannot be redelivered');
    }
    return c.json({ delivered: r.delivered, httpStatus: r.httpStatus, error: r.error, deliveryId: r.deliveryId });
  },
);

// --- Launch controls (REV-36) and webhook administration (REV-37) ----------------------------
storeRoutes.route('/', storeAdmin);
