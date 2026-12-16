-- 0011: no address reuse, final rule (ADR 0005; audit REV-30, REV-31, REV-41, REV-25).
--
-- Migration 0008 let a released address be issued to a second invoice. That is
-- withdrawn: an address, and the (wallet, derivation index) it comes from, goes
-- to exactly one invoice, ever. A late or delayed payment to a released address
-- can then only ever concern the invoice it was issued to (REV-31), and there is
-- no "quarantine" (REV-30): a released address is bookkeeping, still counted in
-- the wallet's gap run, never reissued.
--
-- Forward-only. What this does to a database that went through 0008:
--  * Rows keep everything they have, released ones included. The allocator
--    counts every index on an invoice row toward the run, so nothing that was
--    released under any rule (including 0008's blanket carry-over, REV-41)
--    stops counting.
--  * If 0008's reuse ever actually happened, two invoices share an address and
--    index. That cannot be made unique without deleting history, and it must
--    not fail silently: every such earlier holder is listed in
--    address_reuse_conflicts (query it after migrating; the doc says what to do)
--    and flagged address_shared_legacy = 1, which exempts only those historical
--    rows from uniqueness. The latest holder of each address keeps the claim.
--  * The 0008 reissue triggers and address_reusable are dropped, and uniqueness
--    is restored for every other row, and enforced by triggers against ALL rows
--    including the flagged ones, so no new invoice can ever take a used address.

-- 1. Which invoices share an address or a (wallet, index) with a preferred
--    holder: the live one, else the most recently created.
CREATE TABLE address_reuse_conflicts (
  invoice_id       TEXT PRIMARY KEY REFERENCES invoices(id),
  store_id         TEXT NOT NULL,
  wallet_id        TEXT,
  derivation_index INTEGER,
  address          TEXT,
  kept_invoice_id  TEXT NOT NULL,  -- the holder that keeps the address and index
  detected_at      INTEGER NOT NULL
);

ALTER TABLE invoices ADD COLUMN address_shared_legacy INTEGER NOT NULL DEFAULT 0
  CHECK (address_shared_legacy IN (0, 1));

-- r is an earlier holder when some other row o shares its address or its
-- (wallet, index) and is preferred over it.
-- An ordinary table, dropped below: D1 refuses TEMP tables (SQLITE_AUTH).
CREATE TABLE reuse_pairs AS
SELECT r.id AS earlier_id, o.id AS kept_id
  FROM invoices r
  JOIN invoices o
    ON o.id <> r.id
   AND ((r.address IS NOT NULL AND o.address = r.address)
     OR (r.wallet_id IS NOT NULL AND r.derivation_index IS NOT NULL
         AND o.wallet_id = r.wallet_id AND o.derivation_index = r.derivation_index))
 WHERE (o.address_released_at IS NULL AND r.address_released_at IS NOT NULL)
    OR ((o.address_released_at IS NULL) = (r.address_released_at IS NULL)
        AND (o.created_at > r.created_at OR (o.created_at = r.created_at AND o.id > r.id)));

INSERT INTO address_reuse_conflicts (invoice_id, store_id, wallet_id, derivation_index, address, kept_invoice_id, detected_at)
SELECT r.id, r.store_id, r.wallet_id, r.derivation_index, r.address,
       (SELECT p2.kept_id FROM reuse_pairs p2 JOIN invoices k ON k.id = p2.kept_id
         WHERE p2.earlier_id = r.id
         ORDER BY (k.address_released_at IS NULL) DESC, k.created_at DESC, k.id DESC LIMIT 1),
       CAST(strftime('%s', 'now') AS INTEGER) * 1000
  FROM invoices r
 WHERE r.id IN (SELECT earlier_id FROM reuse_pairs);

UPDATE invoices SET address_shared_legacy = 1 WHERE id IN (SELECT invoice_id FROM address_reuse_conflicts);
DROP TABLE reuse_pairs;

-- 2. Drop the reuse mechanism.
DROP TRIGGER invoices_reissue_insert;
DROP TRIGGER invoices_reissue_update;
ALTER TABLE invoices DROP COLUMN address_reusable;

-- 3. Uniqueness again for every row except the flagged historical duplicates.
DROP INDEX invoices_wallet_derivation_index_unique;
DROP INDEX invoices_address_unique;
CREATE UNIQUE INDEX invoices_wallet_derivation_index_unique ON invoices(wallet_id, derivation_index)
  WHERE address_shared_legacy = 0;
CREATE UNIQUE INDEX invoices_address_unique ON invoices(address) WHERE address_shared_legacy = 0;

-- 4. The flag is set by this migration only. Nothing can create a new duplicate:
--    an address or index on any invoice row, flagged or not, is never given to
--    another invoice, whatever the allocator believes (defence in depth).
CREATE TRIGGER invoices_legacy_flag_insert
BEFORE INSERT ON invoices
WHEN NEW.address_shared_legacy <> 0
BEGIN
  SELECT RAISE(ABORT, 'address_shared_legacy is set by migration 0011 only');
END;

CREATE TRIGGER invoices_legacy_flag_update
BEFORE UPDATE OF address_shared_legacy ON invoices
WHEN NEW.address_shared_legacy <> OLD.address_shared_legacy
BEGIN
  SELECT RAISE(ABORT, 'address_shared_legacy is set by migration 0011 only');
END;

CREATE TRIGGER invoices_never_reuse_insert
BEFORE INSERT ON invoices
WHEN (NEW.address IS NOT NULL AND EXISTS (SELECT 1 FROM invoices WHERE address = NEW.address))
  OR (NEW.wallet_id IS NOT NULL AND NEW.derivation_index IS NOT NULL
      AND EXISTS (SELECT 1 FROM invoices WHERE wallet_id = NEW.wallet_id AND derivation_index = NEW.derivation_index))
BEGIN
  SELECT RAISE(ABORT, 'an address and derivation index are never issued to a second invoice');
END;

CREATE TRIGGER invoices_never_reuse_update
BEFORE UPDATE OF wallet_id, derivation_index, address ON invoices
WHEN (NEW.address IS NOT NULL AND EXISTS (SELECT 1 FROM invoices WHERE address = NEW.address AND id <> NEW.id))
  OR (NEW.wallet_id IS NOT NULL AND NEW.derivation_index IS NOT NULL
      AND EXISTS (SELECT 1 FROM invoices WHERE wallet_id = NEW.wallet_id AND derivation_index = NEW.derivation_index AND id <> NEW.id))
BEGIN
  SELECT RAISE(ABORT, 'an address and derivation index are never issued to a second invoice');
END;
