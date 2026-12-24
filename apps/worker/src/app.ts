import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { bip21, newInvoice, parseInvoiceRequest, parseStoredRate, priceInSats, redirectOriginAllowed, satsToBtc } from '@opentill/core';
import { authRoutes } from './auth/routes';
import type { AppEnv } from './auth/session';
import { sha256Hex } from './crypto';
import type { Env } from './env';
import { chainHealth, configAlert, hasHealthToken, sourcesHealth, walletKeyHealth, webhookHealth } from './health';
import { confirmationTiers, effectiveCap, invoiceCapCeilingInvalid, isMaintenance, requiredConfirmationsFor } from './launch-controls';
import { logAlert, logEvent } from './log';
import type { AssignResult, InvoiceRecord } from './invoice-object';
import { Policies, requirePermission } from './permissions';
import { INVOICE_ID_PATTERN, returnFor, shopperStatus } from './checkout-status';
import { ALWAYS_HEADERS, servePage, sourceUrl } from './pages';
import type { RateLimitRule } from './rate-limit';
import { isValidAmount, withoutLeadingZeros } from './payment-requests';
import { INVOICE_RATE_LIMIT_PERIOD_SECONDS, checkRateLimits, checkoutRevealRules, checkoutRevealStoreRules, checkoutStatusRules, healthRules, invoiceCreationRules } from './rate-limit';
import { sessionStoreRoutes } from './session-store-routes';
import { apiKeyAuth, currentApiKey, sessionStoreAuth } from './store-auth';
import { greenfieldInvoice, loadInvoiceRow, paymentMethod, storeRoutes } from './store-routes';
import { requireTurnstile } from './turnstile';

export const app = new Hono<AppEnv>();

type ErrStatus = 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 501 | 503;
const greenfieldError = (c: Context<AppEnv>, status: ErrStatus, code: string, message: string) =>
  c.json({ code, message }, status);

// HSTS and nosniff on every answer, JSON and errors included (audit W-12). Set after the handler, so nothing a
// route does can leave them out; the hosted pages carry the same values in PAGE_HEADERS.
app.use('*', async (c, next) => {
  await next();
  for (const [k, v] of Object.entries(ALWAYS_HEADERS)) c.res.headers.set(k, v);
});

/**
 * Largest request body, on every route: the public ones parse JSON before the bot check, so without a limit anyone
 * could make an isolate hold tens of megabytes. The largest real body is a logo upload (32 KB, about 44 KB in base64).
 */
export const MAX_BODY_BYTES = 64 * 1024;
app.use('*', bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => greenfieldError(c as Context<AppEnv>, 413, 'payload-too-large', `The request body is larger than ${MAX_BODY_BYTES / 1024} KB.`) }));

app.get('/health', (c) => c.json({ ok: true }));

// Header-chain status for monitoring (REV-19, REV-42, ADR 0010). Public, so an uptime check can page on it, but cheap
// and terse: rate limited per IP, answered from a short per-isolate cache (one read of the header-chain object per
// window), and the unauthenticated body is only `{ ok }` (plus `alert` while one is open). 503 while an alert is
// open (a long hold, or a deep reorg that needs the operator), or when the object cannot be read. The detail (sync
// state, heights, hold, last repair) needs `Authorization: Bearer <HEALTH_TOKEN>`.
/** Shared by the monitoring routes: per-IP limit (one budget for all of them; fails open) and no HTTP caching. */
const healthGuard = async (c: Context<AppEnv>, next: () => Promise<void>) => {
  const decision = await checkRateLimits(healthRules(c.env.HEALTH_RATE_LIMIT_PER_IP, c.req.header('CF-Connecting-IP') ?? 'unknown'), {
    onError: 'open',
    log: (m) => console.error(m),
  });
  if (!decision.ok) {
    c.header('Retry-After', String(decision.retryAfterSeconds));
    return greenfieldError(c, 429, 'rate-limited', 'Too many requests; try again shortly.');
  }
  c.header('Cache-Control', 'no-store');
  await next();
};
/** The terse verdict, the same shape on every monitoring route. */
const verdict = (c: Context<AppEnv>, alert: boolean) => c.json({ ok: !alert, alert }, alert ? 503 : 200);

app.get('/health/chain', healthGuard, async (c) => {
  const answer = await chainHealth(c.env);
  if (!answer.ok) return c.json({ ok: false, alert: true }, 503);
  const { status } = answer;
  if (await hasHealthToken(c.env, c.req.header('Authorization'))) return c.json({ ok: !status.alert, ...status }, status.alert ? 503 : 200);
  return verdict(c, status.alert);
});

// Webhook deliveries newly given up (503; also when D1 cannot be read), and payment-blocking misconfiguration.
// Public like /health/chain, with nothing but the verdict: no store, webhook, URL, count or setting name.
app.get('/health/webhooks', healthGuard, async (c) => {
  const answer = await webhookHealth(c.env);
  return verdict(c, !answer.ok || answer.status);
});
// A chain source that stopped answering the Worker, or a cron that stopped (503). Verdict only.
app.get('/health/sources', healthGuard, async (c) => {
  const answer = await sourcesHealth(c.env);
  return verdict(c, !answer.ok || answer.status);
});
app.get('/health/config', healthGuard, async (c) => {
  const key = await walletKeyHealth(c.env); // O-08
  return verdict(c, configAlert(c.env) || !key.ok || key.status);
});

// --- Store routes: API keys and signed-in merchants (ADR 0011) -------------------
// API keys can create and read invoices, within their permissions (CODE-08).
// No /api/v1 route can change wallet config (descriptor/xpub), by design
// (audit GF-01, ADDR-01). The one payment-safety setting an API key may change
// is the wallet gap limit (PUT .../wallet-gap-limit, canmodifystoresettings);
// it never changes which keys are watched, and every change is audited (REV-29).
// The same store routes are mounted under /session/v1 for the dashboard, where
// the store and the permissions come from the user's membership (store-auth.ts).
// Middleware first: Hono runs handlers in registration order.
app.get('/api/v1/api-keys/current', currentApiKey); // Greenfield: who the presented key is (a shop's connection check)
app.use('/api/v1/stores/:storeId/*', apiKeyAuth);
app.use('/session/v1/stores/:storeId/*', sessionStoreAuth);
app.route('/api/v1', storeRoutes);
app.route('/session/v1', storeRoutes);
app.route('/session/v1', sessionStoreRoutes); // session only: wallet, API keys, activity
app.route('/', authRoutes); // /auth/* (sign-in, step-up, sign-out) and /account/* (passkeys, recovery codes, sessions)

/**
 * Kill switch (REV-36): the global `MAINTENANCE` variable and the per-store `disabled` flag make invoice creation
 * and the address reveal fail closed with a generic 503. Reads, the cron, invoice alarms and webhooks keep working.
 * The answer is the same whichever switch is on, so a shopper cannot tell a store's state from it.
 */
const SERVICE_UNAVAILABLE = 'The service is temporarily unavailable. Try again later.';
const refuseUnavailable = (c: Context<AppEnv>) => {
  c.header('Retry-After', '120');
  return greenfieldError(c, 503, 'service-unavailable', SERVICE_UNAVAILABLE);
};
const maintenanceGuard = async (c: Context<AppEnv>, next: () => Promise<void>) => {
  if (isMaintenance(c.env)) return refuseUnavailable(c);
  // O-08: with a missing or wrong WALLET_ENC_KEY no address can be derived; refuse before an invoice is promised.
  const key = await walletKeyHealth(c.env);
  if (key.ok && key.status) {
    logAlert('config.wallet_enc_key_invalid', 'WALLET_ENC_KEY is missing, malformed or does not decrypt the wallets; invoices and address reveals are refused');
    return refuseUnavailable(c);
  }
  await next();
};
/** True when the store row says disabled. A missing store is not "disabled" (the route answers 404 itself). */
async function storeIsDisabled(env: Env, storeId: string): Promise<boolean> {
  const row = await env.DB.prepare('SELECT disabled FROM stores WHERE id = ?').bind(storeId).first<{ disabled: number }>();
  return row?.disabled === 1;
}

// --- Invoices -----------------------------------------------------------------
interface StoreRow {
  default_currency: string;
  invoice_expiration_minutes: number;
  required_confirmations: number;
  underpay_tolerance: number;
  allow_single_source: number;
  disabled: number;
  max_invoice_sats: number;
  redirect_origins: string;
  invoice_approval: string;
  approval_hold_hours: number;
}

const clampTolerance = (t: number) => (Number.isFinite(t) && t >= 0 && t <= 0.05 ? t : 0.005);

// The dashboard creates invoices through the same handlers under /session/v1 (an owner of the store; a viewer is refused).
const INVOICE_CREATE_PATHS = ['/api/v1/stores/:storeId/invoices', '/session/v1/stores/:storeId/invoices'] as const;
for (const path of INVOICE_CREATE_PATHS) app.post(path, maintenanceGuard);

// Rate limits per API key and per store (audit IDX-03, DOS-01). Fails open if
// the binding errors; see the reasoning in rate-limit.ts.
for (const path of INVOICE_CREATE_PATHS) app.post(path, requirePermission(Policies.CanCreateInvoice), async (c, next) => {
  const decision = await checkRateLimits(
    invoiceCreationRules(
      { perKey: c.env.INVOICE_RATE_LIMIT_PER_KEY, perStore: c.env.INVOICE_RATE_LIMIT_PER_STORE },
      { apiKeyId: c.get('apiKeyId') ?? `user:${c.get('userId')}`, storeId: c.get('storeId') },
    ),
    { onError: 'open', log: (m) => console.error(m) },
  );
  if (!decision.ok) {
    c.header('Retry-After', String(decision.retryAfterSeconds));
    if (decision.reason === 'unavailable') {
      return greenfieldError(c, 503, 'rate-limit-unavailable', 'Rate limiting is unavailable; try again later.');
    }
    return greenfieldError(
      c,
      429,
      'rate-limited',
      `Too many invoices created for this ${decision.scope === 'store' ? 'store' : c.get('actor')?.kind === 'session' ? 'user' : 'API key'}; retry after ${decision.retryAfterSeconds} seconds.`,
    );
  }
  await next();
});

// Creating an invoice allocates no address (ADR 0008): the address is
// assigned when a payer or the merchant's integration asks for it.
for (const path of INVOICE_CREATE_PATHS) app.post(path, async (c) => createInvoiceCore(c, c.get('storeId'), await c.req.json<unknown>().catch(() => null)));

/**
 * The one place an invoice is made: the Greenfield and dashboard routes above and the public shop page (shop.ts, which
 * passes a body it built itself from the owner's price list) all end here, so caps, approval holds and the rest cannot
 * differ between them.
 */
export async function createInvoiceCore(c: Context<AppEnv>, storeId: string, body: unknown): Promise<Response> {
  const store = await c.env.DB.prepare(
    `SELECT default_currency, invoice_expiration_minutes, required_confirmations, underpay_tolerance,
       allow_single_source, disabled, max_invoice_sats, redirect_origins, invoice_approval, approval_hold_hours FROM stores WHERE id = ?`,
  )
    .bind(storeId)
    .first<StoreRow>();
  if (!store) return greenfieldError(c, 404, 'store-not-found', 'Store not found');
  if (store.disabled === 1) return refuseUnavailable(c);

  // CODE-05: validate everything before any side effect.
  const parsed = parseInvoiceRequest(body, {
    currency: store.default_currency,
    expirationMinutes: store.invoice_expiration_minutes,
  });
  if (!parsed.ok) return greenfieldError(c, 422, 'validation-error', parsed.message);
  const req = parsed.value;
  // ADDR-04: a return address is accepted only for a site the merchant allowed in the dashboard.
  if (req.redirect && !redirectOriginAllowed(store.redirect_origins, req.redirect.origin)) {
    return greenfieldError(
      c,
      422,
      'redirect-url-not-allowed',
      `checkout.redirectURL is not accepted: ${req.redirect.origin} is not one of the sites this store may send shoppers back to. ` +
        `An owner adds it in the dashboard (Settings, Return addresses), or leave checkout.redirectURL out.`,
    );
  }

  let rate: number | undefined;
  if (req.currency !== 'BTC' && req.currency !== 'SATS') {
    const stored = parseStoredRate(await c.env.RATES.get(`rate:BTC_${req.currency}`), Date.now());
    if (!stored.ok) return greenfieldError(c, 422, 'rate-unavailable', `Cannot price in ${req.currency}: ${stored.message}.`);
    rate = stored.value.rate;
  }
  const sats = priceInSats(req.amount, req.currency, rate);
  if (!sats.ok) return greenfieldError(c, 422, 'validation-error', sats.message);
  // REV-36: per-store cap, checked on the satoshi amount after fiat conversion.
  if (invoiceCapCeilingInvalid(c.env)) {
    logAlert('config.invoice_cap_ceiling_invalid', 'MAX_INVOICE_SATS_CEILING is malformed; every invoice is limited to the smallest cap until it is fixed');
  }
  const cap = effectiveCap(store.max_invoice_sats, c.env);
  if (sats.value > cap) {
    return greenfieldError(c, 422, 'amount-too-large', `This invoice is above the store's limit of ${satsToBtc(cap)} BTC (${cap} sats).`);
  }
  // REV-36: amount-tiered depth; only ever raises the store's own setting.
  const tiers = confirmationTiers(c.env);
  if (tiers.invalid) logEvent('warn', 'config.confirmation_tiers_invalid', { message: 'CONFIRMATION_TIERS is malformed; the default tiers apply' });
  const requiredConfirmations = requiredConfirmationsFor(sats.value, store.required_confirmations, tiers.tiers);

  const now = Date.now();
  // ADR 0013: with manual approval the invoice waits for an owner. `expiresAt` is then the end of the hold; the
  // time to pay starts at approval. The amount above is only indicative until then.
  const held = store.invoice_approval === 'manual';
  const state = newInvoice({
    amountSats: sats.value,
    expiresAt: now + (held ? store.approval_hold_hours * 3_600_000 : req.expirationMinutes * 60_000),
    underpayTolerance: clampTolerance(store.underpay_tolerance),
    ...(held ? { awaitingApproval: true } : {}),
  });
  const invoiceId = crypto.randomUUID();
  const record: Omit<InvoiceRecord, 'ledger' | 'version'> = {
    invoiceId,
    storeId,
    requiredConfirmations,
    // Snapshot of the store policy at creation (CHAIN-01); default deny.
    singleSource: store.allow_single_source === 1 ? 'allow' : 'deny',
    state,
    ...(held ? { approval: { requestedAmount: req.amount, currency: req.currency, expirationMinutes: req.expirationMinutes } } : {}),
    // O-05: enough to rebuild the D1 row after a restore.
    creation: { amount: req.amount, currency: req.currency, metadata: req.metadataJson, createdAt: now, redirectUrl: req.redirect?.url ?? null, redirectAutomatically: req.redirect?.automatically === true },
  };
  // DO first: if the D1 insert then fails, the orphan DO only expires.
  await c.env.INVOICE.get(c.env.INVOICE.idFromName(invoiceId)).init(record);
  await c.env.DB.prepare(
    `INSERT INTO invoices (id, store_id, status, amount, currency, amount_sats, metadata, created_at, expires_at, updated_at, state_version, redirect_url, redirect_automatically, approval)
     VALUES (?, ?, 'New', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
  )
    .bind(invoiceId, storeId, req.amount, req.currency, sats.value, req.metadataJson, now, state.expiresAt, now, req.redirect?.url ?? null, req.redirect?.automatically ? 1 : 0, held ? 'pending' : null)
    .run();
  return c.json(greenfieldInvoice(c.env, { ...record, ledger: [], version: 1 }, {
    amount: req.amount,
    currency: req.currency,
    createdAt: now,
    metadata: req.metadata,
  }));
}

/**
 * Error answer for a failed address assignment. `shopper` is the public checkout
 * route (REV-24): it must not reveal the store's run, wallet gap limit or wallet
 * advice, so those refusals get a generic answer there. The merchant's API
 * routes keep the detailed message.
 */
function assignError(c: Context<AppEnv>, r: Extract<AssignResult, { ok: false }>, opts: { shopper?: boolean } = {}) {
  switch (r.code) {
    case 'NOT_FOUND':
      return greenfieldError(c, 404, 'invoice-not-found', r.message);
    case 'NOT_PAYABLE':
      return greenfieldError(c, 409, 'invoice-not-payable', r.message);
    case 'REVEAL_BUDGET':
      if (r.retryAfterSeconds !== undefined) c.header('Retry-After', String(r.retryAfterSeconds));
      return greenfieldError(c, 429, 'rate-limited', 'Too many requests; try again later.');
    case 'GAP_LIMIT_REACHED':
      if (opts.shopper) {
        return greenfieldError(c, 429, 'onchain-unavailable', 'On-chain payment is temporarily unavailable for this store. Try again later or use another payment method.');
      }
      return greenfieldError(c, 429, 'gap-limit-reached', r.message);
    case 'NO_WALLET':
      return greenfieldError(c, 409, 'no-payment-method', opts.shopper ? 'On-chain payment is not available for this store.' : r.message);
    case 'WRONG_NETWORK':
      return greenfieldError(c, 409, 'wallet-network-mismatch', opts.shopper ? 'On-chain payment is not available for this store.' : r.message);
    default:
      return greenfieldError(c, 503, 'address-unavailable', opts.shopper ? 'Could not issue an address right now; try again shortly.' : r.message);
  }
}


// Activating assigns the address if the invoice is still payable. It spends a
// derivation index, so it needs the permission to modify invoices.
app.post(
  '/api/v1/stores/:storeId/invoices/:invoiceId/payment-methods/:paymentMethodId/activate',
  requirePermission(Policies.CanModifyInvoices),
  maintenanceGuard,
  async (c) => {
    if (c.req.param('paymentMethodId') !== 'BTC-CHAIN' && c.req.param('paymentMethodId') !== 'BTC') {
      return greenfieldError(c, 404, 'payment-method-not-found', 'Only BTC-CHAIN is available.');
    }
    if (!(await loadInvoiceRow(c))) return greenfieldError(c, 404, 'invoice-not-found', 'Invoice not found');
    if (await storeIsDisabled(c.env, c.get('storeId'))) return refuseUnavailable(c);
    const stub = c.env.INVOICE.get(c.env.INVOICE.idFromName(c.req.param('invoiceId')!));
    const r = await stub.assignAddress();
    if (r.ok) return c.json([paymentMethod(r.record)]);
    if (r.code !== 'NOT_PAYABLE') return assignError(c, r);
    const rec = await stub.get(); // not payable any more: show it as it is
    if (!rec) return greenfieldError(c, 404, 'invoice-not-found', 'Invoice state not found');
    return c.json([paymentMethod(rec)]);
  },
);



// --- Public checkout ------------------------------------------------------------
// The customer reveals the on-chain address (ADR 0008), once per invoice. Order:
// per-IP limit, Turnstile, per-store brake, then the allocator, which enforces the
// hourly store and shopper budgets and only assigns to an invoice that can still
// be paid. Every control fails closed (REV-30, ADR 0005): a reveal that is never
// paid keeps its slot in the wallet gap limit for good.
app.post(
  '/checkout/:invoiceId/onchain',
  maintenanceGuard, // before the rate limit and Turnstile: a paused service spends no siteverify call (REV-36)
  async (c, next) => {
    const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
    const decision = await checkRateLimits(checkoutRevealRules(c.env.CHECKOUT_RATE_LIMIT_PER_IP, ip), {
      onError: 'closed',
      log: (m) => console.error(m),
    });
    if (!decision.ok) {
      c.header('Retry-After', String(decision.retryAfterSeconds));
      return decision.reason === 'unavailable'
        ? greenfieldError(c, 503, 'rate-limit-unavailable', 'Rate limiting is unavailable; try again later.')
        : greenfieldError(c, 429, 'rate-limited', 'Too many requests; try again shortly.');
    }
    await next();
  },
  requireTurnstile('checkout-onchain'),
  async (c) => {
    const invoiceId = c.req.param('invoiceId');
    if (!/^[0-9a-f-]{36}$/.test(invoiceId)) return greenfieldError(c, 404, 'invoice-not-found', 'Invoice not found');
    const row = await c.env.DB.prepare('SELECT i.store_id, s.disabled FROM invoices i JOIN stores s ON s.id = i.store_id WHERE i.id = ?')
      .bind(invoiceId)
      .first<{ store_id: string; disabled: number }>();
    if (!row) return greenfieldError(c, 404, 'invoice-not-found', 'Invoice not found');
    if (row.disabled === 1) return refuseUnavailable(c);
    const brake = await checkRateLimits(checkoutRevealStoreRules(c.env.CHECKOUT_REVEAL_RATE_LIMIT_PER_STORE, row.store_id), {
      onError: 'closed',
      log: (m) => console.error(m),
    });
    if (!brake.ok) {
      c.header('Retry-After', String(brake.retryAfterSeconds));
      return brake.reason === 'unavailable'
        ? greenfieldError(c, 503, 'rate-limit-unavailable', 'Rate limiting is unavailable; try again later.')
        : greenfieldError(c, 429, 'rate-limited', 'Too many requests; try again shortly.');
    }
    // The shopper key is a hash of the client IP: the allocator keeps it for an hour, never the address.
    const shopper = (await sha256Hex(`reveal-shopper:${c.req.header('CF-Connecting-IP') ?? 'unknown'}`)).slice(0, 32);
    const r = await c.env.INVOICE.get(c.env.INVOICE.idFromName(invoiceId)).assignAddress({ shopper });
    if (!r.ok) return assignError(c, r, { shopper: true });
    const s = r.record.state;
    const due = Math.max(0, s.amountSats - s.paidSats);
    return c.json({
      invoiceId,
      paymentMethodId: 'BTC-CHAIN',
      address: r.record.address,
      amountSats: s.amountSats,
      amountBtc: satsToBtc(s.amountSats),
      dueSats: due,
      dueBtc: satsToBtc(due),
      bip21: bip21(r.record.address!, due),
      expiresAt: Math.floor(s.expiresAt / 1000),
    });
  },
);

// Shopper-safe invoice status for the hosted checkout page's polling. Public, so:
// rate-limited per IP (own counter, fails open; nothing scarce is spent), the same 404
// for a malformed and an unknown id, an allow-listed response (checkout-status.ts) and
// no caching. It never assigns an address and never returns one.
app.get(
  '/checkout/:invoiceId/status',
  async (c, next) => {
    const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
    const decision = await checkRateLimits(checkoutStatusRules(c.env.CHECKOUT_STATUS_RATE_LIMIT_PER_IP, ip), {
      onError: 'open',
      log: (m) => console.error(m),
    });
    if (!decision.ok) {
      c.header('Retry-After', String(decision.retryAfterSeconds));
      c.header('Cache-Control', 'no-store');
      return greenfieldError(c, 429, 'rate-limited', 'Too many requests; try again shortly.');
    }
    await next();
  },
  async (c) => {
    c.header('Cache-Control', 'no-store');
    const invoiceId = c.req.param('invoiceId');
    if (!INVOICE_ID_PATTERN.test(invoiceId)) return greenfieldError(c, 404, 'invoice-not-found', 'Invoice not found');
    const row = await c.env.DB.prepare(
      `SELECT i.amount, i.currency, i.redirect_url, i.redirect_automatically, s.redirect_origins, s.auto_reveal, s.name, s.brand_color, s.logo_mime
         FROM invoices i JOIN stores s ON s.id = i.store_id WHERE i.id = ?`,
    )
      .bind(invoiceId)
      .first<{ amount: string; currency: string; redirect_url: string | null; redirect_automatically: number; redirect_origins: string; auto_reveal: number; name: string; brand_color: string | null; logo_mime: string | null }>();
    if (!row) return greenfieldError(c, 404, 'invoice-not-found', 'Invoice not found');
    const rec = await c.env.INVOICE.get(c.env.INVOICE.idFromName(invoiceId)).get();
    if (!rec) return greenfieldError(c, 404, 'invoice-not-found', 'Invoice not found');
    return c.json(shopperStatus(rec, { amount: row.amount, currency: row.currency, autoReveal: row.auto_reveal === 1, branding: { name: row.name, ...(row.brand_color ? { color: row.brand_color } : {}), ...(row.logo_mime ? { logo: true as const } : {}) }, ...returnFor(row) }, Date.now()));
  },
);

// The store's logo for the hosted checkout, found through an invoice of the store (so a store id is never put in a
// URL). Public and cheap: the same per-IP counter as the status route, 404 for anything unknown, never HTML.
app.get(
  '/i/:invoiceId/logo',
  async (c, next) => {
    const decision = await checkRateLimits(checkoutStatusRules(c.env.CHECKOUT_STATUS_RATE_LIMIT_PER_IP, c.req.header('CF-Connecting-IP') ?? 'unknown'), {
      onError: 'open',
      log: (m) => console.error(m),
    });
    if (!decision.ok) {
      c.header('Retry-After', String(decision.retryAfterSeconds));
      return greenfieldError(c, 429, 'rate-limited', 'Too many requests; try again shortly.');
    }
    await next();
  },
  async (c) => {
    const invoiceId = c.req.param('invoiceId');
    if (!INVOICE_ID_PATTERN.test(invoiceId)) return greenfieldError(c, 404, 'not-found', 'Not found');
    const row = await c.env.DB.prepare('SELECT s.logo_mime, s.logo_b64 FROM invoices i JOIN stores s ON s.id = i.store_id WHERE i.id = ?')
      .bind(invoiceId)
      .first<{ logo_mime: string | null; logo_b64: string | null }>();
    if (!row?.logo_mime || !row.logo_b64) return greenfieldError(c, 404, 'not-found', 'Not found');
    const bytes = Uint8Array.from(atob(row.logo_b64), (ch) => ch.charCodeAt(0));
    return new Response(bytes, {
      headers: {
        'Content-Type': row.logo_mime,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'",
        'Cache-Control': 'public, max-age=300',
      },
    });
  },
);

// --- Public shop page (docs/adr/0016-shop-page.md) ------------------------------------
// /shop/<slug> lists the owner's price list; a shopper taps an item and gets an ordinary invoice for THE OWNER'S price:
// the client sends only an item id, never an amount. Buying is the public way to make an invoice, so it is guarded like
// the address reveal: maintenance guard, per-IP limit (fails closed), Turnstile, then the store's invoice-creation limit.
const SHOP_SLUG = /^[a-z0-9-]{3,40}$/;
interface ShopStoreRow {
  id: string;
  name: string;
  default_currency: string;
  shop_currency: string | null;
  invoice_approval: string;
  brand_color: string | null;
  disabled: number;
}
const SHOP_MAX_PENDING_APPROVALS = 25;
const shopStore = (env: Env, slug: string) =>
  SHOP_SLUG.test(slug)
    ? env.DB.prepare('SELECT id, name, default_currency, shop_currency, invoice_approval, brand_color, disabled FROM stores WHERE shop_slug = ?').bind(slug).first<ShopStoreRow>()
    : Promise.resolve(null);

interface PublicInvoiceOptions {
  amount: string;
  /** The currency the price was set in; sales stop if the store's currency is no longer this. */
  snapshotCurrency: string | null;
  description: string;
  source: 'shop' | 'payment-request';
  /** Own rate-limit counter key, so public traffic cannot use up the owner's API invoice budget. */
  counter: string;
  extraMetadata?: Record<string, string>;
  /** With manual approval, also cap what ONE link may hold in the queue, so one link cannot fill it for the others. */
  perLinkPending?: { id: string; max: number };
}
/** The shared tail of the public "make me an invoice" routes (shop buy, payment request pay); see ADR 0016 and 0017. */
async function createPublicInvoice(c: Context<AppEnv>, store: ShopStoreRow, o: PublicInvoiceOptions): Promise<Response> {
  const storeLimit: RateLimitRule[] = [{ scope: 'store', binding: c.env.INVOICE_RATE_LIMIT_PER_STORE, key: o.counter, periodSeconds: INVOICE_RATE_LIMIT_PERIOD_SECONDS }];
  const decision = await checkRateLimits(storeLimit, { onError: 'open', log: (m) => console.error(m) });
  if (!decision.ok) {
    c.header('Retry-After', String(decision.retryAfterSeconds));
    return greenfieldError(c, 429, 'rate-limited', 'This page is busy; try again in a moment.');
  }
  // Prices were set in `snapshotCurrency`; if the store's currency has changed since, nothing is sold until the owner saves again.
  if (o.snapshotCurrency !== store.default_currency) {
    logEvent('error', `${o.source === 'shop' ? 'shop' : 'payment_request'}.buy_refused`, { storeId: store.id, reason: 'currency-changed' });
    return greenfieldError(c, 503, 'shop-unavailable', 'This cannot be paid right now. Please try again later.');
  }
  // With manual approval every payment waits in the owner's queue; cap how many public invoices can be waiting there.
  if (store.invoice_approval === 'manual') {
    const waiting = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM invoices WHERE store_id = ? AND approval = 'pending' AND expires_at > ? AND json_extract(metadata, '$.source') = ?").bind(store.id, Date.now(), o.source).first<{ n: number }>();
    if ((waiting?.n ?? 0) >= SHOP_MAX_PENDING_APPROVALS) {
      logEvent('warn', `${o.source === 'shop' ? 'shop' : 'payment_request'}.buy_refused`, { storeId: store.id, reason: 'approval-queue-full' });
      c.header('Retry-After', '300');
      return greenfieldError(c, 429, 'rate-limited', 'Too many orders are waiting. Try again later.');
    }
    if (o.perLinkPending) {
      const mine = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM invoices WHERE store_id = ? AND approval = 'pending' AND expires_at > ? AND json_extract(metadata, '$.paymentRequestId') = ?").bind(store.id, Date.now(), o.perLinkPending.id).first<{ n: number }>();
      if ((mine?.n ?? 0) >= o.perLinkPending.max) {
        logEvent('warn', 'payment_request.buy_refused', { storeId: store.id, reason: 'link-queue-full' });
        c.header('Retry-After', '300');
        return greenfieldError(c, 429, 'rate-limited', 'Too many payments are waiting on this link. Try again later.');
      }
    }
  }
  const res = await createInvoiceCore(c, store.id, { amount: withoutLeadingZeros(o.amount), currency: store.default_currency, metadata: { itemDesc: o.description, source: o.source, ...o.extraMetadata } });
  if (!res.ok) {
    // A fiat store whose exchange rate is stale or missing cannot price anything: that is an outage the operator must see, not a warning.
    const code = ((await res.clone().json().catch(() => null)) as { code?: string } | null)?.code;
    const rate = code === 'rate-unavailable';
    logEvent(rate ? 'error' : 'warn', `${o.source === 'shop' ? 'shop' : 'payment_request'}.buy_refused`, { storeId: store.id, status: res.status, reason: rate ? 'rate-unavailable' : (code ?? 'refused') });
    c.header('Retry-After', '60');
    return greenfieldError(c, 503, rate ? 'rate-unavailable' : 'shop-unavailable', rate ? 'Prices are temporarily unavailable. Please try again shortly.' : 'This cannot be paid right now. Please try again later.');
  }
  const inv = (await res.json()) as { checkoutLink?: string };
  return c.json({ checkoutLink: inv.checkoutLink }, 200);
}

app.get('/shop/:slug', (c) => servePage(c.env, c.req.url, 'shop.html'));

app.get(
  '/shop/:slug/items',
  async (c, next) => {
    const decision = await checkRateLimits(checkoutStatusRules(c.env.CHECKOUT_STATUS_RATE_LIMIT_PER_IP, c.req.header('CF-Connecting-IP') ?? 'unknown'), { onError: 'open', log: (m) => console.error(m) });
    if (!decision.ok) {
      c.header('Retry-After', String(decision.retryAfterSeconds));
      return greenfieldError(c, 429, 'rate-limited', 'Too many requests; try again shortly.');
    }
    await next();
  },
  async (c) => {
    c.header('Cache-Control', 'no-store');
    const store = await shopStore(c.env, c.req.param('slug'));
    if (!store || store.disabled === 1) return greenfieldError(c, 404, 'shop-not-found', 'Shop not found');
    const items = await c.env.DB.prepare('SELECT id, name, amount FROM shop_items WHERE store_id = ? ORDER BY position').bind(store.id).all<{ id: string; name: string; amount: string }>();
    return c.json({ name: store.name, currency: store.default_currency, ...(store.brand_color ? { color: store.brand_color } : {}), items: items.results ?? [] });
  },
);

app.post(
  '/shop/:slug/buy',
  maintenanceGuard,
  async (c, next) => {
    const decision = await checkRateLimits(checkoutRevealRules(c.env.CHECKOUT_RATE_LIMIT_PER_IP, c.req.header('CF-Connecting-IP') ?? 'unknown'), { onError: 'closed', log: (m) => console.error(m) });
    if (!decision.ok) {
      c.header('Retry-After', String(decision.retryAfterSeconds));
      return decision.reason === 'unavailable'
        ? greenfieldError(c, 503, 'rate-limit-unavailable', 'Rate limiting is unavailable; try again later.')
        : greenfieldError(c, 429, 'rate-limited', 'Too many requests; try again shortly.');
    }
    await next();
  },
  requireTurnstile('shop-buy'),
  async (c) => {
    const body = await c.req.json<{ itemId?: unknown }>().catch(() => null);
    const store = await shopStore(c.env, c.req.param('slug'));
    if (!store) return greenfieldError(c, 404, 'shop-not-found', 'Shop not found');
    if (store.disabled === 1) return refuseUnavailable(c);
    const itemId = typeof body?.itemId === 'string' ? body.itemId : '';
    const item = /^[0-9a-f-]{36}$/.test(itemId)
      ? await c.env.DB.prepare('SELECT name, amount FROM shop_items WHERE id = ? AND store_id = ?').bind(itemId, store.id).first<{ name: string; amount: string }>()
      : null;
    if (!item) return greenfieldError(c, 404, 'item-not-found', 'That item is no longer for sale. Refresh the page.');
    return createPublicInvoice(c, store, { amount: item.amount, snapshotCurrency: store.shop_currency, description: item.name, source: 'shop', counter: `shop:${store.id}` });
  },
);

// --- Public payment requests (docs/adr/0017-payment-requests.md) -----------------------
// /pay/<id> shows one owner-made request (title, note, fixed or open amount). Paying creates an ordinary invoice at the
// owner's amount (fixed) or the payer's (open, validated; the store's caps still apply). Guarded exactly like the shop.
const PAY_ID = /^[0-9a-f-]{36}$/;
interface PaymentRequestRow {
  id: string;
  title: string;
  description: string;
  amount: string | null;
  currency: string;
  expires_at: number | null;
  closed_at: number | null;
}
const paymentRequest = async (env: Env, id: string): Promise<{ pr: PaymentRequestRow; store: ShopStoreRow } | null> => {
  if (!PAY_ID.test(id)) return null;
  const pr = await env.DB.prepare('SELECT id, store_id, title, description, amount, currency, expires_at, closed_at FROM payment_requests WHERE id = ?').bind(id).first<PaymentRequestRow & { store_id: string }>();
  if (!pr) return null;
  const store = await env.DB.prepare('SELECT id, name, default_currency, shop_currency, invoice_approval, brand_color, disabled FROM stores WHERE id = ?').bind(pr.store_id).first<ShopStoreRow>();
  return store ? { pr, store } : null;
};

app.get('/pay/:id', (c) => servePage(c.env, c.req.url, 'pay.html'));

app.get(
  '/pay/:id/info',
  async (c, next) => {
    const decision = await checkRateLimits(checkoutStatusRules(c.env.CHECKOUT_STATUS_RATE_LIMIT_PER_IP, c.req.header('CF-Connecting-IP') ?? 'unknown'), { onError: 'open', log: (m) => console.error(m) });
    if (!decision.ok) {
      c.header('Retry-After', String(decision.retryAfterSeconds));
      return greenfieldError(c, 429, 'rate-limited', 'Too many requests; try again shortly.');
    }
    await next();
  },
  async (c) => {
    c.header('Cache-Control', 'no-store');
    const found = await paymentRequest(c.env, c.req.param('id'));
    if (!found || found.store.disabled === 1) return greenfieldError(c, 404, 'payment-request-not-found', 'Payment request not found');
    const { pr, store } = found;
    const status = pr.closed_at !== null ? 'closed' : pr.expires_at !== null && pr.expires_at <= Date.now() ? 'expired' : 'open';
    return c.json({ title: pr.title, description: pr.description, amount: pr.amount, currency: pr.currency, status, storeName: store.name, ...(store.brand_color ? { color: store.brand_color } : {}) });
  },
);

app.post(
  '/pay/:id/pay',
  maintenanceGuard,
  async (c, next) => {
    const decision = await checkRateLimits(checkoutRevealRules(c.env.CHECKOUT_RATE_LIMIT_PER_IP, c.req.header('CF-Connecting-IP') ?? 'unknown'), { onError: 'closed', log: (m) => console.error(m) });
    if (!decision.ok) {
      c.header('Retry-After', String(decision.retryAfterSeconds));
      return decision.reason === 'unavailable'
        ? greenfieldError(c, 503, 'rate-limit-unavailable', 'Rate limiting is unavailable; try again later.')
        : greenfieldError(c, 429, 'rate-limited', 'Too many requests; try again shortly.');
    }
    await next();
  },
  requireTurnstile('pay-request'),
  async (c) => {
    const body = await c.req.json<{ amount?: unknown }>().catch(() => null);
    const found = await paymentRequest(c.env, c.req.param('id'));
    if (!found) return greenfieldError(c, 404, 'payment-request-not-found', 'Payment request not found');
    const { pr, store } = found;
    if (store.disabled === 1) return refuseUnavailable(c);
    if (pr.closed_at !== null || (pr.expires_at !== null && pr.expires_at <= Date.now())) return greenfieldError(c, 409, 'payment-request-closed', 'This payment request is no longer open.');
    let amount = pr.amount;
    if (amount === null) {
      amount = typeof body?.amount === 'string' ? body.amount.trim() : '';
      if (!isValidAmount(amount)) return greenfieldError(c, 422, 'validation-error', 'Enter an amount above zero, for example 25.00.');
    }
    return createPublicInvoice(c, store, { amount, snapshotCurrency: pr.currency, description: pr.title, source: 'payment-request', counter: `pay:${store.id}`, extraMetadata: { paymentRequestId: pr.id }, perLinkPending: { id: pr.id, max: 10 } });
  },
);

// The hosted pages (apps/checkout). The checkout link in every Greenfield invoice is
// `${PUBLIC_BASE_URL}/i/<invoiceId>`. The page itself shows nothing until it asks the
// API, so an unknown id gets the same page as a real one (no existence oracle).
app.get('/i/:invoiceId', (c) => servePage(c.env, c.req.url, 'checkout.html'));
app.get('/dashboard', (c) => servePage(c.env, c.req.url, 'dashboard.html'));
// AGPL-3.0 section 13 (final audit O-14): the pages link here; it sends users to this deployment's source code.
app.get('/source', (c) => c.redirect(sourceUrl(c.env), 302));


// --- Not offered in v0 ---------------------------------------------------------
const HOT_WALLET_REASON =
  'Not supported: this service is watch-only and holds no spending keys. Send refunds and payouts from your own wallet.';
const LIGHTNING_REASON = 'Not available: v0 is on-chain only (Lightning is out of scope).';
const hotWallet = (c: Context<AppEnv>) => c.json({ code: 'not-implemented', message: HOT_WALLET_REASON }, 501);
const lightning = (c: Context<AppEnv>) => c.json({ code: 'not-implemented', message: LIGHTNING_REASON }, 501);

app.all('/api/v1/stores/:storeId/invoices/:invoiceId/refund', hotWallet);
app.all('/api/v1/stores/:storeId/payouts/*', hotWallet);
app.all('/api/v1/stores/:storeId/payouts', hotWallet);
app.all('/api/v1/stores/:storeId/pull-payments/*', hotWallet);
app.all('/api/v1/stores/:storeId/pull-payments', hotWallet);

app.post('/api/v1/stores/:storeId/payment-methods/:pm/wallet/transactions', hotWallet);
// Payment-method settings (descriptor, wallet) are never writable via API keys.
app.on(['PUT', 'POST', 'PATCH', 'DELETE'], '/api/v1/stores/:storeId/payment-methods/*', (c) =>
  greenfieldError(c, 403, 'forbidden', 'Wallet settings cannot be changed with an API key.'),
);
app.all('/api/v1/stores/:storeId/lightning/*', lightning);
app.all('/api/v1/server/lightning/*', lightning);

app.notFound((c) => {
  c.header('Cache-Control', 'no-store');
  return c.json({ code: 'not-found', message: 'Not found' }, 404);
});
export { INVOICE_LIST_MAX_SKIP, INVOICE_LIST_MAX_TAKE } from './store-routes';
