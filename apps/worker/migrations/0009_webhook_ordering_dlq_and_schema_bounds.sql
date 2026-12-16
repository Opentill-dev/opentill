-- 0009: webhook ordering, redelivery and dead letters (audit REV-08), cron
-- reconciler selection (REV-09), schema bounds (REV-11).

-- Invoice state version that produced the event: lets the consumer skip an
-- older event of the same invoice once a newer one was delivered, and is sent
-- to receivers as a monotonic sequence number.
ALTER TABLE webhook_deliveries ADD COLUMN event_version INTEGER;
-- The queue job (JSON) that produced the delivery. Failed deliveries are the
-- dead-letter set; this is what a merchant redelivery re-sends. NULL on rows
-- written before this migration (not redeliverable).
ALTER TABLE webhook_deliveries ADD COLUMN payload TEXT;
CREATE INDEX webhook_deliveries_order ON webhook_deliveries(webhook_id, invoice_id, event_version);
CREATE INDEX webhook_deliveries_status ON webhook_deliveries(webhook_id, status, created_at);

-- Reconciler: watched invoices, oldest check first.
CREATE INDEX invoices_reconcile ON invoices(last_checked_at, id) WHERE watching = 1;

-- REV-11. Above 99 confirmations verification rejects the depth and invoices
-- sit in Confirming forever. Triggers, because SQLite cannot add a CHECK to an
-- existing column. Existing out-of-range rows are not touched (code clamps).
CREATE TRIGGER stores_confirmations_insert
BEFORE INSERT ON stores
WHEN NEW.required_confirmations < 1 OR NEW.required_confirmations > 99
BEGIN
  SELECT RAISE(ABORT, 'required_confirmations out of range');
END;

CREATE TRIGGER stores_confirmations_update
BEFORE UPDATE OF required_confirmations ON stores
WHEN NEW.required_confirmations < 1 OR NEW.required_confirmations > 99
BEGIN
  SELECT RAISE(ABORT, 'required_confirmations out of range');
END;

-- 0004 left requested_by nullable; new requests must be attributed.
CREATE TRIGGER wallet_change_requests_requested_by
BEFORE INSERT ON wallet_change_requests
WHEN NEW.requested_by IS NULL
BEGIN
  SELECT RAISE(ABORT, 'requested_by is required');
END;
