-- 0007: the store setting becomes the merchant wallet's gap limit (audit REV-02).
--
-- `gap_window` (0005) counted unpaid addresses and was released-aware, so the
-- run of unused addresses could grow past what the merchant's wallet scans.
-- `wallet_gap_limit` is the gap limit configured in the merchant's wallet: no
-- address is issued more than that many indexes past the last confirmed
-- payment, released addresses included (ADR 0005). Existing values carry over;
-- the 1..1000 CHECK follows the renamed column.
ALTER TABLE stores RENAME COLUMN gap_window TO wallet_gap_limit;
