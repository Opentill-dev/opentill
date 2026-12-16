-- 0022: payment emails (docs/email-notifications-plan.md).
--
-- Per-store switches. Merchant mails go to the store's owners; the shopper receipt is an opt-in and defaults to off.
-- `email_sent` makes every mail idempotent (one row per invoice and kind) and is what the per-store daily cap counts.
-- Additive: new columns with defaults and a new table. Apply this migration BEFORE the code that selects them.
ALTER TABLE stores ADD COLUMN notify_paid INTEGER NOT NULL DEFAULT 1 CHECK (notify_paid IN (0, 1));
ALTER TABLE stores ADD COLUMN notify_attention INTEGER NOT NULL DEFAULT 1 CHECK (notify_attention IN (0, 1));
ALTER TABLE stores ADD COLUMN notify_expired INTEGER NOT NULL DEFAULT 0 CHECK (notify_expired IN (0, 1));
ALTER TABLE stores ADD COLUMN notify_receipt INTEGER NOT NULL DEFAULT 0 CHECK (notify_receipt IN (0, 1));

CREATE TABLE email_sent (
  key        TEXT PRIMARY KEY,
  store_id   TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX email_sent_store_time ON email_sent (store_id, created_at);
