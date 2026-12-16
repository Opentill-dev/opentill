-- 0014: second round of the login review (docs/security-review-login-fixes.md; ADR 0011). Additive.
-- Times are unix milliseconds.

-- LOGINFIX-01: the age of the factor behind a session's step-up: created_at of the passkey that was asserted, or of
-- the recovery-code set that was used. NULL for an email-link step-up and for sessions that exist when this runs:
-- "age unknown" counts as quarantined for the gated actions (wallet change request and its email approval, passkey
-- removal, recovery-code generation), so the user confirms again once.
ALTER TABLE sessions ADD COLUMN step_up_factor_at INTEGER;

-- LOGINFIX-02: "this was not me" links in the passkey-added and recovery-codes mails. Only the HMAC of the token is
-- stored. One use, short lived. The link can only reduce access (see auth/routes.ts).
CREATE TABLE not_me_links (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  kind        TEXT NOT NULL CHECK (kind IN ('passkey', 'recovery-codes')),
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER
);
CREATE INDEX not_me_links_user ON not_me_links(user_id, created_at);

-- LOGINFIX-03: a change approved by email before 0013 kept the old 72 h clock. It waits 168 h from its approval, like
-- every email approval now (the cron also refuses to apply an email approval before approved_at + 168 h). Its 24 h
-- reminder is sent again for the new time.
UPDATE wallet_change_requests
   SET not_before = MAX(not_before, approved_at + 604800000), reminder_sent_at = NULL
 WHERE status = 'approved' AND approval_method = 'email' AND approved_at IS NOT NULL AND not_before < approved_at + 604800000;
