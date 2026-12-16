-- 0005: per-store gap window (audit CODE-01, ADR 0005) and bounds on store and
-- wallet settings (CODE-17).

-- Outstanding unpaid on-chain addresses allowed ahead of the last confirmed
-- payment. Must not exceed the gap limit configured in the merchant's wallet,
-- or the wallet will not discover payments beyond it.
ALTER TABLE stores ADD COLUMN gap_window INTEGER NOT NULL DEFAULT 20
  CHECK (gap_window BETWEEN 1 AND 1000);

-- SQLite cannot add CHECK constraints to existing columns, so enforce the
-- bounds with triggers. The code also clamps these values.
CREATE TRIGGER stores_bounds_insert
BEFORE INSERT ON stores
WHEN NEW.underpay_tolerance < 0 OR NEW.underpay_tolerance > 0.05
  OR NEW.invoice_expiration_minutes < 1 OR NEW.invoice_expiration_minutes > 1440
BEGIN
  SELECT RAISE(ABORT, 'store setting out of range');
END;

CREATE TRIGGER stores_bounds_update
BEFORE UPDATE OF underpay_tolerance, invoice_expiration_minutes ON stores
WHEN NEW.underpay_tolerance < 0 OR NEW.underpay_tolerance > 0.05
  OR NEW.invoice_expiration_minutes < 1 OR NEW.invoice_expiration_minutes > 1440
BEGIN
  SELECT RAISE(ABORT, 'store setting out of range');
END;

CREATE TRIGGER wallets_next_index_insert
BEFORE INSERT ON wallets
WHEN NEW.next_index < 0
BEGIN
  SELECT RAISE(ABORT, 'next_index must be >= 0');
END;

-- next_index only moves forward: indexes are never reissued.
CREATE TRIGGER wallets_next_index_update
BEFORE UPDATE OF next_index ON wallets
WHEN NEW.next_index < OLD.next_index
BEGIN
  SELECT RAISE(ABORT, 'next_index never decreases');
END;
