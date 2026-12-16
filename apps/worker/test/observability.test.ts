// REV-35: alert lines are single parseable JSON lines with level and event; cron metric lines.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reconcileInvoices } from '../src/cron';
import { logAlert, logAudit, logEvent, logLine } from '../src/log';
import { collectTickMetrics, emitTickMetrics, MAX_GAP_STORES_PER_TICK } from '../src/metrics';
import { HOLD_ALERT_AFTER_MS, HeaderChainObject } from '../src/header-chain-object';
import { requireTurnstile } from '../src/turnstile';
import { addWebhook, createHarness, createInvoice, revealAddress, STORE, type Harness } from './harness';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const MIN = 60_000;
const DAY = 86_400_000;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('REV-35: structured log lines', () => {
  it('logLine: one JSON object, level and event always win, errors and bigints survive', () => {
    const line = logLine('warn', 'x.y', { level: 'info', event: 'spoof', n: 1n, err: new Error('boom'), nested: { a: [1, 2] } });
    expect(line).not.toContain('\n');
    expect(JSON.parse(line)).toEqual({ level: 'warn', event: 'x.y', n: '1', err: 'boom', nested: { a: [1, 2] } });
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(JSON.parse(logLine('error', 'e', cyc))).toMatchObject({ level: 'error', event: 'e' });
  });

  it('logAlert goes to console.error with level alert, an event and an "ALERT " message', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    logAlert('a.b', 'something broke', { storeId: 's' });
    expect(err).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(err.mock.calls[0]![0]))).toEqual({ message: 'ALERT something broke', storeId: 's', level: 'alert', event: 'a.b' });
  });

  it('logEvent uses the console method of its level; logAudit is an info line named audit.*', () => {
    const spies = { error: vi.spyOn(console, 'error'), warn: vi.spyOn(console, 'warn'), log: vi.spyOn(console, 'log'), info: vi.spyOn(console, 'info') };
    for (const s of Object.values(spies)) s.mockImplementation(() => {});
    logEvent('error', 'e');
    logEvent('warn', 'w');
    logEvent('info', 'i');
    logAudit('thing_changed', { storeId: 's' });
    expect(spies.error).toHaveBeenCalledTimes(1);
    expect(spies.warn).toHaveBeenCalledTimes(1);
    expect(spies.log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(spies.info.mock.calls[0]![0]))).toMatchObject({ level: 'info', event: 'audit.thing_changed', message: 'audit: thing changed', storeId: 's' });
  });

  it('no source file writes a raw ALERT string to the console any more', () => {
    const dir = join(import.meta.dirname, '..', 'src');
    for (const f of ['header-chain-object.ts', 'cron.ts', 'turnstile.ts', 'invoice-object.ts', 'webhook-consumer.ts', 'app.ts', 'index.ts', 'metrics.ts', 'store-admin.ts']) {
      const src = readFileSync(join(dir, f), 'utf8');
      expect(src, f).not.toMatch(/console\.\w+\(\s*['"`]ALERT/);
    }
  });

  it('the reconciler alert and the Turnstile misconfiguration alerts are parseable alert lines', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = await createHarness();
    const id = await createInvoice(h);
    await revealAddress(h, id);
    h.invoices.storage(id).data.clear(); // DO state lost while D1 still watches the invoice
    h.db.exec('UPDATE invoices SET last_checked_at = 1');
    await reconcileInvoices(h.env, Date.now() + DAY);
    const line = JSON.parse(String(err.mock.calls.at(-1)![0]));
    expect(line).toMatchObject({ level: 'alert', event: 'reconciler.missing_do_state', missing: 1, message: 'ALERT reconciler: 1 watched invoices have no Durable Object state' });

    err.mockClear();
    const a = new Hono();
    a.post('/x', requireTurnstile('x'), (c) => c.text('ok'));
    expect((await a.request('/x', { method: 'POST' }, {})).status).toBe(503);
    expect(JSON.parse(String(err.mock.calls[0]![0]))).toMatchObject({ level: 'alert', event: 'turnstile.secret_missing' });
    err.mockClear();
    const res = await a.request('/x', { method: 'POST', headers: { 'cf-turnstile-response': 't' } }, { TURNSTILE_SECRET: '1x0000000000000000000000000000000AA', PUBLIC_BASE_URL: 'https://pay.example.com' });
    expect(res.status).toBe(503);
    expect(JSON.parse(String(err.mock.calls[0]![0]))).toMatchObject({ level: 'alert', event: 'turnstile.test_secret' });
  });

  it('header chain: the long-hold alerts are alert lines, once per interval', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = await createHarness();
    const obj = h.env.HEADER_CHAIN.get('mainnet' as never) as unknown as HeaderChainObject & { updateHold(r: unknown): Promise<void> };
    const storage = (h.env.HEADER_CHAIN as unknown as { storage(id: string): { put(k: string, v: unknown): Promise<void> } }).storage('mainnet');
    await storage.put('hold', { kind: 'disagree', reason: 'sources differ', since: T0 - HOLD_ALERT_AFTER_MS - 1 });
    await (obj as unknown as { updateHold(r: unknown): Promise<void> }).updateHold({ status: 'disagree', reason: 'sources differ' });
    const lines = err.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'alert', event: 'header_chain.hold_long', kind: 'disagree', message: expect.stringMatching(/^ALERT header chain has been on hold/) });
    await (obj as unknown as { updateHold(r: unknown): Promise<void> }).updateHold({ status: 'disagree', reason: 'sources differ' });
    expect(err).toHaveBeenCalledTimes(1); // not again inside the interval
    vi.setSystemTime(T0 + 11 * MIN);
    await (obj as unknown as { updateHold(r: unknown): Promise<void> }).updateHold({ status: 'unavailable' });
    expect(JSON.parse(String(err.mock.calls.at(-1)![0]))).toMatchObject({ level: 'alert', event: 'header_chain.hold_ongoing' });
  });
});

describe('REV-35: wrangler.toml', () => {
  it('turns Workers Logs on', () => {
    const toml = readFileSync(join(import.meta.dirname, '..', 'wrangler.toml'), 'utf8');
    expect(toml).toMatch(/^\[observability\]\s*\nenabled = true/m);
  });
});

describe('REV-35: cron metric lines', () => {
  let h: Harness;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    h = await createHarness({ walletGapLimit: 1 });
  });
  const at = (ms: number) => vi.setSystemTime(T0 + ms);

  it('an empty deployment reports zeros as one info line', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const tick = await emitTickMetrics(h.env, Date.now());
    expect(tick).toMatchObject({ webhooksFailed: 0, webhooksPending: 0, staleWatchedInvoices: 0, invoicesAwaitingReview: 0, storesWithAbandoned: 0, abandonedSlots: 0 });
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ level: 'info', event: 'metrics.tick', webhooksFailed: 0 });
  });

  it('counts failed and pending deliveries (the DLQ set), stale watched invoices and invoices awaiting review', async () => {
    h.db.exec('UPDATE stores SET wallet_gap_limit = 20');
    await addWebhook(h);
    const id = await createInvoice(h);
    await revealAddress(h, id);
    const ins = h.db.prepare(`INSERT INTO webhook_deliveries (id, webhook_id, invoice_id, event_type, status, attempts, created_at) VALUES (?, 'wh1', ?, 'InvoiceSettled', ?, 11, ?)`);
    ins.run('f1', id, 'failed', T0 - 2 * 3600_000);
    ins.run('f2', id, 'failed', T0 - 3600_000);
    ins.run('p1', id, 'pending', T0);
    h.db.prepare("UPDATE invoices SET status = 'Expired', review_reason = 'paid-late' WHERE id = ?").run(id);
    const other = await createInvoice(h);
    await revealAddress(h, other);
    h.db.prepare('UPDATE invoices SET created_at = ?, last_checked_at = ? WHERE id = ?').run(T0 - DAY, T0 - 20 * MIN, other);
    const { tick, storeLines } = await collectTickMetrics(h.env, Date.now());
    expect(tick).toMatchObject({ webhooksFailed: 2, webhooksFailedOldestSeconds: 7200, webhooksPending: 1, staleWatchedInvoices: 1, invoicesAwaitingReview: 1 });
    expect(storeLines).toEqual([]);
  });

  it('abandoned slots, over-limit and cannot-issue come from D1 candidates plus the allocator status; read-only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const id = await createInvoice(h);
    await revealAddress(h, id);
    const address = (h.db.prepare('SELECT address FROM invoices WHERE id = ?').get(id) as { address: string }).address;
    at(MIN);
    h.mempool.pay(address, '8'.repeat(64), 150_000);
    h.blockstream.pay(address, '8'.repeat(64), 150_000);
    await h.alarm(id);
    h.mempool.clear(address);
    h.blockstream.clear(address);
    // The replacement confirmed (CHAIN-06).
    h.mempool.conflict('8'.repeat(64), 'e'.repeat(64), 101);
    h.blockstream.conflict('8'.repeat(64), 'e'.repeat(64), 101);
    at(16 * MIN);
    await h.alarm(id);
    at(15 * MIN + DAY + 1);
    await h.alarm(id);
    expect(h.db.prepare('SELECT address_released_at FROM invoices WHERE id = ?').get(id)).not.toEqual({ address_released_at: null });

    const before = JSON.stringify(h.allocators.storage(STORE).data.get('allocator'));
    const tick = await emitTickMetrics(h.env, Date.now());
    expect(tick).toMatchObject({ storesWithAbandoned: 1, gapStoresChecked: 1, abandonedSlots: 1, storesCannotIssue: 1, storesOverLimit: 0 });
    expect(JSON.stringify(h.allocators.storage(STORE).data.get('allocator'))).toBe(before); // nothing changed
    const tickLine = JSON.parse(String(warn.mock.calls.find((c) => String(c[0]).includes('"metrics.tick"'))![0]));
    expect(tickLine).toMatchObject({ level: 'warn', event: 'metrics.tick', abandonedSlots: 1, storesCannotIssue: 1 });
    const storeLine = JSON.parse(String(warn.mock.calls.find((c) => String(c[0]).includes('"metrics.store_gap"'))![0]));
    expect(storeLine).toMatchObject({ level: 'warn', event: 'metrics.store_gap', storeId: STORE, abandoned: 1, canIssue: false, overLimit: false, run: 1, walletGapLimit: 1 });
    expect(log).not.toHaveBeenCalled();
  });

  it('asks the allocator about at most MAX_GAP_STORES_PER_TICK stores, worst first, and survives one failing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const insStore = h.db.prepare(`INSERT INTO stores (id, owner_user_id, name, created_at) VALUES (?, 'u1', 'x', 0)`);
    const insWallet = h.db.prepare(`INSERT INTO wallets (id, store_id, kind, encrypted_config, created_at) VALUES (?, ?, 'onchain', 'x', 0)`);
    const insInv = h.db.prepare(
      `INSERT INTO invoices (id, store_id, wallet_id, status, amount, currency, amount_sats, created_at, expires_at, updated_at, derivation_index, address, address_released_at)
       VALUES (?, ?, ?, 'Expired', '1', 'SATS', 1000, 0, 0, 0, ?, ?, 1)`,
    );
    for (let i = 0; i < MAX_GAP_STORES_PER_TICK + 5; i++) {
      insStore.run(`q${i}`);
      insWallet.run(`qw${i}`, `q${i}`);
      for (let j = 0; j <= i; j++) insInv.run(`qi${i}-${j}`, `q${i}`, `qw${i}`, j, `addr-${i}-${j}`);
    }
    const asked: string[] = [];
    const ns = h.env.ALLOCATOR as unknown as { get(id: string): { status(s: string): Promise<unknown> } };
    const realGet = ns.get.bind(ns);
    (h.env.ALLOCATOR as unknown as { get: unknown }).get = (id: string) => {
      asked.push(id);
      const stub = realGet(id);
      return id === 'q24' ? { status: async () => { throw new Error('allocator down'); } } : stub;
    };
    const { tick } = await collectTickMetrics(h.env, Date.now());
    expect(tick.storesWithAbandoned).toBe(MAX_GAP_STORES_PER_TICK + 5);
    expect(asked).toHaveLength(MAX_GAP_STORES_PER_TICK);
    expect(asked[0]).toBe('q24'); // most released rows first
    expect(warn.mock.calls.some((c) => JSON.parse(String(c[0])).event === 'metrics.store_gap_unavailable')).toBe(true);
  });
});
