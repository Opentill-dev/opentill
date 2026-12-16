/**
 * Local verification of a confirmed payment (audit CHAIN-01/02/03, CODE-12,
 * REV-04).
 *
 * Esplora JSON is only a hint. Before an invoice settles, each agreed ledger
 * entry is checked against data the API cannot fake cheaply:
 * 1. Raw transaction: hash the non-witness serialization and compare it with
 *    the txid; the output at `vout` must pay exactly the invoice address's
 *    scriptPubKey bytes with exactly `value` sats (CHAIN-03).
 * 2. Merkle proof: the txid hashes up to the merkle root of the block header.
 * 3. Anchored header chain (mainnet): that header is the best chain's block at
 *    its height in the shared verified header chain (`header-chain.ts`, which
 *    starts at a checkpoint and enforces linkage, PoW and the difficulty
 *    schedule), and the chain is at least `depth` blocks deep from it. An
 *    invoice no longer checks headers itself, so a forger cannot pick an easy
 *    difficulty (REV-04, ADR 0010).
 *
 * Other networks have no checkpoint in this build. There the old per-invoice
 * check is kept and is explicitly unanchored: it only catches malformed data
 * (headers at difficulty >= 1 that link to each other). Testnet coins have no
 * value; do not run a mainnet-value deployment on it.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import * as btc from '@scure/btc-signer';
import type { Network } from '../descriptor';
import type { MerkleProof } from './esplora';
import type { LedgerEntry } from './ledger';

/** What the verifier needs from a chain source. `EsploraClient` implements it. */
export interface ProofSource {
  txHex(txid: string): Promise<string>;
  merkleProof(txid: string): Promise<MerkleProof>;
  blockHeader(hash: string): Promise<string>;
  blockHashAtHeight(height: number): Promise<string>;
  /**
   * Transactions in the block. Optional so a source without it still works,
   * but `EsploraClient` always has it, and when present the proof's length must
   * match the tree depth it implies (REV-05).
   */
  blockTxCount?(hash: string): Promise<number>;
}

/**
 * The shared verified header chain, as an invoice sees it (implemented by the
 * worker's header-chain Durable Object, or by `HeaderChain` in tests).
 */
export interface AnchoredChain {
  /** The best chain's header at `height` (if the chain has reached it) and the chain tip. */
  lookup(height: number): Promise<{
    tipHeight: number;
    header?: { hash: string; /** internal byte order, hex */ merkleRoot: string };
    /** Set while the chain cannot be trusted right now (sources disagree, bad data): hold. */
    holding?: string;
    /**
     * Why a block that has no header here cannot be checked, when it is not just
     * "not reached yet": it lies below the checkpoint and its headers are being
     * fetched or are too old to fetch (REV-28).
     */
    unverifiable?: string;
  }>;
}

/** Target at difficulty 1 (nBits 0x1d00ffff). */
export const DIFF1_TARGET = 0xffffn << 208n;
/**
 * Signet's proof-of-work limit (nBits 0x1e0377ae), easier than difficulty 1. Signet shares `NETWORK =
 * "testnet"`, and its blocks are normally below difficulty 1, so a difficulty-1 floor refuses every one of them.
 */
export const SIGNET_POW_LIMIT = 0x0377aen << 216n;
/**
 * Conservative floor for mainnet headers: difficulty 1e13. Only used by the
 * unanchored check (`verifyUnanchored`) and tests: mainnet verification now
 * goes through the anchored header chain (ADR 0010, REV-04), which needs no
 * static floor.
 */
export const MAINNET_MIN_DIFFICULTY = 10_000_000_000_000n;

export function maxTargetForDifficulty(difficulty: bigint): bigint {
  if (difficulty < 1n) throw new Error('difficulty must be >= 1');
  return DIFF1_TARGET / difficulty;
}

export function defaultMaxTarget(network: Network): bigint {
  return network === 'mainnet' ? maxTargetForDifficulty(MAINNET_MIN_DIFFICULTY) : SIGNET_POW_LIMIT;
}

export const dsha256 = (b: Uint8Array): Uint8Array => sha256(sha256(b));
const reversed = (b: Uint8Array): Uint8Array => Uint8Array.from(b).reverse();
/** Display (RPC) hex <-> internal byte order. */
const fromDisplayHex = (hex: string): Uint8Array => reversed(hexToBytes(hex));
export const toDisplayHex = (b: Uint8Array): string => bytesToHex(reversed(b));
export const leToBigint = (b: Uint8Array): bigint => BigInt(`0x${bytesToHex(reversed(b)) || '0'}`);

export interface BlockHeader {
  /** Block hash, display hex. */
  hash: string;
  /** Previous block hash, display hex. */
  prevHash: string;
  /** Merkle root, internal byte order. */
  merkleRoot: Uint8Array;
  bits: number;
  /** Block timestamp, unix seconds. */
  time: number;
}

export function parseHeader(hex: string): BlockHeader {
  if (!/^[0-9a-f]{160}$/.test(hex)) throw new Error('header must be 80 bytes of lowercase hex');
  const b = hexToBytes(hex);
  const bits = (b[72]! | (b[73]! << 8) | (b[74]! << 16) | (b[75]! << 24)) >>> 0;
  const time = (b[68]! | (b[69]! << 8) | (b[70]! << 16) | (b[71]! << 24)) >>> 0;
  return {
    hash: toDisplayHex(dsha256(b)),
    prevHash: toDisplayHex(b.slice(4, 36)),
    merkleRoot: b.slice(36, 68),
    bits,
    time,
  };
}

/** Compact nBits to a target; undefined if negative or overflowing. */
export function compactToTarget(bits: number): bigint | undefined {
  const exponent = bits >>> 24;
  const mantissa = bits & 0x007fffff;
  if (bits & 0x00800000) return undefined; // sign bit: negative target
  const target = exponent <= 3 ? BigInt(mantissa >>> (8 * (3 - exponent))) : BigInt(mantissa) << BigInt(8 * (exponent - 3));
  if (target === 0n || target >= 1n << 256n) return undefined;
  return target;
}

/** Undefined if the header's hash meets its own nBits target and that target is <= maxTarget. */
export function checkHeaderPow(hex: string, maxTarget: bigint): string | undefined {
  const h = parseHeader(hex);
  const target = compactToTarget(h.bits);
  if (target === undefined) return 'invalid nBits';
  if (target > maxTarget) return 'nBits below the minimum difficulty';
  if (leToBigint(dsha256(hexToBytes(hex))) > target) return 'hash does not meet target';
  return undefined;
}

/** Depth of the merkle tree of a block with `txCount` transactions: ceil(log2(n)), 0 for a single tx. */
export function merkleDepth(txCount: number): number {
  return txCount <= 1 ? 0 : 32 - Math.clz32(txCount - 1);
}

/**
 * Undefined if a proof has the shape of a leaf of a `txCount`-transaction
 * tree: exactly `merkleDepth(txCount)` siblings and a position inside the
 * block. A proof that is shorter proves an inner node, not a transaction
 * (CVE-2017-12842 shape); the 64-byte transaction check in `checkRawTxOutput`
 * is the other half of that defence.
 */
export function checkMerkleShape(proof: Pick<MerkleProof, 'merkle' | 'pos'>, txCount: number): string | undefined {
  if (!Number.isInteger(txCount) || txCount < 1) return 'invalid block transaction count';
  const depth = merkleDepth(txCount);
  if (proof.merkle.length !== depth) return `merkle proof has ${proof.merkle.length} levels, a block of ${txCount} transactions has ${depth}`;
  if (proof.pos >= txCount) return 'merkle proof position is outside the block';
  return undefined;
}

/** Merkle root (internal byte order) implied by an Electrum-style proof. */
export function merkleRootFromProof(txid: string, proof: Pick<MerkleProof, 'merkle' | 'pos'>): Uint8Array {
  let h = fromDisplayHex(txid);
  proof.merkle.forEach((sibling, i) => {
    const s = fromDisplayHex(sibling);
    const right = (proof.pos >>> i) & 1;
    const buf = new Uint8Array(64);
    buf.set(right ? s : h, 0);
    buf.set(right ? h : s, 32);
    h = dsha256(buf);
  });
  return h;
}

export function scriptForAddress(address: string, network: Network): Uint8Array {
  const net = network === 'mainnet' ? btc.NETWORK : btc.TEST_NETWORK;
  return btc.OutScript.encode(btc.Address(net).decode(address));
}

/**
 * Undefined if `hex` is the transaction `txid` and each of `outputs` pays exactly its `value` sats to its
 * `address`; otherwise the reason of the first that does not. The transaction is decoded and hashed once, so
 * checking many outputs of one transaction costs one decode, not one per output (REV-38).
 */
export function checkRawTxOutputs(
  hex: string,
  txid: string,
  outputs: ReadonlyArray<{ vout: number; value: number; address: string }>,
  network: Network,
): string | undefined {
  let tx: ReturnType<typeof btc.RawTx.decode>;
  try {
    tx = btc.RawTx.decode(hexToBytes(hex));
  } catch {
    return 'raw tx does not parse';
  }
  const stripped = btc.RawTx.encode({ ...tx, segwitFlag: false, witnesses: undefined });
  // A 64-byte tx can pose as an inner merkle node (CVE-2012-2459 family).
  if (stripped.length === 64) return 'refusing 64-byte transaction';
  if (toDisplayHex(dsha256(stripped)) !== txid) return 'raw tx does not hash to txid';
  const scripts = new Map<string, string | undefined>();
  for (const expected of outputs) {
    const out = tx.outputs[expected.vout];
    if (!out) return 'output index out of range';
    if (out.amount !== BigInt(expected.value)) return 'output value differs';
    if (!scripts.has(expected.address)) {
      try {
        scripts.set(expected.address, bytesToHex(scriptForAddress(expected.address, network)));
      } catch {
        scripts.set(expected.address, undefined);
      }
    }
    const script = scripts.get(expected.address);
    if (script === undefined) return 'invoice address does not decode on this network';
    if (bytesToHex(out.script) !== script) return 'output script differs';
  }
  return undefined;
}

/**
 * Undefined if `hex` is the transaction `txid` and its output `vout` pays
 * exactly `value` sats to `address`; otherwise the reason.
 */
export function checkRawTxOutput(
  hex: string,
  expected: { txid: string; vout: number; value: number; address: string },
  network: Network,
): string | undefined {
  return checkRawTxOutputs(hex, expected.txid, [expected], network);
}

export interface VerifyOptions {
  network: Network;
  /** Headers to check, starting at the entry's block (= required confirmations). */
  depth: number;
  /** Easiest acceptable target for the unanchored non-mainnet check; default `defaultMaxTarget(network)`. */
  maxTarget?: bigint;
  /** The verified header chain. Required on mainnet; ignored elsewhere. */
  chain?: AnchoredChain;
}

export type VerifyResult = { ok: true } | { ok: false; reason: string };

/** Verify one confirmed ledger entry against `src`. Network errors throw. */
export async function verifyEntry(src: ProofSource, entry: LedgerEntry, opts: VerifyOptions): Promise<VerifyResult> {
  return verifyTxEntries(src, [entry], opts);
}

/**
 * Verify every ledger entry of ONE confirmed transaction against `src` with one raw-tx fetch, one merkle proof,
 * one block-size lookup and one header-chain lookup, however many outputs pay the address (REV-38). The entries
 * must be non-empty and share txid, block hash and height; anything else is refused rather than guessed.
 * Network errors throw.
 */
export async function verifyTxEntries(src: ProofSource, entries: readonly LedgerEntry[], opts: VerifyOptions): Promise<VerifyResult> {
  const fail = (reason: string): VerifyResult => ({ ok: false, reason });
  const entry = entries[0];
  if (!entry) return fail('no entries to verify');
  if (!entry.blockHash || entry.height === undefined) return fail('entry is not confirmed');
  if (entries.some((e) => e.txid !== entry.txid || e.blockHash !== entry.blockHash || e.height !== entry.height)) {
    return fail('entries do not share one confirmed transaction');
  }
  if (!Number.isInteger(opts.depth) || opts.depth < 1 || opts.depth > 100) return fail('invalid depth');

  const txErr = checkRawTxOutputs(await src.txHex(entry.txid), entry.txid, entries, opts.network);
  if (txErr) return fail(txErr);

  const proof = await src.merkleProof(entry.txid);
  if (proof.block_height !== entry.height) return fail('merkle proof is for another height');
  if (src.blockTxCount) {
    const shapeErr = checkMerkleShape(proof, await src.blockTxCount(entry.blockHash));
    if (shapeErr) return fail(shapeErr);
  }
  const proofRoot = bytesToHex(merkleRootFromProof(entry.txid, proof));

  if (opts.network !== 'mainnet') return verifyUnanchored(src, entry, opts, proofRoot);

  if (!opts.chain) return fail('no verified header chain');
  const { tipHeight, header, holding, unverifiable } = await opts.chain.lookup(entry.height);
  if (holding) return fail(`header chain on hold: ${holding}`);
  if (!header) return fail(unverifiable ?? 'block is not in the verified header chain yet');
  if (header.hash !== entry.blockHash) return fail('block is not in the best verified header chain');
  if (proofRoot !== header.merkleRoot) return fail('merkle proof does not match header');
  if (tipHeight - entry.height + 1 < opts.depth) return fail('block is not deep enough in the verified header chain');
  return { ok: true };
}

/** Old per-invoice header check for networks without a checkpoint. NOT anchored (see file header). */
async function verifyUnanchored(src: ProofSource, entry: LedgerEntry, opts: VerifyOptions, proofRoot: string): Promise<VerifyResult> {
  const fail = (reason: string): VerifyResult => ({ ok: false, reason });
  const maxTarget = opts.maxTarget ?? defaultMaxTarget(opts.network);
  const headerHex = await src.blockHeader(entry.blockHash!);
  const header = parseHeader(headerHex);
  if (header.hash !== entry.blockHash) return fail('header does not hash to block hash');
  const powErr = checkHeaderPow(headerHex, maxTarget);
  if (powErr) return fail(powErr);
  if (proofRoot !== bytesToHex(header.merkleRoot)) return fail('merkle proof does not match header');

  let prev = header.hash;
  for (let i = 1; i < opts.depth; i++) {
    const hash = await src.blockHashAtHeight(entry.height! + i);
    const hex = await src.blockHeader(hash);
    const h = parseHeader(hex);
    if (h.hash !== hash) return fail(`header at +${i} does not hash to its block hash`);
    if (h.prevHash !== prev) return fail(`header at +${i} does not link`);
    const err = checkHeaderPow(hex, maxTarget);
    if (err) return fail(`header at +${i}: ${err}`);
    prev = h.hash;
  }
  return { ok: true };
}
