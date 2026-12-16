/**
 * Verification of a message signed by a bitcoin address (wallet change approval, ADDR-01; ADR 0011).
 *
 * Two formats are accepted, chosen by the shape of the base64 signature:
 *
 * - **BIP-322 "simple"** (a serialized witness stack) for P2WPKH and P2TR addresses. The verifier builds the
 *   BIP-322 `to_spend` / `to_sign` virtual transactions and checks the witness against the address script:
 *   BIP-143 ECDSA for P2WPKH (SIGHASH_ALL), BIP-341 key-path Schnorr for P2TR (SIGHASH_DEFAULT or ALL).
 *   Script-path spends, P2SH and multisig are not accepted (the stores' wallets are single-key P2WPKH,
 *   P2SH-P2WPKH or P2TR descriptors).
 *
 * - **Legacy `signmessage`** (65-byte recoverable ECDSA over "Bitcoin Signed Message:\n", Bitcoin Core,
 *   Electrum, BIP-137 hardware wallets) for P2WPKH and P2SH-P2WPKH (and P2PKH). Most hardware wallets and
 *   Electrum sign only this way, so refusing it would push most merchants to the weaker email fallback. Its
 *   header byte only HINTS at the address type (Electrum uses the P2PKH range for segwit addresses), so the
 *   header is not trusted: the public key recovered from the signature must hash to the expected address of
 *   the expected type, compressed keys only for segwit. That is what proves control of the address. Legacy
 *   signatures cannot sign for P2TR, which needs BIP-322.
 *
 * Pure and dependency-light: @noble/curves for secp256k1, @noble/hashes, @scure/btc-signer for address decoding.
 */
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { base64 } from '@scure/base';
import * as btc from '@scure/btc-signer';
import type { Network } from './descriptor';

export type SignatureFormat = 'bip322-simple' | 'legacy';
export type SignatureCheck = { ok: true; format: SignatureFormat } | { ok: false; reason: string };

const hash160 = (b: Uint8Array) => ripemd160(sha256(b));
const dsha256 = (b: Uint8Array) => sha256(sha256(b));
const taggedHash = (tag: string, ...msg: Uint8Array[]) => {
  const t = sha256(utf8ToBytes(tag));
  return sha256(concatBytes(t, t, ...msg));
};
const u32le = (n: number) => Uint8Array.of(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff);
const u64le0 = () => new Uint8Array(8);
function varint(n: number): Uint8Array {
  if (n < 0xfd) return Uint8Array.of(n);
  if (n <= 0xffff) return Uint8Array.of(0xfd, n & 0xff, n >> 8);
  return concatBytes(Uint8Array.of(0xfe), u32le(n));
}
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** BIP-322 message hash: tagged hash "BIP0322-signed-message". */
export const bip322MessageHash = (message: string): Uint8Array => taggedHash('BIP0322-signed-message', utf8ToBytes(message));

/** Legacy signmessage hash: double SHA-256 of the prefixed message. */
export function legacyMessageHash(message: string): Uint8Array {
  const prefix = utf8ToBytes('\x18Bitcoin Signed Message:\n');
  const m = utf8ToBytes(message);
  return dsha256(concatBytes(prefix, varint(m.length), m));
}

type Decoded = { type: 'wpkh'; hash: Uint8Array } | { type: 'tr'; pubkey: Uint8Array } | { type: 'sh'; hash: Uint8Array } | { type: 'pkh'; hash: Uint8Array };

function decodeAddress(address: string, network: Network): { decoded: Decoded; script: Uint8Array } | undefined {
  try {
    const decoded = btc.Address(network === 'mainnet' ? btc.NETWORK : btc.TEST_NETWORK).decode(address) as Decoded | { type: string };
    if (!['wpkh', 'tr', 'sh', 'pkh'].includes(decoded.type)) return undefined;
    return { decoded: decoded as Decoded, script: btc.OutScript.encode(decoded as never) };
  } catch {
    return undefined;
  }
}

/** The BIP-322 `to_spend` txid (internal byte order) for a message and the address script. */
export function bip322ToSpendTxid(message: string, scriptPubKey: Uint8Array): Uint8Array {
  const tx = concatBytes(
    u32le(0), // version
    varint(1),
    new Uint8Array(32), // prevout hash
    u32le(0xffffffff), // prevout index
    varint(34),
    Uint8Array.of(0x00, 0x20),
    bip322MessageHash(message),
    u32le(0), // sequence
    varint(1),
    u64le0(),
    varint(scriptPubKey.length),
    scriptPubKey,
    u32le(0), // locktime
  );
  return dsha256(tx);
}

function readWitness(bytes: Uint8Array): Uint8Array[] | undefined {
  let o = 0;
  const readVarint = (): number | undefined => {
    const first = bytes[o++];
    if (first === undefined) return undefined;
    if (first < 0xfd) return first;
    if (first === 0xfd) {
      if (o + 2 > bytes.length) return undefined;
      const v = bytes[o]! | (bytes[o + 1]! << 8);
      o += 2;
      return v;
    }
    return undefined; // larger items are never part of a single-key witness
  };
  const count = readVarint();
  if (count === undefined || count < 1 || count > 2) return undefined;
  const items: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const len = readVarint();
    if (len === undefined || o + len > bytes.length) return undefined;
    items.push(bytes.slice(o, o + len));
    o += len;
  }
  return o === bytes.length ? items : undefined;
}

// to_sign: one input spending to_spend:0 with sequence 0, one output of 0 sats to OP_RETURN, version 0, locktime 0.
const OP_RETURN_SCRIPT = Uint8Array.of(0x6a);
const toSignOutputs = () => concatBytes(u64le0(), varint(1), OP_RETURN_SCRIPT);

function p2wpkhSighash(toSpend: Uint8Array, pubkeyHash: Uint8Array): Uint8Array {
  const outpoint = concatBytes(toSpend, u32le(0));
  const scriptCode = concatBytes(Uint8Array.of(0x19, 0x76, 0xa9, 0x14), pubkeyHash, Uint8Array.of(0x88, 0xac));
  const preimage = concatBytes(
    u32le(0), // version
    dsha256(outpoint), // hashPrevouts
    dsha256(u32le(0)), // hashSequence
    outpoint,
    scriptCode,
    u64le0(), // amount
    u32le(0), // sequence
    dsha256(toSignOutputs()), // hashOutputs
    u32le(0), // locktime
    u32le(1), // SIGHASH_ALL
  );
  return dsha256(preimage);
}

function taprootSighash(toSpend: Uint8Array, scriptPubKey: Uint8Array, hashType: number): Uint8Array {
  const msg = concatBytes(
    Uint8Array.of(0x00), // epoch
    Uint8Array.of(hashType),
    u32le(0), // version
    u32le(0), // locktime
    sha256(concatBytes(toSpend, u32le(0))), // sha_prevouts
    sha256(u64le0()), // sha_amounts
    sha256(concatBytes(varint(scriptPubKey.length), scriptPubKey)), // sha_scriptpubkeys
    sha256(u32le(0)), // sha_sequences
    sha256(toSignOutputs()), // sha_outputs
    Uint8Array.of(0x00), // spend_type: key path, no annex
    u32le(0), // input index
  );
  return taggedHash('TapSighash', msg);
}

function verifyBip322Simple(decoded: Decoded, script: Uint8Array, message: string, witnessBytes: Uint8Array): SignatureCheck {
  const witness = readWitness(witnessBytes);
  if (!witness) return { ok: false, reason: 'not a BIP-322 simple signature' };
  const toSpend = bip322ToSpendTxid(message, script);
  if (decoded.type === 'wpkh') {
    if (witness.length !== 2) return { ok: false, reason: 'a P2WPKH signature has a signature and a public key' };
    const [sig, pubkey] = witness as [Uint8Array, Uint8Array];
    if (pubkey.length !== 33 || !equal(hash160(pubkey), decoded.hash)) return { ok: false, reason: 'the public key does not belong to this address' };
    if (sig.length < 9 || sig[sig.length - 1] !== 0x01) return { ok: false, reason: 'only SIGHASH_ALL signatures are accepted' };
    try {
      const ok = secp256k1.verify(sig.slice(0, -1), p2wpkhSighash(toSpend, decoded.hash), pubkey, { lowS: false, format: 'der', prehash: false });
      return ok ? { ok: true, format: 'bip322-simple' } : { ok: false, reason: 'signature does not verify' };
    } catch {
      return { ok: false, reason: 'malformed signature' };
    }
  }
  if (decoded.type === 'tr') {
    if (witness.length !== 1) return { ok: false, reason: 'only key-path Taproot signatures are accepted' };
    const sig = witness[0]!;
    let hashType = 0x00;
    if (sig.length === 65) {
      hashType = sig[64]!;
      if (hashType !== 0x01) return { ok: false, reason: 'only SIGHASH_DEFAULT or SIGHASH_ALL signatures are accepted' };
    } else if (sig.length !== 64) return { ok: false, reason: 'malformed Schnorr signature' };
    try {
      const ok = schnorr.verify(sig.slice(0, 64), taprootSighash(toSpend, script, hashType), decoded.pubkey);
      return ok ? { ok: true, format: 'bip322-simple' } : { ok: false, reason: 'signature does not verify' };
    } catch {
      return { ok: false, reason: 'malformed signature' };
    }
  }
  return { ok: false, reason: 'BIP-322 simple signatures are accepted for P2WPKH and P2TR addresses; sign with the legacy format' };
}

function verifyLegacy(decoded: Decoded, message: string, sig: Uint8Array): SignatureCheck {
  const header = sig[0]!;
  if (header < 27 || header > 42) return { ok: false, reason: 'unknown signature header' };
  if (decoded.type === 'tr') return { ok: false, reason: 'Taproot addresses need a BIP-322 signature' };
  const recovery = (header - 27) & 3;
  const compressed = header >= 31;
  let pubkey: Uint8Array;
  try {
    // noble-curves 2.x: 'recovered' is [recovery byte, r, s]; the message is already hashed, so no prehash.
    const recovered = secp256k1.recoverPublicKey(concatBytes(Uint8Array.of(recovery), sig.slice(1)), legacyMessageHash(message), { prehash: false });
    pubkey = secp256k1.Point.fromBytes(recovered).toBytes(compressed);
  } catch {
    return { ok: false, reason: 'malformed signature' };
  }
  let matches = false;
  if (decoded.type === 'wpkh') matches = compressed && equal(hash160(pubkey), decoded.hash);
  else if (decoded.type === 'sh') matches = compressed && equal(hash160(concatBytes(Uint8Array.of(0x00, 0x14), hash160(pubkey))), decoded.hash);
  else if (decoded.type === 'pkh') matches = equal(hash160(pubkey), decoded.hash);
  return matches ? { ok: true, format: 'legacy' } : { ok: false, reason: 'the signature was not made by this address' };
}

/**
 * Verify `signature` (base64) over `message` by `address` on `network`. Never throws.
 * A 65-byte signature is read as legacy signmessage, anything else as BIP-322 simple.
 */
export function verifyMessageSignature(input: { address: string; message: string; signature: string; network: Network }): SignatureCheck {
  const target = decodeAddress(input.address.trim(), input.network);
  if (!target) return { ok: false, reason: 'unsupported or invalid address' };
  const raw = input.signature.replace(/\s+/g, '');
  if (raw.length === 0 || raw.length > 2000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return { ok: false, reason: 'the signature must be base64' };
  let bytes: Uint8Array;
  try {
    bytes = base64.decode(raw);
  } catch {
    return { ok: false, reason: 'the signature must be base64' };
  }
  if (bytes.length === 65 && bytes[0]! >= 27 && bytes[0]! <= 42) return verifyLegacy(target.decoded, input.message, bytes);
  return verifyBip322Simple(target.decoded, target.script, input.message, bytes);
}
