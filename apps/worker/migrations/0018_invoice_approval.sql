-- 0018: manual invoice approval (ADR 0013).
--
-- A store can hold new invoices until a signed-in owner approves or declines each one. `invoice_approval` is the
-- store's setting ('off', the default, or 'manual'); `approval_hold_hours` is how long a held invoice waits for a
-- decision before it expires. Each invoice snapshots the mode when it is created, so switching the setting off later
-- does not release invoices that are already held.
--
-- `invoices.approval` mirrors the state kept in the invoice's Durable Object, for listing and filtering: NULL for an
-- invoice that never needed approval, 'pending' while it is held, 'approved' or 'declined' after the decision, and
-- 'expired' when the hold ran out with no decision. Nothing else about an existing invoice changes.
ALTER TABLE stores ADD COLUMN invoice_approval TEXT NOT NULL DEFAULT 'off' CHECK (invoice_approval IN ('off', 'manual'));
ALTER TABLE stores ADD COLUMN approval_hold_hours INTEGER NOT NULL DEFAULT 72 CHECK (approval_hold_hours BETWEEN 1 AND 720);
ALTER TABLE invoices ADD COLUMN approval TEXT CHECK (approval IN ('pending', 'approved', 'declined', 'expired'));
CREATE INDEX invoices_approval ON invoices(store_id, created_at) WHERE approval = 'pending';
