import { createBase58check } from '@scure/base';
import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { sha256 } from '@noble/hashes/sha2.js';

/**
 * Output script types we can derive receive addresses for.
 * Crypto-agile by design: a new type (e.g. BIP-360 P2MR) is a new member here
 * plus one branch in `deriveAddress`.
 */
export type ScriptType = 'p2wpkh' | 'p2sh-p2wpkh' | 'p2tr';
export const DEFAULT_SCRIPT_TYPE: ScriptType = 'p2wpkh';
/** Every type `deriveAddress` supports, in the order the onboarding offers them. */
export const SCRIPT_TYPES: readonly ScriptType[] = ['p2wpkh', 'p2sh-p2wpkh', 'p2tr'];

export type Network = 'mainnet' | 'testnet';

/**
 * Watch-only wallet config as persisted. It holds ONLY the receive-branch
 * extended public key (account/0, depth = account depth + 1), never the account
 * xpub (no change branch, smaller blast radius: audit PRIV-01, PQ-01) and never
 * any private key material (audit ADDR-07).
 */
export interface OnchainWalletConfig {
  v: 1;
  scriptType: ScriptType;
  network: Network;
  /** Receive-branch xpub (mainnet) or tpub (testnet), standard version bytes. */
  receiveXpub: string;
  /** Key origin from the descriptor, e.g. "73c5da0a/84'/0'/0'", if given. */
  origin?: string;
}

interface VersionInfo {
  network: Network;
  /**
   * Script type implied by a SLIP-132 version (ypub/zpub/upub/vpub). Undefined
   * for xpub/tpub, which say nothing about the script type (BTCPay reads a
   * bare xpub as legacy P2PKH), so a bare xpub/tpub is refused as ambiguous.
   */
  impliedType?: ScriptType;
  privateVersion: number;
}

const PUBLIC_VERSIONS: Record<number, VersionInfo> = {
  0x0488b21e: { network: 'mainnet', privateVersion: 0x0488ade4 }, // xpub
  0x049d7cb2: { network: 'mainnet', impliedType: 'p2sh-p2wpkh', privateVersion: 0x049d7878 }, // ypub
  0x04b24746: { network: 'mainnet', impliedType: 'p2wpkh', privateVersion: 0x04b2430c }, // zpub
  0x043587cf: { network: 'testnet', privateVersion: 0x04358394 }, // tpub
  0x044a5262: { network: 'testnet', impliedType: 'p2sh-p2wpkh', privateVersion: 0x044a4e28 }, // upub
  0x045f1cf6: { network: 'testnet', impliedType: 'p2wpkh', privateVersion: 0x045f18bc }, // vpub
};

/** BIP-44 style purpose -> script type. 44' (legacy P2PKH) is not supported. */
const PURPOSE_TYPES: Record<number, ScriptType | null> = { 44: null, 49: 'p2sh-p2wpkh', 84: 'p2wpkh', 86: 'p2tr' };
/** Account-level keys sit at m/purpose'/coin'/account'. */
export const ACCOUNT_DEPTH = 3;
const PRIVATE_VERSIONS = new Set([
  ...Object.values(PUBLIC_VERSIONS).map((v) => v.privateVersion),
  0x0295b005, // Zprv (multisig)
  0x0295b43f, // Yprv
  0x02575048, // Vprv
  0x024285b5, // Uprv
]);
const STANDARD: Record<Network, { public: number; private: number }> = {
  mainnet: { public: 0x0488b21e, private: 0x0488ade4 },
  testnet: { public: 0x043587cf, private: 0x04358394 },
};

const base58check = createBase58check(sha256);

export class DescriptorError extends Error {
  override name = 'DescriptorError';
}

/** Thrown when the input contains anything that could spend. The input is never echoed. */
export class PrivateKeyMaterialError extends DescriptorError {
  override name = 'PrivateKeyMaterialError';
  constructor() {
    super(
      'Private key material is not accepted. Paste the public output descriptor or xpub/zpub ' +
        '(watch-only). If you pasted a private key, treat that wallet as exposed.',
    );
  }
}

function tryDecode(token: string): Uint8Array | undefined {
  try {
    return base58check.decode(token);
  } catch {
    return undefined;
  }
}

function versionOf(bytes: Uint8Array): number {
  return ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
}

/**
 * Reject anything that looks like private key material anywhere in the input:
 * extended private keys (xprv/tprv/yprv/zprv/...), WIF keys, raw 32-byte hex
 * keys, or hardened wildcard derivation (which needs a private key).
 */
export function assertNoPrivateKeyMaterial(input: string): void {
  if (/\b[xyztuvXYZTUV]prv[1-9A-HJ-NP-Za-km-z]/.test(input)) throw new PrivateKeyMaterialError();
  if (/(^|[^0-9a-fA-F])[0-9a-fA-F]{64}([^0-9a-fA-F]|$)/.test(input)) throw new PrivateKeyMaterialError();
  if (/\*['hH]/.test(input)) throw new PrivateKeyMaterialError();
  for (const token of input.match(/[1-9A-HJ-NP-Za-km-z]{50,120}/g) ?? []) {
    const bytes = tryDecode(token);
    if (!bytes) continue;
    if (bytes.length === 78 && PRIVATE_VERSIONS.has(versionOf(bytes))) throw new PrivateKeyMaterialError();
    // WIF: 0x80 (mainnet) / 0xef (testnet) + 32-byte key (+ 0x01 compression flag).
    if ((bytes.length === 33 || (bytes.length === 34 && bytes[33] === 0x01)) && (bytes[0] === 0x80 || bytes[0] === 0xef)) {
      throw new PrivateKeyMaterialError();
    }
  }
}

// --- Descriptor checksum (BIP-380) -------------------------------------------
const INPUT_CHARSET = "0123456789()[],'/*abcdefgh@:$%{}IJKLMNOPQRSTUVWXYZ&+-.;<=>?!^_|~ijklmnopqrstuvwxyzABCDEFGH`#\"\\ ";
const CHECKSUM_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATORS = [0xf5dee51989n, 0xa9fdca3312n, 0x1bab10e32dn, 0x3706b1677an, 0x644d626ffdn];

function polymod(c: bigint, val: number): bigint {
  const c0 = c >> 35n;
  let r = ((c & 0x7ffffffffn) << 5n) ^ BigInt(val);
  GENERATORS.forEach((g, i) => {
    if ((c0 >> BigInt(i)) & 1n) r ^= g;
  });
  return r;
}

/** BIP-380 descriptor checksum of `desc` (without the `#`). Undefined if `desc` has invalid characters. */
export function descriptorChecksum(desc: string): string | undefined {
  let c = 1n;
  let cls = 0;
  let clscount = 0;
  for (const ch of desc) {
    const pos = INPUT_CHARSET.indexOf(ch);
    if (pos === -1) return undefined;
    c = polymod(c, pos & 31);
    cls = cls * 3 + (pos >> 5);
    if (++clscount === 3) {
      c = polymod(c, cls);
      cls = 0;
      clscount = 0;
    }
  }
  if (clscount > 0) c = polymod(c, cls);
  for (let i = 0; i < 8; i++) c = polymod(c, 0);
  c ^= 1n;
  let out = '';
  for (let i = 0; i < 8; i++) out += CHECKSUM_CHARSET[Number((c >> BigInt(5 * (7 - i))) & 31n)];
  return out;
}

const KEY_EXPR = /^(?:\[([0-9a-fA-F]{8}(?:\/\d+['hH]?)*)\])?([1-9A-HJ-NP-Za-km-z]{100,120})((?:\/[^/]+)*)$/;

function parseKeyExpression(expr: string): { key: string; origin?: string } {
  const m = KEY_EXPR.exec(expr.trim());
  if (!m) throw new DescriptorError('unsupported key expression (single extended public key expected)');
  const [, origin, key, path] = m;
  // Only the receive branch is supported: no path (implies /0/*), /0/* or /<0;1>/*.
  if (path && path !== '/0/*' && path !== '/<0;1>/*') {
    throw new DescriptorError('unsupported derivation path (expected the receive branch /0/*)');
  }
  return origin ? { key: key!, origin } : { key: key! };
}

export interface ParseWalletOptions {
  /** The deployment's network. A key for another network is refused (CODE-09). */
  network?: Network;
  /**
   * The address type the merchant picked for a bare xpub/tpub, after seeing the
   * first address of each type (`previewBareXpub`). Only a bare xpub/tpub needs
   * it; for anything else it must agree with the type the input already says.
   */
  scriptType?: ScriptType;
}

/** A bare xpub/tpub was pasted without an address type. Carries nothing secret. */
export class AddressTypeRequiredError extends DescriptorError {
  override name = 'AddressTypeRequiredError';
  constructor() {
    super(
      'a bare xpub/tpub does not say which address type the wallet uses; pick the type your wallet shows for its ' +
        'first address, or paste the output descriptor (wpkh(...), sh(wpkh(...)) or tr(...)) or the zpub/ypub',
    );
  }
}

/**
 * Parse watch-only wallet input: a bare ypub/zpub (or testnet upub/vpub), or a
 * single-key descriptor `wpkh(...)`, `sh(wpkh(...))` or `tr(...)` with optional
 * key origin and `#checksum`. The key must be the account-level key (depth 3,
 * or the origin path's length when an origin is given); the returned config
 * holds only the derived receive branch.
 *
 * A bare xpub/tpub says nothing about the address type (BTCPay reads it as
 * legacy P2PKH, which is not supported here), so it is refused with
 * `AddressTypeRequiredError` unless `options.scriptType` carries the merchant's
 * explicit pick. Never guess it: the wrong type derives addresses the wallet
 * does not watch. Use `previewBareXpub` to let the merchant choose.
 *
 * Refused (CODE-09): a bare xpub/tpub without a picked type, a SLIP-132
 * version that conflicts with the descriptor wrapper, a key at the wrong depth,
 * an origin whose purpose or coin type conflicts with the script type or
 * network, a key for another network than `options.network`, and a wrong
 * checksum.
 */
export function parseWallet(input: string, options: ParseWalletOptions = {}): OnchainWalletConfig {
  assertNoPrivateKeyMaterial(input);
  let s = input.trim();
  const hash = s.lastIndexOf('#');
  if (hash !== -1) {
    const body = s.slice(0, hash);
    const sum = s.slice(hash + 1);
    if (!/^[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{8}$/.test(sum) || descriptorChecksum(body) !== sum) {
      throw new DescriptorError('descriptor checksum does not match');
    }
    s = body;
  }

  let scriptType: ScriptType | undefined;
  let inner = s;
  const wrappers: Array<[RegExp, ScriptType]> = [
    [/^sh\(wpkh\((.+)\)\)$/, 'p2sh-p2wpkh'],
    [/^wpkh\((.+)\)$/, 'p2wpkh'],
    [/^tr\((.+)\)$/, 'p2tr'],
  ];
  for (const [re, type] of wrappers) {
    const m = re.exec(s);
    if (m) {
      scriptType = type;
      inner = m[1]!;
      break;
    }
  }
  if (!scriptType && /^[a-z]+\(/.test(s)) {
    throw new DescriptorError('unsupported descriptor (wpkh, sh(wpkh) or single-key tr only)');
  }
  if (inner.includes(',')) throw new DescriptorError('multi-key descriptors are not supported');

  const { key, origin } = parseKeyExpression(inner);
  const bytes = tryDecode(key);
  if (!bytes || bytes.length !== 78) throw new DescriptorError('invalid extended public key');
  const version = versionOf(bytes);
  const info = PUBLIC_VERSIONS[version];
  if (!info) throw new DescriptorError(`unknown extended key version 0x${version.toString(16)}`);

  let account: HDKey;
  try {
    account = HDKey.fromExtendedKey(key, { public: version, private: info.privateVersion });
  } catch {
    throw new DescriptorError('invalid extended public key');
  }
  if (account.privateKey) throw new PrivateKeyMaterialError();

  if (options.network && info.network !== options.network) {
    throw new DescriptorError(`this deployment runs on ${options.network}; the key is for ${info.network}`);
  }
  if (!scriptType && !info.impliedType) {
    // A bare xpub/tpub: only the merchant's explicit pick can resolve it.
    if (!options.scriptType) throw new AddressTypeRequiredError();
    if (!SCRIPT_TYPES.includes(options.scriptType)) throw new DescriptorError('unsupported address type');
    scriptType = options.scriptType;
  }
  if (scriptType && info.impliedType && scriptType !== info.impliedType) {
    throw new DescriptorError(`the key's version implies ${info.impliedType} but the descriptor is ${scriptType}`);
  }
  const type: ScriptType = scriptType ?? info.impliedType!;
  if (options.scriptType && options.scriptType !== type) {
    throw new DescriptorError(`the wallet is ${type}, not ${options.scriptType}`);
  }
  checkDepthAndOrigin(account.depth, origin, type, info.network);

  const receive = account.deriveChild(0);
  const receiveXpub = new HDKey({
    versions: STANDARD[info.network],
    depth: receive.depth,
    index: receive.index,
    parentFingerprint: receive.parentFingerprint,
    chainCode: receive.chainCode!,
    publicKey: receive.publicKey!,
  }).publicExtendedKey;

  const config: OnchainWalletConfig = {
    v: 1,
    scriptType: type,
    network: info.network,
    receiveXpub,
  };
  if (origin) config.origin = origin;
  return config;
}

function checkDepthAndOrigin(depth: number, origin: string | undefined, type: ScriptType, network: Network): void {
  const path = origin ? origin.split('/').slice(1) : undefined;
  const expected = path ? path.length : ACCOUNT_DEPTH;
  if (depth !== expected) {
    throw new DescriptorError(
      `expected the account-level key (depth ${expected}${path ? ', the origin path length' : ''}), got depth ${depth}`,
    );
  }
  // M-09: a bare fingerprint origin gives an expected depth of 0, which would let the master key through.
  // Wallets do not scan addresses derived straight from it.
  if (depth === 0) throw new DescriptorError('a master public key (depth 0) is not accepted; use the account-level key');
  if (!path || path.length < 2) return;
  const [purposeStep, coinStep] = path as [string, string];
  const hardened = (p: string) => /['hH]$/.test(p);
  const num = (p: string) => Number(p.replace(/['hH]$/, ''));
  if (hardened(purposeStep) && num(purposeStep) in PURPOSE_TYPES) {
    const purposeType = PURPOSE_TYPES[num(purposeStep)];
    if (purposeType === null) throw new DescriptorError('legacy P2PKH (BIP44) wallets are not supported');
    if (purposeType !== type) {
      throw new DescriptorError(`origin purpose ${num(purposeStep)}' is for ${purposeType}, but the descriptor is ${type}`);
    }
  }
  if (hardened(coinStep)) {
    const coin = num(coinStep);
    const want = network === 'mainnet' ? 0 : 1;
    if (coin !== want) throw new DescriptorError(`origin coin type ${coin}' does not match a ${network} key`);
  }
}

/** A choice offered for a bare xpub/tpub: the first address of that address type. */
export interface AddressTypeChoice {
  scriptType: ScriptType;
  /** What wallets call it, to match against what the merchant's wallet shows. */
  label: string;
  /** Address at index 0 of the receive branch (path <account>/0/0). */
  firstAddress: string;
}

export interface BarePreview {
  network: Network;
  choices: AddressTypeChoice[];
}

const TYPE_LABELS: Record<ScriptType, string> = {
  p2wpkh: 'Native SegWit (bc1q... / tb1q...)',
  'p2sh-p2wpkh': 'Nested SegWit (3... / 2...)',
  p2tr: 'Taproot (bc1p... / tb1p...)',
};

/**
 * Whether `input` is a lone xpub/tpub, the only input whose address type is not
 * implied. A key origin prefix (`[fingerprint/84'/0'/0']xpub...`, what Sparrow
 * and others export) is accepted (REV-23).
 */
export function isBareXpub(input: string): boolean {
  assertNoPrivateKeyMaterial(input);
  const s = input.trim().replace(/^\[[0-9a-fA-F]{8}(?:\/\d+['hH]?)*\]/, '');
  if (!/^[1-9A-HJ-NP-Za-km-z]{100,120}$/.test(s)) return false;
  const bytes = tryDecode(s);
  if (!bytes || bytes.length !== 78) return false;
  const info = PUBLIC_VERSIONS[versionOf(bytes)];
  return info !== undefined && info.impliedType === undefined;
}

/**
 * For a bare xpub/tpub: the first receive address of every address type the
 * code supports, so the merchant can pick the one their wallet shows as its
 * first address. Returns undefined when the input is not a bare xpub/tpub
 * (zpub/ypub and descriptors already say their type). Throws a
 * `DescriptorError` if the key itself is not acceptable (wrong depth, wrong
 * network, private material), exactly as `parseWallet` would.
 *
 * Legacy P2PKH is not offered: it is not supported (ADR 0003).
 */
export function previewBareXpub(input: string, options: Pick<ParseWalletOptions, 'network'> = {}): BarePreview | undefined {
  if (!isBareXpub(input)) return undefined;
  const choices: AddressTypeChoice[] = [];
  let network: Network | undefined;
  let firstError: DescriptorError | undefined;
  for (const scriptType of SCRIPT_TYPES) {
    try {
      const config = parseWallet(input, { ...options, scriptType });
      network = config.network;
      choices.push({ scriptType, label: TYPE_LABELS[scriptType], firstAddress: deriveAddress(config, 0) });
    } catch (err) {
      // A key origin can rule out types (purpose 84' is not taproot): offer the rest.
      if (!(err instanceof DescriptorError)) throw err;
      firstError ??= err;
    }
  }
  if (choices.length === 0 || network === undefined) throw firstError ?? new DescriptorError('invalid extended public key');
  return { network, choices };
}

/** Serialize for (encrypted) storage. Contains only the receive-branch xpub. */
export function serializeWallet(config: OnchainWalletConfig): string {
  return JSON.stringify(config);
}

/** Load a stored config, re-validating that it holds no private material. */
export function loadWallet(json: string): OnchainWalletConfig {
  assertNoPrivateKeyMaterial(json);
  const c = JSON.parse(json) as Partial<OnchainWalletConfig>;
  if (c.v !== 1 || !c.receiveXpub || !c.network || !c.scriptType) {
    throw new DescriptorError('invalid stored wallet config');
  }
  const config: OnchainWalletConfig = { v: 1, scriptType: c.scriptType, network: c.network, receiveXpub: c.receiveXpub };
  if (c.origin) config.origin = c.origin;
  receiveKey(config);
  return config;
}

function receiveKey(config: OnchainWalletConfig): HDKey {
  try {
    return HDKey.fromExtendedKey(config.receiveXpub, STANDARD[config.network]);
  } catch {
    throw new DescriptorError('invalid receive-branch key');
  }
}

/** Derive the receive address at `index` (path <account>/0/index). */
export function deriveAddress(config: OnchainWalletConfig, index: number): string {
  if (!Number.isInteger(index) || index < 0 || index >= 0x80000000) {
    throw new DescriptorError('index must be an integer in [0, 2^31)');
  }
  const pubkey = receiveKey(config).deriveChild(index).publicKey;
  if (!pubkey) throw new DescriptorError('derivation failed');
  const net = config.network === 'mainnet' ? btc.NETWORK : btc.TEST_NETWORK;

  let address: string | undefined;
  switch (config.scriptType) {
    case 'p2wpkh':
      address = btc.p2wpkh(pubkey, net).address;
      break;
    case 'p2sh-p2wpkh':
      address = btc.p2sh(btc.p2wpkh(pubkey, net), net).address;
      break;
    case 'p2tr':
      address = btc.p2tr(pubkey.slice(1), undefined, net).address;
      break;
    default: {
      const never: never = config.scriptType;
      throw new DescriptorError(`unsupported script type ${String(never)}`);
    }
  }
  if (!address) throw new DescriptorError('address encoding failed');
  return address;
}
