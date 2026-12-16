// Wallet connect and the protected wallet change (ADDR-01, ADR 0011): owner session + step-up, preview and
// confirmation, the old wallet's signature (or step-up + email), the cooldown, cancellation, the cron that
// applies due changes (idempotently), alerts, and that invoices keep their addresses across the change.
import { pbkdf2Sync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HDKey } from '@scure/bip32';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { concatBytes } from '@noble/hashes/utils.js';
import { base64 } from '@scure/base';
import { legacyMessageHash, webhookWants } from '@opentill/core';
import { ADDR0, ADDR1, addWebhook, createHarness, createInvoice, revealAddress, STORE, type Harness } from './harness';
import { addUser, Browser, lastLinkToken, MINUTE, ownerWithPasskey, signInWithPasskey, stepUpWithPasskey } from './auth-helpers';
import type { SoftAuthenticator } from './authenticator';
import { applyDueWalletChanges, challengeText } from '../src/wallet-change';
import { consumeWebhooks } from '../src/webhook-consumer';
import type { WebhookJob } from '../src/env';

// The harness wallet is BIP-84 account 0 of "abandon x11 about"; account 1 of the same seed is the new wallet.
const SEED = pbkdf2Sync('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', 'mnemonic', 2048, 64, 'sha512');
const master = HDKey.fromMasterSeed(SEED);
const fp = master.fingerprint.toString(16).padStart(8, '0');
const account = (n: number) => master.derive(`m/84'/0'/${n}'`);
const descriptor = (n: number) => `wpkh([${fp}/84'/0'/${n}']${account(n).publicExtendedKey}/0/*)`;
const NEW = descriptor(1);
const OLD_KEY0 = master.derive("m/84'/0'/0'/0/0").privateKey!;
const NEW_KEY0 = master.derive("m/84'/0'/1'/0/0").privateKey!;
const signLegacy = (message: string, priv: Uint8Array) => {
  const s = secp256k1.sign(legacyMessageHash(message), priv, { prehash: false, format: 'recovered' });
  return base64.encode(concatBytes(Uint8Array.of(39 + s[0]!), s.slice(1)));
};

const T0 = Date.UTC(2026, 11, 3, 12);
const HOUR = 3_600_000;
let h: Harness;
const at = (ms: number) => vi.setSystemTime(T0 + ms);
const now = () => Date.now();
const store = (p: string) => `/session/v1/stores/${STORE}/${p}`;
const both = (f: (s: Harness['mempool']) => void) => {
  f(h.mempool);
  f(h.blockstream);
};
const actions = () => (h.db.prepare(`SELECT action FROM audit_log WHERE store_id = ? ORDER BY id`).all(STORE) as Array<{ action: string }>).map((r) => r.action);
const storeEvents = () => h.queue.filter((j) => j.kind === 'store').map((j) => j.type);

async function preview(b: Browser, desc: string, scriptType?: string) {
  return (await (await b.fetch(store('wallet/preview'), { method: 'POST', json: { descriptor: desc, ...(scriptType ? { scriptType } : {}) } })).json()) as { status: string; firstAddress: string };
}
async function fileChange(b: Browser): Promise<{ id: string; challenge: string; newFirstAddress: string }> {
  const p = await preview(b, NEW);
  const res = await b.fetch(store('wallet/change-request'), { method: 'POST', json: { descriptor: NEW, confirmedFirstAddress: p.firstAddress } });
  if (res.status !== 202) throw new Error(`change-request ${res.status} ${await res.text()}`);
  return (await res.json()) as { id: string; challenge: string; newFirstAddress: string };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
});
afterEach(() => vi.useRealTimers());

describe('wallet connect (a store with no wallet)', () => {
  let b: Browser;
  let auth: SoftAuthenticator;
  beforeEach(async () => {
    h = await createHarness({ noWallet: true });
    ({ b, auth } = await ownerWithPasskey(h));
  });

  it('owner + step-up -> preview -> confirm the first address -> saved encrypted; invoices then get its addresses', async () => {
    expect(await preview(b, descriptor(0))).toMatchObject({ status: 'ready', firstAddress: ADDR0 });
    const unconfirmed = await b.fetch(store('wallet/connect'), { method: 'POST', json: { descriptor: descriptor(0) } });
    expect(unconfirmed.status).toBe(422);
    const wrong = await b.fetch(store('wallet/connect'), { method: 'POST', json: { descriptor: descriptor(0), confirmedFirstAddress: ADDR1 } });
    expect(wrong.status).toBe(422);
    const ok = await b.fetch(store('wallet/connect'), { method: 'POST', json: { descriptor: descriptor(0), confirmedFirstAddress: ADDR0 } });
    expect(ok.status).toBe(201);
    const row = h.db.prepare('SELECT encrypted_config FROM wallets').get() as { encrypted_config: string };
    expect(row.encrypted_config).toMatch(/^v1:/);
    expect(row.encrypted_config).not.toContain('xpub');
    expect(actions()).toContain('wallet_connected');
    expect(storeEvents()).toEqual(['StoreWalletConnected']);
    expect(h.emails.some((m) => /Wallet connected/.test(m.subject))).toBe(true);
    const id = await createInvoice(h);
    expect(await (await revealAddress(h, id)).json()).toMatchObject({ address: ADDR0 });
    // A second connect is refused: changing a wallet is the protected change.
    expect((await b.fetch(store('wallet/connect'), { method: 'POST', json: { descriptor: NEW, confirmedFirstAddress: (await preview(b, NEW)).firstAddress } })).status).toBe(409);
  });

  it('a bad WALLET_ENC_KEY is a clear server error, not "already has a wallet"; nothing is saved', async () => {
    h.env.WALLET_ENC_KEY = 'not-base64-32-bytes';
    const res = await b.fetch(store('wallet/connect'), { method: 'POST', json: { descriptor: descriptor(0), confirmedFirstAddress: ADDR0 } });
    expect(res.status).toBe(500);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe('wallet-encryption');
    expect(body.message).toContain('WALLET_ENC_KEY');
    expect(body.message).not.toContain('already');
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM wallets').get()).toEqual({ n: 0 });
  });

  it('GET wallet flags a stored wallet that cannot be decrypted instead of showing "no wallet"', async () => {
    expect((await b.fetch(store('wallet/connect'), { method: 'POST', json: { descriptor: descriptor(0), confirmedFirstAddress: ADDR0 } })).status).toBe(201);
    h.env.WALLET_ENC_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
    const view = (await (await b.fetch(store('wallet'))).json()) as { wallet: unknown; problem?: string };
    expect(view).toMatchObject({ wallet: null, problem: 'unreadable' });
  });

  it('a bare xpub needs the address type picked first (REV-14); nothing is saved without it', async () => {
    const xpub = account(0).publicExtendedKey;
    const p = (await preview(b, xpub)) as unknown as { status: string; choices: Array<{ scriptType: string; firstAddress: string }> };
    expect(p.status).toBe('address-type-required');
    expect(p.choices.find((c) => c.scriptType === 'p2wpkh')?.firstAddress).toBe(ADDR0);
    expect((await b.fetch(store('wallet/connect'), { method: 'POST', json: { descriptor: xpub, confirmedFirstAddress: ADDR0 } })).status).toBe(422);
    expect((await b.fetch(store('wallet/connect'), { method: 'POST', json: { descriptor: xpub, scriptType: 'p2wpkh', confirmedFirstAddress: ADDR0 } })).status).toBe(201);
  });

  it('preview and connect need a fresh step-up; a private key is refused', async () => {
    at(10 * MINUTE);
    expect((await b.fetch(store('wallet/preview'), { method: 'POST', json: { descriptor: descriptor(0) } })).status).toBe(403);
    await stepUpWithPasskey(b, auth);
    const prv = (await b.fetch(store('wallet/preview'), { method: 'POST', json: { descriptor: account(0).privateExtendedKey } })).status;
    expect(prv).toBe(422);
  });

  it('the kill switch turns connect and change off (501)', async () => {
    h.env.WALLET_CHANGE_REQUESTS_ENABLED = 'false';
    expect((await b.fetch(store('wallet/preview'), { method: 'POST', json: { descriptor: descriptor(0) } })).status).toBe(501);
    expect((await b.fetch(store('wallet/connect'), { method: 'POST', json: { descriptor: descriptor(0), confirmedFirstAddress: ADDR0 } })).status).toBe(501);
    expect(await (await b.fetch(store('wallet'))).json()).toMatchObject({ features: { connect: false, change: false } });
  });
});

describe('wallet change (a store with a wallet)', () => {
  let b: Browser;
  let auth: SoftAuthenticator;
  let second: Browser;
  beforeEach(async () => {
    h = await createHarness();
    addUser(h, { id: 'u2', email: 'co-owner@example.com', store: STORE, role: 'owner' });
    ({ b, auth } = await ownerWithPasskey(h));
    ({ b: second } = await ownerWithPasskey(h, 'co-owner@example.com'));
    await addWebhook(h);
    h.emails.length = 0;
    h.queue.length = 0;
  });

  it('the request returns a one-line challenge naming the host, store, new first address, fingerprint, request and expiry; owners and webhooks are alerted', async () => {
    const r = await fileChange(b);
    expect(r.challenge).toBe(challengeText({ host: 'pay.example.com', storeId: STORE, requestId: r.id, newFirstAddress: r.newFirstAddress, fingerprint: (r as unknown as { newFingerprint: string }).newFingerprint, expiresAt: T0 + 24 * HOUR }));
    expect(r.challenge).not.toMatch(/\n/);
    expect(r.challenge).toContain(`store ${STORE}`);
    expect(r.challenge).toContain('valid until 2026-12-04T12:00:00Z');
    expect(h.emails.map((m) => m.to).sort()).toEqual(['a@example.com', 'co-owner@example.com']);
    expect(storeEvents()).toEqual(['StoreWalletChangeRequested']);
    expect(h.db.prepare('SELECT requested_by, status FROM wallet_change_requests').get()).toEqual({ requested_by: 'u1', status: 'pending' });
    // Only one open change per store.
    const again = await b.fetch(store('wallet/change-request'), { method: 'POST', json: { descriptor: NEW, confirmedFirstAddress: r.newFirstAddress } });
    expect(again.status).toBe(409);
  });

  it('filing a change needs a fresh step-up', async () => {
    at(10 * MINUTE);
    const p = { descriptor: NEW, confirmedFirstAddress: 'x' };
    expect((await b.fetch(store('wallet/change-request'), { method: 'POST', json: p })).status).toBe(403);
  });

  it('ADDR-01: only a signature by the OLD wallet approves it; the new wallet (the attacker\'s) cannot', async () => {
    const r = await fileChange(b);
    const byNew = await b.fetch(store(`wallet/change-request/${r.id}/signature`), { method: 'POST', json: { signature: signLegacy(r.challenge, NEW_KEY0) } });
    expect(byNew.status).toBe(422);
    const otherText = await b.fetch(store(`wallet/change-request/${r.id}/signature`), { method: 'POST', json: { signature: signLegacy(`${r.challenge} `, OLD_KEY0) } });
    expect(otherText.status).toBe(422);
    expect(h.db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'wallet_change_approval_failed'`).get()).toEqual({ n: 2 });
    const ok = await b.fetch(store(`wallet/change-request/${r.id}/signature`), { method: 'POST', json: { signature: signLegacy(r.challenge, OLD_KEY0) } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: 'approved', approvalMethod: 'signature', effectiveAt: T0 + 72 * HOUR, oldFirstAddress: ADDR0 });
    expect(storeEvents()).toEqual(['StoreWalletChangeRequested', 'StoreWalletChangeApproved']);
  });

  it('during the cooldown new invoices keep the old wallet, the cron applies nothing, and webhooks are frozen', async () => {
    const r = await fileChange(b);
    await b.fetch(store(`wallet/change-request/${r.id}/signature`), { method: 'POST', json: { signature: signLegacy(r.challenge, OLD_KEY0) } });
    at(71 * HOUR);
    expect(await applyDueWalletChanges(h.env)).toMatchObject({ applied: 0, reminded: 1 });
    const id = await createInvoice(h);
    expect(await (await revealAddress(h, id)).json()).toMatchObject({ address: ADDR0 });
    const fresh = new Browser(h);
    await signInWithPasskey(fresh, auth);
    expect((await fresh.fetch(store('webhooks/wh1'), { method: 'PUT', json: { url: 'https://evil.test/x' } })).status).toBe(409);
    expect(h.emails.some((m) => /^Reminder/.test(m.subject))).toBe(true);
  });

  it('any owner can cancel, without step-up; a cancelled change is never applied', async () => {
    const r = await fileChange(b);
    await b.fetch(store(`wallet/change-request/${r.id}/signature`), { method: 'POST', json: { signature: signLegacy(r.challenge, OLD_KEY0) } });
    at(20 * MINUTE); // the co-owner's step-up is stale (5 minutes), the session alive
    const cancel = await second.fetch(store(`wallet/change-request/${r.id}/cancel`), { method: 'POST', json: {} });
    expect(cancel.status).toBe(200);
    at(80 * HOUR);
    expect(await applyDueWalletChanges(h.env)).toMatchObject({ applied: 0 });
    expect(h.db.prepare(`SELECT COUNT(*) AS n FROM wallets WHERE retired_at IS NULL`).get()).toEqual({ n: 1 });
    expect(h.db.prepare('SELECT status, cancelled_by FROM wallet_change_requests').get()).toEqual({ status: 'cancelled', cancelled_by: 'u2' });
    expect(storeEvents()).toContain('StoreWalletChangeCancelled');
    expect(actions()).toEqual(['wallet_change_requested', 'wallet_change_approved', 'wallet_change_cancelled']);
  });

  it('the cron applies a due change once (idempotent), retires the old wallet, and the next invoice uses the new one', async () => {
    const r = await fileChange(b);
    await b.fetch(store(`wallet/change-request/${r.id}/signature`), { method: 'POST', json: { signature: signLegacy(r.challenge, OLD_KEY0) } });
    at(72 * HOUR);
    const nb = new Browser(h);
    await signInWithPasskey(nb, auth);
    b = nb;
    const [one, two] = await Promise.all([applyDueWalletChanges(h.env), applyDueWalletChanges(h.env)]);
    expect(one.applied + two.applied).toBe(1);
    expect(await applyDueWalletChanges(h.env)).toMatchObject({ applied: 0 });
    const { new_wallet_id: newId } = h.db.prepare('SELECT status, new_wallet_id FROM wallet_change_requests').get() as { new_wallet_id: string };
    expect(h.db.prepare('SELECT status FROM wallet_change_requests').get()).toEqual({ status: 'applied' });
    expect(h.db.prepare('SELECT id, retired_at FROM wallets ORDER BY created_at').all()).toEqual([{ id: 'w1', retired_at: T0 + 72 * HOUR }, { id: newId, retired_at: null }]);
    const id = await createInvoice(h);
    expect(await (await revealAddress(h, id)).json()).toMatchObject({ address: r.newFirstAddress });
    expect(storeEvents()).toEqual(['StoreWalletChangeRequested', 'StoreWalletChangeApproved', 'StoreWalletChangeApplied']);
    expect(actions().at(-1)).toBe('wallet_change_applied');
    // Going back to the old wallet is refused (its indexes would restart at 0 and reissue addresses, ADR 0005).
    const back = await b.fetch(store('wallet/change-request'), { method: 'POST', json: { descriptor: descriptor(0), confirmedFirstAddress: ADDR0 } });
    expect(back.status).toBe(422);
    expect(await back.json()).toMatchObject({ code: 'wallet-reused' });
  });

  it('invoices that got an old-wallet address keep watching it after the change: one in its window settles, a late one is flagged PaidLate', async () => {
    const early = await createInvoice(h);
    expect(await (await revealAddress(h, early)).json()).toMatchObject({ address: ADDR0 });
    const r = await fileChange(b);
    await b.fetch(store(`wallet/change-request/${r.id}/signature`), { method: 'POST', json: { signature: signLegacy(r.challenge, OLD_KEY0) } });
    at(72 * HOUR - 5 * MINUTE); // during the cooldown: the old wallet's next address
    const recent = await createInvoice(h);
    expect(await (await revealAddress(h, recent)).json()).toMatchObject({ address: ADDR1 });
    at(72 * HOUR);
    expect(await applyDueWalletChanges(h.env)).toMatchObject({ applied: 1 });
    at(72 * HOUR + MINUTE);
    both((s) => s.pay(ADDR1, 'b'.repeat(64), 150_000, 100));
    both((s) => s.pay(ADDR0, 'a'.repeat(64), 150_000, 100));
    both((s) => (s.tip = 101));
    await h.alarm(recent);
    await h.alarm(early);
    const gf = async (id: string) => (await (await h.api(`/api/v1/stores/${STORE}/invoices/${id}`)).json()) as Record<string, unknown>;
    expect(await gf(recent)).toMatchObject({ status: 'Settled', paidAmount: '0.00150000' });
    expect(await gf(early)).toMatchObject({ status: 'Expired', additionalStatus: 'PaidLate', paidAmount: '0.00150000', availableStatusesForManualMarking: ['Settled', 'Invalid'] });
    expect(h.db.prepare('SELECT wallet_id, address FROM invoices WHERE id IN (?, ?) ORDER BY address').all(early, recent)).toEqual([
      { wallet_id: 'w1', address: ADDR0 },
      { wallet_id: 'w1', address: ADDR1 },
    ]);
    // The new wallet starts at its own index 0; no old address is ever issued again.
    const next = await createInvoice(h);
    expect(await (await revealAddress(h, next)).json()).toMatchObject({ address: r.newFirstAddress });
  });

  it('fallback when the old wallet cannot sign: fresh step-up + a link to the account email, opened in the same session', async () => {
    const r = await fileChange(b);
    at(10 * MINUTE);
    expect((await b.fetch(store(`wallet/change-request/${r.id}/email`), { method: 'POST', json: {} })).status).toBe(403);
    await stepUpWithPasskey(b, auth);
    expect((await b.fetch(store(`wallet/change-request/${r.id}/email`), { method: 'POST', json: {} })).status).toBe(202);
    const token = lastLinkToken(h, 'a@example.com');
    // The co-owner's browser cannot use it, even with the nonce cookie.
    second.cookies.set('__Host-ot_link', b.cookies.get('__Host-ot_link')!);
    expect((await second.fetch('/auth/magic-link/consume', { method: 'POST', json: { token } })).status).toBe(400);
    const res = await b.fetch('/auth/magic-link/consume', { method: 'POST', json: { token } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ purpose: 'wallet-change', walletChange: { status: 'approved', approvalMethod: 'email', effectiveAt: now() + 168 * HOUR } }); // an email approval waits 7 days, not 72 h (LOGIN-01)
  });

  it('a request nobody approves within 24 hours expires', async () => {
    await fileChange(b);
    at(24 * HOUR + 1);
    expect(await applyDueWalletChanges(h.env)).toMatchObject({ expired: 1 });
    expect(h.db.prepare('SELECT status FROM wallet_change_requests').get()).toEqual({ status: 'rejected' });
    const nb = new Browser(h);
    await signInWithPasskey(nb, auth); // the old session went idle long ago
    expect(await fileChange(nb)).toMatchObject({ newFirstAddress: expect.stringMatching(/^bc1q/) }); // a new one can be filed
  });

  it('wallet change needs email for the alerts: without a sender it is unavailable (501), connect is unaffected', async () => {
    h.env.EMAIL = undefined;
    expect((await b.fetch(store('wallet/change-request'), { method: 'POST', json: { descriptor: NEW } })).status).toBe(501);
    expect(await (await b.fetch(store('wallet'))).json()).toMatchObject({ features: { connect: true, change: false, email: false } });
  });

  it('store events are delivered to webhooks as signed store bodies with no invoice', async () => {
    await fileChange(b);
    const jobs = h.queue.filter((j) => j.kind === 'store') as WebhookJob[];
    const messages = jobs.map((body) => ({ body, attempts: 1, ack: vi.fn(), retry: vi.fn(), id: 'm', timestamp: new Date() }));
    await consumeWebhooks({ messages, queue: 'q', ackAll: vi.fn(), retryAll: vi.fn() } as unknown as MessageBatch<WebhookJob>, h.env);
    expect(messages[0]!.ack).toHaveBeenCalled();
    const body = JSON.parse(h.webhookCalls[0]!.body) as Record<string, unknown>;
    expect(body).toMatchObject({ type: 'StoreWalletChangeRequested', storeId: STORE, oldFirstAddress: ADDR0 });
    expect(body).not.toHaveProperty('invoiceId');
    expect(h.db.prepare('SELECT invoice_id, status FROM webhook_deliveries').get()).toEqual({ invoice_id: null, status: 'delivered' });
    expect(webhookWants('["InvoiceSettled"]', 'StoreWalletChangeRequested')).toBe(false);
  });
});
