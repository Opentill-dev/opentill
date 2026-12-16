// REV-37: scripts/provision.mjs against the real parse, encrypt and migration code.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { deriveAddress, loadWallet } from '@opentill/core';
import { decryptConfig, sha256Hex } from '../src/crypto';
import { walletAad, webhookSecretAad } from '../src/env';
import {
  ADDR0, BASE_URL, BIP84_ZPUB_KEY, createHarness, ENC_KEY, FakeD1, migrate, SESSION_PEPPER, STORE, vpub,
} from './harness';
import { Browser, registerPasskey } from './auth-helpers';

const SCRIPT = join(import.meta.dirname, '..', '..', '..', 'scripts', 'provision.mjs');
type Provision = {
  buildProvision(opts: Record<string, unknown>, env?: Record<string, string | undefined>, now?: number): Promise<{
    sql: string; secrets: { apiKey?: string; webhookSecret?: string; inviteLink?: string }; summary: Record<string, unknown>; warnings: string[]; inviteValidHours: number;
  }>;
  parseArgs(argv: string[]): Record<string, unknown>;
  ProvisionError: new (m: string) => Error;
};
// A variable path keeps tsc from resolving the .mjs; the script is plain JS bundled at run time.
const load = async (): Promise<Provision> => (await import(/* @vite-ignore */ SCRIPT)) as Provision;
const env = { WALLET_ENC_KEY: ENC_KEY, NETWORK: 'mainnet' };
const base = { email: 'Owner@Example.com', storeName: "Corner's Shop", wallet: BIP84_ZPUB_KEY, webhookUrl: 'https://hooks.test/hook' };

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return db;
}

describe('REV-37: provisioning script', () => {
  it('emits SQL that the real schema accepts, with no secret in it', async () => {
    const { buildProvision } = await load();
    const r = await buildProvision(base, env, 1_700_000_000_000);
    expect(r.secrets.apiKey).toMatch(/^otk_[A-Za-z0-9_-]{43}$/);
    expect(r.secrets.webhookSecret).toMatch(/^whsec_[0-9a-f]{64}$/);
    for (const secret of Object.values(r.secrets)) expect(r.sql).not.toContain(secret!);
    expect(r.sql).not.toContain(BIP84_ZPUB_KEY); // the wallet is only in ciphertext
    const db = freshDb();
    db.exec(r.sql);
    const s = r.summary as Record<string, string>;
    expect(db.prepare('SELECT email FROM users').get()).toEqual({ email: 'owner@example.com' });
    expect(db.prepare('SELECT id, name, default_currency, required_confirmations, wallet_gap_limit, max_invoice_sats, disabled, allow_single_source FROM stores').get()).toEqual({
      id: s.storeId, name: "Corner's Shop", default_currency: 'BTC', required_confirmations: 2, wallet_gap_limit: 20, max_invoice_sats: 1_000_000, disabled: 0, allow_single_source: 0,
    });
  });

  it('the wallet decrypts with the worker\'s AAD to the same addresses; a wrong AAD or key fails', async () => {
    const { buildProvision } = await load();
    const r = await buildProvision(base, env);
    const db = freshDb();
    db.exec(r.sql);
    const row = db.prepare('SELECT id, store_id, encrypted_config, key_id, next_index, retired_at FROM wallets').get() as { id: string; store_id: string; encrypted_config: string; key_id: string; next_index: number; retired_at: unknown };
    expect(row).toMatchObject({ store_id: r.summary.storeId, id: r.summary.walletId, key_id: 'k1', next_index: 0, retired_at: null });
    const plain = await decryptConfig(ENC_KEY, row.encrypted_config, walletAad(row.store_id, row.id));
    const config = loadWallet(plain);
    expect(deriveAddress(config, 0)).toBe(ADDR0);
    expect(r.summary.firstAddress).toBe(ADDR0);
    await expect(decryptConfig(ENC_KEY, row.encrypted_config, walletAad(row.store_id, 'other'))).rejects.toThrow();
    await expect(decryptConfig(Buffer.alloc(32, 8).toString('base64'), row.encrypted_config, walletAad(row.store_id, row.id))).rejects.toThrow();
  });

  it('the API key is stored as the SHA-256 of the token, store-scoped, and the real Worker accepts it end to end', async () => {
    const { buildProvision } = await load();
    const r = await buildProvision({ ...base, permissions: 'btcpay.store.cancreateinvoice,btcpay.store.canviewinvoices,btcpay.store.canmodifyinvoices' }, env);
    const db = freshDb();
    db.exec(r.sql);
    const key = db.prepare('SELECT key_hash, permissions, store_id, revoked_at FROM api_keys').get() as { key_hash: string; permissions: string; store_id: string; revoked_at: unknown };
    expect(key.key_hash).toBe(await sha256Hex(r.secrets.apiKey!));
    expect(JSON.parse(key.permissions)).toEqual([
      `btcpay.store.cancreateinvoice:${key.store_id}`, `btcpay.store.canviewinvoices:${key.store_id}`, `btcpay.store.canmodifyinvoices:${key.store_id}`,
    ]);

    // Run the real app against this database.
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const h = await createHarness();
    h.env.DB = new FakeD1(db) as unknown as D1Database;
    const storeId = r.summary.storeId as string;
    const create = await h.request(`/api/v1/stores/${storeId}/invoices`, {
      method: 'POST', headers: { authorization: `token ${r.secrets.apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ amount: '0.001' }),
    });
    expect(create.status).toBe(200);
    const { id } = (await create.json()) as { id: string };
    const reveal = await h.request(`/checkout/${id}/onchain`, { method: 'POST', headers: { 'cf-turnstile-response': 't' } });
    expect(reveal.status).toBe(200);
    expect(((await reveal.json()) as { address: string }).address).toBe(ADDR0);
    // the wrong token, another store's id and the default harness key are refused
    expect((await h.request(`/api/v1/stores/${storeId}/invoices/${id}`, { headers: { authorization: 'token nope' } })).status).toBe(403);
    expect((await h.request(`/api/v1/stores/${STORE}/invoices/${id}`, { headers: { authorization: `token ${r.secrets.apiKey}` } })).status).toBe(403);
    // least privilege: no settings access
    expect((await h.request(`/api/v1/stores/${storeId}/limits`, { headers: { authorization: `token ${r.secrets.apiKey}` } })).status).toBe(403);
  });

  it('the webhook secret decrypts with the webhook AAD and signs real deliveries', async () => {
    const { buildProvision } = await load();
    const r = await buildProvision(base, env);
    const db = freshDb();
    db.exec(r.sql);
    const hook = db.prepare('SELECT id, store_id, url, encrypted_secret, enabled, events FROM webhooks').get() as Record<string, string | number>;
    expect(hook).toMatchObject({ url: 'https://hooks.test/hook', enabled: 1, events: '["*"]', id: r.summary.webhookId });
    expect(await decryptConfig(ENC_KEY, hook.encrypted_secret as string, webhookSecretAad(hook.store_id as string, hook.id as string))).toBe(r.secrets.webhookSecret);
  });

  it('validates the webhook URL with the Worker\'s rules (REV-40)', async () => {
    const { buildProvision, ProvisionError } = await load();
    for (const url of ['http://hooks.test/x', 'https://localhost./x', 'https://x.local./x', 'https://0x7f.1/x', 'https://[::ffff:7f00:1]/x', 'https://hooks.test:8443/x', 'https://u:p@hooks.test/x']) {
      await expect(buildProvision({ ...base, webhookUrl: url }, env), url).rejects.toThrow(/webhook URL/);
      await expect(buildProvision({ ...base, webhookUrl: url }, env), url).rejects.toBeInstanceOf(ProvisionError);
    }
    expect((await buildProvision({ ...base, webhookUrl: 'https://hooks.test:8443/x' }, { ...env, WEBHOOK_ALLOWED_PORTS: '8443' })).sql).toContain('8443');
    await expect(buildProvision({ ...base, webhookEvents: 'Nope' }, env)).rejects.toThrow(/unknown webhook event/);
  });

  it('refuses private key material, a wrong network, an unpicked address type, and a bad encryption key', async () => {
    const { buildProvision } = await load();
    const xprv = 'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi';
    await expect(buildProvision({ ...base, wallet: xprv }, env)).rejects.toThrow(/wallet:/);
    await expect(buildProvision({ ...base, wallet: vpub() }, env)).rejects.toThrow(/wallet:/); // testnet key, mainnet deployment
    expect((await buildProvision({ ...base, wallet: vpub(), network: 'testnet' }, env)).summary.scriptType).toBe('p2wpkh');
    // A bare xpub names no address type: the script lists the first address of each and stops.
    const bare = 'xpub6BosfCnifzxcFwrSzQiqu2DBVTshkCXacvNsWGYJVVhhawA7d4R5WSWGFNbi8Aw6ZRc1brxMyWMzG3DSSSSoekkudhUd9yLb6qx39T9nMdj';
    await expect(buildProvision({ ...base, wallet: bare }, env)).rejects.toThrow(/First address of each type/);
    await expect(buildProvision({ ...base, wallet: BIP84_ZPUB_KEY, scriptType: 'p2tr' }, env)).rejects.toThrow(/wallet:/);
    await expect(buildProvision(base, { ...env, WALLET_ENC_KEY: undefined })).rejects.toThrow(/WALLET_ENC_KEY is required/);
    await expect(buildProvision(base, { ...env, WALLET_ENC_KEY: Buffer.alloc(16).toString('base64') })).rejects.toThrow(/32 bytes/);
  });

  it('validates the store settings and escapes what it writes', async () => {
    const { buildProvision, parseArgs } = await load();
    for (const bad of [{ maxInvoiceSats: '10' }, { maxInvoiceSats: 'abc' }, { maxInvoiceSats: '2100000000000001' }, { requiredConfirmations: '0' }, { requiredConfirmations: '100' },
      { expirationMinutes: '1441' }, { walletGapLimit: '0' }, { walletGapLimit: '1001' }, { currency: 'US$' }, { permissions: 'unrestricted' }, { permissions: ',' }, { network: 'regtest' },
      { email: 'not-an-email' }, { storeName: 'x'.repeat(101) }, { webhookEvents: ',' }, { userId: "x'; DROP TABLE users;--" }]) {
      await expect(buildProvision({ ...base, ...bad }, env), JSON.stringify(bad)).rejects.toThrow();
    }
    const r = await buildProvision({ ...base, storeName: "x'); DROP TABLE users; --", maxInvoiceSats: '5000000', requiredConfirmations: '3', walletGapLimit: '100', currency: 'usd', expirationMinutes: '30' }, env);
    const db = freshDb();
    db.exec(r.sql);
    expect(db.prepare('SELECT name, max_invoice_sats, required_confirmations, wallet_gap_limit, default_currency, invoice_expiration_minutes FROM stores').get()).toEqual({
      name: "x'); DROP TABLE users; --", max_invoice_sats: 5_000_000, required_confirmations: 3, wallet_gap_limit: 100, default_currency: 'USD', invoice_expiration_minutes: 30,
    });
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 });
    expect(parseArgs(['--email', 'a@b.c', '--no-api-key', '--max-invoice-sats', '5'])).toEqual({ email: 'a@b.c', noApiKey: true, maxInvoiceSats: '5' });
    expect(() => parseArgs(['--enc-key', 'x'])).toThrow(/environment variable only/);
    expect(() => parseArgs(['--nope'])).toThrow(/unknown option/);
    expect(() => parseArgs(['--email'])).toThrow(/needs a value/);
    expect((await buildProvision({ ...base, maxInvoiceSats: '200000000' }, env)).warnings[0]).toMatch(/ceiling/);
  });

  it('a second webhook or key can be added to an existing store; a second wallet is refused by the schema', async () => {
    const { buildProvision } = await load();
    const first = await buildProvision(base, env);
    const db = freshDb();
    db.exec(first.sql);
    const ids = { userId: first.summary.userId as string, storeId: first.summary.storeId as string };
    await expect(buildProvision({ ...ids, webhookUrl: 'https://hooks.test/2', storeName: undefined, noApiKey: true, currency: 'EUR' }, env)).rejects.toThrow(/store settings/);
    const more = await buildProvision({ ...ids, webhookUrl: 'https://hooks.test/2', noApiKey: true }, env);
    expect(more.sql).not.toContain('INSERT INTO users');
    expect(more.sql).not.toContain('INSERT INTO stores');
    db.exec(more.sql);
    expect(db.prepare('SELECT COUNT(*) AS n FROM webhooks').get()).toEqual({ n: 2 });
    const key = await buildProvision({ userId: ids.userId, storeId: ids.storeId, permissions: 'btcpay.store.canviewinvoices' }, env);
    db.exec(key.sql);
    expect(db.prepare('SELECT COUNT(*) AS n FROM api_keys').get()).toEqual({ n: 2 });
    await expect(buildProvision({ storeId: ids.storeId, noApiKey: true, webhookUrl: 'https://hooks.test/3' }, env)).rejects.toThrow(/--user-id/);
    const second = await buildProvision({ ...ids, wallet: BIP84_ZPUB_KEY, noApiKey: true }, env);
    expect(() => db.exec(second.sql)).toThrow(/UNIQUE/);
  });

  it('two runs make different ids and keys; keys are never repeated', async () => {
    const { buildProvision } = await load();
    const a = await buildProvision(base, env);
    const b = await buildProvision(base, env);
    expect(a.secrets.apiKey).not.toBe(b.secrets.apiKey);
    expect(a.summary.storeId).not.toBe(b.summary.storeId);
  });

  it('the CLI prints SQL on stdout and the secrets once on stderr, and exits non-zero on bad input', () => {
    const run = (args: string[], e: Record<string, string> = { WALLET_ENC_KEY: ENC_KEY }) =>
      spawnSync(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH ?? '', ...e }, encoding: 'utf8' });
    const ok = run(['--email', 'a@example.com', '--store-name', 'S', '--wallet', BIP84_ZPUB_KEY, '--webhook-url', 'https://hooks.test/x']);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toMatch(/^-- Opentill provisioning/);
    expect(ok.stdout).not.toMatch(/otk_|whsec_/);
    expect(ok.stderr.match(/otk_[A-Za-z0-9_-]{43}/g)).toHaveLength(1);
    expect(ok.stderr.match(/whsec_[0-9a-f]{64}/g)).toHaveLength(1);
    expect(ok.stderr).toContain(ADDR0);
    expect(ok.stderr).toMatch(/wallet account must be dedicated to this store.*another deployment.*staging.*BTCPay/); // M-05
    freshDb().exec(ok.stdout);

    const bad = run(['--email', 'a@example.com', '--store-name', 'S', '--webhook-url', 'https://localhost./x']);
    expect(bad.status).toBe(1);
    expect(bad.stdout).toBe('');
    expect(bad.stderr).toMatch(/^error: webhook URL/);
    expect(run(['--help']).status).toBe(0);
    expect(run([]).status).toBe(2);
    expect(run(['--bogus']).status).toBe(1);
  }, 30_000);

  describe('merchant sign-in (ADR 0011)', () => {
    const signInEnv = { ...env, SESSION_PEPPER, PUBLIC_BASE_URL: BASE_URL };
    const workerOn = async (db: DatabaseSync) => {
      vi.spyOn(console, 'info').mockImplementation(() => {});
      const h = await createHarness();
      h.env.DB = new FakeD1(db) as unknown as D1Database;
      h.db = db;
      return h;
    };
    const token = (link: string) => /#link=([A-Za-z0-9_-]+)$/.exec(link)![1]!;

    it('the first owner gets an owner membership and a one-time invite link that signs them in, single use, stored as a hash', async () => {
      const { buildProvision } = await load();
      const r = await buildProvision(base, signInEnv);
      expect(r.secrets.inviteLink).toMatch(/^https:\/\/pay\.example\.com\/dashboard#link=[A-Za-z0-9_-]{43}$/);
      expect(r.sql).not.toContain(token(r.secrets.inviteLink!));
      const db = freshDb();
      db.exec(r.sql);
      expect(db.prepare('SELECT user_id, store_id, role FROM memberships').get()).toEqual({ user_id: r.summary.userId, store_id: r.summary.storeId, role: 'owner' });
      const h = await workerOn(db);
      const b = new Browser(h);
      const res = await b.fetch('/auth/magic-link/consume', { method: 'POST', json: { token: token(r.secrets.inviteLink!) } });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ authenticated: true, purpose: 'invite', stores: [{ id: r.summary.storeId, role: 'owner' }] });
      await registerPasskey(b); // first run: the invite is the step-up of a user without a passkey
      const again = await new Browser(h).fetch('/auth/magic-link/consume', { method: 'POST', json: { token: token(r.secrets.inviteLink!) } });
      expect(again.status).toBe(400);
    });

    it('without SESSION_PEPPER and PUBLIC_BASE_URL no invite is made (and --invite says what is missing)', async () => {
      const { buildProvision } = await load();
      expect((await buildProvision(base, env)).secrets.inviteLink).toBeUndefined();
      await expect(buildProvision({ ...base, invite: true }, env)).rejects.toThrow(/SESSION_PEPPER/);
      await expect(buildProvision({ ...base, invite: true }, { ...env, SESSION_PEPPER })).rejects.toThrow(/PUBLIC_BASE_URL/);
    });

    it('a viewer can be added to an existing store', async () => {
      const { buildProvision } = await load();
      const first = await buildProvision(base, env);
      const db = freshDb();
      db.exec(first.sql);
      const v = await buildProvision({ storeId: first.summary.storeId, email: 'viewer@example.com', role: 'viewer' }, signInEnv);
      expect(v.secrets.apiKey).toBeUndefined();
      db.exec(v.sql);
      expect(db.prepare(`SELECT u.email, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.role = 'viewer'`).get()).toEqual({ email: 'viewer@example.com', role: 'viewer' });
      await expect(buildProvision({ storeId: first.summary.storeId, email: 'x@example.com', role: 'admin' }, env)).rejects.toThrow(/--role/);
    });

    it('--reset-access (operator recovery) removes passkeys and recovery codes, ends sessions, voids old links and prints a new invite', async () => {
      const { buildProvision } = await load();
      const first = await buildProvision(base, signInEnv);
      const db = freshDb();
      db.exec(first.sql);
      const h = await workerOn(db);
      const b = new Browser(h);
      await b.fetch('/auth/magic-link/consume', { method: 'POST', json: { token: token(first.secrets.inviteLink!) } });
      await registerPasskey(b);
      await b.fetch('/account/recovery-codes', { method: 'POST', json: {} });
      // W-06: an API key, a not-me link and an approved wallet change left behind by whoever held the account
      const storeId = first.summary.storeId;
      const uid = first.summary.userId;
      db.prepare("INSERT INTO api_keys (id, key_hash, store_id, user_id, created_at) VALUES ('k1', 'h1', ?, ?, 1)").run(storeId, uid);
      db.prepare("INSERT INTO not_me_links (token_hash, user_id, kind, created_at, expires_at) VALUES ('t1', ?, 'passkey', 1, ?)").run(uid, Date.now() + 3_600_000);
      db.prepare(
        "INSERT INTO wallet_change_requests (id, store_id, kind, encrypted_config, status, requested_at, not_before, requested_by) VALUES ('wc1', ?, 'onchain', 'x', 'approved', 1, 2, ?)",
      ).run(storeId, uid);
      const reset = await buildProvision({ userId: first.summary.userId, resetAccess: true }, signInEnv);
      expect(reset.sql).not.toMatch(/INSERT INTO (stores|api_keys|wallets)/);
      db.exec(reset.sql);
      // LOGIN-09: a reset invite is short lived (1 h); the first invite of a new owner keeps 24 h
      expect(reset.inviteValidHours).toBe(1);
      expect(first.inviteValidHours).toBe(24);
      expect(db.prepare(`SELECT expires_at - created_at AS ttl FROM magic_links WHERE purpose = 'invite' ORDER BY created_at DESC, rowid DESC LIMIT 1`).get()).toEqual({ ttl: 3_600_000 });
      expect(db.prepare('SELECT (SELECT COUNT(*) FROM passkeys) AS p, (SELECT COUNT(*) FROM recovery_codes) AS r').get()).toEqual({ p: 0, r: 0 });
      expect(await b.session()).toMatchObject({ authenticated: false });
      const res = await new Browser(h).fetch('/auth/magic-link/consume', { method: 'POST', json: { token: token(reset.secrets.inviteLink!) } });
      expect(await res.json()).toMatchObject({ authenticated: true, passkeys: 0, stores: [{ role: 'owner' }] });
      expect(db.prepare(`SELECT action FROM audit_log WHERE action = 'operator_access_reset'`).all()).toHaveLength(1);
      expect(db.prepare('SELECT COUNT(*) AS n FROM api_keys WHERE revoked_at IS NULL').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM not_me_links WHERE used_at IS NULL').get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT status FROM wallet_change_requests WHERE id = 'wc1'").get()).toEqual({ status: 'cancelled' });
      await expect(buildProvision({ userId: first.summary.userId, resetAccess: true, storeName: 'x' }, signInEnv)).rejects.toThrow(/--reset-access/);
    });
  });
});
