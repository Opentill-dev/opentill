// Store routes for signed-in merchants only (ADR 0011), under /session/v1/stores/:storeId (sessionStoreAuth in
// app.ts has already checked the session, the CSRF token on writes and the membership). Never reachable with
// an API key: wallet connect and change (ADDR-01, GF-01), API key management and the activity log.
//
//   GET    .../wallet                                   wallet, open change, what this deployment allows (members)
//   POST   .../wallet/preview                           owner + strong step-up; saves nothing (rate limited per store)
//   POST   .../wallet/connect                           owner + strong step-up; first wallet only
//   POST   .../wallet/change-request                    owner + strong step-up; files a change, returns the challenge
//   POST   .../wallet/change-request/:id/signature      owner; the old wallet's signature of the challenge
//   POST   .../wallet/change-request/:id/email          owner + strong step-up; the email fallback (link to the account email)
//
// "Strong step-up" is a passkey or a recovery code, never an email link (LOGIN-01).
//   POST   .../wallet/change-request/:id/cancel         any owner, no step-up (stopping an attack must be quick)
//   GET    .../api-keys, POST (owner + step-up, key shown once), DELETE .../api-keys/:id (owner)
//   GET    .../activity                                 owner
import { Hono, type Context } from 'hono';
import { audit } from './auth/audit';
import { authConfig, cooldownHours, emailCooldownHours, LINK_TTL_MS, rp } from './auth/config';
import { alertOwners, sendEmail, untrustedLabel } from './auth/email';
import { linkBudgetUsed } from './auth/link-budget';
import { cookie, LINK_NONCE_COOKIE, requireAgedFactor, requireStepUp, type AppEnv } from './auth/session';
import { pepperedHash, randomToken } from './auth/tokens';
import { sha256Hex } from './crypto';
import { networkOf } from './env';
import { Policies, requirePermission } from './permissions';
import { checkRateLimits } from './rate-limit';
import { requireOwner } from './store-auth';
import { resolveWalletInput } from './wallet-onboarding';
import { logAlert } from './log';
import { activeWallet, approveWithSignature, cancelWalletChange, connectWallet, requestWalletChange, walletChangeView } from './wallet-change';

export const sessionStoreRoutes = new Hono<AppEnv>();

type Status = 400 | 403 | 404 | 409 | 422 | 429 | 500 | 501 | 503;
const fail = (c: Context<AppEnv>, status: Status, code: string, message: string) => c.json({ code, message }, status);
const ipOf = (c: Context<AppEnv>) => c.req.header('CF-Connecting-IP') ?? undefined;

/** Wallet routes derive addresses and write security state: limited per store, failing closed. */
async function walletLimit(c: Context<AppEnv>, next: () => Promise<void>) {
  const d = await checkRateLimits([{ scope: 'store', binding: c.env.WALLET_RATE_LIMIT_PER_STORE, key: `wallet:${c.get('storeId')}`, periodSeconds: 60 }], {
    onError: 'closed',
    log: (m) => console.error(m),
  });
  if (!d.ok) {
    c.header('Retry-After', String(d.retryAfterSeconds));
    return d.reason === 'unavailable' ? fail(c, 503, 'rate-limit-unavailable', 'Rate limiting is unavailable; try again later.') : fail(c, 429, 'rate-limited', 'Too many wallet requests; wait a minute.');
  }
  await next();
}

const featureGate = (what: 'walletConnect' | 'walletChange') => async (c: Context<AppEnv>, next: () => Promise<void>) => {
  const cfg = authConfig(c.env);
  if (!cfg[what]) {
    return fail(c, 501, 'not-available', what === 'walletChange' && cfg.walletConnect
      ? 'Wallet changes need email alerts, which are not configured on this service. Ask your operator.'
      : 'Connecting or changing a wallet from the dashboard is turned off on this service. Ask your operator.');
  }
  await next();
};

type WalletBody = { descriptor?: unknown; scriptType?: unknown; confirmedFirstAddress?: unknown };

/** Parse and resolve the pasted wallet; the merchant must have confirmed the exact first address. */
function resolveConfirmed(c: Context<AppEnv>, body: WalletBody | null) {
  const r = resolveWalletInput(body?.descriptor, body?.scriptType, networkOf(c.env)); // refuses private key material
  if (!r.ok) {
    if (r.code === 'address-type-required') return { error: c.json({ code: r.code, message: r.message, network: r.network, choices: r.choices }, 422) };
    return { error: fail(c, 422, r.code, r.message) };
  }
  if (body?.confirmedFirstAddress !== r.firstAddress) {
    return { error: fail(c, 422, 'not-confirmed', 'Confirm that the first address matches your wallet before saving.') };
  }
  return { config: r.config, firstAddress: r.firstAddress };
}

// --- Wallet ------------------------------------------------------------------------------------------------------

sessionStoreRoutes.get('/stores/:storeId/wallet', requirePermission(Policies.CanViewStoreSettings), async (c) => {
  const storeId = c.get('storeId');
  const cfg = authConfig(c.env);
  let unreadable = false;
  const w = await activeWallet(c.env, storeId).catch((err: Error) => {
    unreadable = true; // a stored wallet that cannot be decrypted is not "no wallet": say so
    logAlert('wallet.unreadable', 'the stored wallet could not be read: check WALLET_ENC_KEY', { storeId, error: err.message });
    return undefined;
  });
  return c.json({
    features: { connect: cfg.walletConnect, change: cfg.walletChange, email: cfg.email },
    cooldownHours: cooldownHours(c.env),
    emailCooldownHours: emailCooldownHours(c.env),
    network: networkOf(c.env),
    ...(unreadable ? { problem: 'unreadable' } : {}),
    wallet: w ? { id: w.id, scriptType: w.config.scriptType, firstAddress: w.firstAddress, fingerprint: w.fingerprint, origin: w.config.origin ?? null, createdAt: w.createdAt } : null,
    change: (await walletChangeView(c.env, storeId)) ?? null,
  });
});

sessionStoreRoutes.post('/stores/:storeId/wallet/preview', requireOwner, featureGate('walletConnect'), requireStepUp(), walletLimit, async (c) => {
  const body = await c.req.json<WalletBody>().catch(() => null);
  const r = resolveWalletInput(body?.descriptor, body?.scriptType, networkOf(c.env));
  if (r.ok) return c.json({ status: 'ready', network: r.config.network, scriptType: r.config.scriptType, firstAddress: r.firstAddress });
  if (r.code === 'address-type-required') return c.json({ status: 'address-type-required', network: r.network, choices: r.choices });
  return fail(c, 422, r.code, r.message);
});

sessionStoreRoutes.post('/stores/:storeId/wallet/connect', requireOwner, featureGate('walletConnect'), requireStepUp(), walletLimit, async (c) => {
  const parsed = resolveConfirmed(c, await c.req.json<WalletBody>().catch(() => null));
  if ('error' in parsed) return parsed.error;
  const r = await connectWallet(c.env, { storeId: c.get('storeId'), userId: c.get('userId'), config: parsed.config, firstAddress: parsed.firstAddress, ip: ipOf(c) });
  if (!r.ok) return fail(c, r.status, r.code, r.message);
  return c.json({ connected: true, walletId: r.walletId, firstAddress: parsed.firstAddress, scriptType: parsed.config.scriptType }, 201);
});

sessionStoreRoutes.post('/stores/:storeId/wallet/change-request', requireOwner, featureGate('walletChange'), requireStepUp(), requireAgedFactor(), walletLimit, async (c) => {
  const parsed = resolveConfirmed(c, await c.req.json<WalletBody>().catch(() => null));
  if ('error' in parsed) return parsed.error;
  const r = await requestWalletChange(c.env, { storeId: c.get('storeId'), userId: c.get('userId'), config: parsed.config, firstAddress: parsed.firstAddress, ip: ipOf(c) });
  if (!r.ok) return fail(c, r.status, r.code, r.message);
  return c.json(r.request, 202);
});

sessionStoreRoutes.post('/stores/:storeId/wallet/change-request/:requestId/signature', requireOwner, featureGate('walletChange'), walletLimit, async (c) => {
  const body = await c.req.json<{ signature?: unknown }>().catch(() => null);
  const r = await approveWithSignature(c.env, { storeId: c.get('storeId'), requestId: c.req.param('requestId'), userId: c.get('userId'), signature: body?.signature, ip: ipOf(c) });
  if (!r.ok) return fail(c, r.status, r.code, r.message);
  return c.json(r.request);
});

sessionStoreRoutes.post('/stores/:storeId/wallet/change-request/:requestId/email', requireOwner, featureGate('walletChange'), requireStepUp(), requireAgedFactor(), walletLimit, async (c) => {
  const s = c.get('session');
  const storeId = c.get('storeId');
  const view = await walletChangeView(c.env, storeId);
  if (!view || view.id !== c.req.param('requestId') || view.status !== 'pending') return fail(c, 409, 'not-pending', 'This wallet change is no longer waiting for approval.');
  const user = (await c.env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(s.userId).first<{ email: string }>())!;
  const store = await c.env.DB.prepare('SELECT name FROM stores WHERE id = ?').bind(storeId).first<{ name: string }>();
  const now = Date.now();
  // Its own budget, per request: anonymous sign-in link requests cannot use it up (LOGINFIX-04).
  if (await linkBudgetUsed(c.env, { userId: s.userId, kind: 'wallet-change', requestId: view.id })) return fail(c, 429, 'rate-limited', 'Too many approval links for this change in the last hour; try again later.');
  const nonce = randomToken(24);
  const token = randomToken(32);
  await c.env.DB.prepare(
    `INSERT INTO magic_links (token_hash, user_id, purpose, nonce_hash, session_hash, request_id, created_at, expires_at) VALUES (?, ?, 'wallet-change', ?, ?, ?, ?, ?)`,
  )
    .bind(await pepperedHash(c.env.SESSION_PEPPER, 'link', token), s.userId, await pepperedHash(c.env.SESSION_PEPPER, 'nonce', nonce), s.idHash, view.id, now, now + LINK_TTL_MS)
    .run();
  const link = `${rp(c.env).origin}/dashboard#link=${token}`;
  const name = store?.name ?? storeId;
  await sendEmail(c.env, {
    to: user.email,
    subject: `Approve the wallet change for ${name}`,
    text:
      `You asked to approve the change of the bitcoin wallet of ${name} on ${rp(c.env).id} by email, because the current wallet cannot sign.\n\n` +
      `New first address: ${view.newFirstAddress}\n\nOnly open this link if that was you and the address above is the first receive address of your NEW wallet:\n\n${link}\n\n` +
      `It works once, for 15 minutes, in the browser where you asked. After approval the change waits ${emailCooldownHours(c.env)} hours (longer than a change signed by the old wallet) and every owner is alerted. If this was not you, do not open it: cancel the change and sign out everywhere.`,
  });
  await audit(c.env, { action: 'email_link_sent', storeId, userId: s.userId, ip: ipOf(c), detail: { purpose: 'wallet-change', requestId: view.id } });
  c.header('Set-Cookie', cookie(LINK_NONCE_COOKIE, nonce, Math.floor(LINK_TTL_MS / 1000)));
  return c.json({ sent: true, message: `We sent an approval link to ${user.email}. Open it in this browser within 15 minutes.` }, 202);
});

sessionStoreRoutes.post('/stores/:storeId/wallet/change-request/:requestId/cancel', requireOwner, async (c) => {
  const r = await cancelWalletChange(c.env, { storeId: c.get('storeId'), requestId: c.req.param('requestId'), userId: c.get('userId'), ip: ipOf(c) });
  if (!r.ok) return fail(c, r.status, r.code, r.message);
  return c.json({ cancelled: true });
});

// --- API keys (for plugins and scripts) -------------------------------------------------------------------------

/** What a key made in the dashboard may be given. Each permission is scoped to this store. */
export const API_KEY_PERMISSIONS = [
  'btcpay.store.cancreateinvoice',
  'btcpay.store.canviewinvoices',
  'btcpay.store.canmodifyinvoices',
  'btcpay.store.canmanageinvoicestatus',
  'btcpay.store.canviewstoresettings',
  'btcpay.store.canmodifystoresettings',
] as const;

/** Every owner hears about a new or revoked key (LOGIN-02). The key itself is never in the mail. */
async function notifyKeyChange(c: Context<AppEnv>, storeId: string, subject: string, what: string): Promise<void> {
  const name = (await c.env.DB.prepare('SELECT name FROM stores WHERE id = ?').bind(storeId).first<{ name: string }>())?.name ?? storeId;
  const who = (await c.env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(c.get('userId')).first<{ email: string }>())?.email ?? 'an owner';
  await alertOwners(
    c.env,
    storeId,
    `${subject} for ${name}`,
    `${what}\n\nStore: ${name}\nBy: ${who}\nService: ${rp(c.env).id}\nTime: ${new Date().toISOString().replace(/\.\d{3}Z$/, ' UTC').replace('T', ' ')}\n\n` +
      `If this was not you or a co-owner, sign in, revoke the key under API keys, review Security and sign out everywhere.`,
  );
}

sessionStoreRoutes.get('/stores/:storeId/api-keys', requireOwner, async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT k.id, k.label, k.permissions, k.created_at, k.last_used_at, k.revoked_at, k.key_prefix, u.email AS created_by
       FROM api_keys k LEFT JOIN users u ON u.id = k.user_id WHERE k.store_id = ? ORDER BY k.revoked_at IS NOT NULL, k.created_at DESC LIMIT 200`,
  )
    .bind(c.get('storeId'))
    .all<{ id: string; label: string | null; permissions: string; created_at: number; last_used_at: number | null; revoked_at: number | null; key_prefix: string | null; created_by: string | null }>();
  return c.json(
    (rows.results ?? []).map((r) => ({
      id: r.id,
      label: r.label,
      permissions: (JSON.parse(r.permissions) as string[]).map((p) => p.split(':')[0]),
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
      revokedAt: r.revoked_at,
      prefix: r.key_prefix,
      createdBy: r.created_by,
    })),
  );
});

sessionStoreRoutes.post('/stores/:storeId/api-keys', requireOwner, requireStepUp(), async (c) => {
  const body = await c.req.json<{ label?: unknown; permissions?: unknown }>().catch(() => null);
  const label = typeof body?.label === 'string' ? body.label.trim() : '';
  if (label.length < 1 || label.length > 60 || /[\u0000-\u001f]/.test(label)) return fail(c, 422, 'validation-error', 'Give the key a name (1 to 60 characters).');
  const perms = body?.permissions;
  const known: readonly string[] = API_KEY_PERMISSIONS;
  if (!Array.isArray(perms) || perms.length === 0 || perms.length > 6 || !perms.every((p) => typeof p === 'string' && known.includes(p))) {
    return fail(c, 422, 'validation-error', `permissions must be one or more of ${API_KEY_PERMISSIONS.join(', ')}`);
  }
  const storeId = c.get('storeId');
  const count = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM api_keys WHERE store_id = ? AND revoked_at IS NULL').bind(storeId).first<{ n: number }>();
  if ((count?.n ?? 0) >= 50) return fail(c, 409, 'api-key-limit', 'This store has 50 active keys; revoke some first.');
  // 256 bits; stored as SHA-256 only (the lookup in store-auth.ts). Shown once.
  const token = `otk_${randomToken(32)}`;
  const id = crypto.randomUUID();
  const now = Date.now();
  const scoped = [...new Set(perms as string[])].map((p) => `${p}:${storeId}`);
  await c.env.DB.prepare('INSERT INTO api_keys (id, key_hash, store_id, user_id, label, permissions, created_at, key_prefix) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, await sha256Hex(token), storeId, c.get('userId'), label, JSON.stringify(scoped), now, token.slice(0, 10))
    .run();
  await audit(c.env, { action: 'api_key_created', storeId, userId: c.get('userId'), ip: ipOf(c), detail: { apiKeyId: id, label, permissions: perms } });
  // Label and permissions only: no character of the key itself is ever mailed (LOGINFIX-09).
  await notifyKeyChange(c, storeId, 'An API key was created', `An API key named ${untrustedLabel(label)} was created with: ${(perms as string[]).join(', ')}. It has not been used yet.`);
  return c.json({ id, label, permissions: perms, createdAt: now, prefix: token.slice(0, 10), key: token, message: 'Copy the key now: it is not shown again.' }, 201);
});

sessionStoreRoutes.delete('/stores/:storeId/api-keys/:keyId', requireOwner, requireStepUp('strong'), async (c) => {
  const storeId = c.get('storeId');
  const before = await c.env.DB.prepare('SELECT label, last_used_at FROM api_keys WHERE id = ? AND store_id = ? AND revoked_at IS NULL').bind(c.req.param('keyId'), storeId).first<{ label: string | null; last_used_at: number | null }>();
  const r = await c.env.DB.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND store_id = ? AND revoked_at IS NULL').bind(Date.now(), c.req.param('keyId'), storeId).run();
  if (r.meta.changes !== 1) return fail(c, 404, 'not-found', 'API key not found or already revoked');
  await audit(c.env, { action: 'api_key_revoked', storeId, userId: c.get('userId'), ip: ipOf(c), detail: { apiKeyId: c.req.param('keyId') } });
  await notifyKeyChange(
    c,
    storeId,
    'An API key was revoked',
    `The API key named ${untrustedLabel(before?.label ?? '')} was revoked (${before?.last_used_at ? `last used ${new Date(before.last_used_at).toISOString().replace(/\.\d{3}Z$/, ' UTC').replace('T', ' ')}` : 'never used'}). Plugins or scripts that use it stop working.`,
  );
  return c.json({ revoked: true });
});

// --- Activity ----------------------------------------------------------------------------------------------------

sessionStoreRoutes.get('/stores/:storeId/activity', requireOwner, async (c) => {
  const storeId = c.get('storeId');
  const before = Number(c.req.query('before'));
  const limit = Math.min(100, Math.max(1, Math.floor(Number(c.req.query('limit') ?? 50)) || 50));
  // The store's own entries, and the account entries (sign-ins, passkeys, sessions) of its OWNERS only: a viewer's
  // sign-ins may be work for another store, which this store's owners have no business seeing (LOGIN-08).
  const rows = await c.env.DB.prepare(
    `SELECT a.id, a.at, a.action, a.outcome, a.detail, a.api_key_id, u.email
       FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
      WHERE (a.store_id = ? OR (a.store_id IS NULL AND a.user_id IN (SELECT user_id FROM memberships WHERE store_id = ? AND role = 'owner')))
        AND (? = 0 OR a.id < ?)
      ORDER BY a.id DESC LIMIT ?`,
  )
    .bind(storeId, storeId, Number.isSafeInteger(before) && before > 0 ? before : 0, Number.isSafeInteger(before) ? before : 0, limit)
    .all<{ id: number; at: number; action: string; outcome: string; detail: string; api_key_id: string | null; email: string | null }>();
  return c.json({
    entries: (rows.results ?? []).map((r) => ({
      id: r.id, at: r.at, action: r.action, outcome: r.outcome, actor: r.email ?? (r.api_key_id ? `API key ${r.api_key_id.slice(0, 8)}` : 'system'), detail: JSON.parse(r.detail) as Record<string, unknown>,
    })),
    retentionDays: 400,
  });
});
