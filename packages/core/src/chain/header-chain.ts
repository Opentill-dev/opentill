/**
 * Verified header chain (audit REV-04, ADR 0010).
 *
 * One chain of block headers that starts at a hard-coded checkpoint (a real
 * mainnet block, `checkpoints.ts`) and only moves forward through headers
 * that pass Bitcoin's header rules:
 *  - `prevHash` links to the previous header;
 *  - the header hash meets its own nBits target;
 *  - nBits follows the difficulty rules: unchanged inside a 2016-block epoch,
 *    and at each retarget exactly the value computed from the epoch's
 *    timestamps (timespan clamped to 1/4..4x, capped at the proof-of-work
 *    limit), with the same compact rounding as Bitcoin Core.
 * Because the checkpoint carries real difficulty, a forger can no longer pick
 * an easy target: every header costs as much as a real block.
 *
 * Fork choice: a competing branch replaces the current chain only if its
 * total work is strictly greater (`offerBranch`). Work is counted from the
 * fork point, so equal-work branches never flip the chain.
 *
 * Pure: no I/O. `header-sync.ts` feeds it from the two chain sources.
 *
 * Not checked (documented in ADR 0010): median-time-past and the 2 h future
 * limit on timestamps, and soft-fork rules. They do not change the PoW cost
 * of a forgery; they only limit how far a miner can bend timestamps.
 */
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import type { Network } from '../descriptor';
import { compactToTarget, DIFF1_TARGET, dsha256, leToBigint, parseHeader } from './verify';

/** Blocks per difficulty epoch. */
export const RETARGET_INTERVAL = 2016;
/** Intended seconds per epoch: 2016 blocks x 10 minutes. */
export const TARGET_TIMESPAN = 14 * 24 * 60 * 60;

export interface ChainRules {
  network: Network;
  /** Easiest target consensus allows (mainnet: difficulty 1). */
  powLimit: bigint;
}

/** Mainnet consensus parameters. */
export const MAINNET_RULES: ChainRules = Object.freeze({ network: 'mainnet', powLimit: DIFF1_TARGET });

/**
 * Rules for a network, or undefined if this build has no anchored chain for
 * it. Testnet and signet are explicitly NOT anchored (testnet3's 20-minute
 * minimum-difficulty rule and signet's signed blocks need their own rules and
 * checkpoints); callers must handle `undefined` (verify.ts uses the old,
 * unanchored check there and says so).
 */
export function rulesFor(network: Network): ChainRules | undefined {
  return network === 'mainnet' ? MAINNET_RULES : undefined;
}

/** Target to Bitcoin's compact "nBits" form (arith_uint256::GetCompact). */
export function targetToCompact(target: bigint): number {
  if (target <= 0n) return 0;
  let size = Math.ceil(target.toString(16).length / 2);
  let compact: bigint = size <= 3 ? target << BigInt(8 * (3 - size)) : target >> BigInt(8 * (size - 3));
  // The mantissa is signed: if its top bit is set, shift it down and grow the exponent.
  if (compact & 0x00800000n) {
    compact >>= 8n;
    size += 1;
  }
  return Number(compact | (BigInt(size) << 24n));
}

/** Expected work in hashes for a header at `target`: 2^256 / (target + 1). */
export function workForTarget(target: bigint): bigint {
  return (1n << 256n) / (target + 1n);
}

/**
 * The nBits required at a retarget height, given the nBits and timestamp of
 * the last block of the epoch and the timestamp of its first block. Matches
 * Bitcoin Core's `CalculateNextWorkRequired` (timespan clamped to 1/4..4x).
 */
export function retargetBits(rules: ChainRules, lastBits: number, lastTime: number, firstTime: number): number {
  const last = compactToTarget(lastBits);
  if (last === undefined) throw new Error('invalid previous nBits');
  let timespan = lastTime - firstTime;
  if (timespan < TARGET_TIMESPAN / 4) timespan = TARGET_TIMESPAN / 4;
  if (timespan > TARGET_TIMESPAN * 4) timespan = TARGET_TIMESPAN * 4;
  let next = (last * BigInt(timespan)) / BigInt(TARGET_TIMESPAN);
  if (next > rules.powLimit) next = rules.powLimit;
  return targetToCompact(next);
}

export interface HeaderEntry {
  height: number;
  /** Block hash, display hex. */
  hash: string;
  prevHash: string;
  /** Merkle root, internal byte order, hex. */
  merkleRoot: string;
  bits: number;
  time: number;
  /** The 80-byte header, hex. */
  hex: string;
  /** Total work from the checkpoint (exclusive) up to and including this header. */
  work: bigint;
}

export interface Checkpoint {
  network: Network;
  height: number;
  /** Header at `height`, 160 hex chars. */
  headerHex: string;
  /** First block of the checkpoint's epoch (height - height % 2016): its time anchors the next retarget. */
  epochStartHeight: number;
  epochStartHeaderHex: string;
}

function safeParse(hex: string): ReturnType<typeof parseHeader> | undefined {
  try {
    return parseHeader(hex);
  } catch {
    return undefined;
  }
}

function entryFromHex(hex: string, height: number, work: bigint): HeaderEntry {
  const h = parseHeader(hex);
  return { height, hash: h.hash, prevHash: h.prevHash, merkleRoot: bytesToHex(h.merkleRoot), bits: h.bits, time: h.time, hex, work };
}

/** Lookup used while connecting a header: the entry at a height on the branch being built. */
type EntryAt = (height: number) => HeaderEntry | undefined;

/**
 * Check `hex` as the successor of `prev`. Returns the new entry or the reason
 * it was refused. `entryAt` must resolve every height from the epoch start to
 * `prev` on the same branch.
 */
function connect(
  rules: ChainRules,
  epochStartTime: { height: number; time: number },
  entryAt: EntryAt,
  prev: HeaderEntry,
  hex: string,
): HeaderEntry | string {
  if (!/^[0-9a-f]{160}$/.test(hex)) return 'header must be 80 bytes of lowercase hex';
  const height = prev.height + 1;
  const e = entryFromHex(hex, height, 0n);
  if (e.prevHash !== prev.hash) return `header at ${height} does not link to the previous header`;

  let expected = prev.bits;
  if (height % RETARGET_INTERVAL === 0) {
    const firstHeight = height - RETARGET_INTERVAL;
    const first = entryAt(firstHeight)?.time ?? (firstHeight === epochStartTime.height ? epochStartTime.time : undefined);
    if (first === undefined) return `missing epoch start for the retarget at ${height}`;
    expected = retargetBits(rules, prev.bits, prev.time, first);
  }
  if (e.bits !== expected) {
    return `header at ${height} has nBits ${e.bits.toString(16)}, the difficulty rules require ${expected.toString(16)}`;
  }
  const target = compactToTarget(e.bits);
  if (target === undefined || target > rules.powLimit) return `header at ${height} has an invalid nBits`;
  if (leToBigint(dsha256(hexToBytes(hex))) > target) return `header at ${height} does not meet its target`;
  e.work = prev.work + workForTarget(target);
  return e;
}

export type ExtendResult = { ok: true; added: number } | { ok: false; reason: string };

/**
 * What `HeaderChain.restore` did with a stored header list (REV-17).
 * - `ok`: every stored header was valid on the current checkpoint.
 * - `rebased`: the checkpoint moved forward onto the stored chain; headers up
 *   to and including it were dropped, the rest were re-validated and kept.
 * - `truncated`: a header failed validation; the valid prefix was kept.
 * - `reset`: nothing usable (the checkpoint is not on the stored chain, or the
 *   first header is invalid); the chain starts at the checkpoint again.
 * Stored headers are a cache of public data, so none of these loses anything
 * that cannot be fetched again.
 */
export interface RestoreReport {
  kind: 'ok' | 'rebased' | 'truncated' | 'reset';
  /** Stored headers that are in the chain now. */
  kept: number;
  /** Stored headers that were dropped (below a newer checkpoint, or invalid). */
  discarded: number;
  reason?: string;
}

/** Headers connected per step when loading; a failing step is retried header by header. */
const LOAD_BATCH = 512;
export type BranchResult =
  | { adopted: true; added: number; dropped: HeaderEntry[] }
  | { adopted: false; reason: string };

export class HeaderChain {
  /** entries[i] is the header at checkpoint.height + i; entries[0] is the checkpoint. */
  private entries: HeaderEntry[];
  private readonly epochStart: { height: number; time: number };

  /**
   * @param headers headers after the checkpoint, in order; every one is
   *   re-validated, so a corrupted store throws instead of being trusted.
   */
  constructor(
    readonly rules: ChainRules,
    readonly checkpoint: Checkpoint,
    headers: readonly string[] = [],
  ) {
    if (checkpoint.network !== rules.network) throw new Error('checkpoint is for another network');
    const cp = entryFromHex(checkpoint.headerHex, checkpoint.height, 0n);
    const epoch = entryFromHex(checkpoint.epochStartHeaderHex, checkpoint.epochStartHeight, 0n);
    if (checkpoint.epochStartHeight !== checkpoint.height - (checkpoint.height % RETARGET_INTERVAL)) {
      throw new Error('checkpoint epoch start is not the first block of its epoch');
    }
    this.epochStart = { height: epoch.height, time: epoch.time };
    this.entries = [cp];
    const r = this.extend(headers);
    if (!r.ok) throw new Error(`stored header chain is invalid: ${r.reason}`);
  }

  get tip(): HeaderEntry {
    return this.entries[this.entries.length - 1]!;
  }
  get tipHeight(): number {
    return this.tip.height;
  }
  /** Header at `height` on the current best chain (the checkpoint included). */
  entryAt(height: number): HeaderEntry | undefined {
    return this.entries[height - this.checkpoint.height];
  }
  /** True if `hash` is the best chain's block at `height`. */
  contains(height: number, hash: string): boolean {
    return this.entryAt(height)?.hash === hash;
  }
  /** Headers after the checkpoint, for persistence. */
  headerHexes(): string[] {
    return this.headerHexRange(0, this.headerCount);
  }
  /** Number of headers after the checkpoint. */
  get headerCount(): number {
    return this.entries.length - 1;
  }
  /** Headers after the checkpoint with index in [start, end) (index 0 is the block after the checkpoint). */
  headerHexRange(start: number, end: number): string[] {
    const out: string[] = [];
    for (let i = Math.max(0, start); i < Math.min(end, this.headerCount); i++) out.push(this.entries[i + 1]!.hex);
    return out;
  }

  private connectAll(base: readonly HeaderEntry[], hexes: readonly string[]): HeaderEntry[] | string {
    const branch: HeaderEntry[] = [];
    let prev = base[base.length - 1]!;
    const entryAt: EntryAt = (h) => {
      const i = h - this.checkpoint.height;
      if (i >= 0 && i < base.length) return base[i];
      return branch[h - (prev.height - branch.length + 1)];
    };
    for (const hex of hexes) {
      const r = connect(this.rules, this.epochStart, entryAt, prev, hex);
      if (typeof r === 'string') return r;
      branch.push(r);
      prev = r;
    }
    return branch;
  }

  /** Append headers that continue the current tip. All or nothing. */
  extend(hexes: readonly string[]): ExtendResult {
    const r = this.connectAll(this.entries, hexes);
    if (typeof r === 'string') return { ok: false, reason: r };
    // Never `push(...r)`: spreading more than ~100k arguments throws RangeError (REV-18).
    for (const e of r) this.entries.push(e);
    return { ok: true, added: r.length };
  }

  /**
   * Like `extend`, but keeps the longest valid prefix instead of refusing
   * everything: returns how many headers were appended and, if one was
   * refused, why. Used to load a stored chain (REV-17); not for network data.
   */
  extendPrefix(hexes: readonly string[]): { added: number; reason?: string } {
    let added = 0;
    for (let i = 0; i < hexes.length; i += LOAD_BATCH) {
      const batch = hexes.slice(i, i + LOAD_BATCH);
      const r = this.connectAll(this.entries, batch);
      if (typeof r !== 'string') {
        for (const e of r) this.entries.push(e);
        added += r.length;
        continue;
      }
      for (const hex of batch) {
        const one = this.connectAll(this.entries, [hex]);
        if (typeof one === 'string') return { added, reason: one };
        this.entries.push(one[0]!);
        added++;
      }
      return { added, reason: r };
    }
    return { added };
  }

  /**
   * Rebuild a chain from stored headers without ever throwing on bad data
   * (REV-17). `stored` is the headers after the checkpoint that was current
   * when they were saved, in order. Every kept header is re-validated against
   * `checkpoint`, so a refreshed checkpoint, a corrupted chunk or a wrong
   * network cannot make the loader fail: it keeps what is valid (see
   * `RestoreReport`) and the caller re-syncs the rest from the sources.
   */
  static restore(rules: ChainRules, checkpoint: Checkpoint, stored: readonly string[]): { chain: HeaderChain; report: RestoreReport } {
    const chain = new HeaderChain(rules, checkpoint);
    if (stored.length === 0) return { chain, report: { kind: 'ok', kept: 0, discarded: 0 } };
    const cpHash = parseHeader(checkpoint.headerHex).hash;
    let start = 0;
    let rebased = false;
    const prevOfFirst = safeParse(stored[0]!)?.prevHash;
    if (prevOfFirst !== cpHash) {
      // Not stored on this checkpoint: is the checkpoint itself somewhere in the stored chain?
      let idx = -1;
      for (let i = 0; i < stored.length; i++) {
        if (safeParse(stored[i]!)?.hash === cpHash) {
          idx = i;
          break;
        }
      }
      if (idx < 0) {
        return { chain, report: { kind: 'reset', kept: 0, discarded: stored.length, reason: 'the stored headers do not lead to the checkpoint' } };
      }
      start = idx + 1;
      rebased = true;
    }
    const r = chain.extendPrefix(start === 0 ? stored : stored.slice(start));
    const kept = r.added;
    const discarded = stored.length - kept;
    if (r.reason !== undefined) {
      return { chain, report: { kind: kept === 0 && !rebased ? 'reset' : 'truncated', kept, discarded, reason: r.reason } };
    }
    return { chain, report: { kind: rebased ? 'rebased' : 'ok', kept, discarded } };
  }

  /**
   * Offer a competing branch that forks after `forkHeight` (the fork block is
   * on the current chain, strictly below the tip). The branch replaces the
   * chain only if it passes every header rule and has strictly more total
   * work than the chain it would displace.
   */
  offerBranch(forkHeight: number, hexes: readonly string[]): BranchResult {
    if (forkHeight < this.checkpoint.height) return { adopted: false, reason: 'fork is below the checkpoint' };
    if (forkHeight >= this.tipHeight) return { adopted: false, reason: 'branch does not fork below the tip' };
    if (hexes.length === 0) return { adopted: false, reason: 'empty branch' };
    const base = this.entries.slice(0, forkHeight - this.checkpoint.height + 1);
    const branch = this.connectAll(base, hexes);
    if (typeof branch === 'string') return { adopted: false, reason: branch };
    if (branch[branch.length - 1]!.work <= this.tip.work) {
      return { adopted: false, reason: 'competing chain does not have more total work' };
    }
    const dropped = this.entries.slice(base.length);
    this.entries = [...base, ...branch];
    return { adopted: true, added: branch.length, dropped };
  }
}
