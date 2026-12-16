// /health/sources: a chain source that stops answering holds every payment, and nothing else reported it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetHealthCache } from '../src/health';
import worker from '../src/index';
import { probeSources, SOURCE_FAILURES_TO_ALERT, SOURCE_MAX_TIP_LAG, SOURCE_PROBE_ADDRESS, SOURCE_PROBE_KEY, SOURCE_PROBE_STALE_MS, SOURCE_PROBE_WINDOW } from '../src/source-probe';
import { ADDR0, createHarness, createInvoice, revealAddress, type Harness } from './harness';

let h: Harness;
let logs: string[];

beforeEach(async () => {
  logs = [];
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(JSON.stringify(a)));
  h = await createHarness();
});
afterEach(() => vi.restoreAllMocks());

async function check() {
  resetHealthCache();
  const res = await h.request('/health/sources');
  return { status: res.status, body: await res.json() };
}
const GREEN = { status: 200, body: { ok: true, alert: false } };
const RED = { status: 503, body: { ok: false, alert: true } };
const probe = () => probeSources(h.env, Date.now());

describe('/health/sources', () => {
  it('is 503 until the first probe, then 200 while both sources answer', async () => {
    expect(await check()).toEqual(RED);
    await probe();
    expect(await check()).toEqual(GREEN);
  });

  it('alerts after consecutive failures of one source, and recovers', async () => {
    await probe();
    h.mempool.down = true;
    for (let i = 1; i < SOURCE_FAILURES_TO_ALERT; i++) await probe();
    expect(await check()).toEqual(GREEN);
    await probe();
    expect(await check()).toEqual(RED);
    expect(logs.join()).toContain('chain.source_failing');
    h.mempool.down = false;
    // Green again once fewer than 3 of the last 6 checks failed.
    for (let i = 0; i < SOURCE_PROBE_WINDOW - SOURCE_FAILURES_TO_ALERT + 1; i++) await probe();
    expect(await check()).toEqual(GREEN);
  });

  it('alerts on a source that fails often but not in a row', async () => {
    for (let i = 0; i < SOURCE_PROBE_WINDOW; i++) {
      h.blockstream.down = i % 3 !== 2;
      await probe();
    }
    expect(await check()).toEqual(RED);
  });

  it('counts a source stuck behind the other as failing', async () => {
    h.mempool.tip = 100 + SOURCE_MAX_TIP_LAG;
    for (let i = 0; i < SOURCE_PROBE_WINDOW; i++) await probe();
    expect(await check()).toEqual(GREEN);
    h.mempool.tip += 1;
    for (let i = 0; i < SOURCE_FAILURES_TO_ALERT; i++) await probe();
    expect(await check()).toEqual(RED);
    expect(logs.join()).toContain('is behind the other source');
  });

  it('checks the address lookup before any invoice has an address', async () => {
    const asked: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      asked.push(String(input));
      if (String(input).startsWith('https://mempool.test/api/address/')) return new Response('slow down', { status: 429 });
      return real(input, init);
    }) as typeof fetch;
    for (let i = 0; i < SOURCE_FAILURES_TO_ALERT; i++) await probe();
    expect(await check()).toEqual(RED);
    expect(asked).toContain(`https://blockstream.test/api/address/${SOURCE_PROBE_ADDRESS.mainnet}/txs`);
  });

  it('records a failure for a response that never finishes', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) =>
      String(input).startsWith('https://mempool.test/') ? new Response(new ReadableStream({ start() {} })) : real(input, init)) as typeof fetch;
    await probeSources(h.env, Date.now(), 50);
    expect(JSON.parse(h.kv.get(SOURCE_PROBE_KEY)!).results).toEqual([[1], [0]]);
  });

  it('is run by the cron', async () => {
    const waiting: Promise<unknown>[] = [];
    await worker.scheduled({} as ScheduledController, h.env, { waitUntil: (p: Promise<unknown>) => void waiting.push(p) } as unknown as ExecutionContext);
    await Promise.allSettled(waiting);
    expect(h.kv.get(SOURCE_PROBE_KEY)).toBeDefined();
  });

  it('sees a source whose address lookup fails while its tip answers, without logging the address', async () => {
    await revealAddress(h, await createInvoice(h));
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      if (String(input).startsWith('https://blockstream.test/api/address/')) throw new Error('The operation was aborted');
      return real(input, init);
    }) as typeof fetch;
    for (let i = 0; i < SOURCE_FAILURES_TO_ALERT; i++) await probe();
    expect(await check()).toEqual(RED);
    expect(JSON.parse(h.kv.get(SOURCE_PROBE_KEY)!).results).toEqual([[0, 0, 0], [1, 1, 1]]);
    expect(logs.join()).not.toContain(ADDR0);
  });

  it('alerts when the probe stops (a dead cron)', async () => {
    await probeSources(h.env, Date.now() - SOURCE_PROBE_STALE_MS - 1);
    expect(await check()).toEqual(RED);
  });

  it('treats an unreadable record as an alert', async () => {
    h.kv.set(SOURCE_PROBE_KEY, 'not json');
    expect(await check()).toEqual(RED);
  });
});
