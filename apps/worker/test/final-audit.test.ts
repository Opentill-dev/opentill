// Regressions for the final audit before real money (docs/security-audit-final.md): the proof cache (M-02),
// dust (M-03), expiry without chain evidence (M-04), step-up for money-affecting settings (W-01), and state a
// D1 restore brings back (O-02, O-03).
import { pbkdf2Sync } from 'node:crypto';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HDKey } from '@scure/bip32';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { concatBytes } from '@noble/hashes/utils.js';
import { base64 } from '@scure/base';
import { legacyMessageHash } from '@opentill/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyDueWalletChanges } from '../src/wallet-change';
import { ADDR0, createHarness, createInvoice, revealAddress, STORE, type Harness } from './harness';
import { Browser, ownerWithPasskey, signInByEmail, stepUpWithPasskey } from './auth-helpers';

const MIN = 60_000;
const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 4, 12);
const at = (ms: number) => vi.setSystemTime(T0 + ms);
const tx = (c: string) => c.repeat(64);
const path = (p: string) => `/session/v1/stores/${STORE}/${p}`;
let h: Harness;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const events = () => h.queue.map((j) => j.type);
const both = () => [h.mempool, h.blockstream];
async function invoiceWithAddress(): Promise<{ id: string; address: string }> {
  const id = await createInvoice(h);
  const body = (await (await revealAddress(h, id)).json()) as { address: string };
  return { id, address: body.address };
}
const state = async (id: string) => (await h.record(id))!.state;

describe('M-02: a proof covers an amount', () => {
  it('a source that later reports a larger value for the same outpoint is proven again', async () => {
    h = await createHarness();
    const { id, address } = await invoiceWithAddress();
    for (const s of both()) s.pay(address, tx('a'), 546, 98);
    at(MIN);
    await h.alarm(id);
    expect((await state(id)).status).toBe('Underpaid');
    for (const s of both()) s.pay(address, tx('a'), 150_000, 98);
    h.verifyResult = { ok: false, reason: 'value mismatch' };
    at(2 * MIN);
    await h.alarm(id);
    expect((await state(id)).status).not.toBe('Settled');
    expect(events()).not.toContain('InvoiceSettled');
  });
});

describe('M-03: dust does not hold a paid invoice', () => {
  it('settles on the confirmed payment while someone else’s dust is unconfirmed', async () => {
    h = await createHarness();
    const { id, address } = await invoiceWithAddress();
    for (const s of both()) {
      s.pay(address, tx('a'), 150_000, 98);
      s.pay(address, tx('d'), 330);
    }
    at(MIN);
    await h.alarm(id);
    expect(await state(id)).toMatchObject({ status: 'Settled', paidSats: 150_000 });
  });
});

describe('M-04: nothing expires without evidence, and a proven payment is always recorded', () => {
  it('holds through a one-source outage and then records the on-time payment', async () => {
    h = await createHarness();
    const { id, address } = await invoiceWithAddress();
    h.blockstream.down = true;
    for (const s of both()) s.pay(address, tx('a'), 150_000, 98);
    at(16 * MIN);
    await h.alarm(id);
    expect((await state(id)).status).toBe('New');
    expect(events()).not.toContain('InvoiceExpired');
    h.blockstream.down = false;
    at(25 * HOUR);
    await h.alarm(id);
    // First seen far too late to settle on its own: the merchant decides, and is told.
    expect(await state(id)).toMatchObject({ status: 'Expired', paidSats: 150_000, reviewReason: 'paid-late' });
  });

  it('still expires once both sources agree there is nothing', async () => {
    h = await createHarness();
    const { id } = await invoiceWithAddress();
    at(16 * MIN);
    await h.alarm(id);
    expect((await state(id)).status).toBe('Expired');
  });

  it('records a payment proven after the late window ended', async () => {
    h = await createHarness();
    const { id, address } = await invoiceWithAddress();
    at(16 * MIN);
    await h.alarm(id);
    for (const s of both()) s.pay(address, tx('a'), 150_000, 98);
    at(30 * HOUR);
    await h.alarm(id);
    expect(await state(id)).toMatchObject({ status: 'Expired', paidSats: 150_000, reviewReason: 'paid-late' });
    expect(events().length).toBeGreaterThan(1);
  });
});

describe('W-01: an email-link session cannot change what counts as paid', () => {
  it('refuses marking, gap limit, cap and key revocation until a passkey step-up', async () => {
    h = await createHarness();
    const { auth } = await ownerWithPasskey(h);
    const mail = new Browser(h);
    expect((await signInByEmail(mail, 'a@example.com')).status).toBe(200);
    const { id } = await invoiceWithAddress();
    at(16 * MIN);
    await h.alarm(id);
    const attempts = () => [
      mail.fetch(path(`invoices/${id}/status`), { method: 'POST', json: { status: 'Settled' } }),
      mail.fetch(path('wallet-gap-limit'), { method: 'PUT', json: { walletGapLimit: 1000 } }),
      mail.fetch(path('limits'), { method: 'PUT', json: { maxInvoiceSats: 100_000_000 } }),
      mail.fetch(path('api-keys/k1'), { method: 'DELETE' }),
    ];
    for (const res of await Promise.all(attempts())) {
      expect(res.status).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe('step-up-required');
    }
    expect((await state(id)).status).toBe('Expired');
    // API keys keep their own permission model.
    expect((await h.api(`/api/v1/stores/${STORE}/wallet-gap-limit`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ walletGapLimit: 30 }) })).status).toBe(200);

    expect((await stepUpWithPasskey(mail, auth)).status).toBe(200);
    h.emails.length = 0;
    expect((await mail.fetch(path(`invoices/${id}/status`), { method: 'POST', json: { status: 'Settled' } })).status).toBe(200);
    expect(h.emails.map((m) => m.subject)).toContain('An invoice was marked Settled by hand');
  });
});

// --- D1 restore ------------------------------------------------------------------------------------------------

const SEED = pbkdf2Sync('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', 'mnemonic', 2048, 64, 'sha512');
const master = HDKey.fromMasterSeed(SEED);
const fp = master.fingerprint.toString(16).padStart(8, '0');
const descriptor = (n: number) => `wpkh([${fp}/84'/0'/${n}']${master.derive(`m/84'/0'/${n}'`).publicExtendedKey}/0/*)`;
const sign = (m: string) => {
  const s = secp256k1.sign(legacyMessageHash(m), master.derive("m/84'/0'/0'/0/0").privateKey!, { prehash: false, format: 'recovered' });
  return base64.encode(concatBytes(Uint8Array.of(39 + s[0]!), s.slice(1)));
};
function backup(): string {
  const file = join(mkdtempSync(join(tmpdir(), 'd1bak-')), 'd1.sqlite');
  h.db.exec(`VACUUM INTO '${file}'`);
  return file;
}
/** D1 goes back in time; Durable Objects keep their newer state. */
function restore(bak: string): void {
  const file = `${bak}.restored`;
  copyFileSync(bak, file);
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON');
  (h.d1 as unknown as { db: DatabaseSync }).db = db;
  h.db = db;
}
async function fileAndApprove(b: Browser, account = 1): Promise<string> {
  const p = (await (await b.fetch(path('wallet/preview'), { method: 'POST', json: { descriptor: descriptor(account) } })).json()) as { firstAddress: string };
  const r = (await (await b.fetch(path('wallet/change-request'), { method: 'POST', json: { descriptor: descriptor(account), confirmedFirstAddress: p.firstAddress } })).json()) as { id: string; challenge: string };
  expect((await b.fetch(path(`wallet/change-request/${r.id}/signature`), { method: 'POST', json: { signature: sign(r.challenge) } })).status).toBe(200);
  return r.id;
}

describe('O-02: no address is issued twice after a D1 restore', () => {
  it('restore to an approved, not yet applied change: the re-applied wallet continues where it stopped', async () => {
    h = await createHarness();
    const { b } = await ownerWithPasskey(h);
    await fileAndApprove(b);
    const snap = backup();
    at(73 * HOUR);
    expect((await applyDueWalletChanges(h.env)).applied).toBe(1);
    const first = await invoiceWithAddress();
    restore(snap);
    expect((await applyDueWalletChanges(h.env)).applied).toBe(1);
    const second = await invoiceWithAddress();
    expect(second.address).toBeDefined();
    expect(second.address).not.toBe(first.address);
  });

  it('restore to before a change: the replaced wallet is not issued from again', async () => {
    h = await createHarness();
    const snap = backup();
    expect((await invoiceWithAddress()).address).toBe(ADDR0);
    const { b } = await ownerWithPasskey(h);
    await fileAndApprove(b);
    at(73 * HOUR);
    await applyDueWalletChanges(h.env);
    await invoiceWithAddress();
    restore(snap);
    const res = await revealAddress(h, await createInvoice(h));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { address?: string }).address).toBeUndefined();
  });

  it('restore to before the first connect: reconnecting the same wallet does not restart at index 0', async () => {
    h = await createHarness({ noWallet: true });
    const { b } = await ownerWithPasskey(h);
    const snap = backup();
    const connect = () => b.fetch(path('wallet/connect'), { method: 'POST', json: { descriptor: descriptor(0), confirmedFirstAddress: ADDR0 } });
    expect((await connect()).status).toBe(201);
    expect((await invoiceWithAddress()).address).toBe(ADDR0);
    restore(snap);
    expect((await connect()).status).toBe(201);
    const again = await invoiceWithAddress();
    expect(again.address).toBeDefined();
    expect(again.address).not.toBe(ADDR0);
  });
});

describe('O-03: a cancelled wallet change stays cancelled', () => {
  it('is refused when a restore shows it as approved again', async () => {
    h = await createHarness();
    const { b } = await ownerWithPasskey(h);
    const requestId = await fileAndApprove(b);
    const snap = backup();
    expect((await b.fetch(path(`wallet/change-request/${requestId}/cancel`), { method: 'POST', json: {} })).status).toBe(200);
    restore(snap);
    at(100 * HOUR);
    expect((await applyDueWalletChanges(h.env)).applied).toBe(0);
    expect((h.db.prepare('SELECT status FROM wallet_change_requests').get() as { status: string }).status).toBe('cancelled');
    expect((await invoiceWithAddress()).address).toBe(ADDR0);
  });

  it('maintenance mode holds due changes', async () => {
    h = await createHarness();
    const { b } = await ownerWithPasskey(h);
    await fileAndApprove(b);
    at(73 * HOUR);
    h.env.MAINTENANCE = '1';
    expect(await applyDueWalletChanges(h.env)).toMatchObject({ applied: 0, held: 1 });
    h.env.MAINTENANCE = '0';
    expect((await applyDueWalletChanges(h.env)).applied).toBe(1);
  });
});

describe('re-check: the hold neither removes the Seen deadline nor lasts for ever', () => {
  it('a payment seen before an outage does not settle on its own days later', async () => {
    h = await createHarness();
    const { id, address } = await invoiceWithAddress();
    for (const s of both()) s.pay(address, tx('a'), 150_000);
    at(MIN);
    await h.alarm(id);
    expect((await state(id)).status).toBe('Seen');
    h.blockstream.down = true;
    at(3 * HOUR);
    await h.alarm(id);
    h.blockstream.down = false;
    for (const s of both()) s.pay(address, tx('a'), 150_000, 98);
    at(23 * HOUR);
    await h.alarm(id);
    expect(await state(id)).toMatchObject({ status: 'Expired', reviewReason: 'unconfirmed-at-deadline' });
    expect(events()).not.toContain('InvoiceSettled');
  });

  it('expires into review after the late window, stays watched, and still records the payment', async () => {
    h = await createHarness();
    const { id, address } = await invoiceWithAddress();
    h.blockstream.down = true;
    at(23 * HOUR);
    await h.alarm(id);
    expect((await state(id)).status).toBe('New');
    at(25 * HOUR);
    await h.alarm(id);
    expect(await state(id)).toMatchObject({ status: 'Expired', reviewReason: 'chain-unreadable' });
    expect(events()).toContain('InvoiceExpired');
    expect((await h.record(id))!.watching).not.toBe(false);
    const shown = (await (await h.api(`/api/v1/stores/${STORE}/invoices/${id}`)).json()) as { verificationNote?: string };
    expect(shown.verificationNote).toContain('check the address');
    h.blockstream.down = false;
    for (const s of both()) s.pay(address, tx('a'), 150_000, 98);
    at(3 * 24 * HOUR);
    await h.alarm(id);
    expect(await state(id)).toMatchObject({ status: 'Expired', paidSats: 150_000, reviewReason: 'chain-unreadable' });
  });
});
