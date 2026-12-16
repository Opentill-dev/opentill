// Wallet onboarding with a bare xpub (REV-14): preview the first address of each
// address type, the merchant picks, and only then is the wallet accepted.
import { describe, expect, it } from 'vitest';
import { createBase58check } from '@scure/base';
import { sha256 } from '@noble/hashes/sha2.js';
import { HDKey } from '@scure/bip32';
import { serializeWallet } from '@opentill/core';
import { resolveWalletInput } from '../src/wallet-onboarding';
import { ADDR0, createHarness } from './harness';

const BIP84_ZPUB =
  'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs';
const b58c = createBase58check(sha256);
function reversion(key: string, version: number): string {
  const bytes = Uint8Array.from(b58c.decode(key));
  bytes.set([(version >>> 24) & 0xff, (version >>> 16) & 0xff, (version >>> 8) & 0xff, version & 0xff], 0);
  return b58c.encode(bytes);
}
const BIP84_XPUB = reversion(BIP84_ZPUB, 0x0488b21e);
const BIP84_TPUB = reversion(BIP84_ZPUB, 0x043587cf);

describe('resolveWalletInput: bare xpub two-step onboarding', () => {
  it('a bare xpub is not saved at first: it returns the first address of each type', () => {
    const r = resolveWalletInput(BIP84_XPUB, undefined, 'mainnet');
    expect(r).toMatchObject({ ok: false, code: 'address-type-required', network: 'mainnet' });
    if (r.ok || r.code !== 'address-type-required') throw new Error('unexpected');
    expect(r.choices.map((c) => c.scriptType)).toEqual(['p2wpkh', 'p2sh-p2wpkh', 'p2tr']);
    expect(r.choices[0]).toMatchObject({ firstAddress: ADDR0 });
    expect(r.message).toMatch(/bare xpub/);
  });

  it('after the merchant picks the type their wallet shows, the wallet is accepted with that address', () => {
    const r = resolveWalletInput(BIP84_XPUB, 'p2wpkh', 'mainnet');
    expect(r).toMatchObject({ ok: true, firstAddress: ADDR0 });
    if (!r.ok) return;
    expect(r.config).toMatchObject({ scriptType: 'p2wpkh', network: 'mainnet' });
    expect(serializeWallet(r.config)).not.toMatch(/prv/);
    const nested = resolveWalletInput(BIP84_XPUB, 'p2sh-p2wpkh', 'mainnet');
    expect(nested).toMatchObject({ ok: true });
    if (nested.ok) expect(nested.firstAddress).toMatch(/^3/);
  });

  it('zpub and descriptors go straight through; a conflicting pick is refused', () => {
    expect(resolveWalletInput(BIP84_ZPUB, undefined, 'mainnet')).toMatchObject({ ok: true, firstAddress: ADDR0 });
    expect(resolveWalletInput(`wpkh(${BIP84_XPUB}/0/*)`, undefined, 'mainnet')).toMatchObject({ ok: true, firstAddress: ADDR0 });
    expect(resolveWalletInput(BIP84_ZPUB, 'p2tr', 'mainnet')).toMatchObject({ ok: false, code: 'invalid-wallet' });
  });

  it('refuses an unknown pick, empty input, the wrong network and private keys', () => {
    expect(resolveWalletInput(BIP84_XPUB, 'p2pkh', 'mainnet')).toMatchObject({ ok: false, code: 'invalid-wallet', message: expect.stringMatching(/scriptType/) });
    expect(resolveWalletInput('', undefined, 'mainnet')).toMatchObject({ ok: false, code: 'invalid-wallet' });
    expect(resolveWalletInput(undefined, undefined, 'mainnet')).toMatchObject({ ok: false, code: 'invalid-wallet' });
    expect(resolveWalletInput(BIP84_TPUB, 'p2wpkh', 'mainnet')).toMatchObject({ ok: false, code: 'invalid-wallet', message: expect.stringMatching(/runs on mainnet/) });
    expect(resolveWalletInput(BIP84_TPUB, undefined, 'mainnet')).toMatchObject({ ok: false, code: 'invalid-wallet', message: expect.stringMatching(/runs on mainnet/) }); // no choices for the wrong network
    expect(resolveWalletInput(BIP84_TPUB, undefined, 'testnet')).toMatchObject({ ok: false, code: 'address-type-required', network: 'testnet' });
    const prv = 'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi';
    expect(resolveWalletInput(prv, 'p2wpkh', 'mainnet')).toMatchObject({ ok: false, code: 'invalid-wallet', message: expect.stringMatching(/Private key/) });
  });
});

describe('REV-23: bare xpub input edge cases', () => {
  it('a bare xpub at the wrong depth (a master key) is a typed 4xx-style error, not a throw', () => {
    const master = HDKey.fromMasterSeed(new Uint8Array(32).fill(1)).publicExtendedKey;
    const r = resolveWalletInput(master, undefined, 'mainnet');
    expect(r).toMatchObject({ ok: false, code: 'invalid-wallet', message: expect.stringMatching(/account-level key \(depth 3\), got depth 0/) });
    expect(resolveWalletInput(master, 'p2wpkh', 'mainnet')).toMatchObject({ ok: false, code: 'invalid-wallet' });
  });

  it('a bare xpub with a key origin returns the type choices; origin purpose narrows them', () => {
    const r = resolveWalletInput(`[73c5da0a/84'/0'/0']${BIP84_XPUB}`, undefined, 'mainnet');
    expect(r).toMatchObject({ ok: false, code: 'address-type-required' });
    if (r.ok || r.code !== 'address-type-required') throw new Error('unexpected');
    // Purpose 84' rules out nested segwit and taproot: only the matching type is offered.
    expect(r.choices.map((c) => c.scriptType)).toEqual(['p2wpkh']);
    expect(r.choices[0]).toMatchObject({ firstAddress: ADDR0 });
    // An origin without a purpose we know offers every type.
    const loose = resolveWalletInput(`[73c5da0a/1'/0'/0']${BIP84_XPUB}`, undefined, 'mainnet');
    if (loose.ok || loose.code !== 'address-type-required') throw new Error('unexpected');
    expect(loose.choices).toHaveLength(3);
    // Picking works with the origin present.
    expect(resolveWalletInput(`[73c5da0a/84'/0'/0']${BIP84_XPUB}`, 'p2wpkh', 'mainnet')).toMatchObject({ ok: true, firstAddress: ADDR0 });
    expect(resolveWalletInput(`[73c5da0a/84'/0'/0']${BIP84_XPUB}`, 'p2tr', 'mainnet')).toMatchObject({ ok: false, code: 'invalid-wallet' });
  });
});

describe('wallet onboarding routes stay behind the merchant session gate', () => {
  it('without a session, preview, connect and change-request answer 401 and never look at the input', async () => {
    const h = await createHarness();
    for (const path of ['preview', 'connect', 'change-request']) {
      const res = await h.request(`/session/v1/stores/s1/wallet/${path}`, { method: 'POST', headers: { origin: 'https://pay.example.com' }, body: JSON.stringify({ descriptor: BIP84_XPUB }) });
      expect(res.status, path).toBe(401);
      expect(await res.json()).toMatchObject({ code: 'unauthenticated' });
    }
  });

  it('an API key cannot reach them, on the session mount or the API mount', async () => {
    const h = await createHarness();
    const res = await h.api('/session/v1/stores/s1/wallet/preview', { method: 'POST', body: JSON.stringify({ descriptor: BIP84_XPUB }) });
    expect(res.status).toBe(403);
    expect((await h.api('/api/v1/stores/s1/wallet/preview', { method: 'POST', body: JSON.stringify({ descriptor: BIP84_XPUB }) })).status).toBe(404);
  });
});
