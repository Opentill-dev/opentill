/**
 * Minimal client for Esplora-style REST APIs (mempool.space, Blockstream).
 *
 * Every response is validated strictly at runtime (audit CODE-10, CODE-12):
 * types, ranges and array sizes. A response that does not match is an error
 * (`EsploraError`), never a best-effort value, so callers fail closed.
 */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** `url` without its trailing slashes. A loop, not `/\/+$/`: that pattern backtracks quadratically on long runs of slashes. */
export function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end--;
  return url.slice(0, end);
}

export interface TxStatus {
  confirmed: boolean;
  block_height?: number;
  block_hash?: string;
  block_time?: number;
}

export interface EsploraTx {
  txid: string;
  status: TxStatus;
  vout: Array<{ scriptpubkey_address?: string; value: number }>;
  /**
   * Outpoints this transaction spends (coinbase inputs left out). Kept so a payment that leaves the mempools can
   * be checked for a confirmed conflicting spend (CHAIN-06). Absent when the source did not list inputs.
   */
  vin?: Array<{ txid: string; vout: number }>;
}

/** `/tx/:txid/outspend/:vout`: whether an output is spent and, if so, by which transaction. */
export type Outspend = { spent: false } | { spent: true; txid: string; status: TxStatus };

export interface MerkleProof {
  block_height: number;
  /** Sibling txids from leaf to root, in RPC (reversed) hex. */
  merkle: string[];
  pos: number;
}

export interface EsploraClientOptions {
  /** e.g. https://mempool.space or https://blockstream.info (no trailing /api). */
  baseUrl: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

export class EsploraError extends Error {
  override name = 'EsploraError';
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** 21 million BTC in satoshis: no output value can exceed it. */
export const MAX_SATS = 2_100_000_000_000_000;
/** Far above any real height for decades; rejects nonsense. */
export const MAX_BLOCK_HEIGHT = 10_000_000;
/** Esplora returns up to 50 mempool + 25 confirmed txs on the first page. */
export const MAX_ADDRESS_TXS = 75;
/** Confirmed txs per Esplora page. A full page means there may be more (CODE-21). */
export const ESPLORA_CHAIN_PAGE_SIZE = 25;
/** A standard tx (400k vbytes) cannot hold more outputs than this. */
export const MAX_VOUTS = 50_000;
/** Merkle depth is log2(txs per block); 32 is far above any real block. */
export const MAX_MERKLE_DEPTH = 32;
/** No block holds more transactions than 4 MWU / the smallest possible tx; far above any real block. */
export const MAX_BLOCK_TXS = 1_000_000;
/** A standard tx (400k vbytes) cannot hold more inputs than this (41 vbytes each, at least). */
export const MAX_VINS = 10_000;
/** Raw tx hex cap: 4 MB block weight limit. */
export const MAX_TX_HEX_LENGTH = 8_000_000;

const HEX64 = /^[0-9a-f]{64}$/;
const ADDRESS = /^[0-9A-Za-z]{1,100}$/;

function invalid(what: string): never {
  throw new EsploraError(`invalid response: ${what}`);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;

function parseStatus(v: unknown): TxStatus {
  if (!isObject(v) || typeof v.confirmed !== 'boolean') invalid('tx status');
  if (!v.confirmed) {
    if (v.block_hash !== undefined || v.block_height !== undefined) invalid('unconfirmed tx with a block');
    return { confirmed: false };
  }
  if (!isInt(v.block_height, 0, MAX_BLOCK_HEIGHT)) invalid('block_height');
  if (typeof v.block_hash !== 'string' || !HEX64.test(v.block_hash)) invalid('block_hash');
  const s: TxStatus = { confirmed: true, block_height: v.block_height, block_hash: v.block_hash };
  if (v.block_time !== undefined) {
    if (!isInt(v.block_time, 0, 2 ** 32)) invalid('block_time');
    s.block_time = v.block_time;
  }
  return s;
}

/** Validate one Esplora transaction and keep only the fields we use. */
export function parseEsploraTx(v: unknown): EsploraTx {
  if (!isObject(v)) invalid('tx is not an object');
  if (typeof v.txid !== 'string' || !HEX64.test(v.txid)) invalid('txid');
  if (!Array.isArray(v.vout) || v.vout.length === 0 || v.vout.length > MAX_VOUTS) invalid('vout');
  const vout = v.vout.map((o) => {
    if (!isObject(o) || !isInt(o.value, 0, MAX_SATS)) invalid('vout value');
    const out: { scriptpubkey_address?: string; value: number } = { value: o.value };
    if (o.scriptpubkey_address !== undefined && o.scriptpubkey_address !== null) {
      if (typeof o.scriptpubkey_address !== 'string' || !ADDRESS.test(o.scriptpubkey_address)) invalid('vout address');
      out.scriptpubkey_address = o.scriptpubkey_address;
    }
    return out;
  });
  const tx: EsploraTx = { txid: v.txid, status: parseStatus(v.status), vout };
  const vin = parseVin(v.vin);
  if (vin) tx.vin = vin;
  return tx;
}

/**
 * Inputs are only a hint for conflict checks (CHAIN-06), so a malformed list is dropped for this one transaction
 * rather than failing the whole response: the tx then reads as "inputs not listed", and the address stays readable.
 * Any bad entry drops the whole list, since a partial list would silently skip some conflict checks.
 */
function parseVin(v: unknown): EsploraTx['vin'] {
  if (!Array.isArray(v) || v.length > MAX_VINS) return undefined;
  const vin: NonNullable<EsploraTx['vin']> = [];
  for (const i of v) {
    if (!isObject(i)) return undefined;
    if (i.is_coinbase === true) continue;
    if (typeof i.txid !== 'string' || !HEX64.test(i.txid) || !isInt(i.vout, 0, MAX_VOUTS)) return undefined;
    vin.push({ txid: i.txid, vout: i.vout });
  }
  return vin;
}

/** Validate a `/tx/:txid/outspend/:vout` response. */
export function parseOutspend(v: unknown): Outspend {
  if (!isObject(v) || typeof v.spent !== 'boolean') invalid('outspend');
  if (!v.spent) return { spent: false };
  if (typeof v.txid !== 'string' || !HEX64.test(v.txid)) invalid('outspend txid');
  return { spent: true, txid: v.txid, status: parseStatus(v.status) };
}

/**
 * Validate an `/address/:a/txs` response. With `requireComplete`, a full
 * page of confirmed txs (there may be more pages) is an error rather than a
 * silently truncated history (CODE-21).
 */
export function parseAddressTxs(json: unknown, opts: { requireComplete?: boolean } = {}): EsploraTx[] {
  if (!Array.isArray(json)) invalid('address txs is not an array');
  if (json.length > MAX_ADDRESS_TXS) invalid('too many txs');
  const txs = json.map(parseEsploraTx);
  if (opts.requireComplete && txs.filter((t) => t.status.confirmed).length >= ESPLORA_CHAIN_PAGE_SIZE) {
    invalid('address history is paginated; not supported for invoice addresses');
  }
  return txs;
}

export function parseMerkleProof(json: unknown): MerkleProof {
  if (!isObject(json)) invalid('merkle proof');
  if (!isInt(json.block_height, 0, MAX_BLOCK_HEIGHT)) invalid('merkle proof height');
  if (!isInt(json.pos, 0, 2 ** 31)) invalid('merkle proof pos');
  if (!Array.isArray(json.merkle) || json.merkle.length > MAX_MERKLE_DEPTH) invalid('merkle path');
  const merkle = json.merkle.map((h) => {
    if (typeof h !== 'string' || !HEX64.test(h)) invalid('merkle path entry');
    return h;
  });
  if (json.pos >= 2 ** merkle.length) invalid('merkle proof pos out of range');
  return { block_height: json.block_height, merkle, pos: json.pos };
}

/**
 * Number of transactions in a block, from `/block/:hash` (both mempool.space
 * and Blockstream return `tx_count` there). Not committed to by the header:
 * a consistency check for the merkle proof, not a proof (REV-05, ADR 0010).
 */
export function parseBlockTxCount(json: unknown, expectedHash: string): number {
  if (!isObject(json)) invalid('block');
  if (json.id !== undefined && json.id !== expectedHash) invalid('block id');
  if (!isInt(json.tx_count, 1, MAX_BLOCK_TXS)) invalid('block tx_count');
  return json.tx_count;
}

export function parseTipHeight(text: string): number {
  const t = text.trim();
  if (!/^\d{1,8}$/.test(t)) invalid('tip height');
  const height = Number(t);
  if (!isInt(height, 0, MAX_BLOCK_HEIGHT)) invalid('tip height');
  return height;
}

export class EsploraClient {
  readonly baseUrl: string;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;

  constructor(opts: EsploraClientOptions) {
    this.baseUrl = stripTrailingSlashes(opts.baseUrl);
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  /** Which source an error is about. Host only: a self-hosted base URL may carry a token in its path. */
  private host(): string {
    try {
      return new URL(this.baseUrl).host;
    } catch {
      return 'unknown host';
    }
  }

  /** The body of a successful response. The timeout covers reading the body, not only the headers. */
  private async get(path: string): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(`${this.baseUrl}/api${path}`, { signal: controller.signal });
      if (!res.ok) throw new EsploraError(`GET ${path} -> ${res.status} (${this.host()})`, res.status);
      return await res.text();
    } catch (err) {
      if (err instanceof EsploraError) throw err;
      throw new EsploraError(`GET ${path} failed: ${(err as Error).message} (${this.host()})`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async json(path: string): Promise<unknown> {
    const body = await this.get(path);
    try {
      return JSON.parse(body) as unknown;
    } catch {
      invalid(`${path} is not JSON`);
    }
  }

  private async text(path: string, max: number): Promise<string> {
    const t = (await this.get(path)).trim();
    if (t.length > max) invalid(`${path} too long`);
    return t;
  }

  /**
   * Recent transactions involving the address (mempool first, then confirmed).
   * `requireComplete`: refuse a possibly paginated history (see parseAddressTxs).
   */
  async addressTxs(address: string, opts: { requireComplete?: boolean } = {}): Promise<EsploraTx[]> {
    return parseAddressTxs(await this.json(`/address/${encodeURIComponent(address)}/txs`), opts);
  }

  async tipHeight(): Promise<number> {
    return parseTipHeight(await this.text('/blocks/tip/height', 16));
  }

  /** Raw transaction hex (with witness). */
  async txHex(txid: string): Promise<string> {
    if (!HEX64.test(txid)) throw new EsploraError('invalid txid');
    const hex = (await this.text(`/tx/${txid}/hex`, MAX_TX_HEX_LENGTH)).toLowerCase();
    if (!/^[0-9a-f]+$/.test(hex) || hex.length % 2 !== 0) invalid('tx hex');
    return hex;
  }

  /** Whether output `vout` of `txid` is spent, and by which transaction (CHAIN-06). */
  async outspend(txid: string, vout: number): Promise<Outspend> {
    if (!HEX64.test(txid) || !isInt(vout, 0, MAX_VOUTS)) throw new EsploraError('invalid outpoint');
    return parseOutspend(await this.json(`/tx/${txid}/outspend/${vout}`));
  }

  async merkleProof(txid: string): Promise<MerkleProof> {
    if (!HEX64.test(txid)) throw new EsploraError('invalid txid');
    return parseMerkleProof(await this.json(`/tx/${txid}/merkle-proof`));
  }

  /** Transactions in the block (merkle tree shape check, REV-05). */
  async blockTxCount(hash: string): Promise<number> {
    if (!HEX64.test(hash)) throw new EsploraError('invalid block hash');
    return parseBlockTxCount(await this.json(`/block/${hash}`), hash);
  }

  /** 80-byte block header as 160 hex chars. */
  async blockHeader(hash: string): Promise<string> {
    if (!HEX64.test(hash)) throw new EsploraError('invalid block hash');
    const hex = (await this.text(`/block/${hash}/header`, 160)).toLowerCase();
    if (!/^[0-9a-f]{160}$/.test(hex)) invalid('block header');
    return hex;
  }

  async blockHashAtHeight(height: number): Promise<string> {
    if (!isInt(height, 0, MAX_BLOCK_HEIGHT)) throw new EsploraError('invalid height');
    const hash = (await this.text(`/block-height/${height}`, 64)).toLowerCase();
    if (!HEX64.test(hash)) invalid('block hash');
    return hash;
  }
}
