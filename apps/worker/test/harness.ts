// In-process harness for worker tests: D1 on node:sqlite (with the real
// migrations), Durable Objects with an in-memory storage, KV, Queue, rate
// limiters, and a fake network for Esplora, Turnstile and webhook receivers.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBase58check } from '@scure/base';
import { sha256 } from '@noble/hashes/sha2.js';
import { parseWallet, serializeWallet, type EsploraTx } from '@opentill/core';
import { AddressAllocatorObject } from '../src/address-allocator-object';
import { app } from '../src/app';
import { encryptConfig, sha256Hex } from '../src/crypto';
import { walletAad, webhookSecretAad, type Env, type WebhookJob } from '../src/env';
import { HeaderChainObject } from '../src/header-chain-object';
import { resetHealthCache } from '../src/health';
import { InvoiceObject } from '../src/invoice-object';

const migrationsDir = join(import.meta.dirname, '..', 'migrations');
export const migrationFiles = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();

export function migrate(db: DatabaseSync, upTo?: string, after?: string): void {
  for (const f of migrationFiles) {
    if (upTo && f > upTo) break;
    if (after && f <= after) continue;
    db.exec('BEGIN');
    try {
      db.exec(readFileSync(join(migrationsDir, f), 'utf8'));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw new Error(`${f}: ${(err as Error).message}`);
    }
  }
}

// --- D1 ------------------------------------------------------------------------
type Param = string | number | null | bigint | Uint8Array;
class FakeStatement {
  constructor(
    private db: DatabaseSync,
    private sql: string,
    private params: Param[] = [],
  ) {}
  bind(...params: unknown[]) {
    return new FakeStatement(this.db, this.sql, params.map((p) => (p === undefined ? null : (p as Param))));
  }
  async first<T>(col?: string): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.params) as Record<string, unknown> | undefined;
    if (!row) return null;
    return (col ? row[col] : { ...row }) as T;
  }
  async all<T>() {
    return { results: this.db.prepare(this.sql).all(...this.params).map((r) => ({ ...r })) as T[], success: true, meta: {} };
  }
  async run() {
    return this.runSync();
  }
  runSync() {
    const r = this.db.prepare(this.sql).run(...this.params);
    return { success: true, meta: { changes: Number(r.changes) } };
  }
}
export class FakeD1 {
  failNext: RegExp | undefined;
  constructor(readonly db: DatabaseSync) {}
  /** D1 batch: one transaction, rolled back as a whole if a statement fails. */
  async batch(statements: FakeStatement[]) {
    this.db.exec('BEGIN');
    try {
      const out = [];
      for (const st of statements) out.push(st.runSync()); // no await: nothing interleaves, as in D1
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
  prepare(sql: string) {
    if (this.failNext?.test(sql)) {
      this.failNext = undefined;
      throw new Error('D1 unavailable (injected)');
    }
    return new FakeStatement(this.db, sql);
  }
}

// --- Durable Objects ---------------------------------------------------------
export class FakeStorage {
  data = new Map<string, unknown>();
  alarm: number | null = null;
  async get<T>(key: string): Promise<T | undefined> {
    return this.data.has(key) ? (structuredClone(this.data.get(key)) as T) : undefined;
  }
  async put(key: string | Record<string, unknown>, value?: unknown): Promise<void> {
    const entries = typeof key === 'string' ? { [key]: value } : key;
    for (const [k, v] of Object.entries(entries)) this.data.set(k, structuredClone(v));
  }
  async delete(key: string): Promise<boolean> {
    return this.data.delete(key);
  }
  async setAlarm(at: number): Promise<void> {
    this.alarm = at;
  }
  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }
  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }
}

class FakeNamespace<T> {
  instances = new Map<string, T>();
  storages = new Map<string, FakeStorage>();
  constructor(
    private make: (ctx: unknown, env: Env) => T,
    private env: () => Env,
  ) {}
  idFromName(name: string) {
    return name;
  }
  get(id: string): T {
    let inst = this.instances.get(id);
    if (!inst) {
      const storage = new FakeStorage();
      this.storages.set(id, storage);
      inst = this.make({ storage, blockConcurrencyWhile: <R>(fn: () => Promise<R>) => fn(), waitUntil: () => {} }, this.env());
      this.instances.set(id, inst);
    }
    return inst;
  }
  storage(id: string): FakeStorage {
    this.get(id);
    return this.storages.get(id)!;
  }
}

// --- Fake chain ----------------------------------------------------------------
export class FakeSource {
  tip = 100;
  down = false;
  txs = new Map<string, unknown[]>();
  /** `txid:vout` -> outspend answer (CHAIN-06). Unlisted outputs are unspent. */
  outspends = new Map<string, unknown>();
  /** Every fake payment spends output 0 of `fundingOf(txid)`. */
  static fundingOf(txid: string): string {
    return `f${txid.slice(1)}`;
  }
  /** A transaction `spender` spends the input of payment `txid` (a double spend), confirmed at `height` if given. */
  conflict(txid: string, spender: string, height?: number) {
    this.outspends.set(`${FakeSource.fundingOf(txid)}:0`, {
      spent: true,
      txid: spender,
      vin: 0,
      status: height === undefined ? { confirmed: false } : { confirmed: true, block_height: height, block_hash: `${'b'.repeat(63)}${height % 10}` },
    });
  }
  pay(address: string, txid: string, value: number, height?: number, hash = `${'b'.repeat(63)}${(height ?? 0) % 10}`) {
    const tx: EsploraTx = {
      txid,
      status: height === undefined ? { confirmed: false } : { confirmed: true, block_height: height, block_hash: hash },
      vout: [{ scriptpubkey_address: address, value }],
      vin: [{ txid: FakeSource.fundingOf(txid), vout: 0 }],
    };
    this.txs.set(address, [...(this.txs.get(address) ?? []).filter((t) => (t as EsploraTx).txid !== txid), tx]);
  }
  /** One transaction with several outputs paying `address` (REV-38). */
  payMany(address: string, txid: string, values: number[], height?: number, hash = `${'b'.repeat(63)}${(height ?? 0) % 10}`) {
    const tx: EsploraTx = {
      txid,
      status: height === undefined ? { confirmed: false } : { confirmed: true, block_height: height, block_hash: hash },
      vout: values.map((value) => ({ scriptpubkey_address: address, value })),
      vin: [{ txid: FakeSource.fundingOf(txid), vout: 0 }],
    };
    this.txs.set(address, [...(this.txs.get(address) ?? []).filter((t) => (t as EsploraTx).txid !== txid), tx]);
  }
  clear(address: string) {
    this.txs.delete(address);
  }
}

export interface Harness {
  env: Env;
  d1: FakeD1;
  db: DatabaseSync;
  kv: Map<string, string>;
  queue: WebhookJob[];
  mempool: FakeSource;
  blockstream: FakeSource;
  invoices: FakeNamespace<InvoiceObject>;
  allocators: FakeNamespace<AddressAllocatorObject>;
  webhookCalls: Array<{ url: string; headers: Headers; body: string }>;
  webhookStatus: number;
  turnstile: { calls: number; success: boolean };
  /** Emails sent through the EMAIL binding (Cloudflare Email Service stand-in). */
  emails: Array<{ to: string; from: string; subject: string; text: string }>;
  verifyResult: { ok: true } | { ok: false; reason: string };
  /** The entries of each local-proof call (REV-38): one call per transaction. */
  verifyCalls: Array<Array<{ txid: string; vout: number }>>;
  request(path: string, init?: RequestInit): Promise<Response>;
  api(path: string, init?: RequestInit & { key?: string }): Promise<Response>;
  /** Run one alarm of an invoice DO (as the runtime would). */
  alarm(invoiceId: string): Promise<void>;
  record(invoiceId: string): Promise<import('../src/invoice-object').InvoiceRecord | undefined>;
}

const MEMPOOL = 'https://mempool.test';
const BLOCKSTREAM = 'https://blockstream.test';
export const BASE_URL = 'https://pay.example.com';
export const ENC_KEY = Buffer.alloc(32, 7).toString('base64');
export const API_KEY = 'test-api-key';
export const STORE = 's1';
export const HEALTH_TOKEN = 'test-health-token-0123456789';
export const SESSION_PEPPER = Buffer.alloc(32, 9).toString('base64');

const BIP84_ZPUB =
  'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs';
/** BIP84 test vector receive addresses (abandon x11 about, m/84'/0'/0'/0/i). */
export const ADDR0 = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';
export const ADDR1 = 'bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g';
export const BIP84_ZPUB_KEY = BIP84_ZPUB;
export const ALL_PERMISSIONS = ['btcpay.store.canmodifystoresettings'];

export function vpub(): string {
  const b58c = createBase58check(sha256);
  const bytes = Uint8Array.from(b58c.decode(BIP84_ZPUB));
  bytes.set([0x04, 0x5f, 0x1c, 0xf6], 0);
  return b58c.encode(bytes);
}

export interface LegacySetup {
  /** Runs against the database as it was before migration 0007 (store column `gap_window`), after the store and wallet exist; the rest of the migrations are applied afterwards (REV-25). */
  seed: (db: DatabaseSync) => void;
}

export async function createHarness(
  opts: {
    permissions?: string[];
    walletGapLimit?: number;
    allowSingleSource?: boolean;
    walletKey?: string;
    /** Start the store without a wallet (wallet connect tests). */
    noWallet?: boolean;
    legacy?: LegacySetup;
    /** Reveal budgets per hour (ADR 0005). Tests that are not about budgets get a budget high enough never to interfere. */
    revealBudget?: { store?: number; shopper?: number };
  } = {},
): Promise<Harness> {
  resetHealthCache(); // the module-level cache would leak one harness's answer into the next
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const LEGACY_BASE = '0006_invoice_lifecycle.sql';
  migrate(db, opts.legacy ? LEGACY_BASE : undefined);
  const d1 = new FakeD1(db);
  const kv = new Map<string, string>();
  const queue: WebhookJob[] = [];
  const mempool = new FakeSource();
  const blockstream = new FakeSource();
  const allow = async () => ({ success: true });

  let env!: Env;
  const h = {} as Harness;
  // Subclass to stub local proof verification (covered by core tests).
  class TestInvoiceObject extends InvoiceObject {
    protected override async verify(entries: Array<{ txid: string; vout: number }>) {
      h.verifyCalls.push(entries.map((e) => ({ txid: e.txid, vout: e.vout })));
      return h.verifyResult;
    }
  }
  const invoices = new FakeNamespace<InvoiceObject>((ctx, e) => new TestInvoiceObject(ctx as never, e), () => env);
  const headerChains = new FakeNamespace<HeaderChainObject>((ctx, e) => new HeaderChainObject(ctx as never, e), () => env);
  // Subclass to stub the allocator's local proof of confirmed history (REV-32).
  class TestAllocatorObject extends AddressAllocatorObject {
    protected override async verify() {
      return h.verifyResult;
    }
  }
  const allocators = new FakeNamespace<AddressAllocatorObject>((ctx, e) => new TestAllocatorObject(ctx as never, e), () => env);
  env = {
    DB: d1 as unknown as D1Database,
    RATES: {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => void kv.set(k, v),
    } as unknown as KVNamespace,
    WEBHOOKS: { send: async (job: WebhookJob) => void queue.push(structuredClone(job)) } as unknown as Queue<WebhookJob>,
    INVOICE: invoices as unknown as Env['INVOICE'],
    ALLOCATOR: allocators as unknown as Env['ALLOCATOR'],
    HEADER_CHAIN: headerChains as unknown as Env['HEADER_CHAIN'],
    MEMPOOL_URL: MEMPOOL,
    BLOCKSTREAM_URL: BLOCKSTREAM,
    PUBLIC_BASE_URL: BASE_URL,
    NETWORK: 'mainnet',
    RATE_CURRENCIES: 'USD,EUR',
    COINBASE_URL: 'https://coinbase.test',
    WALLET_CHANGE_COOLDOWN_HOURS: '72',
    WALLET_ENC_KEY: ENC_KEY,
    INVOICE_RATE_LIMIT_PER_KEY: { limit: allow } as unknown as RateLimit,
    INVOICE_RATE_LIMIT_PER_STORE: { limit: allow } as unknown as RateLimit,
    CHECKOUT_RATE_LIMIT_PER_IP: { limit: allow } as unknown as RateLimit,
    INVOICE_LIST_RATE_LIMIT_PER_KEY: { limit: allow } as unknown as RateLimit,
    CHECKOUT_REVEAL_RATE_LIMIT_PER_STORE: { limit: allow } as unknown as RateLimit,
    REVEAL_BUDGET_PER_STORE_HOUR: String(opts.revealBudget?.store ?? 100_000),
    REVEAL_BUDGET_PER_SHOPPER_HOUR: String(opts.revealBudget?.shopper ?? 100_000),
    WEBHOOK_REDELIVER_RATE_LIMIT_PER_STORE: { limit: allow } as unknown as RateLimit,
    WEBHOOK_ADMIN_RATE_LIMIT_PER_STORE: { limit: allow } as unknown as RateLimit,
    HEALTH_RATE_LIMIT_PER_IP: { limit: allow } as unknown as RateLimit,
    API_KEY_INFO_RATE_LIMIT_PER_IP: { limit: allow } as unknown as RateLimit,
    HEALTH_TOKEN: HEALTH_TOKEN,
    CHAIN_CACHE_DISABLED: '1', // tests mutate the fake chain between checks; chain-cache.test.ts covers the cache
    CHECKOUT_STATUS_RATE_LIMIT_PER_IP: { limit: allow } as unknown as RateLimit,
    TURNSTILE_SITE_KEY: 'site',
    TURNSTILE_SECRET: 'secret',
    SESSION_PEPPER: SESSION_PEPPER,
    EMAIL: { send: async (m: { to: string; from: string; subject: string; text: string }) => void h.emails.push(m) },
    EMAIL_FROM: 'Opentill <no-reply@pay.example.com>',
    AUTH_RATE_LIMIT_PER_IP: { limit: allow } as unknown as RateLimit,
    MAGIC_LINK_RATE_LIMIT_PER_EMAIL: { limit: allow } as unknown as RateLimit,
    SESSION_RATE_LIMIT_PER_USER: { limit: allow } as unknown as RateLimit,
    WALLET_RATE_LIMIT_PER_STORE: { limit: allow } as unknown as RateLimit,
    // The built checkout pages are the real templates from apps/checkout/public (not the minified build).
    ASSETS: {
      fetch: async (req: Request) => {
        const name = new URL(req.url).pathname.slice(1);
        if (!/^(checkout|dashboard)\.html$/.test(name)) return new Response('not found', { status: 404 });
        return new Response(readFileSync(join(import.meta.dirname, '..', '..', 'checkout', 'public', name), 'utf8'), { headers: { 'content-type': 'text/html' } });
      },
    } as unknown as Fetcher,
  };

  Object.assign(h, {
    env, d1, db, kv, queue, mempool, blockstream, invoices, allocators,
    webhookCalls: [], webhookStatus: 200, turnstile: { calls: 0, success: true }, emails: [], verifyResult: { ok: true }, verifyCalls: [],
  });

  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('https://challenges.cloudflare.com/')) {
      h.turnstile.calls++;
      // A test token "tok:<action>" was solved for that action; any other token for the checkout's.
      const token = String((JSON.parse(String(init?.body ?? '{}')) as { response?: string }).response ?? '');
      const action = token.startsWith('tok:') ? token.slice(4) : 'checkout-onchain';
      return Response.json({ success: h.turnstile.success, action, hostname: 'pay.example.com' });
    }
    for (const [base, src] of [[MEMPOOL, mempool], [BLOCKSTREAM, blockstream]] as const) {
      if (!url.startsWith(base)) continue;
      if (src.down) return new Response('down', { status: 503 });
      const path = url.slice(base.length);
      if (path === '/api/blocks/tip/height') return new Response(String(src.tip));
      const m = /^\/api\/address\/([^/]+)\/txs$/.exec(path);
      if (m) return Response.json(src.txs.get(decodeURIComponent(m[1]!)) ?? []);
      const o = /^\/api\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/.exec(path);
      if (o) return Response.json(src.outspends.get(`${o[1]}:${o[2]}`) ?? { spent: false });
      return new Response('not found', { status: 404 });
    }
    if (url.startsWith('https://hooks.test/')) {
      h.webhookCalls.push({ url, headers: new Headers(init?.headers), body: String(init?.body) });
      return new Response('ok', { status: h.webhookStatus });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  globalThis.fetch = fakeFetch as typeof fetch;

  const now = Date.now();
  db.exec(`INSERT INTO users (id, email, created_at) VALUES ('u1', 'a@example.com', 0)`);
  db.prepare(`INSERT INTO stores (id, owner_user_id, name, created_at, ${opts.legacy ? 'gap_window' : 'wallet_gap_limit'}, allow_single_source) VALUES (?, 'u1', 'Shop', 0, ?, ?)`)
    .run(STORE, opts.walletGapLimit ?? 20, opts.allowSingleSource ? 1 : 0);
  db.prepare(`INSERT INTO api_keys (id, key_hash, store_id, user_id, permissions, created_at) VALUES ('k1', ?, ?, 'u1', ?, ?)`)
    .run(await sha256Hex(API_KEY), STORE, JSON.stringify(opts.permissions ?? ALL_PERMISSIONS), now);
  if (!opts.legacy) db.prepare(`INSERT INTO memberships (user_id, store_id, role, created_at) VALUES ('u1', ?, 'owner', 0)`).run(STORE);
  if (!opts.noWallet) {
    const config = serializeWallet(parseWallet(opts.walletKey ?? BIP84_ZPUB));
    db.prepare(`INSERT INTO wallets (id, store_id, kind, encrypted_config, created_at) VALUES ('w1', ?, 'onchain', ?, 0)`)
      .run(STORE, await encryptConfig(ENC_KEY, config, walletAad(STORE, 'w1')));
  }

  if (opts.legacy) {
    opts.legacy.seed(db);
    migrate(db, undefined, LEGACY_BASE);
  }

  h.request = (path, init) => Promise.resolve(app.request(path, init, env));
  h.api = (path, init = {}) => {
    const { key = API_KEY, ...rest } = init;
    const headers = new Headers(rest.headers);
    headers.set('Authorization', `token ${key}`);
    if (rest.body) headers.set('content-type', 'application/json');
    return h.request(path, { ...rest, headers });
  };
  h.alarm = async (invoiceId) => invoices.get(invoiceId).alarm();
  h.record = (invoiceId) => invoices.get(invoiceId).get();
  return h;
}

export async function addWebhook(h: Harness, id = 'wh1', url = 'https://hooks.test/hook', secret = 'whsec'): Promise<void> {
  h.db.prepare(`INSERT INTO webhooks (id, store_id, url, encrypted_secret, created_at) VALUES (?, ?, ?, ?, 0)`)
    .run(id, STORE, url, await encryptConfig(ENC_KEY, secret, webhookSecretAad(STORE, id)));
}

export async function createInvoice(h: Harness, body: Record<string, unknown> = { amount: '0.0015' }): Promise<string> {
  const res = await h.api(`/api/v1/stores/${STORE}/invoices`, { method: 'POST', body: JSON.stringify(body) });
  if (res.status !== 200) throw new Error(`create invoice: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { id: string }).id;
}

let shopperCounter = 0;
/** The public reveal. Every call comes from a new shopper IP unless `ip` is given. */
export async function revealAddress(h: Harness, invoiceId: string, opts: { ip?: string } = {}): Promise<Response> {
  const ip = opts.ip ?? `198.51.100.${(shopperCounter++ % 250) + 1}`;
  return h.request(`/checkout/${invoiceId}/onchain`, {
    method: 'POST',
    headers: { 'cf-turnstile-response': 'tok', 'CF-Connecting-IP': ip },
  });
}

/** Move an invoice's clock: rewrite expiresAt relative to now. */
export async function setExpiresAt(h: Harness, invoiceId: string, expiresAt: number): Promise<void> {
  const storage = h.invoices.storage(invoiceId);
  const rec = (await storage.get<{ state: { expiresAt: number } }>('record'))!;
  rec.state.expiresAt = expiresAt;
  await storage.put('record', rec);
}
