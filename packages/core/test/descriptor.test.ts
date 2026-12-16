import { describe, expect, it } from 'vitest';
import { createBase58check } from '@scure/base';
import { sha256 } from '@noble/hashes/sha2.js';
import { HDKey } from '@scure/bip32';
import {
  deriveAddress,
  descriptorChecksum,
  DescriptorError,
  loadWallet,
  parseWallet,
  PrivateKeyMaterialError,
  serializeWallet,
} from '../src/descriptor';

// BIP84 test vector, mnemonic "abandon x11 about", account 0 (m/84'/0'/0').
// Source: https://github.com/bitcoin/bips/blob/master/bip-0084.mediawiki
const BIP84_ZPUB =
  'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs';
const BIP84_ZPRV =
  'zprvAdG4iTXWBoARxkkzNpNh8r6Qag3irQB8PzEMkAFeTRXxHpbF9z4QgEvBRmfvqWvGp42t42nvgGpNgYSJA9iefm1yYNZKEm7z6qUWCroSQnE';
const BIP84_WIF_0 = 'KyZpNDKnfs94vbrwhJneDi77V6jF64PWPF8x5cdJb8ifgg2DUc9d';

// BIP86 test vector, same mnemonic, account 0 (m/86'/0'/0').
// Source: https://github.com/bitcoin/bips/blob/master/bip-0086.mediawiki
const BIP86_XPUB =
  'xpub6BgBgsespWvERF3LHQu6CnqdvfEvtMcQjYrcRzx53QJjSxarj2afYWcLteoGVky7D3UKDP9QyrLprQ3VCECoY49yfdDEHGCtMMj92pReUsQ';

const b58c = createBase58check(sha256);
function reversion(key: string, version: number): string {
  const bytes = Uint8Array.from(b58c.decode(key));
  bytes.set([(version >>> 24) & 0xff, (version >>> 16) & 0xff, (version >>> 8) & 0xff, version & 0xff], 0);
  return b58c.encode(bytes);
}
const BIP84_XPUB = reversion(BIP84_ZPUB, 0x0488b21e);
const BIP84_XPRV = reversion(BIP84_ZPRV, 0x0488ade4);
const BIP84_TPRV = reversion(BIP84_ZPRV, 0x04358394);

describe('BIP84 (zpub, p2wpkh)', () => {
  const cfg = parseWallet(BIP84_ZPUB);

  it('parses a bare zpub as mainnet p2wpkh', () => {
    expect(cfg.scriptType).toBe('p2wpkh');
    expect(cfg.network).toBe('mainnet');
  });

  it('derives the official first and second receive addresses', () => {
    expect(deriveAddress(cfg, 0)).toBe('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu');
    expect(deriveAddress(cfg, 1)).toBe('bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g');
  });

  it('accepts the same key as a wpkh() descriptor with origin and checksum', () => {
    const d = parseWallet(`wpkh([73c5da0a/84'/0'/0']${BIP84_XPUB}/0/*)`);
    expect(d.scriptType).toBe('p2wpkh');
    expect(d.origin).toBe("73c5da0a/84'/0'/0'");
    expect(deriveAddress(d, 0)).toBe('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu');
    const multipath = `wpkh(${BIP84_XPUB}/<0;1>/*)`;
    expect(deriveAddress(parseWallet(`${multipath}#${descriptorChecksum(multipath)}`), 1)).toBe(
      'bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g',
    );
  });
});

describe('stores only the receive branch', () => {
  const cfg = parseWallet(BIP84_ZPUB);
  const stored = serializeWallet(cfg);

  it('persists the receive-branch xpub at account depth + 1', () => {
    const account = HDKey.fromExtendedKey(BIP84_XPUB);
    const receive = HDKey.fromExtendedKey(cfg.receiveXpub);
    expect(account.depth).toBe(3);
    expect(receive.depth).toBe(4);
    expect(receive.index).toBe(0);
    expect(cfg.receiveXpub.startsWith('xpub')).toBe(true);
  });

  it('never persists the account xpub in any encoding', () => {
    expect(stored).not.toContain(BIP84_ZPUB);
    expect(stored).not.toContain(BIP84_XPUB);
    expect(Object.keys(JSON.parse(stored)).sort()).toEqual(['network', 'receiveXpub', 'scriptType', 'v']);
  });

  it('round-trips through storage and still derives the official addresses', () => {
    const loaded = loadWallet(stored);
    expect(deriveAddress(loaded, 0)).toBe('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu');
    expect(deriveAddress(loaded, 1)).toBe('bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g');
  });

  it('loadWallet rejects stored configs with private material', () => {
    const bad = JSON.stringify({ v: 1, scriptType: 'p2wpkh', network: 'mainnet', receiveXpub: BIP84_XPRV });
    expect(() => loadWallet(bad)).toThrow(PrivateKeyMaterialError);
  });
});

describe('BIP86 (tr descriptor)', () => {
  it('derives the official first receive address', () => {
    const cfg = parseWallet(`tr(${BIP86_XPUB}/0/*)`);
    expect(cfg.scriptType).toBe('p2tr');
    expect(deriveAddress(cfg, 0)).toBe('bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr');
  });
});

describe('other key types', () => {
  it('ypub implies nested segwit (p2sh-p2wpkh)', () => {
    const cfg = parseWallet(reversion(BIP84_ZPUB, 0x049d7cb2));
    expect(cfg.scriptType).toBe('p2sh-p2wpkh');
    expect(deriveAddress(cfg, 0)).toMatch(/^3/);
  });

  it('vpub derives testnet addresses and stores a tpub', () => {
    const cfg = parseWallet(reversion(BIP84_ZPUB, 0x045f1cf6));
    expect(cfg.network).toBe('testnet');
    expect(cfg.receiveXpub.startsWith('tpub')).toBe(true);
    expect(deriveAddress(cfg, 0)).toMatch(/^tb1q/);
  });
});

describe('rejects private key material', () => {
  const cases: Array<[string, string]> = [
    ['zprv', BIP84_ZPRV],
    ['xprv', BIP84_XPRV],
    ['tprv', BIP84_TPRV],
    ['WIF', BIP84_WIF_0],
    ['descriptor with xprv', `wpkh([73c5da0a/84'/0'/0']${BIP84_XPRV}/0/*)`],
    ['descriptor with WIF', `wpkh(${BIP84_WIF_0})`],
    ['descriptor with raw hex key', `wpkh(${'1f'.repeat(32)})`],
    ['tr descriptor with tprv', `tr(${BIP84_TPRV}/0/*)`],
    ['hardened wildcard', `wpkh(${BIP84_XPUB}/0/*')`],
  ];
  for (const [name, input] of cases) {
    it(name, () => {
      let err: unknown;
      try {
        parseWallet(input);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(PrivateKeyMaterialError);
      // The secret is never echoed back.
      expect((err as Error).message).not.toContain(input);
      expect((err as Error).message).toMatch(/not accepted/);
    });
  }
});

describe('other rejections', () => {
  it('refuses non-receive paths and multisig', () => {
    expect(() => parseWallet(`wpkh(${BIP84_ZPUB}/1/*)`)).toThrow(DescriptorError);
    expect(() => parseWallet(`wsh(multi(1,${BIP84_ZPUB}/0/*))`)).toThrow(DescriptorError);
  });
  it('refuses garbage and bad indexes', () => {
    expect(() => parseWallet('not a key')).toThrow(DescriptorError);
    const cfg = parseWallet(BIP84_ZPUB);
    expect(() => deriveAddress(cfg, -1)).toThrow(DescriptorError);
    expect(() => deriveAddress(cfg, 2 ** 31)).toThrow(DescriptorError);
  });
});
