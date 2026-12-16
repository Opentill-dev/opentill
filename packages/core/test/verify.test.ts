import { describe, expect, it } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import * as btc from '@scure/btc-signer';
import type { MerkleProof } from '../src/chain/esplora';
import type { LedgerEntry } from '../src/chain/ledger';
import {
  checkHeaderPow,
  checkMerkleShape,
  checkRawTxOutput,
  checkRawTxOutputs,
  compactToTarget,
  defaultMaxTarget,
  DIFF1_TARGET,
  merkleDepth,
  merkleRootFromProof,
  parseHeader,
  verifyEntry,
  verifyTxEntries,
  type AnchoredChain,
  type ProofSource,
  type VerifyOptions,
  SIGNET_POW_LIMIT,
  MAINNET_MIN_DIFFICULTY,
  maxTargetForDifficulty,
} from '../src/chain/verify';

const GENESIS_HEADER =
  '0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a29ab5f49ffff001d1dac2b7c';
const GENESIS_HASH = '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f';
const ADDR = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';

const dsha = (b: Uint8Array) => sha256(sha256(b));
const rev = (b: Uint8Array) => Uint8Array.from(b).reverse();
const display = (b: Uint8Array) => bytesToHex(rev(b));

function rawTx(address: string, sats: bigint, seed: number): { hex: string; txid: string } {
  const tx = new btc.Transaction({ allowUnknownOutputs: true });
  tx.addInput({ txid: new Uint8Array(32).fill(seed), index: 0 });
  tx.addOutputAddress('bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g', 777n, btc.NETWORK);
  tx.addOutputAddress(address, sats, btc.NETWORK);
  const raw = tx.unsignedTx;
  return { hex: bytesToHex(raw), txid: display(dsha(raw)) };
}

/** Regtest-easy target so tests can "mine" in a few tries. */
const EASY_BITS = 0x207fffff;
const EASY_MAX = compactToTarget(EASY_BITS)!;

function mine(prevHash: string, merkleRoot: Uint8Array): { hex: string; hash: string } {
  const h = new Uint8Array(80);
  const dv = new DataView(h.buffer);
  dv.setUint32(0, 0x20000000, true);
  h.set(rev(Uint8Array.from(Buffer.from(prevHash, 'hex'))), 4);
  h.set(merkleRoot, 36);
  dv.setUint32(68, 1_700_000_000, true);
  dv.setUint32(72, EASY_BITS, true);
  for (let nonce = 0; ; nonce++) {
    dv.setUint32(76, nonce, true);
    const hex = bytesToHex(h);
    if (!checkHeaderPow(hex, EASY_MAX)) return { hex, hash: display(dsha(h)) };
  }
}

/** A 4-tx block containing our payment at position 1, plus one block on top. */
function fixture() {
  const pay = rawTx(ADDR, 150_000n, 7);
  const leaves = [dsha(new Uint8Array([1])), rev(Buffer.from(pay.txid, 'hex')), dsha(new Uint8Array([3])), dsha(new Uint8Array([4]))];
  const pair = (a: Uint8Array, b: Uint8Array) => dsha(Uint8Array.from([...a, ...b]));
  const n01 = pair(leaves[0]!, leaves[1]!);
  const n23 = pair(leaves[2]!, leaves[3]!);
  const root = pair(n01, n23);
  const proof: MerkleProof = { block_height: 100, pos: 1, merkle: [display(leaves[0]!), display(n23)] };
  const block = mine('11'.repeat(32), root);
  const next = mine(block.hash, dsha(new Uint8Array([9])));
  const headers = new Map([[block.hash, block.hex], [next.hash, next.hex]]);
  const heights = new Map([[100, block.hash], [101, next.hash]]);
  const src: ProofSource = {
    txHex: async () => pay.hex,
    merkleProof: async () => proof,
    blockHeader: async (h) => headers.get(h) ?? Promise.reject(new Error('unknown block')),
    blockHashAtHeight: async (h) => heights.get(h) ?? Promise.reject(new Error('unknown height')),
  };
  const entry: LedgerEntry = {
    txid: pay.txid, vout: 1, value: 150_000, address: ADDR, firstSeen: 0,
    blockHash: block.hash, height: 100, state: 'confirmed',
  };
  return { pay, proof, root, block, next, src, entry, headers, heights };
}

describe('header proof of work (CODE-12)', () => {
  it('parses the genesis header and checks its PoW at difficulty 1', () => {
    const h = parseHeader(GENESIS_HEADER);
    expect(h.hash).toBe(GENESIS_HASH);
    expect(h.bits).toBe(0x1d00ffff);
    expect(compactToTarget(h.bits)).toBe(DIFF1_TARGET);
    expect(checkHeaderPow(GENESIS_HEADER, DIFF1_TARGET)).toBeUndefined();
  });

  it('CODE-12: a header below the mainnet minimum difficulty is refused', () => {
    expect(checkHeaderPow(GENESIS_HEADER, defaultMaxTarget('mainnet'))).toBe('nBits below the minimum difficulty');
  });

  it('CODE-12: a header that does not meet its own target is refused', () => {
    // Same header, nonce changed: hash no longer below the difficulty-1 target.
    const bad = GENESIS_HEADER.slice(0, 152) + '00000000';
    expect(checkHeaderPow(bad, DIFF1_TARGET)).toBe('hash does not meet target');
  });

  it('rejects negative and zero compact targets', () => {
    expect(compactToTarget(0x1d80ffff)).toBeUndefined();
    expect(compactToTarget(0x01000000)).toBeUndefined();
  });
});

describe('raw tx and merkle checks (CODE-12, CHAIN-03)', () => {
  it('matches the output by scriptPubKey bytes and exact value', () => {
    const { pay } = fixture();
    expect(checkRawTxOutput(pay.hex, { txid: pay.txid, vout: 1, value: 150_000, address: ADDR }, 'mainnet')).toBeUndefined();
    expect(checkRawTxOutput(pay.hex, { txid: pay.txid, vout: 1, value: 150_001, address: ADDR }, 'mainnet')).toBe('output value differs');
    expect(checkRawTxOutput(pay.hex, { txid: pay.txid, vout: 0, value: 777, address: ADDR }, 'mainnet')).toBe('output script differs');
    expect(checkRawTxOutput(pay.hex, { txid: 'c'.repeat(64), vout: 1, value: 150_000, address: ADDR }, 'mainnet')).toBe('raw tx does not hash to txid');
    expect(checkRawTxOutput('zz', { txid: pay.txid, vout: 1, value: 1, address: ADDR }, 'mainnet')).toBe('raw tx does not parse');
  });

  it('strips the witness before hashing (segwit txid, not wtxid)', () => {
    const { pay } = fixture();
    const decoded = btc.RawTx.decode(Buffer.from(pay.hex, 'hex'));
    const withWitness = bytesToHex(btc.RawTx.encode({ ...decoded, segwitFlag: true, witnesses: [[new Uint8Array(71), new Uint8Array(33)]] }));
    expect(withWitness).not.toBe(pay.hex);
    expect(checkRawTxOutput(withWitness, { txid: pay.txid, vout: 1, value: 150_000, address: ADDR }, 'mainnet')).toBeUndefined();
  });

  it('computes the merkle root from an Electrum-style proof', () => {
    const { pay, proof, root } = fixture();
    expect(bytesToHex(merkleRootFromProof(pay.txid, proof))).toBe(bytesToHex(root));
    expect(bytesToHex(merkleRootFromProof(pay.txid, { ...proof, pos: 0 }))).not.toBe(bytesToHex(root));
  });
});

/** The verified chain as a test stub: block 100 (the fixture's block) and 101 on top. */
function chainOf(f: ReturnType<typeof fixture>, over: Partial<Awaited<ReturnType<AnchoredChain['lookup']>>> = {}): AnchoredChain {
  return {
    lookup: async (height) => ({
      tipHeight: 101,
      ...(height === 100 ? { header: { hash: f.block.hash, merkleRoot: bytesToHex(f.root) } } : {}),
      ...over,
    }),
  };
}

describe('verifyEntry on mainnet: anchored header chain (CODE-12, REV-04)', () => {
  const opts = (f: ReturnType<typeof fixture>, extra: Partial<VerifyOptions> = {}): VerifyOptions => ({
    network: 'mainnet', depth: 2, chain: chainOf(f), ...extra,
  });

  it('accepts a proven entry whose block is in the chain at the requested depth', async () => {
    const f = fixture();
    expect(await verifyEntry(f.src, f.entry, opts(f))).toEqual({ ok: true });
  });

  it('REV-04: mainnet verification needs the verified chain; the per-invoice header check is gone', async () => {
    const f = fixture();
    expect(await verifyEntry(f.src, f.entry, { network: 'mainnet', depth: 2 })).toEqual({ ok: false, reason: 'no verified header chain' });
    // Valid easy-difficulty headers, served by the source, are not enough on mainnet.
    expect(await verifyEntry(f.src, f.entry, { network: 'mainnet', depth: 2, maxTarget: EASY_MAX })).toEqual({ ok: false, reason: 'no verified header chain' });
  });

  it('CODE-12: refuses a fabricated value (JSON says more than the raw tx)', async () => {
    const f = fixture();
    expect(await verifyEntry(f.src, { ...f.entry, value: 300_000 }, opts(f))).toEqual({ ok: false, reason: 'output value differs' });
  });

  it('CODE-12: refuses a merkle proof that does not reach the header', async () => {
    const f = fixture();
    const src = { ...f.src, merkleProof: async () => ({ ...f.proof, pos: 0 }) };
    expect(await verifyEntry(src, f.entry, opts(f))).toEqual({ ok: false, reason: 'merkle proof does not match header' });
  });

  it('REV-04: a block that is not the chain\'s block at that height is refused (reorged or forged)', async () => {
    const f = fixture();
    const other = chainOf(f, { header: { hash: 'd'.repeat(64), merkleRoot: bytesToHex(f.root) } });
    expect(await verifyEntry(f.src, f.entry, opts(f, { chain: other }))).toEqual({ ok: false, reason: 'block is not in the best verified header chain' });
  });

  it('REV-04: a block the chain has not reached yet holds', async () => {
    const f = fixture();
    const behind: AnchoredChain = { lookup: async () => ({ tipHeight: 99 }) };
    expect(await verifyEntry(f.src, f.entry, opts(f, { chain: behind }))).toEqual({ ok: false, reason: 'block is not in the verified header chain yet' });
  });

  it('REV-04: depth is measured in the verified chain, not by the source', async () => {
    const f = fixture();
    expect(await verifyEntry(f.src, f.entry, opts(f, { depth: 3 }))).toEqual({ ok: false, reason: 'block is not deep enough in the verified header chain' });
    expect(await verifyEntry(f.src, f.entry, opts(f, { depth: 2, chain: chainOf(f, { tipHeight: 100 }) }))).toMatchObject({ ok: false });
  });

  it('REV-04: while the chain is on hold (sources disagree) nothing verifies, however deep', async () => {
    const f = fixture();
    const held = chainOf(f, { tipHeight: 500, holding: 'sources report different blocks at 480' });
    expect(await verifyEntry(f.src, f.entry, opts(f, { chain: held }))).toEqual({
      ok: false, reason: 'header chain on hold: sources report different blocks at 480',
    });
  });

  it('refuses an unconfirmed entry and a proof for another height', async () => {
    const f = fixture();
    const { blockHash: _b, height: _h, ...mempool } = f.entry;
    expect(await verifyEntry(f.src, mempool, opts(f))).toMatchObject({ ok: false, reason: 'entry is not confirmed' });
    const src = { ...f.src, merkleProof: async () => ({ ...f.proof, block_height: 99 }) };
    expect(await verifyEntry(src, f.entry, opts(f))).toMatchObject({ ok: false, reason: 'merkle proof is for another height' });
  });
});

describe('REV-05: the merkle proof must have the shape of a leaf (CVE-2017-12842 shape)', () => {
  it('depth is ceil(log2(txCount))', () => {
    expect([1, 2, 3, 4, 5, 8, 9, 2500, 4096, 4097].map(merkleDepth)).toEqual([0, 1, 2, 2, 3, 3, 4, 12, 12, 13]);
  });

  it('accepts exactly the right length and a position inside the block', () => {
    const f = fixture(); // 4 transactions, depth 2, position 1
    expect(checkMerkleShape(f.proof, 4)).toBeUndefined();
    expect(checkMerkleShape(f.proof, 3)).toBeUndefined(); // 3 txs is also depth 2
    expect(checkMerkleShape({ ...f.proof, pos: 3 }, 4)).toBeUndefined();
  });

  it('refuses a proof that is too short (an inner node posing as a transaction) or too long', () => {
    const f = fixture();
    expect(checkMerkleShape({ ...f.proof, merkle: f.proof.merkle.slice(0, 1) }, 4)).toMatch(/1 levels, a block of 4 transactions has 2/);
    expect(checkMerkleShape({ ...f.proof, merkle: [...f.proof.merkle, f.proof.merkle[0]!] }, 4)).toMatch(/3 levels/);
    expect(checkMerkleShape({ ...f.proof, merkle: [] }, 4)).toMatch(/0 levels/);
    expect(checkMerkleShape({ ...f.proof, pos: 4 }, 4)).toMatch(/outside the block/);
    expect(checkMerkleShape(f.proof, 0)).toMatch(/invalid/);
  });

  const opts = (f: ReturnType<typeof fixture>): VerifyOptions => ({ network: 'mainnet', depth: 2, chain: chainOf(f) });

  it('verifyEntry enforces it when the source reports the block size', async () => {
    const f = fixture();
    const ok = { ...f.src, blockTxCount: async () => 4 };
    expect(await verifyEntry(ok, f.entry, opts(f))).toEqual({ ok: true });
    // The source claims a big block: the 2-level proof cannot be a leaf of it.
    const big = { ...f.src, blockTxCount: async () => 5000 };
    expect(await verifyEntry(big, f.entry, opts(f))).toMatchObject({ ok: false, reason: expect.stringMatching(/2 levels, a block of 5000 transactions has 13/) });
    // The source claims a single-transaction block: only the coinbase has a zero-length proof.
    const single = { ...f.src, blockTxCount: async () => 1 };
    expect(await verifyEntry(single, f.entry, opts(f))).toMatchObject({ ok: false });
    // A failing count lookup is a source error (the caller tries the other source).
    const broken = { ...f.src, blockTxCount: async () => Promise.reject(new Error('503')) };
    await expect(verifyEntry(broken, f.entry, opts(f))).rejects.toThrow('503');
  });
});

describe('REV-28: a block below the checkpoint says why it cannot be checked', () => {
  it('uses the chain\'s reason instead of "not reached yet"', async () => {
    const f = fixture();
    const below: AnchoredChain = { lookup: async () => ({ tipHeight: 500, unverifiable: 'block is below the checkpoint; its headers are being fetched' }) };
    expect(await verifyEntry(f.src, f.entry, { network: 'mainnet', depth: 2, chain: below })).toEqual({
      ok: false, reason: 'block is below the checkpoint; its headers are being fetched',
    });
  });
});

describe('testnet and signet proof-of-work floor', () => {
  // Real signet block 333739 (nBits 0x1d14828b, difficulty about 0.049).
  const SIGNET_HEADER =
    '000000204821e2ea099bd33db7a1a76e0904f0f637fc136efb80058a6fb35b080a000000d3bac9e0cd3d27e88e99050e85b1bed227ee2c199da48c0efc22dd1266789d21bf03136b8b82141d37dae103';

  it('accepts a real signet header, which a difficulty-1 floor would refuse', () => {
    expect(SIGNET_POW_LIMIT).toBe(compactToTarget(0x1e0377ae));
    expect(checkHeaderPow(SIGNET_HEADER, defaultMaxTarget('testnet'))).toBeUndefined();
    expect(checkHeaderPow(SIGNET_HEADER, DIFF1_TARGET)).toBe('nBits below the minimum difficulty');
  });

  it('leaves the mainnet floor unchanged', () => {
    expect(defaultMaxTarget('mainnet')).toBe(maxTargetForDifficulty(MAINNET_MIN_DIFFICULTY));
    expect(checkHeaderPow(SIGNET_HEADER, defaultMaxTarget('mainnet'))).toBe('nBits below the minimum difficulty');
  });
});

describe('verifyEntry on testnet: explicitly unanchored (REV-13)', () => {
  const TADDR = btc.Address(btc.TEST_NETWORK).encode(btc.Address(btc.NETWORK).decode(ADDR));
  const opts = { network: 'testnet' as const, depth: 2, maxTarget: EASY_MAX };
  const entryFor = (f: ReturnType<typeof fixture>): LedgerEntry => ({ ...f.entry, address: TADDR });
  // Same output script as the mainnet fixture, so the same raw tx and merkle leaves apply.
  const srcFor = (f: ReturnType<typeof fixture>): ProofSource => f.src;

  it('keeps the old header checks (link, own target, minimum difficulty) and says nothing about the real chain', async () => {
    const f = fixture();
    const src = srcFor(f);
    expect(await verifyEntry(src, entryFor(f), opts)).toEqual({ ok: true });
  });

  it('CODE-12: the confirmation depth must be backed by linked headers', async () => {
    const f = fixture();
    const unlinked = mine('22'.repeat(32), new Uint8Array(32));
    const src = {
      ...srcFor(f),
      blockHashAtHeight: async () => unlinked.hash,
      blockHeader: async (h: string) => (h === unlinked.hash ? unlinked.hex : f.block.hex),
    };
    expect(await verifyEntry(src, entryFor(f), opts)).toEqual({ ok: false, reason: 'header at +1 does not link' });
  });

  it('CODE-12: refuses a block hash that is not the header hash, and headers below the floor', async () => {
    const f = fixture();
    const src = { ...srcFor(f), blockHeader: async () => f.next.hex };
    expect(await verifyEntry(src, entryFor(f), opts)).toMatchObject({ ok: false, reason: 'header does not hash to block hash' });
    expect(await verifyEntry(srcFor(f), entryFor(f), { network: 'testnet', depth: 1, maxTarget: compactToTarget(0x1d00ffff)! })).toMatchObject({
      ok: false, reason: 'nBits below the minimum difficulty',
    });
  });
});

describe('REV-38: verify per transaction, not per output', () => {
  /** One transaction with `n` outputs, all paying ADDR, in the same 4-tx block as the fixture. */
  function manyOutputs(n: number) {
    const tx = new btc.Transaction({ allowUnknownOutputs: true });
    tx.addInput({ txid: new Uint8Array(32).fill(9), index: 0 });
    for (let i = 0; i < n; i++) tx.addOutputAddress(ADDR, BigInt(1000 + i), btc.NETWORK);
    const raw = tx.unsignedTx;
    const txid = display(dsha(raw));
    const leaves = [dsha(new Uint8Array([1])), rev(Buffer.from(txid, 'hex')), dsha(new Uint8Array([3])), dsha(new Uint8Array([4]))];
    const pair = (a: Uint8Array, b: Uint8Array) => dsha(Uint8Array.from([...a, ...b]));
    const n23 = pair(leaves[2]!, leaves[3]!);
    const root = pair(pair(leaves[0]!, leaves[1]!), n23);
    const proof: MerkleProof = { block_height: 100, pos: 1, merkle: [display(leaves[0]!), display(n23)] };
    const block = mine('11'.repeat(32), root);
    const calls = { txHex: 0, merkleProof: 0, blockTxCount: 0, lookup: 0 };
    const src: ProofSource = {
      txHex: async () => (calls.txHex++, bytesToHex(raw)),
      merkleProof: async () => (calls.merkleProof++, proof),
      blockTxCount: async () => (calls.blockTxCount++, 4),
      blockHeader: async () => Promise.reject(new Error('unused')),
      blockHashAtHeight: async () => Promise.reject(new Error('unused')),
    };
    const chain: AnchoredChain = {
      lookup: async () => (calls.lookup++, { tipHeight: 101, header: { hash: block.hash, merkleRoot: bytesToHex(root) } }),
    };
    const entries: LedgerEntry[] = Array.from({ length: n }, (_, vout) => ({
      txid, vout, value: 1000 + vout, address: ADDR, firstSeen: 0, blockHash: block.hash, height: 100, state: 'confirmed' as const,
    }));
    return { src, chain, entries, calls, hex: bytesToHex(raw), txid };
  }

  it('300 outputs of one transaction cost one raw tx, one proof, one block size and one chain lookup', async () => {
    const f = manyOutputs(300);
    const r = await verifyTxEntries(f.src, f.entries, { network: 'mainnet', depth: 2, chain: f.chain });
    expect(r).toEqual({ ok: true });
    expect(f.calls).toEqual({ txHex: 1, merkleProof: 1, blockTxCount: 1, lookup: 1 });
  });

  it('every output is still checked: one wrong value or index fails the group', async () => {
    const f = manyOutputs(50);
    const lied = f.entries.map((e, i) => (i === 37 ? { ...e, value: e.value + 1 } : e));
    expect(await verifyTxEntries(f.src, lied, { network: 'mainnet', depth: 2, chain: f.chain })).toEqual({ ok: false, reason: 'output value differs' });
    const missing = [...f.entries, { ...f.entries[0]!, vout: 50 }];
    expect(await verifyTxEntries(f.src, missing, { network: 'mainnet', depth: 2, chain: f.chain })).toEqual({ ok: false, reason: 'output index out of range' });
  });

  it('refuses a group that is not one confirmed transaction, and an empty one', async () => {
    const f = manyOutputs(3);
    const opts = { network: 'mainnet' as const, depth: 2, chain: f.chain };
    expect(await verifyTxEntries(f.src, [], opts)).toEqual({ ok: false, reason: 'no entries to verify' });
    expect(await verifyTxEntries(f.src, [f.entries[0]!, { ...f.entries[1]!, txid: 'c'.repeat(64) }], opts)).toMatchObject({ ok: false, reason: 'entries do not share one confirmed transaction' });
    expect(await verifyTxEntries(f.src, [f.entries[0]!, { ...f.entries[1]!, height: 99 }], opts)).toMatchObject({ ok: false });
    const { blockHash: _b, ...unconfirmed } = f.entries[0]!;
    expect(await verifyTxEntries(f.src, [unconfirmed], opts)).toEqual({ ok: false, reason: 'entry is not confirmed' });
    expect(f.calls.txHex).toBe(0);
  });

  it('checkRawTxOutputs agrees with checkRawTxOutput on single outputs and decodes once for many', () => {
    const f = manyOutputs(1000);
    expect(checkRawTxOutputs(f.hex, f.txid, f.entries, 'mainnet')).toBeUndefined();
    expect(checkRawTxOutput(f.hex, f.entries[5]!, 'mainnet')).toBeUndefined();
    expect(checkRawTxOutputs(f.hex, 'd'.repeat(64), f.entries, 'mainnet')).toBe('raw tx does not hash to txid');
    expect(checkRawTxOutputs(f.hex, f.txid, [{ ...f.entries[0]!, address: 'bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g' }], 'mainnet')).toBe('output script differs');
    expect(checkRawTxOutputs('zz', f.txid, f.entries, 'mainnet')).toBe('raw tx does not parse');
  });
});
