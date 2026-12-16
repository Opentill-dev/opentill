// Synthetic Bitcoin-shaped header chains for tests. Consensus rules are real
// (link, own target, retarget); only the proof-of-work limit is the regtest
// one so headers can be mined in a few tries.
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import {
  compactToTarget,
  dsha256,
  HeaderChain,
  parseHeader,
  RETARGET_INTERVAL,
  targetToCompact,
  type Checkpoint,
  type ChainRules,
  type HeaderSource,
} from '../src';

export const EASY_BITS = 0x207fffff;
export const EASY = compactToTarget(EASY_BITS)!;
export const EASY_RULES: ChainRules = { network: 'mainnet', powLimit: EASY };
export const T0 = 1_700_000_000;

const rev = (b: Uint8Array) => Uint8Array.from(b).reverse();

/** Mine an 80-byte header on `prevHash` (display hex) at `bits`. `salt` varies the merkle root. */
export function mineHeader(prevHash: string, bits: number, time: number, salt = 0): string {
  const h = new Uint8Array(80);
  const dv = new DataView(h.buffer);
  dv.setUint32(0, 0x20000000, true);
  h.set(rev(hexToBytes(prevHash)), 4);
  h.set(dsha256(new Uint8Array([salt & 0xff, (salt >> 8) & 0xff, 7])), 36);
  dv.setUint32(68, time, true);
  dv.setUint32(72, bits, true);
  const target = compactToTarget(bits)!;
  for (let nonce = 0; ; nonce++) {
    dv.setUint32(76, nonce, true);
    if (BigInt(`0x${bytesToHex(rev(dsha256(h)))}`) <= target) return bytesToHex(h);
  }
}

/** A raw header with no proof of work (for checkpoints and for forged headers). */
export function rawHeader(prevHash: string, bits: number, time: number, nonce = 0): string {
  const h = new Uint8Array(80);
  const dv = new DataView(h.buffer);
  dv.setUint32(0, 0x20000000, true);
  h.set(rev(hexToBytes(prevHash)), 4);
  dv.setUint32(68, time, true);
  dv.setUint32(72, bits, true);
  dv.setUint32(76, nonce, true);
  return bytesToHex(h);
}

/**
 * A checkpoint in the epoch that starts at 10080. By default 2 blocks before
 * the retarget (checkpoint at 12094, so height 12096 starts the next epoch).
 */
export function syntheticCheckpoint(bits = EASY_BITS, offset = 2014): Checkpoint {
  const epoch = rawHeader('00'.repeat(32), bits, T0, 1);
  const cp = rawHeader(parseHeader(epoch).hash, bits, T0 + offset, 2);
  return { network: 'mainnet', height: 10080 + offset, headerHex: cp, epochStartHeight: 10080, epochStartHeaderHex: epoch };
}

export { RETARGET_INTERVAL };
export const hashOf = (hex: string): string => parseHeader(hex).hash;

/**
 * Mine `n` blocks on `prevHex`. `bitsAt(height)` and `timeAt(height, prevTime)` choose the
 * header fields (use the correct retarget value to build valid chains, or a wrong one to forge).
 */
export function mineRun(
  prevHex: string,
  prevHeight: number,
  n: number,
  fields: { bitsAt: (height: number) => number; timeAt: (height: number, prevTime: number) => number; salt?: number },
): string[] {
  const out: string[] = [];
  let prev = prevHex;
  for (let i = 1; i <= n; i++) {
    const height = prevHeight + i;
    const p = parseHeader(prev);
    prev = mineHeader(p.hash, fields.bitsAt(height), fields.timeAt(height, p.time), (fields.salt ?? 0) + height);
    out.push(prev);
  }
  return out;
}

/** n blocks inside an epoch: same bits, `pace` seconds apart. */
export const steady = (salt = 0, pace = 600, bits = EASY_BITS) => ({ bitsAt: () => bits, timeAt: (_h: number, t: number) => t + pace, salt });

export function newChain(cp = syntheticCheckpoint(), rules = EASY_RULES): HeaderChain {
  return new HeaderChain(rules, cp);
}

/** In-memory chain source serving a set of headers by height. */
export class FakeHeaderSource implements HeaderSource {
  down = false;
  /** height -> header hex (the source's best chain) */
  constructor(public chain: Map<number, string>, public tip = Math.max(...chain.keys())) {}
  private check() {
    if (this.down) throw new Error('source down');
  }
  async tipHeight() {
    this.check();
    return this.tip;
  }
  async blockHashAtHeight(height: number) {
    this.check();
    const hex = this.chain.get(height);
    if (!hex) throw new Error(`no block at ${height}`);
    return hashOf(hex);
  }
  async blockHeader(hash: string) {
    this.check();
    for (const hex of this.chain.values()) if (hashOf(hex) === hash) return hex;
    throw new Error('unknown block');
  }
  setBranch(fromHeight: number, hexes: string[]) {
    for (const k of [...this.chain.keys()]) if (k >= fromHeight) this.chain.delete(k);
    hexes.forEach((hex, i) => this.chain.set(fromHeight + i, hex));
    this.tip = fromHeight + hexes.length - 1;
  }
}

export const sourceFrom = (cp: Checkpoint, ...runs: string[][]) => {
  const m = new Map<number, string>([[cp.height, cp.headerHex]]);
  runs.flat().forEach((hex, i) => m.set(cp.height + 1 + i, hex));
  return new FakeHeaderSource(m);
};

export { targetToCompact };
