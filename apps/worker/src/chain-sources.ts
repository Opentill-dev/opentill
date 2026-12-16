// The two chain-data sources, with a short-lived shared cache and request coalescing (REV-34).
//
// TWO-SOURCE RULE (ADR 0002, ADR 0010). Settlement needs two sources that answer independently. Nothing in this
// file may make two sources look more independent, or agree more, than they are:
// - every cache entry belongs to ONE source: its key starts with that source's normalised base URL, and a miss is
//   always filled from that same source, never from the other one or from a stale copy of it;
// - the two sources must have different base URLs, or `chainSources` refuses to build them (fail closed);
// - a failure is never cached and never answered from an old entry; the caller sees the error and the agreement
//   rule treats the source as unavailable, exactly as before;
// - TTLs are short (seconds to a minute). Only data that a hash or the header chain verifies later (raw
//   transactions by txid, block headers by hash) lives longer, and only that goes to the optional KV namespace.
//
// What it saves: concurrent identical requests in one isolate share one upstream call (the allocator's history
// check and an invoice poll for one address, many invoices needing the same tip), and repeated lookups inside the
// TTL are answered from memory. Per-invoice address polling is unique per address, so it is NOT reduced by a
// cache: at scale the answer is a self-hosted Esplora (docs/launch-controls.md, "Scale limits").
import { EsploraClient, stripTrailingSlashes, type EsploraTx, type FetchLike, type MerkleProof } from '@opentill/core';
import type { Env } from './env';

/** Time to live per operation, in ms. */
export const CHAIN_CACHE_TTL = {
  tipHeight: 10_000,
  addressTxs: 5_000,
  merkleProof: 60_000,
  blockHashAtHeight: 30_000,
  /** By txid: the raw transaction is checked against its txid before use, so any copy is as good as any other. */
  txHex: 3_600_000,
  /** By block hash: immutable. */
  blockTxCount: 600_000,
  blockHeader: 3_600_000,
} as const;
type Op = keyof typeof CHAIN_CACHE_TTL;

/** Operations whose value is immutable for its key and checked by hash before use: the only ones put in KV. */
const KV_OPS: ReadonlySet<Op> = new Set<Op>(['txHex', 'blockTxCount', 'blockHeader']);
/** KV's minimum TTL is 60 s. */
const KV_MIN_TTL_S = 60;
/** Do not put big transactions in KV (a 100 kB hex is already thousands of outputs). */
const KV_MAX_VALUE_CHARS = 200_000;
export const MAX_MEMORY_ENTRIES = 2_000;

interface Entry {
  at: number;
  ttl: number;
  value: unknown;
}

/** In-isolate cache plus in-flight map. One instance is shared by every client of the isolate (`sharedChainCache`). */
export class ChainCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  stats = { hits: 0, misses: 0, coalesced: 0, kvHits: 0, kvWrites: 0 };

  constructor(private readonly now: () => number = Date.now) {}

  clear(): void {
    this.entries.clear();
    this.inflight.clear();
    this.stats = { hits: 0, misses: 0, coalesced: 0, kvHits: 0, kvWrites: 0 };
  }

  get size(): number {
    return this.entries.size;
  }

  /**
   * The value for `key`: from memory if fresh, else from KV (immutable ops only), else from `load`. Concurrent
   * callers for one key share one `load`. A rejected `load` is not cached.
   */
  async get<T>(key: string, ttl: number, load: () => Promise<T>, kv?: { ns: KVNamespace; valid: (v: unknown) => boolean }): Promise<T> {
    const hit = this.entries.get(key);
    if (hit && this.now() - hit.at < hit.ttl) {
      this.stats.hits++;
      return clone(hit.value) as T;
    }
    const running = this.inflight.get(key);
    if (running) {
      this.stats.coalesced++;
      return clone(await running) as T;
    }
    const p = (async () => {
      if (kv) {
        try {
          const raw = await kv.ns.get(`chain:v1:${key}`, 'json');
          if (raw !== null && kv.valid(raw)) {
            this.stats.kvHits++;
            this.store(key, ttl, raw);
            return raw as T;
          }
        } catch {
          // KV is best effort: a failure is a miss.
        }
      }
      this.stats.misses++;
      const value = await load();
      this.store(key, ttl, value);
      if (kv) {
        const size = typeof value === 'string' ? value.length : 0;
        if (size <= KV_MAX_VALUE_CHARS) {
          this.stats.kvWrites++;
          kv.ns.put(`chain:v1:${key}`, JSON.stringify(value), { expirationTtl: Math.max(KV_MIN_TTL_S, Math.ceil(ttl / 1000)) }).catch(() => undefined);
        }
      }
      return value;
    })();
    this.inflight.set(key, p);
    try {
      return clone(await p) as T;
    } finally {
      this.inflight.delete(key);
    }
  }

  private store(key: string, ttl: number, value: unknown): void {
    this.entries.set(key, { at: this.now(), ttl, value: clone(value) });
    if (this.entries.size > MAX_MEMORY_ENTRIES) {
      // Drop expired entries first, then the oldest, so the map cannot grow without bound.
      const now = this.now();
      for (const [k, e] of this.entries) if (now - e.at >= e.ttl) this.entries.delete(k);
      while (this.entries.size > MAX_MEMORY_ENTRIES) this.entries.delete(this.entries.keys().next().value as string);
    }
  }
}

/** Callers must not be able to change a cached value: objects are copied on the way in and out. */
const clone = (v: unknown): unknown => (typeof v === 'object' && v !== null ? structuredClone(v) : v);

export const sharedChainCache = new ChainCache();

const HEX = /^[0-9a-f]+$/;
const kvValidators: Record<'txHex' | 'blockTxCount' | 'blockHeader', (v: unknown) => boolean> = {
  txHex: (v) => typeof v === 'string' && v.length % 2 === 0 && HEX.test(v),
  blockTxCount: (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1,
  blockHeader: (v) => typeof v === 'string' && /^[0-9a-f]{160}$/.test(v),
};

export interface CachingEsploraOptions {
  baseUrl: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  /** Default `sharedChainCache`. `false` disables caching (auth header and URL checks still apply). */
  cache?: ChainCache | false;
  kv?: KVNamespace;
}

/**
 * An `EsploraClient` whose answers are cached per source. Same method signatures and validation (the parent
 * validates every response; only validated values are cached).
 */
export class CachingEsploraClient extends EsploraClient {
  private readonly cache: ChainCache | undefined;
  private readonly kv: KVNamespace | undefined;
  private readonly sourceKey: string;

  constructor(opts: CachingEsploraOptions) {
    super({ baseUrl: opts.baseUrl, ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
    this.cache = opts.cache === false ? undefined : (opts.cache ?? sharedChainCache);
    this.kv = opts.kv;
    this.sourceKey = this.baseUrl.toLowerCase();
  }

  private cached<T>(op: Op, arg: string, load: () => Promise<T>): Promise<T> {
    if (!this.cache) return load();
    const key = `${this.sourceKey}|${op}|${arg}`;
    const kv = this.kv && KV_OPS.has(op) ? { ns: this.kv, valid: kvValidators[op as keyof typeof kvValidators] } : undefined;
    return this.cache.get(key, CHAIN_CACHE_TTL[op], load, kv);
  }

  override addressTxs(address: string, opts: { requireComplete?: boolean } = {}): Promise<EsploraTx[]> {
    return this.cached('addressTxs', `${address}|${opts.requireComplete === true}`, () => super.addressTxs(address, opts));
  }
  override tipHeight(): Promise<number> {
    return this.cached('tipHeight', '', () => super.tipHeight());
  }
  override txHex(txid: string): Promise<string> {
    return this.cached('txHex', txid, () => super.txHex(txid));
  }
  override merkleProof(txid: string): Promise<MerkleProof> {
    return this.cached('merkleProof', txid, () => super.merkleProof(txid));
  }
  override blockTxCount(hash: string): Promise<number> {
    return this.cached('blockTxCount', hash, () => super.blockTxCount(hash));
  }
  override blockHeader(hash: string): Promise<string> {
    return this.cached('blockHeader', hash, () => super.blockHeader(hash));
  }
  override blockHashAtHeight(height: number): Promise<string> {
    return this.cached('blockHashAtHeight', String(height), () => super.blockHashAtHeight(height));
  }
}

/** `Header-Name: value` -> the pair, or an error text. The value may not contain line breaks. */
export function parseAuthHeader(raw: string | undefined, variable: string): { name: string; value: string } | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const m = /^\s*([A-Za-z0-9-]{1,64})\s*:\s*([^\r\n]{1,512})$/.exec(raw);
  if (!m) throw new Error(`${variable} must look like "Header-Name: value"`);
  return { name: m[1]!, value: m[2]!.trim() };
}

/** Normalised URL for the "different sources" check: lower case host, no trailing slash, no default port. */
export function normalizeSourceUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${stripTrailingSlashes(u.pathname)}`.toLowerCase();
  } catch {
    return stripTrailingSlashes(raw.trim()).toLowerCase();
  }
}

export interface ChainSourcesOptions {
  /** Default true. The header-chain object passes false: its sync must see each source's current answer. */
  cache?: boolean;
  timeoutMs?: number;
}

/**
 * The two chain sources of this deployment, from `MEMPOOL_URL` and `BLOCKSTREAM_URL` (any Esplora-compatible
 * base URL: mempool.space, blockstream.info, or a self-hosted electrs/esplora; the names are historical), with
 * the optional per-source auth header. Throws if both resolve to one source: agreement between a source and
 * itself is not agreement.
 */
export function chainSources(env: Pick<Env, 'MEMPOOL_URL' | 'BLOCKSTREAM_URL' | 'MEMPOOL_AUTH_HEADER' | 'BLOCKSTREAM_AUTH_HEADER' | 'CHAIN_CACHE' | 'CHAIN_CACHE_DISABLED'>, opts: ChainSourcesOptions = {}): [CachingEsploraClient, CachingEsploraClient] {
  if (normalizeSourceUrl(env.MEMPOOL_URL) === normalizeSourceUrl(env.BLOCKSTREAM_URL)) {
    throw new Error('MEMPOOL_URL and BLOCKSTREAM_URL name the same source; the two chain sources must be independent');
  }
  const useCache = opts.cache !== false && !/^(1|true|on|yes)$/i.test((env.CHAIN_CACHE_DISABLED ?? '').trim());
  const make = (baseUrl: string, authRaw: string | undefined, variable: string) => {
    const auth = parseAuthHeader(authRaw, variable);
    const fetchWithAuth: FetchLike | undefined = auth
      ? (input, init) => fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), [auth.name]: auth.value } })
      : undefined;
    return new CachingEsploraClient({
      baseUrl,
      ...(fetchWithAuth ? { fetch: fetchWithAuth } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      cache: useCache ? sharedChainCache : false,
      ...(env.CHAIN_CACHE && useCache ? { kv: env.CHAIN_CACHE } : {}),
    });
  };
  return [make(env.MEMPOOL_URL, env.MEMPOOL_AUTH_HEADER, 'MEMPOOL_AUTH_HEADER'), make(env.BLOCKSTREAM_URL, env.BLOCKSTREAM_AUTH_HEADER, 'BLOCKSTREAM_AUTH_HEADER')];
}
