// scripts/after-restore.sql (final audit O-04, trial condition 2), and the order the restore runbook gives for
// moving a store to a new wallet while no store can issue an address.
import { pbkdf2Sync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HDKey } from '@scure/bip32';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { concatBytes } from '@noble/hashes/utils.js';
import { base64 } from '@scure/base';
import { legacyMessageHash } from '@opentill/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyDueWalletChanges } from '../src/wallet-change';
import { createHarness, createInvoice, migrate, revealAddress, STORE } from './harness';
import { Browser, ownerWithPasskey, signInWithPasskey } from './auth-helpers';

// The harness wallet is account 0 of the BIP84 test mnemonic; the new one is account 1.
const master = HDKey.fromMasterSeed(pbkdf2Sync('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', 'mnemonic', 2048, 64, 'sha512'));
const descriptor = `wpkh([${master.fingerprint.toString(16).padStart(8, '0')}/84'/0'/1']${master.derive("m/84'/0'/1'").publicExtendedKey}/0/*)`;
const sign = (m: string) => {
  const s = secp256k1.sign(legacyMessageHash(m), master.derive("m/84'/0'/0'/0/0").privateKey!, { prehash: false, format: 'recovered' });
  return base64.encode(concatBytes(Uint8Array.of(39 + s[0]!), s.slice(1)));
};
const sql = readFileSync(join(import.meta.dirname, '..', '..', '..', 'scripts', 'after-restore.sql'), 'utf8');

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('scripts/after-restore.sql', () => {
  it('ends everything a restore can revive and disables every store, over the real schema and triggers', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db);
    db.exec(`
      INSERT INTO users (id, email, created_at) VALUES ('u1', 'a@example.com', 0);
      INSERT INTO stores (id, owner_user_id, name, created_at) VALUES ('s1', 'u1', 'A', 0), ('s2', 'u1', 'B', 0), ('s3', 'u1', 'C', 0);
      INSERT INTO wallets (id, store_id, kind, encrypted_config, created_at) VALUES ('w1', 's1', 'onchain', 'x', 0);
      INSERT INTO wallet_change_requests (id, store_id, kind, encrypted_config, status, requested_at, not_before, requested_by) VALUES
        ('pend', 's1', 'onchain', 'x', 'pending', 1, 2, 'u1'), ('appr', 's2', 'onchain', 'x', 'approved', 1, 2, 'u1'),
        ('done', 's3', 'onchain', 'x', 'applied', 1, 2, 'u1');
      INSERT INTO sessions (id_hash, public_id, user_id, auth_method, created_at, last_seen_at, expires_at, revoked_at) VALUES
        ('h1', 'p1', 'u1', 'passkey', 1, 1, 9e15, NULL), ('h2', 'p2', 'u1', 'passkey', 1, 1, 9e15, 5);
      INSERT INTO api_keys (id, key_hash, store_id, user_id, created_at, revoked_at) VALUES ('k1', 'a', 's1', 'u1', 1, NULL), ('k2', 'b', 's1', 'u1', 1, 5);
      INSERT INTO magic_links (token_hash, user_id, purpose, nonce_hash, created_at, expires_at, used_at) VALUES
        ('m1', 'u1', 'sign-in', 'n', 1, 9e15, NULL), ('m2', 'u1', 'invite', NULL, 1, 9e15, NULL), ('m3', 'u1', 'wallet-change', 'n', 1, 9e15, 5);
      INSERT INTO not_me_links (token_hash, user_id, kind, created_at, expires_at) VALUES ('n1', 'u1', 'passkey', 1, 9e15);
      INSERT INTO webauthn_challenges (id, challenge, purpose, expires_at) VALUES ('c1', 'x', 'sign-in', 9e15);
      INSERT INTO recovery_codes (id, user_id, code_hash, created_at) VALUES ('r1', 'u1', 'x', 1);
      INSERT INTO passkeys (id, user_id, public_key, name, created_at) VALUES ('pk', 'u1', 'x', 'Laptop', 1);
    `);

    db.exec(sql);

    const column = (query: string) => db.prepare(query).all().map((r) => Object.values(r)[0]);
    expect(column('SELECT status FROM wallet_change_requests ORDER BY id')).toEqual(['cancelled', 'applied', 'cancelled']); // appr, done, pend
    expect(column('SELECT COUNT(*) FROM sessions WHERE revoked_at IS NULL')).toEqual([0]);
    expect(column(`SELECT revoked_at FROM sessions WHERE id_hash = 'h2'`)).toEqual([5]); // earlier times are kept
    expect(column('SELECT COUNT(*) FROM api_keys WHERE revoked_at IS NULL')).toEqual([0]);
    expect(column('SELECT COUNT(*) FROM magic_links WHERE used_at IS NULL')).toEqual([0]);
    expect(column('SELECT COUNT(*) FROM not_me_links WHERE used_at IS NULL')).toEqual([0]);
    expect(column('SELECT COUNT(*) FROM webauthn_challenges')).toEqual([0]);
    expect(column('SELECT COUNT(*) FROM recovery_codes')).toEqual([0]);
    expect(column('SELECT disabled FROM stores')).toEqual([1, 1, 1]);
    expect(column('SELECT COUNT(*) FROM passkeys')).toEqual([1]); // removed passkeys are the operator's step
    expect(column('SELECT action FROM audit_log ORDER BY id')).toEqual(['wallet_change_cancelled', 'wallet_change_cancelled', 'operator_after_restore']);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('runbook order: with both switches back on, a disabled store changes wallet but issues no address until enabled', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.now();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = await createHarness();
    const { auth } = await ownerWithPasskey(h);
    const invoiceId = await createInvoice(h);
    h.db.exec(sql);
    h.env.SESSION_PEPPER = Buffer.alloc(32, 11).toString('base64'); // rotated, as the runbook says

    expect((await h.api(`/api/v1/stores/${STORE}/invoices/${invoiceId}`)).status).toBe(403);
    expect((await revealAddress(h, invoiceId)).status).toBe(503);

    // MAINTENANCE and WALLET_CHANGE_REQUESTS_ENABLED are back on (unset): the passkey still signs in.
    const signedIn = async () => {
      const b = new Browser(h);
      expect((await signInWithPasskey(b, auth)).status).toBe(200);
      return b;
    };
    const b = await signedIn();
    const post = (p: string, json: unknown) => b.fetch(`/session/v1/stores/${STORE}/${p}`, { method: 'POST', json });
    const { firstAddress } = (await (await post('wallet/preview', { descriptor })).json()) as { firstAddress: string };
    const filed = await post('wallet/change-request', { descriptor, confirmedFirstAddress: firstAddress });
    expect(filed.status).toBe(202);
    const change = (await filed.json()) as { id: string; challenge: string };
    expect((await post(`wallet/change-request/${change.id}/signature`, { signature: sign(change.challenge) })).status).toBe(200);
    expect((await revealAddress(h, invoiceId)).status).toBe(503);

    vi.setSystemTime(t0 + 73 * 3_600_000);
    expect((await applyDueWalletChanges(h.env)).applied).toBe(1);

    h.db.prepare('UPDATE stores SET disabled = 0 WHERE id = ?').run(STORE);
    const later = await signedIn();
    const key = (await (await later.fetch(`/session/v1/stores/${STORE}/api-keys`, { method: 'POST', json: { label: 'shop', permissions: ['btcpay.store.cancreateinvoice'] } })).json()) as { key: string };
    const made = await h.api(`/api/v1/stores/${STORE}/invoices`, { key: key.key, method: 'POST', body: JSON.stringify({ amount: '0.0015' }) });
    const { id } = (await made.json()) as { id: string };
    const revealed = (await (await revealAddress(h, id)).json()) as { address: string };
    expect(revealed.address).toBe(firstAddress);
  });
});
