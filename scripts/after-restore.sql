-- Run once after a D1 restore, BEFORE MAINTENANCE or WALLET_CHANGE_REQUESTS_ENABLED is switched back
-- (docs/operations.md, "Backup and restore"; final audit O-02 to O-04). From apps/worker:
--
--   npx wrangler d1 execute opentill --remote --file ../../scripts/after-restore.sql
--
-- A restore brings back whatever was ended after the restore point. This ends all of it, wanted or not:
-- open wallet changes, sessions, API keys, email links, WebAuthn challenges and recovery codes. It also
-- disables EVERY store; the operator enables them one at a time once their wallet is known to be safe.
-- It cannot know about passkeys or memberships that had been removed, or webhooks that had been changed:
-- the runbook covers those by hand.
--
-- DO NOT run it again after stores have been enabled: it would disable them and cancel new wallet changes.
-- The schema must be current: apply pending migrations first.

INSERT INTO audit_log (at, store_id, action, detail)
SELECT CAST(strftime('%s', 'now') AS INTEGER) * 1000, store_id, 'wallet_change_cancelled',
       json_object('by', 'operator-after-restore', 'requestId', id)
  FROM wallet_change_requests WHERE status IN ('pending', 'approved');

UPDATE wallet_change_requests SET status = 'cancelled', decided_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE status IN ('pending', 'approved');

UPDATE sessions SET revoked_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE revoked_at IS NULL;

UPDATE api_keys SET revoked_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE revoked_at IS NULL;

-- Sign-in, step-up, wallet approval and invite links, then "this was not me" links.
UPDATE magic_links SET used_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE used_at IS NULL;
UPDATE not_me_links SET used_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE used_at IS NULL;

DELETE FROM webauthn_challenges;

-- A restore can un-use a code or bring back a replaced set. Users make new ones.
DELETE FROM recovery_codes;

UPDATE stores SET disabled = 1;

INSERT INTO audit_log (at, action, detail)
VALUES (CAST(strftime('%s', 'now') AS INTEGER) * 1000, 'operator_after_restore', '{"by":"after-restore.sql"}');
