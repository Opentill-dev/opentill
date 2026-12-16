-- 0010: launch controls (audit #4: REV-36, REV-39).

-- REV-36. Per-store kill switch: `disabled = 1` makes invoice creation and the
-- address reveal (public checkout and the merchant's activate call) answer 503
-- for that store. Status reads, the cron, invoice alarms and webhook delivery
-- are not affected. Flipped by the operator in SQL only: no API route can set
-- it, so a leaked API key cannot undo it (docs/launch-controls.md).
ALTER TABLE stores ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1));

-- REV-36. Largest invoice a store may create, in sats, checked after fiat
-- conversion. The default (0.01 BTC) is deliberately conservative for launch and
-- also applies to stores that existed before this migration. Settable through
-- PUT /api/v1/stores/:storeId/limits (canmodifystoresettings) up to the
-- deployment ceiling (MAX_INVOICE_SATS_CEILING), or by the operator in SQL.
ALTER TABLE stores ADD COLUMN max_invoice_sats INTEGER NOT NULL DEFAULT 1000000;

-- Bounds, as triggers (SQLite cannot add a CHECK to an existing column): the
-- dust floor of invoice-request.ts up to the 21 million BTC supply.
CREATE TRIGGER stores_max_invoice_sats_insert
BEFORE INSERT ON stores
WHEN NEW.max_invoice_sats < 546 OR NEW.max_invoice_sats > 2100000000000000
BEGIN
  SELECT RAISE(ABORT, 'max_invoice_sats out of range');
END;

CREATE TRIGGER stores_max_invoice_sats_update
BEFORE UPDATE OF max_invoice_sats ON stores
WHEN NEW.max_invoice_sats < 546 OR NEW.max_invoice_sats > 2100000000000000
BEGIN
  SELECT RAISE(ABORT, 'max_invoice_sats out of range');
END;

-- REV-39. A merchant redelivery is its own attempt row. The original
-- `webhook_deliveries` row is never downgraded by it: a failed redelivery used
-- to turn a delivered row into `failed`, which also hid it from the ordering
-- check. A successful redelivery still marks a `failed` original `delivered`.
-- `id` is the redelivery's own delivery id (the one the receiver saw).
CREATE TABLE webhook_redeliveries (
  id           TEXT PRIMARY KEY,
  delivery_id  TEXT NOT NULL REFERENCES webhook_deliveries(id) ON DELETE CASCADE,
  webhook_id   TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('delivered', 'failed')),
  http_status  INTEGER,
  last_error   TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX webhook_redeliveries_delivery ON webhook_redeliveries(delivery_id, created_at);
