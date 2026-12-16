-- 0004: wallet change requests record who asked (audit CODE-02, ADDR-01).

-- The route is disabled (HTTP 501) until merchant login ships. When it is
-- enabled it requires a session that owns the store and records the user here.
-- Nullable only because ALTER TABLE cannot add a NOT NULL column without a
-- default; the application always sets it.
ALTER TABLE wallet_change_requests ADD COLUMN requested_by TEXT REFERENCES users(id);

-- Requests filed before this migration came from an unauthenticated route and
-- cannot be attributed to anyone: never apply them.
UPDATE wallet_change_requests
   SET status = 'rejected', decided_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE requested_by IS NULL AND status = 'pending';
