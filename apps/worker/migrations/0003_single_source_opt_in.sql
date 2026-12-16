-- 0003: single-source chain data is merchant opt-in (audit CHAIN-01, ADR 0002).

-- 0 (default): when only one chain source answers, invoices hold their state.
-- 1: the one source is used with one extra confirmation, and the check is
--    recorded as degraded on the invoice.
ALTER TABLE stores ADD COLUMN allow_single_source INTEGER NOT NULL DEFAULT 0
  CHECK (allow_single_source IN (0, 1));
