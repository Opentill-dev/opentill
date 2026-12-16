import { describe, expect, it } from 'vitest';
import { createBase58check } from '@scure/base';
import { sha256 } from '@noble/hashes/sha2.js';
import { HDKey } from '@scure/bip32';
import { deriveAddress, descriptorChecksum, DescriptorError, parseWallet, previewBareXpub } from '../src/descriptor';

const BIP84_ZPUB =
  'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs';
const BIP86_XPUB =
  'xpub6BgBgsespWvERF3LHQu6CnqdvfEvtMcQjYrcRzx53QJjSxarj2afYWcLteoGVky7D3UKDP9QyrLprQ3VCECoY49yfdDEHGCtMMj92pReUsQ';
const b58c = createBase58check(sha256);
function reversion(key: string, version: number): string {
  const bytes = Uint8Array.from(b58c.decode(key));
  bytes.set([(version >>> 24) & 0xff, (version >>> 16) & 0xff, (version >>> 8) & 0xff, version & 0xff], 0);
  return b58c.encode(bytes);
}
const BIP84_XPUB = reversion(BIP84_ZPUB, 0x0488b21e);
const BIP84_YPUB = reversion(BIP84_ZPUB, 0x049d7cb2);
const BIP84_VPUB = reversion(BIP84_ZPUB, 0x045f1cf6);
const withSum = (d: string) => `${d}#${descriptorChecksum(d)}`;
/** The account key's receive child (depth 4) and its parent's parent (depth 2), as xpubs. */
const account = HDKey.fromExtendedKey(BIP84_XPUB);
const DEPTH4 = account.deriveChild(0).publicExtendedKey;

describe('descriptor checksum (BIP-380)', () => {
  it('matches the BIP-380 test vector', () => {
    expect(descriptorChecksum('raw(deadbeef)')).toBe('89f8spxm');
  });

  it('CODE-09: a wrong checksum is refused, a right one accepted', () => {
    const d = `wpkh([73c5da0a/84'/0'/0']${BIP84_XPUB}/0/*)`;
    expect(parseWallet(withSum(d)).scriptType).toBe('p2wpkh');
    expect(() => parseWallet(`${d}#abcdefgh`)).toThrow(/checksum/);
    expect(() => parseWallet(`${d}#ABC`)).toThrow(/checksum/);
  });
});

describe('CODE-09: descriptor parser strictness', () => {
  it('CODE-09: refuses a depth-4 (receive-level) key', () => {
    expect(() => parseWallet(`wpkh(${DEPTH4}/0/*)`)).toThrow(/depth 3.*got depth 4/);
  });

  it('CODE-09: refuses a depth-0 (master) key', () => {
    const master = HDKey.fromMasterSeed(new Uint8Array(32).fill(7)).publicExtendedKey;
    expect(() => parseWallet(`wpkh(${master}/0/*)`)).toThrow(/got depth 0/);
  });

  it('M-09: refuses a master key behind a fingerprint-only origin, in every form', () => {
    const master = HDKey.fromMasterSeed(new Uint8Array(32).fill(7)).publicExtendedKey;
    for (const input of [`wpkh([73c5da0a]${master}/0/*)`, `sh(wpkh([73c5da0a]${master}))`, `tr([73c5da0a]${master}/<0;1>/*)`]) {
      expect(() => parseWallet(input), input).toThrow(/master public key/);
    }
    expect(() => parseWallet(`[73c5da0a]${master}`, { scriptType: 'p2wpkh' })).toThrow(/master public key/);
    expect(() => previewBareXpub(`[73c5da0a]${master}`)).toThrow(/master public key/);
    expect(() => parseWallet(`[73c5da0a]${reversion(master, 0x04b24746)}`)).toThrow(/master public key/); // zpub
  });

  it('M-09: account-level keys still parse, bare and with a full origin', () => {
    expect(parseWallet(BIP84_XPUB, { scriptType: 'p2wpkh' }).scriptType).toBe('p2wpkh');
    expect(parseWallet(`wpkh(${BIP84_XPUB}/0/*)`).scriptType).toBe('p2wpkh');
    expect(parseWallet(BIP84_ZPUB).scriptType).toBe('p2wpkh');
    expect(parseWallet(`[73c5da0a/84'/0'/0']${BIP84_ZPUB}`).origin).toBe("73c5da0a/84'/0'/0'");
    expect(previewBareXpub(`[73c5da0a/84'/0'/0']${BIP84_XPUB}`)!.choices.map((c) => c.scriptType)).toEqual(['p2wpkh']);
  });

  it('CODE-09: depth must equal the origin path length when an origin is given', () => {
    expect(() => parseWallet(`wpkh([73c5da0a/84'/0'/0'/0']${BIP84_XPUB}/0/*)`)).toThrow(/origin path length/);
  });

  it('CODE-09: refuses a SLIP-132 version that conflicts with the wrapper', () => {
    expect(() => parseWallet(`wpkh(${BIP84_YPUB}/0/*)`)).toThrow(/implies p2sh-p2wpkh/);
    expect(() => parseWallet(`tr(${BIP84_ZPUB}/0/*)`)).toThrow(/implies p2wpkh/);
    expect(() => parseWallet(`sh(wpkh(${BIP84_ZPUB}/0/*))`)).toThrow(/implies p2wpkh/);
    expect(parseWallet(`wpkh(${BIP84_ZPUB}/0/*)`).scriptType).toBe('p2wpkh');
  });

  it('CODE-09: refuses a bare xpub (script type ambiguous); BIP86 needs tr(...)', () => {
    expect(() => parseWallet(BIP86_XPUB)).toThrow(/bare xpub/);
    expect(() => parseWallet(BIP84_XPUB)).toThrow(/bare xpub/);
    expect(parseWallet(`tr(${BIP86_XPUB})`).scriptType).toBe('p2tr');
  });

  it('CODE-09: origin purpose must match the script type', () => {
    expect(() => parseWallet(`tr([73c5da0a/84'/0'/0']${BIP86_XPUB}/0/*)`)).toThrow(/purpose 84/);
    expect(() => parseWallet(`wpkh([73c5da0a/44'/0'/0']${BIP84_XPUB}/0/*)`)).toThrow(/legacy/);
  });

  it("CODE-09: origin coin type must match the key's network", () => {
    expect(() => parseWallet(`wpkh([73c5da0a/84'/1'/0']${BIP84_XPUB}/0/*)`)).toThrow(/coin type 1'/);
    expect(() => parseWallet(`wpkh([73c5da0a/84h/1h/0h]${BIP84_XPUB}/0/*)`)).toThrow(/coin type 1'/);
  });

  it("CODE-09: the key's network must match the deployment's network", () => {
    expect(() => parseWallet(BIP84_VPUB, { network: 'mainnet' })).toThrow(/runs on mainnet; the key is for testnet/);
    expect(() => parseWallet(BIP84_ZPUB, { network: 'testnet' })).toThrow(DescriptorError);
    expect(parseWallet(BIP84_ZPUB, { network: 'mainnet' }).network).toBe('mainnet');
    expect(deriveAddress(parseWallet(BIP84_VPUB, { network: 'testnet' }), 0)).toMatch(/^tb1q/);
  });
});
