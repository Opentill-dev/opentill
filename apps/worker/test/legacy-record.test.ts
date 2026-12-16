// REV-03: invoice Durable Object records written before PR #5 have no
// `version`, `network` or `watching`. They are normalized when read, so such an
// invoice keeps progressing after the deploy instead of getting version NaN.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeRecord, type InvoiceRecord } from '../src/invoice-object';
import { ADDR0, createHarness, createInvoice, revealAddress, STORE, type Harness } from './harness';

const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const MIN = 60_000;
const TX = 'a'.repeat(64);
const at = (ms: number) => vi.setSystemTime(T0 + ms);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
});
afterEach(() => vi.useRealTimers());

/** Rewrite the stored record into the shape main's InvoiceObject.init wrote. */
async function downgradeToMainEra(h: Harness, id: string): Promise<void> {
  const storage = h.invoices.storage(id);
  const rec = (await storage.get<Record<string, unknown>>('record'))!;
  for (const key of ['version', 'network', 'watching', 'singleSource']) delete rec[key];
  await storage.put('record', rec);
}

describe('REV-03: records from before the lifecycle work', () => {
  it('REV-03: a main-era record is normalized on read (version 1, network, watching)', async () => {
    const h = await createHarness();
    const id = await createInvoice(h);
    expect((await revealAddress(h, id)).status).toBe(200);
    await downgradeToMainEra(h, id);
    const stored = (await h.invoices.storage(id).get<Record<string, unknown>>('record'))!;
    expect(stored).not.toHaveProperty('version');

    const rec = (await h.record(id))!;
    expect(rec).toMatchObject({ version: 1, network: 'mainnet', watching: true, ledger: [], address: ADDR0 });
    expect(rec.singleSource).toBeUndefined(); // read as 'deny'
  });

  it('REV-03: audit reproduction. A main-era invoice still confirms, settles and updates D1 (no NaN version)', async () => {
    const h = await createHarness();
    const id = await createInvoice(h);
    expect((await revealAddress(h, id)).status).toBe(200);
    await downgradeToMainEra(h, id);

    for (const s of [h.mempool, h.blockstream]) s.pay(ADDR0, TX, 150_000);
    at(MIN);
    await h.alarm(id);
    for (const s of [h.mempool, h.blockstream]) s.pay(ADDR0, TX, 150_000, 100);
    at(3 * MIN);
    await h.alarm(id);
    for (const s of [h.mempool, h.blockstream]) s.tip = 101;
    at(5 * MIN);
    await h.alarm(id);

    const rec = (await h.record(id))!;
    expect(Number.isInteger(rec.version)).toBe(true);
    expect(rec.state.status).toBe('Settled');
    expect(h.db.prepare('SELECT status, state_version, seen_on_chain FROM invoices WHERE id = ?').get(id)).toMatchObject({
      status: 'Settled',
      seen_on_chain: 1,
    });
    expect(h.queue.map((j) => j.type)).toEqual(['InvoiceReceivedPayment', 'InvoiceProcessing', 'InvoiceSettled']);
    for (const job of h.queue) expect(job.eventId).not.toContain('NaN');
    expect(((await h.allocators.storage(STORE).get<{ state: { lastUsedIndex: number } }>('allocator'))!.state).lastUsedIndex).toBe(0);
  });

  it('REV-03: a main-era unpaid invoice still expires and releases', async () => {
    const h = await createHarness();
    const id = await createInvoice(h);
    expect((await revealAddress(h, id)).status).toBe(200);
    await downgradeToMainEra(h, id);
    at(16 * MIN);
    await h.alarm(id);
    expect(h.db.prepare('SELECT status FROM invoices WHERE id = ?').get(id)).toEqual({ status: 'Expired' });
    expect(h.queue.map((j) => `${j.type}:${j.version}`)).toEqual(['InvoiceExpired:2']);
  });

  it('REV-03: normalizeRecord leaves current records alone and fills only what is missing', () => {
    const base = { invoiceId: 'i', storeId: 's', requiredConfirmations: 1, state: {} as never } as InvoiceRecord;
    const env = { NETWORK: 'testnet' } as const;
    expect(normalizeRecord({ ...base, version: 7, network: 'mainnet', watching: false, ledger: [] }, env)).toMatchObject({
      version: 7, network: 'mainnet', watching: false,
    });
    expect(normalizeRecord({ ...base } as InvoiceRecord, env)).toMatchObject({ version: 1, network: 'testnet', watching: true, ledger: [] });
    expect(normalizeRecord({ ...base, version: Number.NaN } as InvoiceRecord, env).version).toBe(1);
  });
});
