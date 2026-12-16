-- 0013: fixes from the independent review of the merchant login (docs/security-review-login.md; ADR 0011).
-- Times are unix milliseconds.

-- LOGIN-01: how a session was last stepped up. Only 'passkey' and 'recovery-code' confirm wallet, webhook and
-- API key changes; an email link ('magic-link', possible only for a user without a passkey) does not.
-- Sessions that exist before this migration have NULL: they count as an email-link step-up (not strong).
ALTER TABLE sessions ADD COLUMN step_up_method TEXT CHECK (step_up_method IN ('passkey', 'recovery-code', 'magic-link'));

-- LOGIN-04: when an alert for the request, and for its approval, was accepted by the email service for at
-- least one owner. The cron applies an approved change only when both are set (and retries the alerts).
-- Requests that are open when this migration runs get their alerts sent again by the cron.
ALTER TABLE wallet_change_requests ADD COLUMN request_alerted_at INTEGER;
ALTER TABLE wallet_change_requests ADD COLUMN approval_alerted_at INTEGER;
