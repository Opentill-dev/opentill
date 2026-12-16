// REV-34: configurable chain sources, request coalescing and a short-lived per-source cache, with the
// two-source agreement rule intact.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CachingEsploraClient,
  CHAIN_CACHE_TTL,
  chainSources,
  ChainCache,
  MAX_MEMORY_ENTRIES,
  normalizeSourceUrl,
  parseAuthHeader,
  sharedChainCache,
} from '../src/chain-sources';
import { ADDR0, createHarness, createInvoice, revealAddress, STORE, type Harness } from './harness';

const TX = 'a'.repeat(64);
const HEX = '0200000001' + '00'.repeat(20);

/** A fetch that counts calls per URL and answers from a table. */
function fakeFetch(answers: Record<string, () => Response | Promise<Response>>) {
  const calls: string[] = [];
  const impl = async (input: string): Promise<Response> => {
    calls.push(input);
    const path = Object.keys(answers).find((p) => input.endsWith(p));
    if (!path) return new Response('nf', { status: 404 });
    return answers[path]!();
  };
  return { impl, calls };
}

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

describe('ChainCache', () => {
  it('coalesces concurrent identical requests into one upstream call', async () => {
    const cache = new ChainCache();
    const load = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return 42;
    });
    const out = await Promise.all(Array.from({ length: 25 }, () => cache.get('k', 10_000, load)));
    expect(out).toEqual(Array(25).fill(42));
    expect(load).toHaveBeenCalledTimes(1);
    expect(cache.stats).toMatchObject({ misses: 1, coalesced: 24 });
  });

  it('answers from memory inside the TTL and asks again after it', async () => {
    const c = clock();
    const cache = new ChainCache(c.now);
    let n = 0;
    const load = async () => ++n;
    expect(await cache.get('k', 10_000, load)).toBe(1);
    c.advance(9_999);
    expect(await cache.get('k', 10_000, load)).toBe(1);
    c.advance(1);
    expect(await cache.get('k', 10_000, load)).toBe(2);
  });

  it('never caches a failure: waiters share the error, the next call asks again', async () => {
    const cache = new ChainCache();
    let n = 0;
    const load = async () => {
      n++;
      if (n === 1) throw new Error('503 from source');
      return 'ok';
    };
    const settled = await Promise.allSettled([cache.get('k', 10_000, load), cache.get('k', 10_000, load)]);
    expect(settled.map((s) => s.status)).toEqual(['rejected', 'rejected']);
    expect(n).toBe(1);
    expect(await cache.get('k', 10_000, load)).toBe('ok');
    expect(n).toBe(2);
  });

  it('does not let a caller change a cached value, and stays bounded', async () => {
    const cache = new ChainCache();
    const a = await cache.get<{ x: number[] }>('k', 10_000, async () => ({ x: [1] }));
    a.x.push(2);
    expect(await cache.get('k', 10_000, async () => ({ x: [99] }))).toEqual({ x: [1] });
    for (let i = 0; i < MAX_MEMORY_ENTRIES + 50; i++) await cache.get(`key${i}`, 60_000, async () => i);
    expect(cache.size).toBeLessThanOrEqual(MAX_MEMORY_ENTRIES);
  });
});

describe('CachingEsploraClient: per source, short TTL', () => {
  it('twenty callers of tipHeight cost one request; the entry expires after its TTL', async () => {
    const c = clock();
    const cache = new ChainCache(c.now);
    const f = fakeFetch({ '/api/blocks/tip/height': () => new Response('100') });
    const src = new CachingEsploraClient({ baseUrl: 'https://a.test', fetch: f.impl, cache });
    expect(await Promise.all(Array.from({ length: 20 }, () => src.tipHeight()))).toEqual(Array(20).fill(100));
    expect(f.calls).toHaveLength(1);
    c.advance(CHAIN_CACHE_TTL.tipHeight + 1);
    await src.tipHeight();
    expect(f.calls).toHaveLength(2);
  });

  it('two sources never share an entry: each answers with its own data even through one cache', async () => {
    const cache = new ChainCache();
    const fa = fakeFetch({ '/api/blocks/tip/height': () => new Response('100'), '/txs': () => Response.json([]) });
    const fb = fakeFetch({ '/api/blocks/tip/height': () => new Response('105'), '/txs': () => Response.json([]) });
    const a = new CachingEsploraClient({ baseUrl: 'https://a.test', fetch: fa.impl, cache });
    const b = new CachingEsploraClient({ baseUrl: 'https://b.test/', fetch: fb.impl, cache });
    expect([await a.tipHeight(), await b.tipHeight(), await a.tipHeight(), await b.tipHeight()]).toEqual([100, 105, 100, 105]);
    expect(fa.calls).toHaveLength(1);
    expect(fb.calls).toHaveLength(1); // b asked its own source, it did not borrow a's answer
  });

  it('a source that goes down is not answered from its expired entry, and the other source is not borrowed', async () => {
    const c = clock();
    const cache = new ChainCache(c.now);
    let down = false;
    const fa = fakeFetch({ '/api/blocks/tip/height': () => (down ? new Response('x', { status: 503 }) : new Response('100')) });
    const fb = fakeFetch({ '/api/blocks/tip/height': () => new Response('100') });
    const a = new CachingEsploraClient({ baseUrl: 'https://a.test', fetch: fa.impl, cache });
    const b = new CachingEsploraClient({ baseUrl: 'https://b.test', fetch: fb.impl, cache });
    await a.tipHeight();
    await b.tipHeight();
    down = true;
    c.advance(CHAIN_CACHE_TTL.tipHeight + 1);
    await expect(a.tipHeight()).rejects.toThrow(/503/);
    expect(await b.tipHeight()).toBe(100);
  });

  it('address history is keyed by address and by requireComplete; a bad response is neither returned nor cached', async () => {
    const cache = new ChainCache();
    let body: unknown = 'not an array';
    const f = fakeFetch({ '/txs': () => Response.json(body) });
    const src = new CachingEsploraClient({ baseUrl: 'https://a.test', fetch: f.impl, cache });
    await expect(src.addressTxs(ADDR0, { requireComplete: true })).rejects.toThrow(/invalid response/);
    body = [];
    expect(await src.addressTxs(ADDR0, { requireComplete: true })).toEqual([]);
    expect(await src.addressTxs(ADDR0, { requireComplete: true })).toEqual([]);
    expect(f.calls).toHaveLength(2);
    await src.addressTxs(ADDR0); // another key
    await src.addressTxs('bc1qother');
    expect(f.calls).toHaveLength(4);
  });

  it('cache: false asks the source every time (the header-chain sync uses it)', async () => {
    const f = fakeFetch({ '/api/blocks/tip/height': () => new Response('100') });
    const src = new CachingEsploraClient({ baseUrl: 'https://a.test', fetch: f.impl, cache: false });
    await src.tipHeight();
    await src.tipHeight();
    expect(f.calls).toHaveLength(2);
  });
});

describe('optional KV: immutable, hash-checked data only', () => {
  function kv() {
    const store = new Map<string, { value: string; ttl?: number }>();
    return {
      store,
      ns: {
        get: async (k: string) => (store.has(k) ? JSON.parse(store.get(k)!.value) : null),
        put: async (k: string, value: string, o?: { expirationTtl?: number }) => void store.set(k, { value, ttl: o?.expirationTtl }),
      } as unknown as KVNamespace,
    };
  }

  it('a raw transaction goes to KV and is read by another isolate; tip, history and merkle proofs never do', async () => {
    const k = kv();
    const answers = {
      [`/api/tx/${TX}/hex`]: () => new Response(HEX),
      '/api/blocks/tip/height': () => new Response('100'),
      '/txs': () => Response.json([]),
      [`/api/tx/${TX}/merkle-proof`]: () => Response.json({ block_height: 5, merkle: [], pos: 0 }),
    };
    const f1 = fakeFetch(answers);
    const one = new CachingEsploraClient({ baseUrl: 'https://a.test', fetch: f1.impl, cache: new ChainCache(), kv: k.ns });
    await one.txHex(TX);
    await one.tipHeight();
    await one.addressTxs(ADDR0);
    await one.merkleProof(TX);
    await Promise.resolve();
    expect([...k.store.keys()]).toEqual([`chain:v1:https://a.test|txHex|${TX}`]);
    expect(k.store.values().next().value!.ttl).toBe(3600);

    const f2 = fakeFetch(answers);
    const two = new CachingEsploraClient({ baseUrl: 'https://a.test', fetch: f2.impl, cache: new ChainCache(), kv: k.ns });
    expect(await two.txHex(TX)).toBe(HEX);
    expect(f2.calls).toHaveLength(0);
    // another source does not read a's entry
    const f3 = fakeFetch(answers);
    const other = new CachingEsploraClient({ baseUrl: 'https://b.test', fetch: f3.impl, cache: new ChainCache(), kv: k.ns });
    await other.txHex(TX);
    expect(f3.calls).toHaveLength(1);
  });

  it('a malformed KV value is a miss, a failing KV is a miss, and a KV write failure is ignored', async () => {
    const k = kv();
    k.store.set(`chain:v1:https://a.test|txHex|${TX}`, { value: JSON.stringify('zz-not-hex') });
    const f = fakeFetch({ [`/api/tx/${TX}/hex`]: () => new Response(HEX) });
    const src = new CachingEsploraClient({ baseUrl: 'https://a.test', fetch: f.impl, cache: new ChainCache(), kv: k.ns });
    expect(await src.txHex(TX)).toBe(HEX);
    expect(f.calls).toHaveLength(1);
    const broken = { get: async () => { throw new Error('kv down'); }, put: async () => { throw new Error('kv down'); } } as unknown as KVNamespace;
    const src2 = new CachingEsploraClient({ baseUrl: 'https://a.test', fetch: f.impl, cache: new ChainCache(), kv: broken });
    expect(await src2.txHex(TX)).toBe(HEX);
  });
});

describe('chainSources: configuration', () => {
  const env = { MEMPOOL_URL: 'https://esplora.mine.example', BLOCKSTREAM_URL: 'https://blockstream.info' };

  it('accepts any two base URLs (self-hosted esplora) and strips trailing slashes', () => {
    const [a, b] = chainSources({ ...env, MEMPOOL_URL: 'https://esplora.mine.example/' });
    expect(a.baseUrl).toBe('https://esplora.mine.example');
    expect(b.baseUrl).toBe('https://blockstream.info');
  });

  it('refuses two names for one source (fail closed): a source cannot agree with itself', () => {
    for (const same of ['https://mempool.space', 'https://mempool.space/', 'HTTPS://Mempool.Space', 'https://mempool.space:443']) {
      expect(() => chainSources({ MEMPOOL_URL: 'https://mempool.space', BLOCKSTREAM_URL: same }), same).toThrow(/same source/);
    }
    expect(normalizeSourceUrl('https://X.test:443/a/')).toBe('https://x.test/a');
    expect(() => chainSources({ MEMPOOL_URL: 'https://x.test/a', BLOCKSTREAM_URL: 'https://x.test/b' })).not.toThrow(); // path-prefixed: two services
  });

  it('parses the auth headers and refuses a malformed one', () => {
    expect(parseAuthHeader(undefined, 'V')).toBeUndefined();
    expect(parseAuthHeader('', 'V')).toBeUndefined();
    expect(parseAuthHeader('X-Api-Key: abc def', 'V')).toEqual({ name: 'X-Api-Key', value: 'abc def' });
    for (const bad of ['nocolon', 'Bad Name: v', 'X: a\r\nInjected: 1', ': v']) expect(() => parseAuthHeader(bad, 'V'), bad).toThrow(/Header-Name: value/);
    expect(() => chainSources({ ...env, MEMPOOL_AUTH_HEADER: 'junk' })).toThrow(/MEMPOOL_AUTH_HEADER/);
  });

  it('sends each auth header to its own source only', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      seen.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
      return new Response('100');
    });
    const [a, b] = chainSources({ ...env, MEMPOOL_AUTH_HEADER: 'X-Api-Key: secret-a', CHAIN_CACHE_DISABLED: '1' });
    await a.tipHeight();
    await b.tipHeight();
    spy.mockRestore();
    expect(seen[0]!.headers['X-Api-Key']).toBe('secret-a');
    expect(seen[1]!.headers['X-Api-Key']).toBeUndefined();
  });

  it('CHAIN_CACHE_DISABLED and cache:false switch the cache off', async () => {
    sharedChainCache.clear();
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('100'));
    const [a] = chainSources({ ...env, CHAIN_CACHE_DISABLED: 'true' });
    await a.tipHeight();
    await a.tipHeight();
    const [c] = chainSources(env, { cache: false });
    await c.tipHeight();
    expect(spy).toHaveBeenCalledTimes(3);
    const [d] = chainSources(env);
    await d.tipHeight();
    await d.tipHeight();
    expect(spy).toHaveBeenCalledTimes(4);
    spy.mockRestore();
    sharedChainCache.clear();
  });
});

describe('REV-34: the two-source agreement rule holds with the cache on', () => {
  let h: Harness;
  beforeEach(async () => {
    sharedChainCache.clear();
    h = await createHarness();
    h.env.CHAIN_CACHE_DISABLED = undefined; // cache ON for these
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    sharedChainCache.clear();
  });

  it('a payment only one source reports does not move the invoice, however often it is polled', async () => {
    const id = await createInvoice(h);
    expect((await revealAddress(h, id)).status).toBe(200);
    h.mempool.pay(ADDR0, TX, 150_000);
    await h.alarm(id);
    await h.alarm(id);
    expect(h.db.prepare('SELECT status FROM invoices WHERE id = ?').get(id)).toEqual({ status: 'New' });
    h.blockstream.pay(ADDR0, TX, 150_000);
    sharedChainCache.clear(); // the second source answers within the 5 s TTL window in this test
    await h.alarm(id);
    expect(h.db.prepare('SELECT status FROM invoices WHERE id = ?').get(id)).toMatchObject({ status: 'Seen' });
  });

  it('two sources that report different data are a disagreement, not an average', async () => {
    const id = await createInvoice(h);
    await revealAddress(h, id);
    h.mempool.pay(ADDR0, TX, 150_000);
    h.blockstream.pay(ADDR0, TX, 140_000);
    await h.alarm(id);
    expect((await h.record(id))!.lastCheck).toMatchObject({ status: 'disagree' });
  });

  it('one source down: degraded-hold; the other source\'s cache entry does not stand in for it', async () => {
    const id = await createInvoice(h);
    await revealAddress(h, id);
    h.mempool.pay(ADDR0, TX, 150_000);
    h.blockstream.pay(ADDR0, TX, 150_000);
    h.blockstream.down = true;
    await h.alarm(id);
    expect((await h.record(id))!.lastCheck).toMatchObject({ status: 'degraded-hold', degraded: true });
    expect(h.db.prepare('SELECT status FROM invoices WHERE id = ?').get(id)).toEqual({ status: 'New' });
  });

  it('both URLs naming one source: the check fails closed and the invoice does not settle', async () => {
    const id = await createInvoice(h);
    await revealAddress(h, id);
    h.mempool.pay(ADDR0, TX, 150_000);
    h.env.BLOCKSTREAM_URL = h.env.MEMPOOL_URL + '/';
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await h.alarm(id);
    expect(h.db.prepare('SELECT status FROM invoices WHERE id = ?').get(id)).toEqual({ status: 'New' });
    expect(err.mock.calls.some((c) => String(c[0]).includes('same source') || String(c[1]).includes('same source'))).toBe(true);
  });

  it('many invoices polled in one window share the tip lookup per source', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const id = await createInvoice(h);
      expect((await revealAddress(h, id)).status).toBe(200);
      ids.push(id);
    }
    const spy = vi.spyOn(globalThis, 'fetch');
    sharedChainCache.clear();
    for (const id of ids) await h.alarm(id);
    const tipCalls = spy.mock.calls.filter((c) => String(c[0]).endsWith('/api/blocks/tip/height'));
    expect(tipCalls).toHaveLength(2); // one per source, not 12
    const history = spy.mock.calls.filter((c) => String(c[0]).endsWith('/txs'));
    expect(history).toHaveLength(12); // addresses are unique per invoice: this is the cost a self-hosted source absorbs
    expect(STORE).toBe('s1');
  });
});
