import { describe, expect, it } from 'vitest';
import { createBase58check } from '@scure/base';
import { sha256 } from '@noble/hashes/sha2.js';
import { HDKey } from '@scure/bip32';
import {
  AddressTypeRequiredError,
  deriveAddress,
  DescriptorError,
  isBareXpub,
  parseWallet,
  previewBareXpub,
  PrivateKeyMaterialError,
} from '../src/descriptor';

const BIP84_ZPUB =
  'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs';
/** BIP86 test vector: account xpub m/86'/0'/0' and its first address. */
const BIP86_XPUB =
  'xpub6BgBgsespWvERF3LHQu6CnqdvfEvtMcQjYrcRzx53QJjSxarj2afYWcLteoGVky7D3UKDP9QyrLprQ3VCECoY49yfdDEHGCtMMj92pReUsQ';
const BIP86_ADDR0 = 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr';
const BIP84_ADDR0 = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';

const b58c = createBase58check(sha256);
function reversion(key: string, version: number): string {
  const bytes = Uint8Array.from(b58c.decode(key));
  bytes.set([(version >>> 24) & 0xff, (version >>> 16) & 0xff, (version >>> 8) & 0xff, version & 0xff], 0);
  return b58c.encode(bytes);
}
const BIP84_XPUB = reversion(BIP84_ZPUB, 0x0488b21e);
const BIP84_TPUB = reversion(BIP84_ZPUB, 0x043587cf);
const BIP84_YPUB = reversion(BIP84_ZPUB, 0x049d7cb2);

describe('REV-14: a bare xpub works again once the merchant picks the address type', () => {
  it('previews the first address of every supported type, matching what the wallet derives', () => {
    const p = previewBareXpub(BIP84_XPUB, { network: 'mainnet' })!;
    expect(p.network).toBe('mainnet');
    expect(p.choices.map((c) => c.scriptType)).toEqual(['p2wpkh', 'p2sh-p2wpkh', 'p2tr']);
    expect(p.choices[0]!.firstAddress).toBe(BIP84_ADDR0);
    expect(p.choices[1]!.firstAddress).toMatch(/^3/);
    expect(p.choices[2]!.firstAddress).toMatch(/^bc1p/);
    expect(new Set(p.choices.map((c) => c.firstAddress)).size).toBe(3);
    // Each preview is exactly the address the stored config would derive.
    for (const c of p.choices) {
      expect(deriveAddress(parseWallet(BIP84_XPUB, { network: 'mainnet', scriptType: c.scriptType }), 0)).toBe(c.firstAddress);
    }
  });

  it('matches the BIP86 test vector for taproot', () => {
    const p = previewBareXpub(BIP86_XPUB)!;
    expect(p.choices.find((c) => c.scriptType === 'p2tr')!.firstAddress).toBe(BIP86_ADDR0);
  });

  it('the picked type equals the explicit descriptor for it', () => {
    const picked = parseWallet(BIP84_XPUB, { scriptType: 'p2sh-p2wpkh' });
    const explicit = parseWallet(`sh(wpkh(${BIP84_XPUB}/0/*))`);
    expect(picked).toEqual(explicit);
    expect(parseWallet(BIP86_XPUB, { scriptType: 'p2tr' })).toEqual(parseWallet(`tr(${BIP86_XPUB})`));
  });

  it('a testnet tpub previews testnet addresses', () => {
    const p = previewBareXpub(BIP84_TPUB, { network: 'testnet' })!;
    expect(p.network).toBe('testnet');
    expect(p.choices[0]!.firstAddress).toMatch(/^tb1q/);
    expect(p.choices[2]!.firstAddress).toMatch(/^tb1p/);
  });

  it('without a picked type a bare xpub is still refused, with a typed error (never guessed)', () => {
    expect(() => parseWallet(BIP84_XPUB)).toThrow(AddressTypeRequiredError);
    expect(() => parseWallet(BIP84_XPUB)).toThrow(/bare xpub/);
    expect(() => parseWallet(BIP84_TPUB)).toThrow(AddressTypeRequiredError);
    expect(new AddressTypeRequiredError()).toBeInstanceOf(DescriptorError);
  });

  it('an unsupported pick is refused (legacy P2PKH is not supported)', () => {
    expect(() => parseWallet(BIP84_XPUB, { scriptType: 'p2pkh' as never })).toThrow(/unsupported address type/);
  });

  it('zpub/ypub and descriptors need no pick, and a conflicting pick is refused', () => {
    expect(previewBareXpub(BIP84_ZPUB)).toBeUndefined();
    expect(previewBareXpub(BIP84_YPUB)).toBeUndefined();
    expect(previewBareXpub(`wpkh(${BIP84_XPUB}/0/*)`)).toBeUndefined();
    expect(isBareXpub(BIP84_ZPUB)).toBe(false);
    expect(isBareXpub(BIP84_XPUB)).toBe(true);
    expect(parseWallet(BIP84_ZPUB).scriptType).toBe('p2wpkh');
    expect(parseWallet(BIP84_ZPUB, { scriptType: 'p2wpkh' }).scriptType).toBe('p2wpkh');
    expect(() => parseWallet(BIP84_ZPUB, { scriptType: 'p2tr' })).toThrow(/not p2tr/);
    expect(() => parseWallet(`wpkh(${BIP84_XPUB}/0/*)`, { scriptType: 'p2tr' })).toThrow(/not p2tr/);
  });

  it('keeps every other safety check: depth, network, private material', () => {
    const depth4 = HDKey.fromExtendedKey(BIP84_XPUB).deriveChild(0).publicExtendedKey;
    expect(() => previewBareXpub(depth4)).toThrow(/depth 3.*got depth 4/);
    expect(() => parseWallet(depth4, { scriptType: 'p2wpkh' })).toThrow(/depth 3/);
    expect(() => previewBareXpub(BIP84_TPUB, { network: 'mainnet' })).toThrow(/runs on mainnet/);
    expect(() => previewBareXpub(BIP84_XPUB, { network: 'testnet' })).toThrow(DescriptorError);
    const xprv = HDKey.fromMasterSeed(new Uint8Array(32).fill(3)).privateExtendedKey;
    expect(() => previewBareXpub(xprv)).toThrow(PrivateKeyMaterialError);
    expect(() => parseWallet(xprv, { scriptType: 'p2wpkh' })).toThrow(PrivateKeyMaterialError);
  });

  it('garbage is not a bare xpub', () => {
    expect(isBareXpub('hello')).toBe(false);
    expect(isBareXpub(`${BIP84_XPUB.slice(0, -2)}zz`)).toBe(false); // bad checksum
    expect(previewBareXpub('hello')).toBeUndefined();
  });
});
