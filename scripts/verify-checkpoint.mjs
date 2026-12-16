#!/usr/bin/env node
// Re-verify the committed mainnet checkpoint (ADR 0010) against live data from
// BOTH mempool.space and Blockstream. Exits non-zero on any difference.
//
//   node scripts/verify-checkpoint.mjs
//
// For the checkpoint block and the first block of its difficulty epoch, each
// source must return: the same block hash at that height, the same 80-byte
// header as the one committed in packages/core/src/chain/checkpoints.ts, and
// block metadata (height, nBits, timestamp) matching the header. Locally the
// header must hash to that block hash and meet its own nBits target.
import { readFileSync } from 'node:fs';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

const SOURCES = ['https://mempool.space', 'https://blockstream.info'];
const src = readFileSync(new URL('../packages/core/src/chain/checkpoints.ts', import.meta.url), 'utf8');
const pick = (re) => {
  const m = re.exec(src);
  if (!m) throw new Error(`cannot find ${re} in checkpoints.ts`);
  return m[1];
};
const blocks = [
  { what: 'checkpoint', height: Number(pick(/\n  height: (\d+),/)), hex: pick(/\n  headerHex:\s*'([0-9a-f]{160})'/) },
  { what: 'epoch start', height: Number(pick(/epochStartHeight: (\d+),/)), hex: pick(/epochStartHeaderHex:\s*'([0-9a-f]{160})'/) },
];

const dsha = (b) => sha256(sha256(b));
const rev = (b) => Uint8Array.from(b).reverse();
const get = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return (await res.text()).trim();
};
const compactToTarget = (bits) => {
  const exp = bits >>> 24;
  const mant = BigInt(bits & 0x7fffff);
  return exp <= 3 ? mant >> BigInt(8 * (3 - exp)) : mant << BigInt(8 * (exp - 3));
};

let failed = false;
const check = (ok, msg) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`);
  if (!ok) failed = true;
};

for (const b of blocks) {
  const raw = hexToBytes(b.hex);
  const dv = new DataView(raw.buffer, raw.byteOffset);
  const hash = bytesToHex(rev(dsha(raw)));
  const bits = dv.getUint32(72, true);
  const time = dv.getUint32(68, true);
  check(BigInt(`0x${hash}`) <= compactToTarget(bits), `${b.what} ${b.height}: header hashes to ${hash} and meets its own target (bits ${bits.toString(16)})`);
  for (const base of SOURCES) {
    try {
      const atHeight = await get(`${base}/api/block-height/${b.height}`);
      check(atHeight === hash, `${base}: block at ${b.height} is ${atHeight}`);
      const header = await get(`${base}/api/block/${hash}/header`);
      check(header === b.hex, `${base}: header matches the committed one`);
      const meta = JSON.parse(await get(`${base}/api/block/${hash}`));
      check(meta.height === b.height && meta.bits === bits && meta.timestamp === time, `${base}: metadata (height ${meta.height}, bits ${meta.bits}, time ${meta.timestamp}) matches the header`);
    } catch (err) {
      check(false, `${base}: ${err.message}`);
    }
  }
}
process.exit(failed ? 1 : 0);
