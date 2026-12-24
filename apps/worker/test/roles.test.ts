// Roles and store isolation for signed-in merchants (ADR 0011), API key management and the activity log.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_KEY, createHarness, ENC_KEY, type Harness } from './harness';
import { addUser, Browser, MINUTE, ownerWithPasskey, stepUpWithPasskey } from './auth-helpers';
import { sha256Hex } from '../src/crypto';
import { encryptConfig } from '../src/crypto';
import { webhookSecretAad } from '../src/env';

let h: Harness;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.UTC(2026, 11, 3, 12));
  h = await createHarness();
  h.db.prepare(`INSERT INTO webhooks (id, store_id, url, encrypted_secret, created_at) VALUES ('wh1', 's1', 'https://hooks.test/a', ?, 0)`).run(await encryptConfig(ENC_KEY, 'whsec', webhookSecretAad('s1', 'wh1')));
});
afterEach(() => vi.useRealTimers());

const INV = '11111111-1111-4111-8111-111111111111';
/** Every write the session mount offers on a store, with a body that would pass validation. */
const WRITES: Array<[string, string, unknown]> = [
  ['PUT', 'wallet-gap-limit', { walletGapLimit: 25 }],
  ['PUT', 'limits', { maxInvoiceSats: 50_000 }],
  ['POST', 'webhooks', { url: 'https://hooks.test/new' }],
  ['PUT', 'webhooks/wh1', { enabled: false }],
  ['POST', 'webhooks/wh1/deliveries/d1/redeliver', {}],
  ['POST', `invoices/${INV}/status`, { status: 'Invalid' }],
  ['PUT', 'invoice-approval', { mode: 'manual' }],
  ['POST', `invoices/${INV}/approve`, {}],
  ['POST', `invoices/${INV}/decline`, {}],
  ['POST', 'wallet/preview', { descriptor: 'x' }],
  ['POST', 'wallet/connect', { descriptor: 'x' }],
  ['POST', 'wallet/change-request', { descriptor: 'x' }],
  ['POST', 'wallet/change-request/r1/signature', { signature: 'x' }],
  ['POST', 'wallet/change-request/r1/email', {}],
  ['POST', 'wallet/change-request/r1/cancel', {}],
  ['POST', 'api-keys', { label: 'x', permissions: ['btcpay.store.canviewinvoices'] }],
  ['DELETE', 'api-keys/k1', undefined],
];
const READS = ['invoices', `invoices/${INV}`, 'wallet-gap-limit', 'limits', 'invoice-approval', 'webhooks', 'webhooks/wh1', 'webhooks/wh1/deliveries', 'wallet'];
const OWNER_READS = ['api-keys', 'activity'];

describe('viewer role: read only', () => {
  it('a viewer can read the store and is refused (403) on every write and on the owner-only reads', async () => {
    addUser(h, { id: 'u2', email: 'viewer@example.com', store: 's1', role: 'viewer' });
    const { b } = await ownerWithPasskey(h, 'viewer@example.com');
    for (const path of READS) {
      const res = await b.fetch(`/session/v1/stores/s1/${path}`);
      expect(res.status, path).toBe(path.startsWith('invoices/') ? 404 /* no such invoice: read allowed */ : 200);
    }
    for (const path of OWNER_READS) expect((await b.fetch(`/session/v1/stores/s1/${path}`)).status, path).toBe(403);
    for (const [method, path, json] of WRITES) {
      const res = await b.fetch(`/session/v1/stores/s1/${path}`, { method, ...(json !== undefined ? { json } : {}) });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    expect(h.db.prepare(`SELECT wallet_gap_limit, max_invoice_sats FROM stores WHERE id = 's1'`).get()).toEqual({ wallet_gap_limit: 20, max_invoice_sats: 1_000_000 });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM webhooks').get()).toEqual({ n: 1 });
  });
});

describe('store isolation', () => {
  it('a member of store A gets 404 for every route of store B, read or write, and for a store that does not exist', async () => {
    addUser(h, { id: 'u2', email: 'b@example.com' });
    h.db.prepare(`INSERT INTO stores (id, owner_user_id, name, created_at) VALUES ('s2', 'u2', 'Other', 0)`).run();
    h.db.prepare(`INSERT INTO memberships (user_id, store_id, role, created_at) VALUES ('u2', 's2', 'owner', 0)`).run();
    const { b } = await ownerWithPasskey(h); // owner of s1 only
    for (const store of ['s2', 'nope']) {
      for (const path of [...READS, ...OWNER_READS]) expect((await b.fetch(`/session/v1/stores/${store}/${path}`)).status, `${store} ${path}`).toBe(404);
      for (const [method, path, json] of WRITES) {
        expect((await b.fetch(`/session/v1/stores/${store}/${path}`, { method, ...(json !== undefined ? { json } : {}) })).status, `${store} ${method} ${path}`).toBe(404);
      }
    }
    expect((await b.session()).stores).toEqual([{ id: 's1', name: 'Shop', role: 'owner' }]);
  });

  it('an API key never reaches the session-only routes (wallet, API keys, activity)', async () => {
    for (const path of ['wallet', 'api-keys', 'activity']) expect((await h.api(`/api/v1/stores/s1/${path}`)).status, path).toBe(404);
    for (const path of ['wallet', 'api-keys', 'activity']) expect((await h.api(`/session/v1/stores/s1/${path}`)).status, path).toBe(403);
  });
});

describe('API keys from the dashboard', () => {
  it('create needs a step-up; the key is shown once, stored as SHA-256, scoped to the store, works with its permissions only, and stops working when revoked', async () => {
    const { b, auth } = await ownerWithPasskey(h);
    vi.setSystemTime(Date.now() + 6 * MINUTE);
    const body = { label: 'WooCommerce', permissions: ['btcpay.store.cancreateinvoice', 'btcpay.store.canviewinvoices'] };
    expect((await b.fetch('/session/v1/stores/s1/api-keys', { method: 'POST', json: body })).status).toBe(403);
    await stepUpWithPasskey(b, auth);
    const res = await b.fetch('/session/v1/stores/s1/api-keys', { method: 'POST', json: body });
    expect(res.status).toBe(201);
    const made = (await res.json()) as { id: string; key: string; prefix: string };
    expect(made.key).toMatch(/^otk_[A-Za-z0-9_-]{43}$/);
    const row = h.db.prepare('SELECT key_hash, permissions, user_id, key_prefix FROM api_keys WHERE id = ?').get(made.id) as Record<string, string>;
    expect(row).toEqual({ key_hash: await sha256Hex(made.key), permissions: JSON.stringify(body.permissions.map((p) => `${p}:s1`)), user_id: 'u1', key_prefix: made.key.slice(0, 10) });
    const list = (await (await b.fetch('/session/v1/stores/s1/api-keys')).json()) as Array<Record<string, unknown>>;
    expect(JSON.stringify(list)).not.toContain(made.key);
    expect(list.find((k) => k.id === made.id)).toMatchObject({ label: 'WooCommerce', prefix: made.prefix, createdBy: 'a@example.com', revokedAt: null });

    expect((await h.api('/api/v1/stores/s1/invoices', { key: made.key })).status).toBe(200);
    expect((await h.api('/api/v1/stores/s1/limits', { key: made.key })).status).toBe(403); // no store-settings permission
    expect((await b.fetch(`/session/v1/stores/s1/api-keys/${made.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await h.api('/api/v1/stores/s1/invoices', { key: made.key })).status).toBe(403);
    const actions = h.db.prepare(`SELECT action, store_id FROM audit_log WHERE action LIKE 'api_key_%' ORDER BY id`).all();
    expect(actions).toEqual([{ action: 'api_key_created', store_id: 's1' }, { action: 'api_key_revoked', store_id: 's1' }]);
  });

  it('refuses unknown permissions and empty labels; the provisioned key keeps working', async () => {
    const { b } = await ownerWithPasskey(h);
    expect((await b.fetch('/session/v1/stores/s1/api-keys', { method: 'POST', json: { label: 'x', permissions: ['unrestricted'] } })).status).toBe(422);
    expect((await b.fetch('/session/v1/stores/s1/api-keys', { method: 'POST', json: { label: ' ', permissions: ['btcpay.store.canviewinvoices'] } })).status).toBe(422);
    expect((await h.api('/api/v1/stores/s1/invoices', { key: API_KEY })).status).toBe(200);
  });
});

describe('activity log', () => {
  it("owners see the store's entries and its members' sign-ins; not other users'; rows cannot be changed or deleted", async () => {
    addUser(h, { id: 'u3', email: 'stranger@example.com' });
    await ownerWithPasskey(h, 'stranger@example.com');
    const { b } = await ownerWithPasskey(h);
    await b.fetch('/session/v1/stores/s1/wallet-gap-limit', { method: 'PUT', json: { walletGapLimit: 30 } });
    const { entries } = (await (await b.fetch('/session/v1/stores/s1/activity')).json()) as { entries: Array<{ action: string; actor: string; detail: Record<string, unknown> }> };
    expect(entries[0]).toMatchObject({ action: 'wallet_gap_limit_changed', actor: 'a@example.com', detail: { from: 20, to: 30 } });
    expect(entries.some((e) => e.action === 'sign_in' && e.actor === 'a@example.com')).toBe(true);
    expect(entries.some((e) => e.actor === 'stranger@example.com')).toBe(false);
    expect(() => h.db.exec(`UPDATE audit_log SET action = 'x'`)).toThrow(/append-only/);
    expect(() => h.db.exec('DELETE FROM audit_log')).toThrow(/400 days/);
  });
});

describe('W-13: the path of a webhook URL is not for viewers', () => {
  const SECRET_URL = 'https://hooks.test/in/SECRET-TOKEN?k=1';
  it('a viewer gets the site only; an owner and an API key get the URL', async () => {
    h.db.prepare("UPDATE webhooks SET url = ? WHERE id = 'wh1'").run(SECRET_URL);
    addUser(h, { id: 'u2', email: 'viewer@example.com', store: 's1', role: 'viewer' });
    const viewer = (await ownerWithPasskey(h, 'viewer@example.com')).b;
    const owner = (await ownerWithPasskey(h)).b;
    for (const p of ['webhooks', 'webhooks/wh1']) {
      const url = async (res: Response) => {
        const v = (await res.json()) as { url: string; urlHidden?: true } | Array<{ url: string; urlHidden?: true }>;
        const w = Array.isArray(v) ? v[0]! : v;
        return [w.url, w.urlHidden];
      };
      expect(await url(await viewer.fetch(`/session/v1/stores/s1/${p}`))).toEqual(['https://hooks.test', true]);
      expect(await url(await owner.fetch(`/session/v1/stores/s1/${p}`))).toEqual([SECRET_URL, undefined]);
      expect(await url(await h.api(`/api/v1/stores/s1/${p}`))).toEqual([SECRET_URL, undefined]);
    }
    // A shop's connection check with a key that only reads settings looks for its own webhook URL.
    h.db.prepare('UPDATE api_keys SET permissions = ?').run(JSON.stringify(['btcpay.store.canviewstoresettings:s1']));
    expect(await (await h.api('/api/v1/stores/s1/webhooks/wh1')).text()).toContain(SECRET_URL);
  });
});
