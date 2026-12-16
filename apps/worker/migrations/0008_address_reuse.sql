-- 0008: reuse of released, never-paid addresses (audit REV-16, REV-25; ADR 0005).
--
-- Releasing an address (REV-01) did not free any room under the wallet gap
-- limit (REV-02), so abandoned reveals locked checkout for good. A released
-- address that never had an agreed observation (`address_reusable = 1`) may now
-- be issued to a new invoice, lowest index first, after both chain sources have
-- again reported it empty. Every other address is still issued once only.

-- Set together with address_released_at. 1 = no agreed observation of a payment
-- to this address, ever. Rows released before this migration were released
-- under a rule that also required that nothing at all had been seen, so they
-- carry over as reusable (the allocator re-checks both sources before reissue).
ALTER TABLE invoices ADD COLUMN address_reusable INTEGER NOT NULL DEFAULT 0
  CHECK (address_reusable IN (0, 1));
UPDATE invoices SET address_reusable = 1 WHERE address_released_at IS NOT NULL;

-- Uniqueness now covers the invoices that currently hold an address: a
-- released invoice no longer does. Two live invoices still never share an
-- index or an address (fail closed).
DROP INDEX invoices_wallet_derivation_index_unique;
DROP INDEX invoices_address_unique;
CREATE UNIQUE INDEX invoices_wallet_derivation_index_unique ON invoices(wallet_id, derivation_index)
  WHERE address_released_at IS NULL;
CREATE UNIQUE INDEX invoices_address_unique ON invoices(address) WHERE address_released_at IS NULL;
CREATE INDEX invoices_address_lookup ON invoices(address);

-- Defence in depth: an address or index whose earlier invoice is not marked
-- reusable (a payment was ever observed, or it was never released) cannot be
-- put on another invoice, whatever the allocator believes.
CREATE TRIGGER invoices_reissue_insert
BEFORE INSERT ON invoices
WHEN NEW.address IS NOT NULL AND EXISTS (
  SELECT 1 FROM invoices WHERE address = NEW.address AND address_reusable = 0
)
BEGIN
  SELECT RAISE(ABORT, 'address was used by another invoice and is not reusable');
END;

CREATE TRIGGER invoices_reissue_update
BEFORE UPDATE OF wallet_id, derivation_index, address ON invoices
WHEN NEW.address IS NOT NULL AND EXISTS (
  SELECT 1 FROM invoices WHERE address = NEW.address AND id <> NEW.id AND address_reusable = 0
)
BEGIN
  SELECT RAISE(ABORT, 'address was used by another invoice and is not reusable');
END;
