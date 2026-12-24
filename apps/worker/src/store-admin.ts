// Authenticated store administration routes (REV-36, REV-37). Part of the shared store routes (store-routes.ts),
// mounted for API keys and for signed-in members: every route here is store-scoped, permission-checked and
// audit-logged.
//
// Webhooks are security settings (LOGIN-03): they receive the wallet alerts and a secret is created with them.
// - A signed-in owner needs a STRONG step-up (passkey or recovery code, never an email link) to create or change one.
// - An API key may create and read webhooks (plugins set themselves up this way) but cannot change or disable an
//   existing one: that needs the dashboard. A leaked key must not be able to silence or redirect a webhook.
// - Every create and change is audit-logged and emailed to every owner. The wallet alerts do not depend on
//   webhooks at all: they go to the owners by email whatever the webhooks are subscribed to or set to.
// - While a wallet change is open the existing webhooks are frozen (ADDR-01), checked in the UPDATE itself.
//
// - `/limits`: the per-store invoice cap (canviewstoresettings / canmodifystoresettings).
// - `/checkout-redirects`: the sites a shopper may be sent back to after paying (ADDR-04), dashboard only.
// - `/webhooks`: create, list, read, update and disable webhooks, with the same URL validation as delivery.
import { APPROVAL_HOLD_HOURS, checkWebhookUrl, MAX_REDIRECT_ORIGINS, parseAllowedPorts, parseRedirectOrigins, STORE_EVENT_TYPES } from '@opentill/core';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { audit } from './auth/audit';
import { rp } from './auth/config';
import { alertOwners } from './auth/email';
import { requireStepUp, type AppEnv } from './auth/session';
import { actorFields } from './store-auth';
import { MAX_PAYMENT_REQUESTS, parsePaymentRequest } from './payment-requests';
import { MAX_SHOP_ITEMS, parseShopConfig } from './shop';
import { encryptConfig } from './crypto';
import { webhookSecretAad, type Env } from './env';
import {
  confirmationTiers,
  DEFAULT_MAX_INVOICE_SATS,
  effectiveCap,
  invoiceCapCeiling,
  MIN_MAX_INVOICE_SATS,
} from './launch-controls';
import { isBrandColor, MAX_LOGO_BYTES, parseLogoDataUrl } from './branding';
import { Policies, requirePermission } from './permissions';
import { checkRateLimits, webhookAdminRules } from './rate-limit';

type AdminEnv = AppEnv;
export const storeAdmin = new Hono<AdminEnv>();

const err = (c: Context<AdminEnv>, status: 400 | 403 | 404 | 409 | 422 | 429 | 503, code: string, message: string) => c.json({ code, message }, status);

// --- Limits (REV-36) -------------------------------------------------------------------------------------

storeAdmin.get('/stores/:storeId/limits', requirePermission(Policies.CanViewStoreSettings), async (c) => {
  const row = await c.env.DB.prepare('SELECT max_invoice_sats, required_confirmations, disabled FROM stores WHERE id = ?')
    .bind(c.get('storeId'))
    .first<{ max_invoice_sats: number; required_confirmations: number; disabled: number }>();
  if (!row) return err(c, 404, 'store-not-found', 'Store not found');
  return c.json({
    maxInvoiceSats: effectiveCap(row.max_invoice_sats, c.env),
    maxInvoiceSatsCeiling: invoiceCapCeiling(c.env),
    defaultMaxInvoiceSats: DEFAULT_MAX_INVOICE_SATS,
    requiredConfirmations: row.required_confirmations,
    confirmationTiers: confirmationTiers(c.env).tiers,
    disabled: row.disabled === 1,
  });
});

storeAdmin.put('/stores/:storeId/limits', requirePermission(Policies.CanModifyStoreSettings), requireStepUp('strong'), async (c) => {
  const body = await c.req.json<{ maxInvoiceSats?: unknown }>().catch(() => null);
  const v = body?.maxInvoiceSats;
  const ceiling = invoiceCapCeiling(c.env);
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < MIN_MAX_INVOICE_SATS || v > ceiling) {
    return err(c, 422, 'validation-error', `maxInvoiceSats must be an integer number of satoshis from ${MIN_MAX_INVOICE_SATS} to ${ceiling}`);
  }
  const storeId = c.get('storeId');
  const before = await c.env.DB.prepare('SELECT max_invoice_sats FROM stores WHERE id = ?').bind(storeId).first<{ max_invoice_sats: number }>();
  const res = await c.env.DB.prepare('UPDATE stores SET max_invoice_sats = ? WHERE id = ?').bind(v, storeId).run();
  if (res.meta.changes !== 1) return err(c, 404, 'store-not-found', 'Store not found');
  await audit(c.env, { action: 'max_invoice_sats_changed', storeId, ...actorFields(c), ip: c.req.header('CF-Connecting-IP'), detail: { from: before?.max_invoice_sats ?? null, to: v } });
  return c.json({ maxInvoiceSats: v });
});

// --- Return addresses (ADDR-04) ------------------------------------------------------------------------------
// An invoice's `checkout.redirectURL` is accepted only when its origin is in this list. The list is a security
// setting: a leaked API key must not be able to widen it, so only a signed-in owner changes it (strong step-up),
// every change is audit-logged, and every owner is emailed. Reading it is open to any key that can view settings.

storeAdmin.get('/stores/:storeId/checkout-redirects', requirePermission(Policies.CanViewStoreSettings), async (c) => {
  const row = await c.env.DB.prepare('SELECT redirect_origins FROM stores WHERE id = ?').bind(c.get('storeId')).first<{ redirect_origins: string }>();
  if (!row) return err(c, 404, 'store-not-found', 'Store not found');
  c.header('Cache-Control', 'no-store');
  return c.json({ origins: storedOrigins(row.redirect_origins), max: MAX_REDIRECT_ORIGINS });
});

storeAdmin.put(
  '/stores/:storeId/checkout-redirects',
  requirePermission(Policies.CanModifyStoreSettings),
  (async (c, next) => {
    if (c.get('actor')?.kind === 'api-key') {
      return err(c, 403, 'dashboard-required', 'An API key cannot change the sites shoppers return to. Sign in to the dashboard (passkey or recovery code required) to do it.');
    }
    await next();
  }) as MiddlewareHandler<AdminEnv>,
  requireStepUp('strong'),
  async (c) => {
    const body = await c.req.json<{ origins?: unknown }>().catch(() => null);
    const parsed = parseRedirectOrigins(body?.origins);
    if (!parsed.ok) return err(c, 422, 'validation-error', parsed.message);
    const storeId = c.get('storeId');
    const before = await c.env.DB.prepare('SELECT redirect_origins FROM stores WHERE id = ?').bind(storeId).first<{ redirect_origins: string }>();
    if (!before) return err(c, 404, 'store-not-found', 'Store not found');
    // Only over the list that was read: two owners editing at once cannot silently overwrite each other, and the
    // audit row and the email describe exactly the change that was made.
    const res = await c.env.DB.prepare('UPDATE stores SET redirect_origins = ? WHERE id = ? AND redirect_origins = ?')
      .bind(JSON.stringify(parsed.value), storeId, before.redirect_origins)
      .run();
    if (res.meta.changes !== 1) {
      return err(c, 409, 'conflict', 'The list was changed by someone else while you were editing it. Reload it and try again.');
    }
    const from = storedOrigins(before.redirect_origins);
    await audit(c.env, { action: 'checkout_redirects_changed', storeId, ...actorFields(c), ip: c.req.header('CF-Connecting-IP'), detail: { from: from.join(', ').slice(0, 900) || '(none)', to: parsed.value.join(', ').slice(0, 900) || '(none)' } });
    const added = parsed.value.filter((o) => !from.includes(o));
    const removed = from.filter((o) => !parsed.value.includes(o));
    if (added.length > 0 || removed.length > 0) {
      const name = (await c.env.DB.prepare('SELECT name FROM stores WHERE id = ?').bind(storeId).first<{ name: string }>())?.name ?? storeId;
      const a = c.get('actor');
      const who = a?.kind === 'session' ? ((await c.env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(a.userId).first<{ email: string }>())?.email ?? 'an owner') : 'an owner';
      await alertOwners(
        c.env,
        storeId,
        `The sites shoppers return to were changed for ${name}`,
        `The sites that shoppers of ${name} on ${rp(c.env).id} may be sent back to after paying were changed.\n\n` +
          `${added.map((o) => `Added: ${o}`).join('\n')}${added.length && removed.length ? '\n' : ''}${removed.map((o) => `Removed: ${o}`).join('\n')}\n` +
          `By: ${who}\nTime: ${new Date().toISOString().replace(/\.\d{3}Z$/, ' UTC').replace('T', ' ')}\n\n` +
          `If this was not you or a co-owner, sign in, remove the site you do not recognise, review API keys and sign out everywhere.`,
      );
    }
    return c.json({ origins: parsed.value, max: MAX_REDIRECT_ORIGINS });
  },
);

// --- Invoice approval (ADR 0013) --------------------------------------------------------------------------
// Whether new invoices are held for an owner's decision. Turning it on or off, or changing the hold, is a security
// setting like the webhooks and the return addresses: dashboard only, owner, strong step-up, audit-logged, mailed to
// every owner. An invoice snapshots the mode when it is created.

storeAdmin.get('/stores/:storeId/invoice-approval', requirePermission(Policies.CanViewStoreSettings), async (c) => {
  const storeId = c.get('storeId');
  const row = await c.env.DB.prepare('SELECT invoice_approval, approval_hold_hours FROM stores WHERE id = ?')
    .bind(storeId)
    .first<{ invoice_approval: string; approval_hold_hours: number }>();
  if (!row) return err(c, 404, 'store-not-found', 'Store not found');
  const pending = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM invoices WHERE store_id = ? AND approval = 'pending' AND expires_at > ?")
    .bind(storeId, Date.now())
    .first<{ n: number }>();
  return c.json({
    mode: row.invoice_approval === 'manual' ? 'manual' : 'off',
    holdHours: row.approval_hold_hours,
    minHoldHours: APPROVAL_HOLD_HOURS.min,
    maxHoldHours: APPROVAL_HOLD_HOURS.max,
    defaultHoldHours: APPROVAL_HOLD_HOURS.default,
    pending: pending?.n ?? 0,
  });
});

storeAdmin.put(
  '/stores/:storeId/invoice-approval',
  requirePermission(Policies.CanModifyStoreSettings),
  (async (c, next) => {
    if (c.get('actor')?.kind === 'api-key') {
      return err(c, 403, 'dashboard-required', 'An API key cannot change invoice approval. Sign in to the dashboard (passkey or recovery code required) to do it.');
    }
    await next();
  }) as MiddlewareHandler<AdminEnv>,
  requireStepUp('strong'),
  async (c) => {
    const body = await c.req.json<{ mode?: unknown; holdHours?: unknown }>().catch(() => null);
    if (body?.mode !== 'off' && body?.mode !== 'manual') return err(c, 422, 'validation-error', 'mode must be "off" or "manual"');
    const holdIn = body.holdHours;
    if (holdIn !== undefined && (typeof holdIn !== 'number' || !Number.isInteger(holdIn) || holdIn < APPROVAL_HOLD_HOURS.min || holdIn > APPROVAL_HOLD_HOURS.max)) {
      return err(c, 422, 'validation-error', `holdHours must be a whole number from ${APPROVAL_HOLD_HOURS.min} to ${APPROVAL_HOLD_HOURS.max}`);
    }
    const storeId = c.get('storeId');
    const before = await c.env.DB.prepare('SELECT invoice_approval, approval_hold_hours, name FROM stores WHERE id = ?')
      .bind(storeId)
      .first<{ invoice_approval: string; approval_hold_hours: number; name: string }>();
    if (!before) return err(c, 404, 'store-not-found', 'Store not found');
    const holdHours = typeof holdIn === 'number' ? holdIn : before.approval_hold_hours;
    if (body.mode === before.invoice_approval && holdHours === before.approval_hold_hours) {
      return c.json({ mode: body.mode, holdHours, changed: false });
    }
    // Only over the values that were read: two owners changing it at once cannot silently overwrite each other.
    const res = await c.env.DB.prepare('UPDATE stores SET invoice_approval = ?, approval_hold_hours = ? WHERE id = ? AND invoice_approval = ? AND approval_hold_hours = ?')
      .bind(body.mode, holdHours, storeId, before.invoice_approval, before.approval_hold_hours)
      .run();
    if (res.meta.changes !== 1) return err(c, 409, 'conflict', 'The setting was changed by someone else while you were editing it. Reload it and try again.');
    await audit(c.env, {
      action: 'invoice_approval_changed',
      storeId,
      ...actorFields(c),
      ip: c.req.header('CF-Connecting-IP'),
      detail: { from: `${before.invoice_approval}, hold ${before.approval_hold_hours} h`, to: `${body.mode}, hold ${holdHours} h` },
    });
    const a = c.get('actor');
    const who = a?.kind === 'session' ? ((await c.env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(a.userId).first<{ email: string }>())?.email ?? 'an owner') : 'an owner';
    await alertOwners(
      c.env,
      storeId,
      `Invoice approval was ${body.mode === 'manual' ? 'turned on' : body.mode === before.invoice_approval ? 'changed' : 'turned off'} for ${before.name}`,
      `Invoice approval for ${before.name} on ${rp(c.env).id} is now "${body.mode}" with a hold of ${holdHours} hours (was "${before.invoice_approval}", ${before.approval_hold_hours} hours).\n` +
        `With "manual", every new invoice waits for an owner to approve or decline it in the dashboard. Invoices already held stay held.\n` +
        `By: ${who}\nTime: ${new Date().toISOString().replace(/\.\d{3}Z$/, ' UTC').replace('T', ' ')}\n\n` +
        `If this was not you or a co-owner, sign in, review the setting, review API keys and sign out everywhere.`,
    );
    return c.json({ mode: body.mode, holdHours, changed: true });
  },
);

// Automatic payment reveal (ADR 0005 addendum): off by default. An owner turns it on in the dashboard (strong step-up).
storeAdmin.get('/stores/:storeId/auto-reveal', requirePermission(Policies.CanViewStoreSettings), async (c) => {
  const row = await c.env.DB.prepare('SELECT auto_reveal FROM stores WHERE id = ?').bind(c.get('storeId')).first<{ auto_reveal: number }>();
  if (!row) return err(c, 404, 'store-not-found', 'Store not found');
  return c.json({ autoReveal: row.auto_reveal === 1 });
});

storeAdmin.put(
  '/stores/:storeId/auto-reveal',
  requirePermission(Policies.CanModifyStoreSettings),
  (async (c, next) => {
    if (c.get('actor')?.kind === 'api-key') {
      return err(c, 403, 'dashboard-required', 'An API key cannot change the automatic reveal. Sign in to the dashboard (passkey or recovery code required) to do it.');
    }
    await next();
  }) as MiddlewareHandler<AdminEnv>,
  requireStepUp('strong'),
  async (c) => {
    const body = await c.req.json<{ autoReveal?: unknown }>().catch(() => null);
    if (typeof body?.autoReveal !== 'boolean') return err(c, 422, 'validation-error', 'autoReveal must be true or false');
    const storeId = c.get('storeId');
    const before = await c.env.DB.prepare('SELECT auto_reveal FROM stores WHERE id = ?').bind(storeId).first<{ auto_reveal: number }>();
    if (!before) return err(c, 404, 'store-not-found', 'Store not found');
    const next = body.autoReveal ? 1 : 0;
    if (before.auto_reveal === next) return c.json({ autoReveal: body.autoReveal, changed: false });
    await c.env.DB.prepare('UPDATE stores SET auto_reveal = ? WHERE id = ?').bind(next, storeId).run();
    await audit(c.env, { action: 'auto_reveal_changed', storeId, ...actorFields(c), ip: c.req.header('CF-Connecting-IP'), detail: { from: before.auto_reveal === 1, to: body.autoReveal } });
    return c.json({ autoReveal: body.autoReveal, changed: true });
  },
);

// Payment emails (docs/email-notifications-plan.md): which mails the store's owners get, and whether shoppers get a
// receipt. Owner only, dashboard only (an API key cannot change who is mailed), a recent step-up, audit-logged.
const NOTIFY_KEYS = ['paid', 'attention', 'expired', 'receipt'] as const;
storeAdmin.get('/stores/:storeId/notifications', requirePermission(Policies.CanViewStoreSettings), async (c) => {
  const r = await c.env.DB.prepare('SELECT notify_paid, notify_attention, notify_expired, notify_receipt FROM stores WHERE id = ?')
    .bind(c.get('storeId'))
    .first<{ notify_paid: number; notify_attention: number; notify_expired: number; notify_receipt: number }>();
  if (!r) return err(c, 404, 'store-not-found', 'Store not found');
  return c.json({ paid: r.notify_paid === 1, attention: r.notify_attention === 1, expired: r.notify_expired === 1, receipt: r.notify_receipt === 1 });
});

storeAdmin.put(
  '/stores/:storeId/notifications',
  requirePermission(Policies.CanModifyStoreSettings),
  (async (c, next) => {
    if (c.get('actor')?.kind === 'api-key') return err(c, 403, 'dashboard-required', 'An API key cannot change email notifications. Sign in to the dashboard to do it.');
    await next();
  }) as MiddlewareHandler<AdminEnv>,
  requireStepUp('any'),
  async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body || NOTIFY_KEYS.some((k) => typeof body[k] !== 'boolean')) return err(c, 422, 'validation-error', 'paid, attention, expired and receipt must each be true or false');
    const storeId = c.get('storeId');
    const before = await c.env.DB.prepare('SELECT notify_paid, notify_attention, notify_expired, notify_receipt FROM stores WHERE id = ?')
      .bind(storeId)
      .first<{ notify_paid: number; notify_attention: number; notify_expired: number; notify_receipt: number }>();
    if (!before) return err(c, 404, 'store-not-found', 'Store not found');
    const next = NOTIFY_KEYS.map((k) => (body[k] ? 1 : 0));
    await c.env.DB.prepare('UPDATE stores SET notify_paid = ?, notify_attention = ?, notify_expired = ?, notify_receipt = ? WHERE id = ?').bind(...next, storeId).run();
    await audit(c.env, {
      action: 'notifications_changed', storeId, ...actorFields(c), ip: c.req.header('CF-Connecting-IP'),
      detail: { from: [before.notify_paid, before.notify_attention, before.notify_expired, before.notify_receipt].map(Boolean), to: next.map(Boolean) },
    });
    return c.json({ paid: !!next[0], attention: !!next[1], expired: !!next[2], receipt: !!next[3] });
  },
);

// The shop page (docs/adr/0016-shop-page.md): an owner publishes a price list at /shop/<slug>. Owner only, dashboard
// only (an API key cannot publish a page that makes invoices), a recent step-up, audit-logged. PUT replaces the list.
storeAdmin.get('/stores/:storeId/shop', requirePermission(Policies.CanViewStoreSettings), async (c) => {
  const storeId = c.get('storeId');
  const store = await c.env.DB.prepare('SELECT shop_slug, default_currency FROM stores WHERE id = ?').bind(storeId).first<{ shop_slug: string | null; default_currency: string }>();
  if (!store) return err(c, 404, 'store-not-found', 'Store not found');
  const items = await c.env.DB.prepare('SELECT id, name, amount FROM shop_items WHERE store_id = ? ORDER BY position').bind(storeId).all<{ id: string; name: string; amount: string }>();
  return c.json({ slug: store.shop_slug, currency: store.default_currency, items: items.results ?? [], maxItems: MAX_SHOP_ITEMS });
});

storeAdmin.put(
  '/stores/:storeId/shop',
  requirePermission(Policies.CanModifyStoreSettings),
  (async (c, next) => {
    if (c.get('actor')?.kind === 'api-key') return err(c, 403, 'dashboard-required', 'An API key cannot publish a shop page. Sign in to the dashboard to do it.');
    await next();
  }) as MiddlewareHandler<AdminEnv>,
  requireStepUp('any'),
  async (c) => {
    const parsed = parseShopConfig(await c.req.json<unknown>().catch(() => null));
    if (!parsed.ok) return err(c, 422, 'validation-error', parsed.message);
    const storeId = c.get('storeId');
    const { slug, items } = parsed.value;
    const before = await c.env.DB.prepare('SELECT shop_slug FROM stores WHERE id = ?').bind(storeId).first<{ shop_slug: string | null }>();
    if (!before) return err(c, 404, 'store-not-found', 'Store not found');
    const known = new Set(((await c.env.DB.prepare('SELECT id FROM shop_items WHERE store_id = ?').bind(storeId).all<{ id: string }>()).results ?? []).map((r) => r.id));
    try {
      await c.env.DB.batch([
        c.env.DB.prepare('DELETE FROM shop_items WHERE store_id = ?').bind(storeId),
        ...items.map((it, i) => c.env.DB.prepare('INSERT INTO shop_items (id, store_id, name, amount, position) VALUES (?, ?, ?, ?, ?)').bind(it.id && known.has(it.id) ? it.id : crypto.randomUUID(), storeId, it.name, it.amount, i)),
        c.env.DB.prepare('UPDATE stores SET shop_slug = ?, shop_currency = default_currency WHERE id = ?').bind(slug, storeId),
      ]);
    } catch (e) {
      if (/UNIQUE|constraint/i.test((e as Error).message)) return err(c, 409, 'slug-taken', 'That web address is already used. Choose another.');
      throw e;
    }
    await audit(c.env, { action: 'shop_changed', storeId, ...actorFields(c), ip: c.req.header('CF-Connecting-IP'), detail: { slug, from: before.shop_slug, items: items.length } });
    return c.json({ slug, items: items.length });
  },
);

// Payment requests (docs/adr/0017-payment-requests.md): reusable pay links. Owner only, dashboard only, audit-logged.
const dashboardOnlyFor = (what: string): MiddlewareHandler<AdminEnv> =>
  (async (c, next) => {
    if (c.get('actor')?.kind === 'api-key') return err(c, 403, 'dashboard-required', `An API key cannot ${what}. Sign in to the dashboard to do it.`);
    await next();
  }) as MiddlewareHandler<AdminEnv>;

storeAdmin.get('/stores/:storeId/payment-requests', requirePermission(Policies.CanViewStoreSettings), async (c) => {
  const storeId = c.get('storeId');
  const rows = await c.env.DB.prepare(
    'SELECT id, title, description, amount, currency, expires_at, closed_at, created_at FROM payment_requests WHERE store_id = ? ORDER BY created_at DESC LIMIT 500',
  ).bind(storeId).all<{ id: string; title: string; description: string; amount: string | null; currency: string; expires_at: number | null; closed_at: number | null; created_at: number }>();
  // One pass over the store's invoices for all the counts (not one scan per request).
  const counts = new Map(((await c.env.DB.prepare("SELECT json_extract(metadata, '$.paymentRequestId') AS pid, COUNT(*) AS n FROM invoices WHERE store_id = ? AND json_extract(metadata, '$.source') = 'payment-request' GROUP BY pid").bind(storeId).all<{ pid: string; n: number }>()).results ?? []).map((r) => [r.pid, r.n]));
  const now = Date.now();
  return c.json({
    requests: (rows.results ?? []).map((r) => ({
      id: r.id, title: r.title, description: r.description, amount: r.amount, currency: r.currency, createdAt: r.created_at, expiresAt: r.expires_at, invoices: counts.get(r.id) ?? 0,
      status: r.closed_at !== null ? 'closed' : r.expires_at !== null && r.expires_at <= now ? 'expired' : 'open',
    })),
    max: MAX_PAYMENT_REQUESTS,
  });
});

storeAdmin.post(
  '/stores/:storeId/payment-requests',
  requirePermission(Policies.CanModifyStoreSettings),
  dashboardOnlyFor('create payment requests'),
  requireStepUp('any'),
  async (c) => {
    const now = Date.now();
    const parsed = parsePaymentRequest(await c.req.json<unknown>().catch(() => null), now);
    if (!parsed.ok) return err(c, 422, 'validation-error', parsed.message);
    const storeId = c.get('storeId');
    const store = await c.env.DB.prepare('SELECT default_currency FROM stores WHERE id = ?').bind(storeId).first<{ default_currency: string }>();
    if (!store) return err(c, 404, 'store-not-found', 'Store not found');
    const id = crypto.randomUUID();
    const v = parsed.value;
    try {
      await c.env.DB.prepare('INSERT INTO payment_requests (id, store_id, title, description, amount, currency, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, storeId, v.title, v.description, v.amount, store.default_currency, v.expiresAt, now).run();
    } catch (e) {
      if (/limit reached/i.test((e as Error).message)) return err(c, 409, 'limit-reached', `A store can have up to ${MAX_PAYMENT_REQUESTS} open payment requests. Close old ones first.`);
      throw e;
    }
    await audit(c.env, { action: 'payment_request_changed', storeId, ...actorFields(c), ip: c.req.header('CF-Connecting-IP'), detail: { id, op: 'created', amount: v.amount, currency: store.default_currency } });
    return c.json({ id, link: `${c.env.PUBLIC_BASE_URL.replace(/\/$/, '')}/pay/${id}` }, 201);
  },
);

// Closing stops new payments (invoices already made keep working) and frees one of the 200 open slots.
storeAdmin.post(
  '/stores/:storeId/payment-requests/:id/close',
  requirePermission(Policies.CanModifyStoreSettings),
  dashboardOnlyFor('close payment requests'),
  requireStepUp('any'),
  async (c) => {
    const storeId = c.get('storeId');
    const id = c.req.param('id');
    const res = await c.env.DB.prepare('UPDATE payment_requests SET closed_at = ? WHERE id = ? AND store_id = ? AND closed_at IS NULL').bind(Date.now(), id, storeId).run();
    if (!res.meta.changes) return err(c, 404, 'payment-request-not-found', 'Payment request not found or already closed');
    await audit(c.env, { action: 'payment_request_changed', storeId, ...actorFields(c), ip: c.req.header('CF-Connecting-IP'), detail: { id, op: 'closed' } });
    return c.json({ id, status: 'closed' });
  },
);

// Checkout branding (plan item 10): a brand colour and a small logo shown on the hosted checkout. An owner sets them
// in the dashboard (a recent step-up); an API key cannot. Both are optional and default to none.
storeAdmin.get('/stores/:storeId/branding', requirePermission(Policies.CanViewStoreSettings), async (c) => {
  const row = await c.env.DB.prepare('SELECT name, brand_color, logo_mime FROM stores WHERE id = ?')
    .bind(c.get('storeId'))
    .first<{ name: string; brand_color: string | null; logo_mime: string | null }>();
  if (!row) return err(c, 404, 'store-not-found', 'Store not found');
  return c.json({ name: row.name, color: row.brand_color, hasLogo: row.logo_mime !== null, maxLogoBytes: MAX_LOGO_BYTES });
});

storeAdmin.put(
  '/stores/:storeId/branding',
  requirePermission(Policies.CanModifyStoreSettings),
  (async (c, next) => {
    if (c.get('actor')?.kind === 'api-key') return err(c, 403, 'dashboard-required', 'An API key cannot change the checkout branding. Sign in to the dashboard to do it.');
    await next();
  }) as MiddlewareHandler<AdminEnv>,
  requireStepUp('any'),
  async (c) => {
    const body = await c.req.json<{ color?: unknown; logo?: unknown }>().catch(() => null);
    if (!body || (body.color === undefined && body.logo === undefined)) return err(c, 422, 'validation-error', 'send color and/or logo');
    const sets: string[] = [];
    const binds: Array<string | null> = [];
    const detail: Record<string, unknown> = {};
    if (body.color !== undefined) {
      if (body.color !== null && !isBrandColor(body.color)) return err(c, 422, 'validation-error', 'color must be like #0b6b5c, or null to remove it');
      sets.push('brand_color = ?');
      binds.push(body.color === null ? null : (body.color as string).toLowerCase());
      detail.color = body.color;
    }
    if (body.logo !== undefined) {
      if (body.logo === null) {
        sets.push('logo_mime = NULL', 'logo_b64 = NULL');
        detail.logo = 'removed';
      } else {
        const p = parseLogoDataUrl(body.logo);
        if (!p.ok) return err(c, 422, 'validation-error', p.message);
        sets.push('logo_mime = ?', 'logo_b64 = ?');
        binds.push(p.mime, p.b64);
        detail.logo = 'set';
      }
    }
    const storeId = c.get('storeId');
    const res = await c.env.DB.prepare(`UPDATE stores SET ${sets.join(', ')} WHERE id = ?`).bind(...binds, storeId).run();
    if (res.meta.changes !== 1) return err(c, 404, 'store-not-found', 'Store not found');
    await audit(c.env, { action: 'branding_changed', storeId, ...actorFields(c), ip: c.req.header('CF-Connecting-IP'), detail });
    return c.json({ ok: true });
  },
);

/** The stored list, defensively: anything that is not a list of text is an empty list. */
export function storedOrigins(json: string): string[] {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((o): o is string => typeof o === 'string') : [];
  } catch {
    return [];
  }
}

// --- Webhooks (REV-37, REV-40) -------------------------------------------------------------------------------

/** Greenfield event types a webhook can subscribe to (`*` = all). */
export const WEBHOOK_EVENT_TYPES = [
  'InvoiceReceivedPayment',
  'InvoiceProcessing',
  'InvoiceSettled',
  'InvoiceExpired',
  'InvoicePaymentReorged',
  'InvoiceInvalid',
  'InvoiceApproved',
  ...STORE_EVENT_TYPES,
] as const;
export const MAX_WEBHOOKS_PER_STORE = 10;

interface WebhookInput {
  url?: string;
  events?: string[];
  enabled?: boolean;
}

/** Validate a create/update body. Unknown fields are refused so a typo is not silently ignored. */
export function parseWebhookInput(env: Pick<Env, 'WEBHOOK_ALLOWED_PORTS'>, body: unknown, mode: 'create' | 'update'): { ok: true; value: WebhookInput } | { ok: false; message: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { ok: false, message: 'body must be a JSON object' };
  const b = body as Record<string, unknown>;
  for (const k of Object.keys(b)) {
    if (k !== 'url' && k !== 'events' && k !== 'enabled') {
      return { ok: false, message: k === 'secret' ? 'secret is generated by the server and returned once on creation' : `unknown field ${JSON.stringify(k.slice(0, 40))}` };
    }
  }
  const value: WebhookInput = {};
  if (b.url !== undefined) {
    if (typeof b.url !== 'string') return { ok: false, message: 'url must be a string' };
    const problem = checkWebhookUrl(b.url, { allowedPorts: parseAllowedPorts(env.WEBHOOK_ALLOWED_PORTS) });
    if (problem) return { ok: false, message: problem };
    value.url = b.url;
  } else if (mode === 'create') {
    return { ok: false, message: 'url is required' };
  }
  if (b.events !== undefined) {
    const e = b.events;
    if (!Array.isArray(e) || e.length === 0 || e.length > 20 || !e.every((x) => typeof x === 'string')) {
      return { ok: false, message: 'events must be a non-empty array of event type names, or ["*"]' };
    }
    const known: readonly string[] = WEBHOOK_EVENT_TYPES;
    const bad = (e as string[]).find((x) => x !== '*' && !known.includes(x));
    if (bad !== undefined) return { ok: false, message: `unknown event type ${JSON.stringify(bad.slice(0, 60))}` };
    value.events = [...new Set(e as string[])];
  }
  if (b.enabled !== undefined) {
    if (typeof b.enabled !== 'boolean') return { ok: false, message: 'enabled must be true or false' };
    value.enabled = b.enabled;
  }
  if (mode === 'update' && Object.keys(value).length === 0) return { ok: false, message: 'nothing to update: send url, events or enabled' };
  return { ok: true, value };
}

const DISABLED_WARNING =
  'While a webhook is disabled its events are not queued and cannot be redelivered later; reconcile open invoices by GET after enabling it again.';

interface WebhookRow {
  id: string;
  url: string;
  events: string;
  enabled: number;
  created_at: number;
}

/**
 * A webhook as its reader may see it. The path and query of the URL often hold a token, so a viewer gets the site only
 * (audit W-13). An API key keeps the whole URL: a shop's connection check compares it with its own address.
 */
const present = (r: WebhookRow, fullUrl: boolean) => ({
  id: r.id,
  ...(fullUrl ? { url: r.url } : { url: originOf(r.url), urlHidden: true as const }),
  enabled: r.enabled === 1,
  events: JSON.parse(r.events) as string[],
  createdAt: r.created_at,
});

/** Writes spend an outbound-validation and a secret: limited per store, failing closed. */
async function adminLimit(c: Context<AdminEnv>): Promise<Response | undefined> {
  const d = await checkRateLimits(webhookAdminRules(c.env.WEBHOOK_ADMIN_RATE_LIMIT_PER_STORE, c.get('storeId')), {
    onError: 'closed',
    log: (m) => console.error(m),
  });
  if (d.ok) return undefined;
  c.header('Retry-After', String(d.retryAfterSeconds));
  return d.reason === 'unavailable'
    ? err(c, 503, 'rate-limit-unavailable', 'Rate limiting is unavailable; try again later.')
    : err(c, 429, 'rate-limited', `Too many webhook changes for this store; retry after ${d.retryAfterSeconds} seconds.`);
}

/** Every owner hears about a webhook created or changed. Only the host of the URL is mailed (a path can hold a token). */
async function notifyWebhookChange(c: Context<AdminEnv>, storeId: string, verb: 'created' | 'changed', lines: string[]): Promise<void> {
  const name = (await c.env.DB.prepare('SELECT name FROM stores WHERE id = ?').bind(storeId).first<{ name: string }>())?.name ?? storeId;
  const a = c.get('actor');
  const who =
    a?.kind === 'session'
      ? ((await c.env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(a.userId).first<{ email: string }>())?.email ?? 'an owner')
      : `API key ${a?.kind === 'api-key' ? a.apiKeyId.slice(0, 8) : '?'}`;
  await alertOwners(
    c.env,
    storeId,
    `A webhook was ${verb} for ${name}`,
    `A webhook of ${name} on ${rp(c.env).id} was ${verb}.\n\n${lines.join('\n')}\nBy: ${who}\nTime: ${new Date().toISOString().replace(/\.\d{3}Z$/, ' UTC').replace('T', ' ')}\n\n` +
      `If this was not you or a co-owner, sign in, review Webhooks and API keys, revoke what you do not recognise and sign out everywhere.`,
  );
}

/** API keys cannot change an existing webhook: that is a dashboard action (strong step-up). */
const dashboardOnly: MiddlewareHandler<AdminEnv> = async (c, next) => {
  if (c.get('actor')?.kind === 'api-key') {
    return err(c, 403, 'dashboard-required', 'An API key cannot change or disable a webhook. Sign in to the dashboard (passkey or recovery code required) to do it.');
  }
  await next();
};

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
};

const originOf = (url: string): string => {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
};
const seesFullUrl = (c: Context<AdminEnv>): boolean => c.get('actor')?.kind === 'api-key' || c.get('role') === 'owner';

storeAdmin.get('/stores/:storeId/webhooks', requirePermission(Policies.CanViewStoreSettings), async (c) => {
  const rows = await c.env.DB.prepare('SELECT id, url, events, enabled, created_at FROM webhooks WHERE store_id = ? ORDER BY created_at, id')
    .bind(c.get('storeId'))
    .all<WebhookRow>();
  const full = seesFullUrl(c);
  return c.json((rows.results ?? []).map((r) => present(r, full)));
});

storeAdmin.get('/stores/:storeId/webhooks/:webhookId', requirePermission(Policies.CanViewStoreSettings), async (c) => {
  const row = await c.env.DB.prepare('SELECT id, url, events, enabled, created_at FROM webhooks WHERE id = ? AND store_id = ?')
    .bind(c.req.param('webhookId'), c.get('storeId'))
    .first<WebhookRow>();
  return row ? c.json(present(row, seesFullUrl(c))) : err(c, 404, 'webhook-not-found', 'Webhook not found');
});

storeAdmin.post('/stores/:storeId/webhooks', requirePermission(Policies.CanModifyStoreSettings), requireStepUp('strong'), async (c) => {
  const limited = await adminLimit(c);
  if (limited) return limited;
  const parsed = parseWebhookInput(c.env, await c.req.json<unknown>().catch(() => null), 'create');
  if (!parsed.ok) return err(c, 422, 'validation-error', parsed.message);
  const storeId = c.get('storeId');
  const count = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM webhooks WHERE store_id = ?').bind(storeId).first<{ n: number }>();
  if ((count?.n ?? 0) >= MAX_WEBHOOKS_PER_STORE) {
    return err(c, 409, 'webhook-limit', `A store can have at most ${MAX_WEBHOOKS_PER_STORE} webhooks; disable or reuse one.`);
  }
  const id = crypto.randomUUID();
  const secret = `whsec_${[...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  const { url, events = ['*'], enabled = true } = parsed.value;
  const now = Date.now();
  await c.env.DB.prepare('INSERT INTO webhooks (id, store_id, url, encrypted_secret, enabled, events, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, storeId, url!, await encryptConfig(c.env.WALLET_ENC_KEY, secret, webhookSecretAad(storeId, id)), enabled ? 1 : 0, JSON.stringify(events), now)
    .run();
  await audit(c.env, { action: 'webhook_created', storeId, ...actorFields(c), ip: c.req.header('CF-Connecting-IP'), detail: { webhookId: id, host: hostOf(url!), events, enabled } });
  await notifyWebhookChange(c, storeId, 'created', [`Host: ${hostOf(url!)}`, `Events: ${events.join(', ')}`, `Enabled: ${enabled ? 'yes' : 'no'}`]);
  // The secret is shown once and never stored in the clear: the receiver verifies BTCPay-Sig / Opentill-Sig with it.
  return c.json({ id, url, enabled, events, createdAt: now, secret, ...(enabled ? {} : { warning: DISABLED_WARNING }) });
});

storeAdmin.put('/stores/:storeId/webhooks/:webhookId', requirePermission(Policies.CanModifyStoreSettings), dashboardOnly, requireStepUp('strong'), async (c) => {
  const limited = await adminLimit(c);
  if (limited) return limited;
  // ADDR-01: while a wallet change is open its alerts go to the webhooks as they were when it was filed.
  const open = await c.env.DB.prepare(`SELECT 1 AS x FROM wallet_change_requests WHERE store_id = ? AND status IN ('pending', 'approved')`)
    .bind(c.get('storeId'))
    .first();
  if (open) return err(c, 409, 'wallet-change-pending', 'A wallet change is pending: webhooks cannot be changed until it is applied or cancelled.');
  const parsed = parseWebhookInput(c.env, await c.req.json<unknown>().catch(() => null), 'update');
  if (!parsed.ok) return err(c, 422, 'validation-error', parsed.message);
  const storeId = c.get('storeId');
  const webhookId = c.req.param('webhookId');
  const before = await c.env.DB.prepare('SELECT id, url, events, enabled, created_at FROM webhooks WHERE id = ? AND store_id = ?')
    .bind(webhookId, storeId)
    .first<WebhookRow>();
  if (!before) return err(c, 404, 'webhook-not-found', 'Webhook not found');
  const next = {
    url: parsed.value.url ?? before.url,
    events: parsed.value.events ?? (JSON.parse(before.events) as string[]),
    enabled: parsed.value.enabled ?? before.enabled === 1,
  };
  if (next.enabled) {
    // Enabling must not revive a stored URL that today's rules refuse (it was valid, or inserted by hand, earlier).
    const problem = checkWebhookUrl(next.url, { allowedPorts: parseAllowedPorts(c.env.WEBHOOK_ALLOWED_PORTS) });
    if (problem) return err(c, 422, 'validation-error', `The webhook URL is not acceptable: ${problem}. Send a new url.`);
  }
  // The freeze is part of the UPDATE, so a request filed between the check above and here cannot slip past it.
  const res = await c.env.DB.prepare(
    `UPDATE webhooks SET url = ?, events = ?, enabled = ? WHERE id = ? AND store_id = ?
       AND NOT EXISTS (SELECT 1 FROM wallet_change_requests WHERE store_id = ? AND status IN ('pending', 'approved'))`,
  )
    .bind(next.url, JSON.stringify(next.events), next.enabled ? 1 : 0, webhookId, storeId, storeId)
    .run();
  if (res.meta.changes !== 1) {
    const frozen = await c.env.DB.prepare(`SELECT 1 AS x FROM wallet_change_requests WHERE store_id = ? AND status IN ('pending', 'approved')`).bind(storeId).first();
    return frozen ? err(c, 409, 'wallet-change-pending', 'A wallet change is pending: webhooks cannot be changed until it is applied or cancelled.') : err(c, 404, 'webhook-not-found', 'Webhook not found');
  }
  await audit(c.env, {
    action: 'webhook_updated',
    storeId,
    ...actorFields(c),
    ip: c.req.header('CF-Connecting-IP'),
    detail: { webhookId, changed: Object.keys(parsed.value), host: hostOf(next.url), enabledFrom: before.enabled === 1, enabledTo: next.enabled },
  });
  await notifyWebhookChange(c, storeId, 'changed', [
    `Webhook: ${webhookId.slice(0, 8)}`,
    `Host: ${hostOf(before.url)}${hostOf(before.url) === hostOf(next.url) ? '' : ` -> ${hostOf(next.url)}`}`,
    `Events: ${(JSON.parse(before.events) as string[]).join(', ')}${parsed.value.events ? ` -> ${next.events.join(', ')}` : ''}`,
    `Enabled: ${before.enabled === 1 ? 'yes' : 'no'}${before.enabled === 1 === next.enabled ? '' : ` -> ${next.enabled ? 'yes' : 'no'}`}`,
  ]);
  return c.json({ id: webhookId, url: next.url, enabled: next.enabled, events: next.events, createdAt: before.created_at, ...(next.enabled ? {} : { warning: DISABLED_WARNING }) });
});
