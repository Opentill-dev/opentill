// Applies the D1 migrations to an in-memory SQLite database (node:sqlite) with
// foreign keys enforced, each migration in its own transaction as D1 runs them.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';

const dir = join(import.meta.dirname, '..', 'migrations');
const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();

function migrate(db: DatabaseSync, opts: { upTo?: string; after?: string } = {}): void {
  for (const f of files) {
    if (opts.upTo && f > opts.upTo) break;
    if (opts.after && f <= opts.after) continue;
    db.exec('BEGIN');
    try {
      db.exec(readFileSync(join(dir, f), 'utf8'));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw new Error(`${f}: ${(err as Error).message}`);
    }
  }
}

function seedStore(db: DatabaseSync): void {
  db.exec(`INSERT INTO users (id, email, created_at) VALUES ('u1', 'a@example.com', 0);
           INSERT INTO stores (id, owner_user_id, name, created_at) VALUES ('s1', 'u1', 'Shop', 0);`);
}

const addWallet = (db: DatabaseSync, id: string, retiredAt: number | null = null) =>
  db
    .prepare(`INSERT INTO wallets (id, store_id, kind, encrypted_config, created_at, retired_at)
              VALUES (?, 's1', 'onchain', 'v1:x:y', 0, ?)`)
    .run(id, retiredAt);

const addInvoice = (db: DatabaseSync, id: string, walletId: string | null, index: number | null, address: string | null) =>
  db
    .prepare(`INSERT INTO invoices (id, store_id, wallet_id, amount, currency, amount_sats,
                derivation_index, address, created_at, expires_at, updated_at)
              VALUES (?, 's1', ?, '1', 'BTC', 1000, ?, ?, 0, 0, 0)`)
    .run(id, walletId, index, address);

describe('migrations', () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
  });

  it('all apply cleanly and leave no foreign key violations', () => {
    migrate(db);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  describe('after all migrations', () => {
    beforeEach(() => {
      migrate(db);
      seedStore(db);
    });

    it('a new wallet can reuse index 0 after a wallet change (the bug)', () => {
      addWallet(db, 'w1', 1);
      addWallet(db, 'w2');
      addInvoice(db, 'i1', 'w1', 0, 'bc1qold0');
      expect(() => addInvoice(db, 'i2', 'w2', 0, 'bc1qnew0')).not.toThrow();
    });

    it('still rejects the same index twice in one wallet', () => {
      addWallet(db, 'w1');
      addInvoice(db, 'i1', 'w1', 5, 'bc1qa');
      expect(() => addInvoice(db, 'i2', 'w1', 5, 'bc1qb')).toThrow(/UNIQUE|never issued/);
    });

    it('still rejects the same address twice, across wallets', () => {
      addWallet(db, 'w1', 1);
      addWallet(db, 'w2');
      addInvoice(db, 'i1', 'w1', 0, 'bc1qsame');
      // An address is never given to a second invoice, live or released.
      expect(() => addInvoice(db, 'i2', 'w2', 7, 'bc1qsame')).toThrow(/UNIQUE|never issued/);
    });

    it('ADR 0005: a released invoice keeps its address and index; no other invoice can ever take them', () => {
      addWallet(db, 'w1');
      addInvoice(db, 'i1', 'w1', 3, 'bc1qfree');
      db.exec("UPDATE invoices SET address_released_at = 5 WHERE id = 'i1'");
      expect(() => addInvoice(db, 'n1', 'w1', 3, 'bc1qother')).toThrow(/UNIQUE|never issued/); // same index
      expect(() => addInvoice(db, 'n2', 'w1', 9, 'bc1qfree')).toThrow(/UNIQUE|never issued/); // same address
      // Also via UPDATE (the path the worker uses for lazy assignment).
      addInvoice(db, 'n3', null, null, null);
      expect(() => db.exec("UPDATE invoices SET wallet_id = 'w1', derivation_index = 3, address = 'bc1qnew' WHERE id = 'n3'")).toThrow(/UNIQUE|never issued/);
      expect(() => db.exec("UPDATE invoices SET wallet_id = 'w1', derivation_index = 9, address = 'bc1qfree' WHERE id = 'n3'")).toThrow(/UNIQUE|never issued/);
      expect(() => db.exec("UPDATE invoices SET wallet_id = 'w1', derivation_index = 9, address = 'bc1qnew' WHERE id = 'n3'")).not.toThrow();
    });

    it('ADR 0005: the reuse column and triggers of 0008 are gone', () => {
      expect(() => db.prepare('SELECT address_reusable FROM invoices').all()).toThrow(/no such column/);
      const triggers = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>).map((t) => t.name);
      expect(triggers).not.toContain('invoices_reissue_insert');
      expect(triggers).not.toContain('invoices_reissue_update');
    });

    it('ADR 0005: the legacy flag cannot be set by anything but the migration', () => {
      addInvoice(db, 'i1', null, null, null);
      expect(() => db.exec("UPDATE invoices SET address_shared_legacy = 1 WHERE id = 'i1'")).toThrow(/migration 0011 only/);
      expect(() =>
        db.exec(`INSERT INTO invoices (id, store_id, amount, currency, amount_sats, address_shared_legacy, created_at, expires_at, updated_at)
                 VALUES ('x', 's1', '1', 'BTC', 1000, 1, 0, 0, 0)`),
      ).toThrow(/migration 0011 only/);
    });

    it('allows only one active on-chain wallet per store', () => {
      addWallet(db, 'w1');
      expect(() => addWallet(db, 'w2')).toThrow(/UNIQUE/);
      db.exec("UPDATE wallets SET retired_at = 1 WHERE id = 'w1'");
      expect(() => addWallet(db, 'w2')).not.toThrow();
    });

    it('refuses an on-chain invoice without a wallet', () => {
      expect(() => addInvoice(db, 'i1', null, 0, 'bc1qx')).toThrow(/must have a wallet_id/);
      addWallet(db, 'w1');
      addInvoice(db, 'i2', 'w1', 1, 'bc1qy');
      expect(() => db.exec("UPDATE invoices SET wallet_id = NULL WHERE id = 'i2'")).toThrow(/must have a wallet_id/);
    });

    it('still allows invoices with no on-chain address', () => {
      expect(() => addInvoice(db, 'i1', null, null, null)).not.toThrow();
      expect(() => addInvoice(db, 'i2', null, null, null)).not.toThrow();
    });

    it('REV-02: stores get wallet_gap_limit 20 by default, bounded 1..1000', () => {
      expect(db.prepare("SELECT wallet_gap_limit FROM stores WHERE id = 's1'").get()).toEqual({ wallet_gap_limit: 20 });
      db.exec("UPDATE stores SET wallet_gap_limit = 1000 WHERE id = 's1'");
      expect(() => db.exec("UPDATE stores SET wallet_gap_limit = 0 WHERE id = 's1'")).toThrow(/CHECK/);
      expect(() => db.exec("UPDATE stores SET wallet_gap_limit = 1001 WHERE id = 's1'")).toThrow(/CHECK/);
    });

    it('REV-02: migration 0007 keeps an existing gap_window value as the wallet gap limit', () => {
      const old = new DatabaseSync(':memory:');
      old.exec('PRAGMA foreign_keys = ON');
      migrate(old, { upTo: '0006_invoice_lifecycle.sql' });
      seedStore(old);
      old.exec("UPDATE stores SET gap_window = 75 WHERE id = 's1'");
      migrate(old, { after: '0006_invoice_lifecycle.sql' });
      expect(old.prepare("SELECT wallet_gap_limit FROM stores WHERE id = 's1'").get()).toEqual({ wallet_gap_limit: 75 });
      expect(() => old.exec("UPDATE stores SET wallet_gap_limit = 1001 WHERE id = 's1'")).toThrow(/CHECK/);
    });

    it('REV-25: a populated pre-0007 database upgrades; released rows stay counted and cannot be reissued', () => {
      const old = new DatabaseSync(':memory:');
      old.exec('PRAGMA foreign_keys = ON');
      migrate(old, { upTo: '0006_invoice_lifecycle.sql' });
      seedStore(old);
      addWallet(old, 'w1');
      for (let i = 0; i < 60; i++) {
        addInvoice(old, `i${i}`, 'w1', i, `bc1qold${i}`);
        if (i >= 5 && i <= 44) old.exec(`UPDATE invoices SET address_released_at = 1000 WHERE id = 'i${i}'`);
      }
      migrate(old, { after: '0006_invoice_lifecycle.sql' });
      expect(old.prepare('SELECT COUNT(*) AS n FROM invoices').get()).toEqual({ n: 60 });
      expect(old.prepare('SELECT COUNT(*) AS n FROM invoices WHERE address_released_at IS NOT NULL').get()).toEqual({ n: 40 });
      expect(old.prepare('SELECT COUNT(*) AS n FROM address_reuse_conflicts').get()).toEqual({ n: 0 });
      expect(old.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(() => addInvoice(old, 'new5', 'w1', 5, 'bc1qold5')).toThrow(/UNIQUE|never issued/);
      expect(() => addInvoice(old, 'new50', 'w1', 50, 'bc1qold50')).toThrow(/UNIQUE|never issued/);
    });

    it('REV-41: a database that went through 0008 upgrades; every released row (reusable or not) keeps counting and stays unique', () => {
      const old = new DatabaseSync(':memory:');
      old.exec('PRAGMA foreign_keys = ON');
      migrate(old, { upTo: '0008_address_reuse.sql' });
      seedStore(old);
      addWallet(old, 'w1');
      addInvoice(old, 'live', 'w1', 0, 'bc1q0');
      addInvoice(old, 'rel-reusable', 'w1', 1, 'bc1q1');
      addInvoice(old, 'rel-quarantined', 'w1', 2, 'bc1q2');
      addInvoice(old, 'paid', 'w1', 3, 'bc1q3');
      old.exec("UPDATE invoices SET address_released_at = 7, address_reusable = 1 WHERE id = 'rel-reusable'");
      old.exec("UPDATE invoices SET address_released_at = 7, address_reusable = 0 WHERE id = 'rel-quarantined'");
      old.exec("UPDATE invoices SET seen_on_chain = 1 WHERE id = 'paid'");
      old.exec("UPDATE wallets SET next_index = 4 WHERE id = 'w1'");
      migrate(old, { after: '0008_address_reuse.sql' });
      expect(old.prepare('SELECT id, address_released_at AS r, seen_on_chain AS p FROM invoices ORDER BY derivation_index').all()).toEqual([
        { id: 'live', r: null, p: 0 },
        { id: 'rel-reusable', r: 7, p: 0 },
        { id: 'rel-quarantined', r: 7, p: 0 },
        { id: 'paid', r: null, p: 1 },
      ]);
      expect(old.prepare('SELECT COUNT(*) AS n FROM address_reuse_conflicts').get()).toEqual({ n: 0 });
      expect(() => addInvoice(old, 'again', 'w1', 1, 'bc1q1')).toThrow(/UNIQUE|never issued/);
      expect(() => addInvoice(old, 'again2', 'w1', 2, 'bc1q2')).toThrow(/UNIQUE|never issued/);
      expect(old.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(old.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    });

    it('REV-41: if 0008 reuse really happened, the migration succeeds, lists every earlier holder and keeps the latest one', () => {
      const old = new DatabaseSync(':memory:');
      old.exec('PRAGMA foreign_keys = ON');
      migrate(old, { upTo: '0008_address_reuse.sql' });
      seedStore(old);
      addWallet(old, 'w1');
      const at = (id: string, created: number) => old.exec(`UPDATE invoices SET created_at = ${created} WHERE id = '${id}'`);
      // One address issued twice: A released, B reissued and live.
      addInvoice(old, 'A', 'w1', 0, 'bc1qdup');
      old.exec("UPDATE invoices SET address_released_at = 5, address_reusable = 1 WHERE id = 'A'");
      addInvoice(old, 'B', 'w1', 0, 'bc1qdup');
      at('A', 10);
      at('B', 20);
      // Three holders: C and D released, E live.
      addInvoice(old, 'C', 'w1', 1, 'bc1qtri');
      old.exec("UPDATE invoices SET address_released_at = 5, address_reusable = 1 WHERE id = 'C'");
      addInvoice(old, 'D', 'w1', 1, 'bc1qtri');
      old.exec("UPDATE invoices SET address_released_at = 6, address_reusable = 1 WHERE id = 'D'");
      addInvoice(old, 'E', 'w1', 1, 'bc1qtri');
      at('C', 30);
      at('D', 40);
      at('E', 50);
      addInvoice(old, 'solo', 'w1', 2, 'bc1qsolo');
      migrate(old, { after: '0008_address_reuse.sql' }); // must not throw
      expect(old.prepare('SELECT invoice_id AS id, kept_invoice_id AS kept, address, derivation_index AS i FROM address_reuse_conflicts ORDER BY invoice_id').all()).toEqual([
        { id: 'A', kept: 'B', address: 'bc1qdup', i: 0 },
        { id: 'C', kept: 'E', address: 'bc1qtri', i: 1 },
        { id: 'D', kept: 'E', address: 'bc1qtri', i: 1 },
      ]);
      expect(old.prepare('SELECT id FROM invoices WHERE address_shared_legacy = 1 ORDER BY id').all()).toEqual([{ id: 'A' }, { id: 'C' }, { id: 'D' }]);
      // Nothing is deleted, and nobody can take any of these addresses again.
      expect(old.prepare('SELECT COUNT(*) AS n FROM invoices').get()).toEqual({ n: 6 });
      expect(() => addInvoice(old, 'F', 'w1', 7, 'bc1qdup')).toThrow(/UNIQUE|never issued/);
      expect(() => addInvoice(old, 'G', 'w1', 1, 'bc1qother')).toThrow(/UNIQUE|never issued/);
      expect(() => addInvoice(old, 'H', 'w1', 2, 'bc1qsolo')).toThrow(/UNIQUE|never issued/);
      // Ordinary updates of the flagged rows still work (the worker's outbox writes status columns).
      expect(() => old.exec("UPDATE invoices SET status = 'Expired' WHERE id = 'A'")).not.toThrow();
      expect(old.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    it('REV-25/REV-30: the one-off report lists stores near, at or over their wallet gap limit', () => {
      const store = (id: string, limit: number, nextIndex: number, issued: number, confirmed: number[] = [], released: number[] = []) => {
        if (id !== 's1') db.prepare("INSERT INTO stores (id, owner_user_id, name, created_at) VALUES (?, 'u1', ?, 0)").run(id, `Store ${id}`);
        db.prepare('UPDATE stores SET wallet_gap_limit = ? WHERE id = ?').run(limit, id);
        db.prepare("INSERT INTO wallets (id, store_id, kind, encrypted_config, next_index, created_at) VALUES (?, ?, 'onchain', 'v1:x:y', ?, 0)").run(`w-${id}`, id, nextIndex);
        for (let i = 0; i < issued; i++) {
          db.prepare(`INSERT INTO invoices (id, store_id, wallet_id, amount, currency, amount_sats, derivation_index, address,
                        seen_on_chain, address_released_at, created_at, expires_at, updated_at)
                      VALUES (?, ?, ?, '1', 'BTC', 1000, ?, ?, ?, ?, 0, 0, 0)`)
            .run(`${id}-${i}`, id, `w-${id}`, i, `bc1q${id}x${i}`, confirmed.includes(i) ? 1 : 0, released.includes(i) ? 1 : null);
        }
      };
      store('s1', 20, 60, 60, [], [5, 6, 7]); // over the limit since before it was enforced
      store('s2', 10, 8, 8, [2]); // run 8 - 3 = 5: 50%
      store('s3', 10, 3, 3); // run 3: not listed
      store('s4', 5, 5, 5, [], [0, 1]); // at the limit
      store('s5', 100, 85, 85); // 85%
      const rows = db.prepare(readFileSync(join(dir, '..', 'reports', 'stores-near-gap-limit.sql'), 'utf8')).all() as Array<Record<string, unknown>>;
      expect(rows.map((r) => [r.store_id, r.run, r.state])).toEqual([
        ['s1', 60, 'over_limit'],
        ['s4', 5, 'at_limit'],
        ['s5', 85, 'above_80'],
        ['s2', 5, 'above_50'],
      ]);
      expect(rows[0]).toMatchObject({ wallet_gap_limit: 20, last_used_index: -1, abandoned: 3, headroom: 0, used_percent: 300, suggested_limit: 100 });
      expect(rows[3]).toMatchObject({ last_used_index: 2, headroom: 5, used_percent: 50 });
      expect(rows[2]).toMatchObject({ suggested_limit: 200 });
    });

    it('CODE-17: store tolerance and expiration bounds, wallet next_index never negative or decreasing', () => {
      expect(() => db.exec("UPDATE stores SET underpay_tolerance = 1.0 WHERE id = 's1'")).toThrow(/out of range/);
      expect(() => db.exec("UPDATE stores SET invoice_expiration_minutes = -5 WHERE id = 's1'")).toThrow(/out of range/);
      expect(() =>
        db.exec("INSERT INTO stores (id, owner_user_id, name, underpay_tolerance, created_at) VALUES ('s2', 'u1', 'x', 0.5, 0)"),
      ).toThrow(/out of range/);
      expect(() =>
        db.exec("INSERT INTO wallets (id, store_id, kind, encrypted_config, next_index, created_at) VALUES ('w9', 's1', 'onchain', 'v1:x:y', -100, 0)"),
      ).toThrow(/>= 0/);
      addWallet(db, 'w1');
      db.exec("UPDATE wallets SET next_index = 5 WHERE id = 'w1'");
      expect(() => db.exec("UPDATE wallets SET next_index = 4 WHERE id = 'w1'")).toThrow(/never decreases/);
    });

    it('ADR 0008/0009: invoice lifecycle columns have safe defaults', () => {
      addInvoice(db, 'i1', null, null, null);
      expect(
        db.prepare('SELECT state_version, watching, last_checked_at, address_released_at, address_assigned_at, review_reason FROM invoices').get(),
      ).toEqual({ state_version: 0, watching: 1, last_checked_at: null, address_released_at: null, address_assigned_at: null, review_reason: null });
      expect(() => db.exec("UPDATE invoices SET watching = 2 WHERE id = 'i1'")).toThrow(/CHECK/);
    });

    it('REV-11: required_confirmations is bounded 1..99 and new change requests need requested_by', () => {
      db.exec("UPDATE stores SET required_confirmations = 99 WHERE id = 's1'");
      expect(() => db.exec("UPDATE stores SET required_confirmations = 100 WHERE id = 's1'")).toThrow(/out of range/);
      expect(() => db.exec("UPDATE stores SET required_confirmations = 0 WHERE id = 's1'")).toThrow(/CHECK|out of range/);
      expect(() => db.exec("UPDATE stores SET required_confirmations = 1000000 WHERE id = 's1'")).toThrow(/out of range/);
      expect(() =>
        db.exec(`INSERT INTO wallet_change_requests (id, store_id, kind, encrypted_config, requested_at, not_before)
                 VALUES ('r3', 's1', 'onchain', 'v1:x:y', 0, 0)`),
      ).toThrow(/requested_by is required/);
    });

    it('CODE-02: wallet change requests record requested_by (a real user)', () => {
      db.exec(`INSERT INTO wallet_change_requests (id, store_id, kind, encrypted_config, requested_at, not_before, requested_by)
               VALUES ('r1', 's1', 'onchain', 'v1:x:y', 0, 0, 'u1')`);
      expect(() =>
        db.exec(`INSERT INTO wallet_change_requests (id, store_id, kind, encrypted_config, status, requested_at, not_before, requested_by)
                 VALUES ('r2', 's1', 'onchain', 'v1:x:y', 'cancelled', 0, 0, 'nobody')`),
      ).toThrow(/FOREIGN KEY/);
    });
  });

  it('CODE-02: pending requests filed before 0004 (unattributable) are rejected by the migration', () => {
    migrate(db, { upTo: '0003_single_source_opt_in.sql' });
    seedStore(db);
    db.exec(`INSERT INTO wallet_change_requests (id, store_id, kind, encrypted_config, status, requested_at, not_before)
             VALUES ('old', 's1', 'onchain', 'v1:x:y', 'pending', 0, 0)`);
    migrate(db, { after: '0003_single_source_opt_in.sql' });
    expect(db.prepare("SELECT status, requested_by FROM wallet_change_requests WHERE id = 'old'").get()).toEqual({
      status: 'rejected', requested_by: null,
    });
  });

  describe('0014: new-factor quarantine, not-me links, carry-over of email approvals (LOGINFIX-01 to -03)', () => {
    const H = 3_600_000;
    const seedChange = (id: string, status: string, method: string | null, approvedAt: number | null, notBefore: number) =>
      db.prepare(`INSERT INTO wallet_change_requests (id, store_id, kind, encrypted_config, status, requested_at, not_before, requested_by, approved_at, approval_method, reminder_sent_at)
                  VALUES (?, 's1', 'onchain', 'v1:x:y', ?, 0, ?, 'u1', ?, ?, 5)`).run(id, status, notBefore, approvedAt, method);

    it('an open email approval from before waits 168 h from its approval (never the old 72 h) and gets its reminder again; signature approvals and closed rows are untouched', () => {
      migrate(db, { upTo: '0013_login_review_fixes.sql' });
      seedStore(db);
      seedChange('email-open', 'approved', 'email', 1_000, 1_000 + 72 * H);
      migrate(db, { after: '0013_login_review_fixes.sql' });
      expect(db.prepare("SELECT not_before, reminder_sent_at FROM wallet_change_requests WHERE id = 'email-open'").get()).toEqual({ not_before: 1_000 + 168 * H, reminder_sent_at: null });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    it('rows that need no change keep their times', () => {
      migrate(db, { upTo: '0013_login_review_fixes.sql' });
      seedStore(db);
      db.exec(`INSERT INTO stores (id, owner_user_id, name, created_at) VALUES ('s2', 'u1', 'Two', 0)`);
      for (const [id, store, status, method, notBefore] of [
        ['sig', 's1', 'approved', 'signature', 72 * H],
        ['email-later', 's2', 'approved', 'email', 500 * H], // already later than approved_at + 168 h
        ['email-applied', 's1', 'applied', 'email', 72 * H],
        ['email-cancelled', 's1', 'cancelled', 'email', 72 * H],
      ] as const) {
        db.prepare(`INSERT INTO wallet_change_requests (id, store_id, kind, encrypted_config, status, requested_at, not_before, requested_by, approved_at, approval_method, reminder_sent_at)
                    VALUES (?, ?, 'onchain', 'v1:x:y', ?, 0, ?, 'u1', 0, ?, 5)`).run(id, store, status, notBefore, method);
      }
      migrate(db, { after: '0013_login_review_fixes.sql' });
      expect(db.prepare('SELECT id, not_before, reminder_sent_at FROM wallet_change_requests ORDER BY id').all()).toEqual([
        { id: 'email-applied', not_before: 72 * H, reminder_sent_at: 5 },
        { id: 'email-cancelled', not_before: 72 * H, reminder_sent_at: 5 },
        { id: 'email-later', not_before: 500 * H, reminder_sent_at: 5 },
        { id: 'sig', not_before: 72 * H, reminder_sent_at: 5 },
      ]);
    });

    it('existing sessions get a NULL factor age (quarantined for the gated actions); not_me_links takes only the two kinds', () => {
      migrate(db, { upTo: '0013_login_review_fixes.sql' });
      seedStore(db);
      db.exec(`INSERT INTO sessions (id_hash, public_id, user_id, auth_method, created_at, last_seen_at, expires_at, step_up_at, step_up_method) VALUES ('h', 'p', 'u1', 'passkey', 0, 0, 1, 0, 'passkey')`);
      migrate(db, { after: '0013_login_review_fixes.sql' });
      expect(db.prepare('SELECT step_up_method, step_up_factor_at FROM sessions').get()).toEqual({ step_up_method: 'passkey', step_up_factor_at: null });
      const link = (kind: string) => db.prepare(`INSERT INTO not_me_links (token_hash, user_id, kind, created_at, expires_at) VALUES (?, 'u1', ?, 0, 1)`).run(kind, kind);
      link('passkey');
      link('recovery-codes');
      expect(() => link('sign-in')).toThrow(/CHECK/);
      expect(() => db.prepare(`INSERT INTO not_me_links (token_hash, user_id, kind, created_at, expires_at) VALUES ('x', 'nobody', 'passkey', 0, 1)`).run()).toThrow(/FOREIGN/);
    });
  });

  describe('0013: login review fixes (step-up method, alert delivery)', () => {
    it('sessions and open requests from before keep their rows; the new columns are NULL (an old step-up is not strong, open requests are alerted again)', () => {
      migrate(db, { upTo: '0012_merchant_auth.sql' });
      seedStore(db);
      db.exec(`INSERT INTO sessions (id_hash, public_id, user_id, auth_method, created_at, last_seen_at, expires_at, step_up_at) VALUES ('h', 'p', 'u1', 'passkey', 0, 0, 1, 0)`);
      db.exec(`INSERT INTO wallet_change_requests (id, store_id, kind, encrypted_config, status, requested_at, not_before, requested_by)
               VALUES ('open', 's1', 'onchain', 'v1:x:y', 'approved', 0, 0, 'u1')`);
      migrate(db, { after: '0012_merchant_auth.sql' });
      expect(db.prepare('SELECT step_up_at, step_up_method FROM sessions').get()).toEqual({ step_up_at: 0, step_up_method: null });
      expect(db.prepare("SELECT status, request_alerted_at, approval_alerted_at FROM wallet_change_requests WHERE id = 'open'").get()).toEqual({
        status: 'approved', request_alerted_at: null, approval_alerted_at: null,
      });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    it('the step-up method is one of passkey, recovery-code, magic-link', () => {
      migrate(db);
      seedStore(db);
      const ins = (m: string) =>
        db.exec(`INSERT INTO sessions (id_hash, public_id, user_id, auth_method, created_at, last_seen_at, expires_at, step_up_at, step_up_method) VALUES ('${m}', '${m}', 'u1', 'passkey', 0, 0, 1, 0, '${m}')`);
      for (const m of ['passkey', 'recovery-code', 'magic-link']) ins(m);
      expect(() => ins('sms')).toThrow(/CHECK/);
    });
  });

  describe('0012: merchant sign-in, roles, audit log, wallet change approval', () => {
    it('existing store owners become owner members; requests open before 0012 (no approval path) are rejected', () => {
      migrate(db, { upTo: '0011_no_reuse.sql' });
      seedStore(db);
      db.exec(`INSERT INTO wallet_change_requests (id, store_id, kind, encrypted_config, status, requested_at, not_before, requested_by)
               VALUES ('old', 's1', 'onchain', 'v1:x:y', 'pending', 0, 0, 'u1')`);
      migrate(db, { after: '0011_no_reuse.sql' });
      expect(db.prepare('SELECT user_id, store_id, role FROM memberships').all()).toEqual([{ user_id: 'u1', store_id: 's1', role: 'owner' }]);
      expect(db.prepare("SELECT status FROM wallet_change_requests WHERE id = 'old'").get()).toEqual({ status: 'rejected' });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    it('roles are owner or viewer; at most one open wallet change per store', () => {
      migrate(db);
      seedStore(db);
      expect(() => db.exec(`INSERT INTO memberships (user_id, store_id, role, created_at) VALUES ('u1', 's1', 'admin', 0)`)).toThrow(/CHECK/);
      const req = (id: string, status: string) =>
        db.exec(`INSERT INTO wallet_change_requests (id, store_id, kind, encrypted_config, status, requested_at, not_before, requested_by)
                 VALUES ('${id}', 's1', 'onchain', 'v1:x:y', '${status}', 0, 0, 'u1')`);
      req('a', 'pending');
      expect(() => req('b', 'approved')).toThrow(/UNIQUE/);
      req('c', 'cancelled');
      db.exec(`UPDATE wallet_change_requests SET status = 'applied' WHERE id = 'a'`);
      req('d', 'approved');
    });

    it('the audit log is append-only: no update, no delete of a row younger than 400 days', () => {
      migrate(db);
      const now = Date.now();
      db.exec(`INSERT INTO audit_log (at, action) VALUES (${now}, 'sign_in'), (${now - 401 * 86_400_000}, 'sign_in')`);
      expect(() => db.exec(`UPDATE audit_log SET outcome = 'fail'`)).toThrow(/append-only/);
      expect(() => db.exec(`DELETE FROM audit_log WHERE at = ${now}`)).toThrow(/400 days/);
      db.exec(`DELETE FROM audit_log WHERE at < ${now - 400 * 86_400_000}`);
      expect(db.prepare('SELECT COUNT(*) AS n FROM audit_log').get()).toEqual({ n: 1 });
    });

    it('an email link must be bound to a browser nonce, except an operator invite', () => {
      migrate(db);
      seedStore(db);
      const link = (purpose: string, nonce: string | null) =>
        db.prepare(`INSERT INTO magic_links (token_hash, user_id, purpose, nonce_hash, created_at, expires_at) VALUES (?, 'u1', ?, ?, 0, 1)`).run(`${purpose}${nonce}`, purpose, nonce);
      expect(() => link('sign-in', null)).toThrow(/bound to the browser/);
      link('sign-in', 'n');
      link('invite', null);
    });
  });
});
