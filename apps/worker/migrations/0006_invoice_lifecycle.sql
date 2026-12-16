-- 0006: lazy address assignment (ADR 0008), outbox and reconciler (ADR 0009,
-- audit CODE-03/CODE-13), safe gap-window release (CODE-01).

-- Version of the invoice Durable Object state last written here. Outbox
-- updates apply only if not older (idempotent, ordered).
ALTER TABLE invoices ADD COLUMN state_version INTEGER NOT NULL DEFAULT 0;
-- Set when the address was assigned (lazily, on first reveal).
ALTER TABLE invoices ADD COLUMN address_assigned_at INTEGER;
-- Set when an expired, never-seen address stopped counting toward the gap
-- window. The address is never reissued.
ALTER TABLE invoices ADD COLUMN address_released_at INTEGER;
-- 1 while the Durable Object still has something to watch; the cron
-- reconciler nudges watched invoices whose last check is too old.
ALTER TABLE invoices ADD COLUMN watching INTEGER NOT NULL DEFAULT 1 CHECK (watching IN (0, 1));
ALTER TABLE invoices ADD COLUMN last_checked_at INTEGER;
-- 'paid-late' or 'unconfirmed-at-deadline' while the merchant must decide.
ALTER TABLE invoices ADD COLUMN review_reason TEXT;
CREATE INDEX invoices_watch ON invoices(watching, last_checked_at);

-- invoices.seen_on_chain now means "a payment to this address has at least
-- one agreed confirmation" (CODE-07): 0-conf payments no longer set it.

-- Webhook deliveries are keyed by a delivery id derived from (event, webhook),
-- so retries and duplicate queue messages update one row.
ALTER TABLE webhook_deliveries ADD COLUMN event_id TEXT;
CREATE INDEX webhook_deliveries_event ON webhook_deliveries(event_id);
