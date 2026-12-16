// Wallet connect and the protected wallet change (ADDR-01, ADR 0011).
//
// Connect (a store with no active wallet): an owner, after step-up, confirms the first address of the wallet
// the dashboard previewed; it is saved encrypted (AES-GCM, AAD bound to the row) and becomes active at once.
//
// Change (a store that has an active wallet):
//   1. request  an owner, after step-up, files the new wallet (encrypted with the request row's AAD). The
//               answer is a challenge text naming the host, the store, the new wallet's first address and
//               fingerprint, the request id and an expiry (24 h to approve). Every owner is emailed and the
//               store's webhooks get StoreWalletChangeRequested.
//   2. approve  EITHER a signature of the challenge by the OLD wallet's first receive address (BIP-322 simple
//               or legacy signmessage, @opentill/core message-signature.ts), which an attacker holding only
//               the session (or the database) cannot make; OR, when the old wallet cannot sign, a fresh PASSKEY or
//               RECOVERY-CODE step-up (never an email link alone, LOGIN-01) plus a link sent to the requesting
//               owner's account email.
//   3. cooldown WALLET_CHANGE_COOLDOWN_HOURS (default 72, at least 24) from a signature approval; an email
//               approval waits max(7 days, 2x that) (emailCooldownHours). The old wallet stays active: new
//               invoices keep its addresses. Owners are emailed (again 24 h before), webhooks get
//               StoreWalletChangeApproved, and ANY owner can cancel. Existing webhooks are frozen.
//               Nothing applies until an alert email for the request AND for the approval was accepted for at
//               least one owner (LOGIN-04): the cron retries the alerts and holds the apply meanwhile.
//   4. apply    the cron (applyDueWalletChanges), idempotently, in one D1 batch: the request is marked applied,
//               the old wallet row retired (retired_at), the new one inserted (re-encrypted with the wallet AAD).
//               The allocator re-seeds for the new wallet; invoices that already hold an old address keep
//               watching it (late payments still settle), and no address or index is ever reissued (ADR 0005).
//
// Only one open (pending or approved) request per store (unique index, migration 0012). An approval path that
// runs in this worker cannot stop an attacker who controls the code or the deploy (ADDR-01 (c)); the alerts,
// the cooldown and the plugin-side address check (ADDR-02) are what limit that case.
import { deriveAddress, loadWallet, serializeWallet, verifyMessageSignature, type OnchainWalletConfig, type StoreEventType } from '@opentill/core';
import { audit } from './auth/audit';
import { cooldownHours, EMAIL_APPROVAL_MIN_COOLDOWN_HOURS, emailCooldownHours, MIN_COOLDOWN_HOURS, rp, WALLET_CHANGE_APPROVAL_MS, walletChangesKilled } from './auth/config';
import { alertOwners } from './auth/email';
import { decryptConfig, encryptConfig, sha256Hex } from './crypto';
import { isMaintenance } from './launch-controls';
import { networkOf, walletAad, type Env } from './env';
import { logAlert, logEvent } from './log';

export const requestAad = (storeId: string, requestId: string): string => `${storeId}|wallet_change_requests.encrypted_config|${requestId}`;

/** Short, stable fingerprint of a watch-only wallet (what the merchant compares, with the first address). */
export async function walletFingerprint(config: OnchainWalletConfig): Promise<string> {
  return (await sha256Hex(`opentill-wallet|${config.network}|${config.scriptType}|${config.receiveXpub}`)).slice(0, 16);
}

/** One line of ASCII, so it survives copy and paste into any wallet's "sign message" field. */
export function challengeText(o: { host: string; storeId: string; requestId: string; newFirstAddress: string; fingerprint: string; expiresAt: number }): string {
  return (
    `Opentill wallet change | host ${o.host} | store ${o.storeId} | new first address ${o.newFirstAddress} | ` +
    `new wallet ${o.fingerprint} | request ${o.requestId} | valid until ${new Date(o.expiresAt).toISOString().replace(/\.\d{3}Z$/, 'Z')}`
  );
}

export interface ActiveWallet {
  id: string;
  config: OnchainWalletConfig;
  firstAddress: string;
  fingerprint: string;
  createdAt: number;
}

export async function activeWallet(env: Env, storeId: string): Promise<ActiveWallet | undefined> {
  const row = await env.DB.prepare(`SELECT id, encrypted_config, created_at FROM wallets WHERE store_id = ? AND kind = 'onchain' AND retired_at IS NULL`)
    .bind(storeId)
    .first<{ id: string; encrypted_config: string; created_at: number }>();
  if (!row) return undefined;
  const config = loadWallet(await decryptConfig(env.WALLET_ENC_KEY, row.encrypted_config, walletAad(storeId, row.id)));
  return { id: row.id, config, firstAddress: deriveAddress(config, 0), fingerprint: await walletFingerprint(config), createdAt: row.created_at };
}

const IN_USE_ELSEWHERE = 'The addresses of this wallet are already in use on this service. Use a new account in your wallet.';

/**
 * Whether another store has this wallet account (fingerprint `fp`): as a wallet, active or retired, or as an open
 * wallet change request (final audit M-05, M-08). Two stores on one account would issue the same addresses, so one
 * payment settles both, and each fills the other's gap limit. Connect is rare; reading every row is affordable. Rows
 * that do not decrypt cannot be compared: each is logged, so a check that silently covers less is seen.
 */
async function usedByAnotherStore(env: Env, storeId: string, fp: string): Promise<boolean> {
  const rows = await env.DB.prepare(
    `SELECT 'w' AS k, id, store_id, encrypted_config FROM wallets WHERE kind = 'onchain' AND store_id != ?1
     UNION ALL
     SELECT 'r', id, store_id, encrypted_config FROM wallet_change_requests WHERE status IN ('pending', 'approved') AND store_id != ?1`,
  )
    .bind(storeId)
    .all<{ k: 'w' | 'r'; id: string; store_id: string; encrypted_config: string }>();
  for (const r of rows.results ?? []) {
    try {
      const aad = r.k === 'w' ? walletAad(r.store_id, r.id) : requestAad(r.store_id, r.id);
      if ((await walletFingerprint(loadWallet(await decryptConfig(env.WALLET_ENC_KEY, r.encrypted_config, aad)))) === fp) return true;
    } catch {
      logEvent('error', 'wallet.reuse_check_unreadable', { storeId, otherStoreId: r.store_id, table: r.k === 'w' ? 'wallets' : 'wallet_change_requests', id: r.id });
    }
  }
  return false;
}

/**
 * Why `config` cannot become this store's wallet, if it cannot: another store uses it (M-05, M-08), it is the active
 * wallet, a wallet this store used before (its indexes restart at 0 for a new wallet row, so its old addresses would
 * be issued again: refused, ADR 0005), or its first address is already on an invoice (of any store). The answer for
 * another store's account is the same as for addresses already on an invoice, so it names no store; it still tells a
 * store owner who holds an xpub that the account is in use on this deployment (as the first-address check always did).
 */
async function reuseProblem(env: Env, storeId: string, config: OnchainWalletConfig, firstAddress: string): Promise<string | undefined> {
  const fp = await walletFingerprint(config);
  if (await usedByAnotherStore(env, storeId, fp)) return IN_USE_ELSEWHERE;
  const rows = await env.DB.prepare(`SELECT id, encrypted_config, retired_at FROM wallets WHERE store_id = ? AND kind = 'onchain'`).bind(storeId).all<{ id: string; encrypted_config: string; retired_at: number | null }>();
  for (const r of rows.results ?? []) {
    try {
      const other = loadWallet(await decryptConfig(env.WALLET_ENC_KEY, r.encrypted_config, walletAad(storeId, r.id)));
      if ((await walletFingerprint(other)) === fp) {
        return r.retired_at === null ? 'This is the wallet the store uses now.' : 'This store used this wallet before. Going back to an earlier wallet is not supported (its addresses would be issued twice): use a new account in your wallet.';
      }
    } catch {
      /* an unreadable row cannot match */
    }
  }
  // The database may be older than the allocator (a restore): refuse now what could never issue an address.
  if ((await allocatorOf(env, storeId).walletChangeBlocked('', firstAddress)) === 'superseded') {
    return 'This store used this wallet before. Use a new account in your wallet.';
  }
  const used = await env.DB.prepare('SELECT 1 AS x FROM invoices WHERE address = ? LIMIT 1').bind(firstAddress).first();
  if (used) return IN_USE_ELSEWHERE;
  return undefined;
}

/**
 * Tell the allocator which wallet is in use. D1 has already committed, so a failure here must not lose the
 * audit line, the owner email or the webhook; the allocator also records the wallet at the next issue.
 */
async function recordActive(env: Env, storeId: string, identity: string, previous?: string): Promise<void> {
  try {
    await allocatorOf(env, storeId).walletActivated(identity, previous);
  } catch (err) {
    logEvent('error', 'wallet_change.allocator_record_failed', { storeId, error: (err as Error).message });
  }
}

async function storeName(env: Env, storeId: string): Promise<string> {
  return (await env.DB.prepare('SELECT name FROM stores WHERE id = ?').bind(storeId).first<{ name: string }>())?.name ?? storeId;
}

/** Queue a store event for the store's webhooks (ADR 0009 queue, store events of ADR 0011). Never throws. */
export async function emitStoreEvent(env: Env, storeId: string, type: StoreEventType, key: string, data: Record<string, string | number | null>): Promise<void> {
  const now = Date.now();
  try {
    await env.WEBHOOKS.send({ eventId: `${storeId}:${type}:${key}`, storeId, invoiceId: '', type, data: {}, kind: 'store', store: data, version: 0, timestamp: now });
  } catch (err) {
    logAlert('store_event.queue_failed', `could not queue ${type}`, { storeId, error: (err as Error).message });
  }
}

/** The store's address allocator, which also remembers what a D1 restore would forget (O-02, O-03). */
const allocatorOf = (env: Env, storeId: string) => env.ALLOCATOR.get(env.ALLOCATOR.idFromName(storeId));

const secs = (ms: number) => Math.floor(ms / 1000);
const fmt = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, ' UTC').replace('T', ' ');

type Fail = { ok: false; status: 403 | 404 | 409 | 422 | 500; code: string; message: string };
const failed = (status: Fail['status'], code: string, message: string): Fail => ({ ok: false, status, code, message });

// --- Connect -----------------------------------------------------------------------------------------------------

export async function connectWallet(
  env: Env,
  o: { storeId: string; userId: string; config: OnchainWalletConfig; firstAddress: string; ip?: string | undefined },
): Promise<{ ok: true; walletId: string } | Fail> {
  if (await activeWallet(env, o.storeId)) return failed(409, 'wallet-exists', 'This store has a wallet. Changing it is a protected change: request a wallet change instead.');
  const problem = await reuseProblem(env, o.storeId, o.config, o.firstAddress);
  if (problem) return failed(422, 'wallet-reused', problem);
  const walletId = crypto.randomUUID();
  const now = Date.now();
  // An unreadable or malformed WALLET_ENC_KEY is a server fault, not "already has a wallet": tell them apart.
  let encrypted: string;
  try {
    encrypted = await encryptConfig(env.WALLET_ENC_KEY, serializeWallet(o.config), walletAad(o.storeId, walletId));
  } catch (err) {
    logAlert('wallet_connect.encrypt_failed', 'the wallet could not be encrypted: check WALLET_ENC_KEY', { storeId: o.storeId, error: (err as Error).message });
    return failed(500, 'wallet-encryption', 'The server could not encrypt the wallet. Check WALLET_ENC_KEY. Nothing was saved.');
  }
  try {
    await env.DB.prepare(`INSERT INTO wallets (id, store_id, kind, encrypted_config, created_at) VALUES (?, ?, 'onchain', ?, ?)`).bind(walletId, o.storeId, encrypted, now).run();
  } catch (err) {
    const msg = (err as Error).message ?? '';
    if (/unique|constraint/i.test(msg)) return failed(409, 'wallet-exists', 'This store has a wallet already.'); // unique active wallet per store
    logAlert('wallet_connect.save_failed', 'the wallet could not be saved', { storeId: o.storeId, error: msg });
    return failed(500, 'wallet-save-failed', 'The wallet could not be saved. Nothing was saved; try again or contact your operator.');
  }
  await recordActive(env, o.storeId, o.firstAddress);
  await audit(env, { action: 'wallet_connected', storeId: o.storeId, userId: o.userId, ip: o.ip, detail: { walletId, scriptType: o.config.scriptType, firstAddress: o.firstAddress } });
  const name = await storeName(env, o.storeId);
  await alertOwners(env, o.storeId, `Wallet connected to ${name}`, `A bitcoin wallet was connected to ${name} on ${rp(env).id}. Payments now go to the wallet whose first receive address is:\n\n${o.firstAddress}\n\nIf this was not you or another owner, sign in and contact your operator.`);
  await emitStoreEvent(env, o.storeId, 'StoreWalletConnected', walletId, { walletId, firstAddress: o.firstAddress, scriptType: o.config.scriptType });
  return { ok: true, walletId };
}

// --- Alerts ------------------------------------------------------------------------------------------------------
//
// Alerts to the owners are a control, not a courtesy (LOGIN-04): the request and its approval are only counted as
// announced when the email service accepted a message for at least one owner, recorded in request_alerted_at and
// approval_alerted_at. The cron retries a missing alert and does not apply a change whose alerts are missing.

/** Email every owner about a request; records delivery (at least one owner reached). Returns whether it was delivered. */
async function sendRequestAlert(env: Env, row: Pick<RequestRow, 'id' | 'store_id' | 'new_first_address'>, oldFirstAddress: string | null, resend: boolean): Promise<boolean> {
  const name = await storeName(env, row.store_id);
  const sent = await alertOwners(
    env,
    row.store_id,
    `Wallet change requested for ${name}`,
    (resend ? 'This alert is sent again: the first attempt could not be delivered.\n\n' : '') +
      `A change of the bitcoin wallet that receives the payments of ${name} on ${rp(env).id} was requested.\n\n` +
      `Current first address: ${oldFirstAddress ?? '(unknown)'}\nNew first address:     ${row.new_first_address}\n\n` +
      `It must be approved within 24 hours, either with a signature by the current wallet (then it waits ${cooldownHours(env)} hours) or, if that wallet cannot sign, ` +
      `by email after a passkey or recovery code (then it waits ${emailCooldownHours(env)} hours) before it takes effect. ` +
      `If you did not expect this, sign in and cancel it under Wallet, then sign out everywhere.`,
  );
  if (sent === 0) {
    logAlert('wallet_change.not_alerted', 'no owner could be emailed about a wallet change request; it is held and retried', { storeId: row.store_id, requestId: row.id });
    return false;
  }
  await env.DB.prepare('UPDATE wallet_change_requests SET request_alerted_at = ? WHERE id = ? AND request_alerted_at IS NULL').bind(Date.now(), row.id).run();
  return true;
}

/** Email every owner about an approval; records delivery. */
async function sendApprovalAlert(env: Env, row: Pick<RequestRow, 'id' | 'store_id' | 'new_first_address'>, method: 'signature' | 'email', notBefore: number, resend: boolean): Promise<boolean> {
  const name = await storeName(env, row.store_id);
  const sent = await alertOwners(
    env,
    row.store_id,
    `Wallet change approved for ${name}: takes effect ${fmt(notBefore)}`,
    (resend ? 'This alert is sent again: the first attempt could not be delivered, so the change was held and its start moved back.\n\n' : '') +
      `The wallet change for ${name} on ${rp(env).id} was approved (${method === 'signature' ? 'signed by the current wallet' : 'confirmed by email, which waits longer'}).\n\n` +
      `New first address: ${row.new_first_address}\nIt takes effect at ${fmt(notBefore)}. Until then new invoices keep using the current wallet.\n\n` +
      `If you did not expect this, sign in and cancel it under Wallet NOW, then sign out everywhere.`,
  );
  if (sent === 0) {
    logAlert('wallet_change.not_alerted', 'no owner could be emailed about an approved wallet change; it is held and retried', { storeId: row.store_id, requestId: row.id });
    return false;
  }
  // One statement: the alert counts as delivered and the start never moves earlier (a late alert moves it back).
  await env.DB.prepare(`UPDATE wallet_change_requests SET approval_alerted_at = ?, not_before = MAX(not_before, ?) WHERE id = ? AND approval_alerted_at IS NULL AND status = 'approved'`)
    .bind(Date.now(), notBefore, row.id)
    .run();
  return true;
}

async function oldFirstAddressOf(env: Env, storeId: string, walletId: string | null): Promise<string | null> {
  if (!walletId) return null;
  const w = await env.DB.prepare('SELECT encrypted_config FROM wallets WHERE id = ? AND store_id = ?').bind(walletId, storeId).first<{ encrypted_config: string }>();
  return w ? deriveAddress(loadWallet(await decryptConfig(env.WALLET_ENC_KEY, w.encrypted_config, walletAad(storeId, walletId))), 0) : null;
}

// --- Request -----------------------------------------------------------------------------------------------------

interface RequestRow {
  id: string;
  store_id: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'applied';
  encrypted_config: string;
  requested_at: number;
  requested_by: string | null;
  not_before: number;
  old_wallet_id: string | null;
  script_type: string | null;
  new_first_address: string | null;
  new_fingerprint: string | null;
  challenge: string | null;
  challenge_expires_at: number | null;
  approved_at: number | null;
  approved_by: string | null;
  approval_method: 'signature' | 'email' | null;
  signature_format: string | null;
  cancelled_by: string | null;
  applied_at: number | null;
  decided_at: number | null;
  new_wallet_id: string | null;
  reminder_sent_at: number | null;
  request_alerted_at: number | null;
  approval_alerted_at: number | null;
}

export async function requestWalletChange(
  env: Env,
  o: { storeId: string; userId: string; config: OnchainWalletConfig; firstAddress: string; ip?: string | undefined },
): Promise<{ ok: true; request: WalletChangeView } | Fail> {
  const old = await activeWallet(env, o.storeId);
  if (!old) return failed(409, 'no-wallet', 'This store has no wallet yet: connect one instead.');
  const problem = await reuseProblem(env, o.storeId, o.config, o.firstAddress);
  if (problem) return failed(422, 'wallet-reused', problem);
  const id = crypto.randomUUID();
  const now = Date.now();
  const expiresAt = now + WALLET_CHANGE_APPROVAL_MS;
  const fingerprint = await walletFingerprint(o.config);
  const challenge = challengeText({ host: rp(env).id, storeId: o.storeId, requestId: id, newFirstAddress: o.firstAddress, fingerprint, expiresAt });
  try {
    await env.DB.prepare(
      `INSERT INTO wallet_change_requests (id, store_id, kind, encrypted_config, status, requested_at, not_before, requested_by,
         old_wallet_id, script_type, new_first_address, new_fingerprint, challenge, challenge_expires_at)
       VALUES (?, ?, 'onchain', ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id, o.storeId, await encryptConfig(env.WALLET_ENC_KEY, serializeWallet(o.config), requestAad(o.storeId, id)), now,
        expiresAt + cooldownHours(env) * 3_600_000, // provisional; set from the approval time when approved
        o.userId, old.id, o.config.scriptType, o.firstAddress, fingerprint, challenge, expiresAt,
      )
      .run();
  } catch {
    return failed(409, 'change-pending', 'A wallet change is already open for this store. Cancel it first.');
  }
  await audit(env, { action: 'wallet_change_requested', storeId: o.storeId, userId: o.userId, ip: o.ip, detail: { requestId: id, newFirstAddress: o.firstAddress, fingerprint, oldFirstAddress: old.firstAddress } });
  await sendRequestAlert(env, { id, store_id: o.storeId, new_first_address: o.firstAddress }, old.firstAddress, false);
  await emitStoreEvent(env, o.storeId, 'StoreWalletChangeRequested', id, { requestId: id, oldFirstAddress: old.firstAddress, newFirstAddress: o.firstAddress, approveBy: secs(expiresAt) });
  return { ok: true, request: (await walletChangeView(env, o.storeId))! };
}

// --- Approve -----------------------------------------------------------------------------------------------------

async function approve(env: Env, row: RequestRow, o: { userId: string; method: 'signature' | 'email'; format?: string; ip?: string | undefined }): Promise<{ ok: true; request: WalletChangeView } | Fail> {
  const now = Date.now();
  // An email approval proves less than the old wallet's signature, so it waits much longer (LOGIN-01, LOGIN-05).
  const hours = o.method === 'email' ? emailCooldownHours(env) : cooldownHours(env);
  const notBefore = now + hours * 3_600_000;
  const r = await env.DB.prepare(
    `UPDATE wallet_change_requests SET status = 'approved', approved_at = ?, approved_by = ?, approval_method = ?, signature_format = ?, not_before = ?
      WHERE id = ? AND store_id = ? AND status = 'pending' AND challenge_expires_at > ?`,
  )
    .bind(now, o.userId, o.method, o.format ?? null, notBefore, row.id, row.store_id, now)
    .run();
  if (r.meta.changes !== 1) return failed(409, 'not-pending', 'This wallet change is no longer waiting for approval.');
  await audit(env, { action: 'wallet_change_approved', storeId: row.store_id, userId: o.userId, ip: o.ip, detail: { requestId: row.id, method: o.method, format: o.format ?? null, effectiveAt: notBefore, cooldownHours: hours } });
  await sendApprovalAlert(env, row, o.method, notBefore, false);
  await emitStoreEvent(env, row.store_id, 'StoreWalletChangeApproved', row.id, { requestId: row.id, newFirstAddress: row.new_first_address, approvalMethod: o.method, effectiveAt: secs(notBefore) });
  return { ok: true, request: (await walletChangeView(env, row.store_id))! };
}

async function loadRequest(env: Env, storeId: string, requestId: string): Promise<RequestRow | undefined> {
  return (await env.DB.prepare('SELECT * FROM wallet_change_requests WHERE id = ? AND store_id = ?').bind(requestId, storeId).first<RequestRow>()) ?? undefined;
}

export async function approveWithSignature(
  env: Env,
  o: { storeId: string; requestId: string; userId: string; signature: unknown; ip?: string | undefined },
): Promise<{ ok: true; request: WalletChangeView } | Fail> {
  const row = await loadRequest(env, o.storeId, o.requestId);
  if (!row) return failed(404, 'not-found', 'Wallet change not found');
  if (row.status !== 'pending' || (row.challenge_expires_at ?? 0) <= Date.now()) return failed(409, 'not-pending', 'This wallet change is no longer waiting for approval.');
  const old = await activeWallet(env, o.storeId);
  if (!old || old.id !== row.old_wallet_id) return failed(409, 'wallet-moved', 'The active wallet changed since this request was filed. Cancel it and start again.');
  const check = typeof o.signature === 'string' && row.challenge
    ? verifyMessageSignature({ address: old.firstAddress, message: row.challenge, signature: o.signature, network: networkOf(env) })
    : ({ ok: false, reason: 'a signature is required' } as const);
  if (!check.ok) {
    await audit(env, { action: 'wallet_change_approval_failed', storeId: o.storeId, userId: o.userId, outcome: 'fail', ip: o.ip, detail: { requestId: row.id, reason: check.reason } });
    return failed(422, 'signature-invalid', `The signature does not verify: ${check.reason}. Sign the exact text with the address ${old.firstAddress}.`);
  }
  return approve(env, row, { userId: o.userId, method: 'signature', format: check.format, ip: o.ip });
}

/** The email fallback: called when the owner opens the link (auth/routes.ts), in the session that asked for it. */
export async function approveWalletChangeByEmail(env: Env, o: { requestId: string; userId: string; ip?: string | undefined }): Promise<{ ok: true; request: WalletChangeView } | Fail> {
  const row = await env.DB.prepare('SELECT * FROM wallet_change_requests WHERE id = ?').bind(o.requestId).first<RequestRow>();
  if (!row) return failed(404, 'not-found', 'Wallet change not found');
  const owner = await env.DB.prepare(`SELECT 1 AS x FROM memberships WHERE user_id = ? AND store_id = ? AND role = 'owner'`).bind(o.userId, row.store_id).first();
  if (!owner) return failed(403, 'forbidden', 'Only an owner of this store can approve its wallet change.');
  return approve(env, row, { userId: o.userId, method: 'email', ip: o.ip });
}

export async function cancelWalletChange(env: Env, o: { storeId: string; requestId: string; userId: string; ip?: string | undefined }): Promise<{ ok: true } | Fail> {
  const now = Date.now();
  // Recorded outside D1 first: if that fails, the cancel fails and can be retried.
  if (await env.DB.prepare(`SELECT 1 AS x FROM wallet_change_requests WHERE id = ? AND store_id = ? AND status IN ('pending', 'approved')`).bind(o.requestId, o.storeId).first()) {
    await allocatorOf(env, o.storeId).voidWalletChange(o.requestId);
  }
  const r = await env.DB.prepare(
    `UPDATE wallet_change_requests SET status = 'cancelled', cancelled_by = ?, decided_at = ? WHERE id = ? AND store_id = ? AND status IN ('pending', 'approved')`,
  )
    .bind(o.userId, now, o.requestId, o.storeId)
    .run();
  if (r.meta.changes !== 1) return failed(409, 'not-open', 'This wallet change is not open any more.');
  await audit(env, { action: 'wallet_change_cancelled', storeId: o.storeId, userId: o.userId, ip: o.ip, detail: { requestId: o.requestId } });
  const name = await storeName(env, o.storeId);
  await alertOwners(env, o.storeId, `Wallet change cancelled for ${name}`, `The pending wallet change for ${name} on ${rp(env).id} was cancelled by an owner. The current wallet stays.`);
  await emitStoreEvent(env, o.storeId, 'StoreWalletChangeCancelled', o.requestId, { requestId: o.requestId });
  return { ok: true };
}

// --- View --------------------------------------------------------------------------------------------------------

export interface WalletChangeView {
  id: string;
  status: RequestRow['status'];
  requestedAt: number;
  requestedBy: string | null;
  scriptType: string | null;
  newFirstAddress: string | null;
  newFingerprint: string | null;
  oldFirstAddress: string | null;
  challenge: string | null;
  approveBy: number | null;
  approvedAt: number | null;
  approvalMethod: string | null;
  effectiveAt: number | null;
  cancelledAt: number | null;
  appliedAt: number | null;
  /** The request or its approval has not reached any owner by email yet: the change is on hold (LOGIN-04). */
  alertsPending: boolean;
}

/** The open request of the store (pending or approved), if any. */
export async function walletChangeView(env: Env, storeId: string): Promise<WalletChangeView | undefined> {
  const row = await env.DB.prepare(
    `SELECT r.*, u.email AS requested_by_email FROM wallet_change_requests r LEFT JOIN users u ON u.id = r.requested_by
      WHERE r.store_id = ? AND r.status IN ('pending', 'approved')`,
  )
    .bind(storeId)
    .first<RequestRow & { requested_by_email: string | null }>();
  if (!row) return undefined;
  const oldFirst = await oldFirstAddressOf(env, storeId, row.old_wallet_id);
  return {
    id: row.id,
    status: row.status,
    requestedAt: row.requested_at,
    requestedBy: row.requested_by_email,
    scriptType: row.script_type,
    newFirstAddress: row.new_first_address,
    newFingerprint: row.new_fingerprint,
    oldFirstAddress: oldFirst,
    challenge: row.status === 'pending' ? row.challenge : null,
    approveBy: row.status === 'pending' ? row.challenge_expires_at : null,
    approvedAt: row.approved_at,
    approvalMethod: row.approval_method,
    effectiveAt: row.status === 'approved' ? row.not_before : null,
    cancelledAt: null,
    appliedAt: null,
    alertsPending: row.request_alerted_at === null || (row.status === 'approved' && row.approval_alerted_at === null),
  };
}

// --- Cron --------------------------------------------------------------------------------------------------------

/**
 * Apply approved changes whose cooldown is over; expire requests nobody approved in time; send the 24-hour
 * reminder; re-send alerts that could not be delivered. Safe to run twice at once or after a crash: every write is
 * conditional on the request's status, and the apply is one D1 batch (a transaction) whose wallet writes only
 * happen if THIS run's status flip did (it writes a fresh wallet id into the request, and the wallet writes
 * check for it).
 *
 * Two holds keep an approved change from applying although its cooldown is over:
 * - LOGIN-04: no owner was reached by the request alert and the approval alert (they are retried first, here).
 *   A late approval alert also moves the start back so that owners keep at least 24 hours after hearing of it.
 * - LOGIN-06: the kill switch WALLET_CHANGE_REQUESTS_ENABLED is off (an incident: nothing may take effect).
 */
export async function applyDueWalletChanges(env: Env, now = Date.now()): Promise<{ applied: number; expired: number; reminded: number; held: number; realerted: number }> {
  let applied = 0;
  let expired = 0;
  let reminded = 0;
  let held = 0;
  let realerted = 0;

  // Alerts that never reached an owner: try again (the request alert while it can still be approved, the approval alert).
  const unalerted = await env.DB.prepare(
    `SELECT * FROM wallet_change_requests
      WHERE (status = 'pending' AND request_alerted_at IS NULL AND challenge_expires_at > ?)
         OR (status = 'approved' AND (request_alerted_at IS NULL OR approval_alerted_at IS NULL))
      ORDER BY requested_at LIMIT 20`,
  )
    .bind(now)
    .all<RequestRow>();
  for (const row of unalerted.results ?? []) {
    try {
      if (row.request_alerted_at === null && (await sendRequestAlert(env, row, await oldFirstAddressOf(env, row.store_id, row.old_wallet_id), true))) realerted++;
      if (row.status === 'approved' && row.approval_alerted_at === null && row.approval_method) {
        // Owners must keep at least the shortest cooldown after the first alert that reached them.
        const notBefore = Math.max(
          row.not_before,
          now + MIN_COOLDOWN_HOURS * 3_600_000,
          row.approval_method === 'email' && row.approved_at ? row.approved_at + EMAIL_APPROVAL_MIN_COOLDOWN_HOURS * 3_600_000 : 0,
        );
        if (await sendApprovalAlert(env, row, row.approval_method, notBefore, true)) realerted++;
      }
    } catch (err) {
      logAlert('wallet_change.realert_failed', 'a wallet change alert could not be re-sent', { storeId: row.store_id, requestId: row.id, error: (err as Error).message });
    }
  }

  // Maintenance mode holds wallet changes too: it is what an operator switches on around a restore.
  const killed = walletChangesKilled(env) || isMaintenance(env);
  // An email approval never applies before approved_at + 7 days, whatever not_before says (a request approved under the
  // old 72 h rule, LOGINFIX-03; migration 0014 also moves such rows).
  const emailHold = EMAIL_APPROVAL_MIN_COOLDOWN_HOURS * 3_600_000;
  const due = await env.DB.prepare(
    `SELECT * FROM wallet_change_requests WHERE status = 'approved' AND not_before <= ? AND request_alerted_at IS NOT NULL AND approval_alerted_at IS NOT NULL
        AND (approval_method IS NOT 'email' OR approved_at + ? <= ?) ORDER BY not_before LIMIT 20`,
  )
    .bind(now, emailHold, now)
    .all<RequestRow>();
  if (killed) {
    for (const row of due.results ?? []) {
      held++;
      logAlert('wallet_change.held_kill_switch', 'an approved wallet change is due but WALLET_CHANGE_REQUESTS_ENABLED is off or MAINTENANCE is on: it is held, not applied', { storeId: row.store_id, requestId: row.id });
    }
  } else {
    for (const row of due.results ?? []) {
      try {
        const config = loadWallet(await decryptConfig(env.WALLET_ENC_KEY, row.encrypted_config, requestAad(row.store_id, row.id)));
        if (config.network !== networkOf(env)) throw new Error(`wallet is for ${config.network}`);
        const allocator = allocatorOf(env, row.store_id);
        const identity = deriveAddress(config, 0);
        const blocked = await allocator.walletChangeBlocked(row.id, identity);
        // M-08: another store may have taken the same account while this change waited (a connect races a request).
        if (!blocked && (await usedByAnotherStore(env, row.store_id, await walletFingerprint(config)))) {
          await env.DB.prepare(`UPDATE wallet_change_requests SET status = 'cancelled', decided_at = ? WHERE id = ? AND status = 'approved'`).bind(now, row.id).run();
          logAlert('wallet_change.in_use_elsewhere', 'an approved wallet change names a wallet account another store uses: it is cancelled, not applied', { storeId: row.store_id, requestId: row.id });
          await alertOwners(env, row.store_id, `Wallet change refused for ${await storeName(env, row.store_id)}`, `The wallet change approved on ${rp(env).id} names a wallet account that is already in use on this service. It was not applied. Request a change to a new account of your wallet.`);
          continue;
        }
        if (blocked) {
          await env.DB.prepare(`UPDATE wallet_change_requests SET status = 'cancelled', decided_at = ? WHERE id = ? AND status = 'approved'`).bind(now, row.id).run();
          logAlert('wallet_change.revived_refused', 'an approved wallet change was already cancelled or superseded (was the database restored?): it is cancelled, not applied', { storeId: row.store_id, requestId: row.id, reason: blocked });
          await alertOwners(env, row.store_id, `Wallet change refused for ${await storeName(env, row.store_id)}`, `A wallet change that had been cancelled or replaced earlier showed up as approved again on ${rp(env).id}. It was not applied. Contact your operator.`);
          continue;
        }
        // An unreadable old row must not block the change away from it.
        const previous = (await oldFirstAddressOf(env, row.store_id, row.old_wallet_id).catch(() => null)) ?? undefined;
        // A fresh id per run: only the run whose status flip succeeded finds its own id on the request below.
        const walletId = crypto.randomUUID();
        const encrypted = await encryptConfig(env.WALLET_ENC_KEY, serializeWallet(config), walletAad(row.store_id, walletId));
        const flipped = `EXISTS (SELECT 1 FROM wallet_change_requests WHERE id = ? AND status = 'applied' AND new_wallet_id = ?)`;
        await env.DB.batch([
          env.DB.prepare(`UPDATE wallet_change_requests SET status = 'applied', applied_at = ?, decided_at = ?, new_wallet_id = ? WHERE id = ? AND status = 'approved' AND not_before <= ? AND request_alerted_at IS NOT NULL AND approval_alerted_at IS NOT NULL
              AND (approval_method IS NOT 'email' OR approved_at + ? <= ?)`)
            .bind(now, now, walletId, row.id, now, emailHold, now),
          env.DB.prepare(`UPDATE wallets SET retired_at = ? WHERE id = ? AND store_id = ? AND retired_at IS NULL AND ${flipped}`).bind(now, row.old_wallet_id, row.store_id, row.id, walletId),
          env.DB.prepare(`INSERT INTO wallets (id, store_id, kind, encrypted_config, created_at) SELECT ?, ?, 'onchain', ?, ? WHERE ${flipped}`).bind(walletId, row.store_id, encrypted, now, row.id, walletId),
        ]);
        const done = await env.DB.prepare(`SELECT status, new_wallet_id FROM wallet_change_requests WHERE id = ?`).bind(row.id).first<{ status: string; new_wallet_id: string }>();
        if (done?.status !== 'applied' || done.new_wallet_id !== walletId) continue; // another run applied it
        applied++;
        await recordActive(env, row.store_id, identity, previous);
        await audit(env, { action: 'wallet_change_applied', storeId: row.store_id, detail: { requestId: row.id, oldWalletId: row.old_wallet_id, newWalletId: walletId, newFirstAddress: row.new_first_address } });
        const name = await storeName(env, row.store_id);
        await alertOwners(env, row.store_id, `Wallet changed for ${name}`, `The wallet change for ${name} on ${rp(env).id} took effect. New invoices now pay the wallet whose first receive address is:\n\n${row.new_first_address}\n\nInvoices that already showed an address of the previous wallet are still watched and settle as before.`);
        await emitStoreEvent(env, row.store_id, 'StoreWalletChangeApplied', row.id, { requestId: row.id, newFirstAddress: row.new_first_address, walletId });
      } catch (err) {
        logAlert('wallet_change.apply_failed', 'an approved wallet change could not be applied; it stays approved and is retried', { storeId: row.store_id, requestId: row.id, error: (err as Error).message });
      }
    }
  }
  // Due, but no owner has been alerted yet: say so loudly on every tick until an alert gets through.
  const waiting = await env.DB.prepare(
    `SELECT id, store_id FROM wallet_change_requests WHERE status = 'approved' AND not_before <= ? AND (request_alerted_at IS NULL OR approval_alerted_at IS NULL) LIMIT 20`,
  )
    .bind(now)
    .all<{ id: string; store_id: string }>();
  for (const r of waiting.results ?? []) {
    held++;
    logAlert('wallet_change.held_not_alerted', 'an approved wallet change is due but no owner alert was delivered: it is held until one is', { storeId: r.store_id, requestId: r.id });
  }

  const stale = await env.DB.prepare(`SELECT id, store_id FROM wallet_change_requests WHERE status = 'pending' AND challenge_expires_at <= ? LIMIT 50`).bind(now).all<{ id: string; store_id: string }>();
  for (const r of stale.results ?? []) {
    const u = await env.DB.prepare(`UPDATE wallet_change_requests SET status = 'rejected', decided_at = ? WHERE id = ? AND status = 'pending'`).bind(now, r.id).run();
    if (u.meta.changes === 1) {
      expired++;
      await audit(env, { action: 'wallet_change_expired', storeId: r.store_id, detail: { requestId: r.id } });
    }
  }
  const soon = await env.DB.prepare(
    `SELECT * FROM wallet_change_requests WHERE status = 'approved' AND reminder_sent_at IS NULL AND not_before > ? AND not_before <= ? LIMIT 50`,
  )
    .bind(now, now + 24 * 3_600_000)
    .all<RequestRow>();
  for (const r of soon.results ?? []) {
    const u = await env.DB.prepare('UPDATE wallet_change_requests SET reminder_sent_at = ? WHERE id = ? AND reminder_sent_at IS NULL').bind(now, r.id).run();
    if (u.meta.changes !== 1) continue;
    reminded++;
    const name = await storeName(env, r.store_id);
    await alertOwners(env, r.store_id, `Reminder: the wallet of ${name} changes ${fmt(r.not_before)}`, `The approved wallet change for ${name} on ${rp(env).id} takes effect at ${fmt(r.not_before)}.\nNew first address: ${r.new_first_address}\n\nIf you did not expect this, sign in and cancel it under Wallet now.`);
  }
  if (applied || expired || reminded || held || realerted) logEvent('info', 'wallet_change.cron', { applied, expired, reminded, held, realerted });
  return { applied, expired, reminded, held, realerted };
}
