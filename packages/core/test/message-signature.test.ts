// Message signatures for wallet change approval (ADDR-01, ADR 0011): BIP-322 test vectors from the BIP,
// and legacy signmessage made with a known key.
import { describe, expect, it } from 'vitest';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex, concatBytes } from '@noble/hashes/utils.js';
import { base64 } from '@scure/base';
import * as btc from '@scure/btc-signer';
import { bip322MessageHash, legacyMessageHash, verifyMessageSignature } from '../src/message-signature';

// BIP-322 "Test vectors": key L3VFeEujGtevx9w18HD1fhRbCH67Az2dpCymeRE1SoPK6XQtaN2k.
const P2WPKH = 'bc1q9vza2e8x573nczrlzms0wvx3gsqjx7vavgkx0l';
const P2TR = 'bc1ppv609nr0vr25u07u95waq5lucwfm6tde4nydujnu8npg4q75mr5sxq8lt3';
const SIG_EMPTY = 'AkcwRAIgM2gBAQqvZX15ZiysmKmQpDrG83avLIT492QBzLnQIxYCIBaTpOaD20qRlEylyxFSeEA2ba9YOixpX8z46TSDtS40ASECx/EgAxlkQpQ9hYjgGu6EBCPMVPwVIVJqO4XCsMvViHI=';
const SIG_HELLO = 'AkcwRAIgZRfIY3p7/DoVTty6YZbWS71bc5Vct9p9Fia83eRmw2QCICK/ENGfwLtptFluMGs2KsqoNSk89pO7F29zJLUx9a/sASECx/EgAxlkQpQ9hYjgGu6EBCPMVPwVIVJqO4XCsMvViHI=';
const SIG_HELLO_ALT = 'AkgwRQIhAOzyynlqt93lOKJr+wmmxIens//zPzl9tqIOua93wO6MAiBi5n5EyAcPScOjf1lAqIUIQtr3zKNeavYabHyR8eGhowEhAsfxIAMZZEKUPYWI4BruhAQjzFT8FSFSajuFwrDL1Yhy';
const SIG_TR_HELLO = 'AUHd69PrJQEv+oKTfZ8l+WROBHuy9HKrbFCJu7U1iK2iiEy1vMU5EfMtjc+VSHM7aU0SDbak5IUZRVno2P5mjSafAQ==';
const mainnet = 'mainnet' as const;

describe('BIP-322 message hash (vectors from the BIP)', () => {
  it('hashes "" and "Hello World" to the published values', () => {
    expect(bytesToHex(bip322MessageHash(''))).toBe('c90c269c4f8fcbe6880f72a721ddfbf1914268a794cbb21cfafee13770ae19f1');
    expect(bytesToHex(bip322MessageHash('Hello World'))).toBe('f0eb03b1a75ac6d9847f55c624a99169b5dccba2a31f5b23bea77ba270de0a7a');
  });
});

describe('BIP-322 simple signatures (vectors from the BIP)', () => {
  it('accepts the published P2WPKH signatures for "" and "Hello World"', () => {
    expect(verifyMessageSignature({ address: P2WPKH, message: '', signature: SIG_EMPTY, network: mainnet })).toEqual({ ok: true, format: 'bip322-simple' });
    expect(verifyMessageSignature({ address: P2WPKH, message: 'Hello World', signature: SIG_HELLO, network: mainnet })).toEqual({ ok: true, format: 'bip322-simple' });
    expect(verifyMessageSignature({ address: P2WPKH, message: 'Hello World', signature: SIG_HELLO_ALT, network: mainnet })).toEqual({ ok: true, format: 'bip322-simple' });
  });

  it('accepts the published P2TR key-path signature for "Hello World"', () => {
    expect(verifyMessageSignature({ address: P2TR, message: 'Hello World', signature: SIG_TR_HELLO, network: mainnet })).toEqual({ ok: true, format: 'bip322-simple' });
  });

  it('a signature for one message does not verify another message (the challenge cannot be swapped)', () => {
    expect(verifyMessageSignature({ address: P2WPKH, message: 'Hello World', signature: SIG_EMPTY, network: mainnet }).ok).toBe(false);
    expect(verifyMessageSignature({ address: P2TR, message: 'Hello World!', signature: SIG_TR_HELLO, network: mainnet }).ok).toBe(false);
  });

  it('a signature by one address does not verify for another address', () => {
    const other = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';
    expect(verifyMessageSignature({ address: other, message: 'Hello World', signature: SIG_HELLO, network: mainnet })).toMatchObject({ ok: false, reason: /public key/ });
  });

  it('refuses garbage, other networks and unsupported shapes without throwing', () => {
    for (const signature of ['', 'not base64 !', 'AAAA', base64.encode(new Uint8Array(200))]) {
      expect(verifyMessageSignature({ address: P2WPKH, message: 'x', signature, network: mainnet }).ok).toBe(false);
    }
    expect(verifyMessageSignature({ address: P2WPKH, message: 'Hello World', signature: SIG_HELLO, network: 'testnet' })).toMatchObject({ ok: false, reason: /address/ });
    expect(verifyMessageSignature({ address: 'not-an-address', message: 'x', signature: SIG_HELLO, network: mainnet }).ok).toBe(false);
  });
});

describe('legacy signmessage (Electrum, Bitcoin Core, BIP-137 hardware wallets)', () => {
  const priv = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
  const pub = secp256k1.getPublicKey(priv, true);
  const wpkh = btc.p2wpkh(pub).address!;
  const shwpkh = btc.p2sh(btc.p2wpkh(pub)).address!;
  const tr = btc.p2tr(pub.slice(1)).address!;
  const sign = (message: string, header: (recovery: number) => number) => {
    const s = secp256k1.sign(legacyMessageHash(message), priv, { prehash: false, format: 'recovered' });
    return base64.encode(concatBytes(Uint8Array.of(header(s[0]!)), s.slice(1)));
  };
  const msg = 'pay.example.com wallet change for store s1';

  // Made outside noble-curves: OpenSSL (Python `cryptography`) signed the legacy message hash, and the recovery id was
  // found with separate big-integer maths. 'high' is the same signature with s replaced by n - s (a high-S value that
  // Bitcoin wallets still accept for signed messages), so the recovery byte flips.
  const EXTERNAL_MSG = 'Bitcoin Signed Message check: pay.example.com wallet change for store s9';
  const EXTERNAL = {
    low: 'KC+ZRQzEJpJVcvEMYo7LpjyKQ5tU/snmM+Epieg9ZSMjbGshmXdOYMVrTfZNIUBI5vrPJWdbF0OUq5pBvWm2BCU=',
    high: 'Jy+ZRQzEJpJVcvEMYo7LpjyKQ5tU/snmM+Epieg9ZSMjk5TeZoixnzqUsgmy3r+3F7/ft39UMVynFDgcz2aAPRw=',
  };

  it('accepts a signature made by another implementation, low-S and high-S, and refuses a changed message', () => {
    for (const signature of [EXTERNAL.low, EXTERNAL.high]) {
      expect(verifyMessageSignature({ address: wpkh, message: EXTERNAL_MSG, signature, network: mainnet })).toEqual({ ok: true, format: 'legacy' });
      expect(verifyMessageSignature({ address: wpkh, message: `${EXTERNAL_MSG}.`, signature, network: mainnet }).ok).toBe(false);
      expect(verifyMessageSignature({ address: P2WPKH, message: EXTERNAL_MSG, signature, network: mainnet }).ok).toBe(false);
    }
  });

  it('accepts a P2WPKH signature with the BIP-137 header and with the Electrum (P2PKH-compressed) header', () => {
    expect(verifyMessageSignature({ address: wpkh, message: msg, signature: sign(msg, (r) => 39 + r), network: mainnet })).toEqual({ ok: true, format: 'legacy' });
    expect(verifyMessageSignature({ address: wpkh, message: msg, signature: sign(msg, (r) => 31 + r), network: mainnet })).toEqual({ ok: true, format: 'legacy' });
  });

  it('accepts a P2SH-P2WPKH signature (the recovered key must hash to the nested script)', () => {
    expect(verifyMessageSignature({ address: shwpkh, message: msg, signature: sign(msg, (r) => 35 + r), network: mainnet })).toEqual({ ok: true, format: 'legacy' });
  });

  it('refuses an uncompressed-key header for a segwit address, a changed message, another address and Taproot', () => {
    expect(verifyMessageSignature({ address: wpkh, message: msg, signature: sign(msg, (r) => 27 + r), network: mainnet }).ok).toBe(false);
    expect(verifyMessageSignature({ address: wpkh, message: `${msg}.`, signature: sign(msg, (r) => 39 + r), network: mainnet }).ok).toBe(false);
    expect(verifyMessageSignature({ address: P2WPKH, message: msg, signature: sign(msg, (r) => 39 + r), network: mainnet }).ok).toBe(false);
    expect(verifyMessageSignature({ address: tr, message: msg, signature: sign(msg, (r) => 39 + r), network: mainnet })).toMatchObject({ ok: false, reason: /BIP-322/ });
  });
});
