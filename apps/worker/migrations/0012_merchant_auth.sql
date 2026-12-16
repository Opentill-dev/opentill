-- 0012: merchant sign-in, roles, audit log and the protected wallet change (REV-37, CODE-02, ADDR-01,
-- ADDR-06; ADR 0011). Times are unix milliseconds. Every secret is stored as a hash only.

-- Users already exist (0001). Emails are stored lower-cased by the code and the provisioning script.
ALTER TABLE users ADD COLUMN last_sign_in_at INTEGER;

-- Who may do what in a store. owner: everything; viewer: read only. The provisioning script creates the
-- first owner; existing stores get their stores.owner_user_id as owner.
CREATE TABLE memberships (
  user_id     TEXT NOT NULL REFERENCES users(id),
  store_id    TEXT NOT NULL REFERENCES stores(id),
  role        TEXT NOT NULL CHECK (role IN ('owner', 'viewer')),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, store_id)
);
CREATE INDEX memberships_store ON memberships(store_id, role);
INSERT INTO memberships (user_id, store_id, role, created_at) SELECT owner_user_id, id, 'owner', created_at FROM stores;

-- WebAuthn credentials (passkeys). id is the credential id (base64url); the public key is COSE, base64url.
CREATE TABLE passkeys (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  public_key    TEXT NOT NULL,
  sign_count    INTEGER NOT NULL DEFAULT 0 CHECK (sign_count >= 0),
  transports    TEXT NOT NULL DEFAULT '[]',
  name          TEXT NOT NULL,
  backed_up     INTEGER NOT NULL DEFAULT 0 CHECK (backed_up IN (0, 1)),
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER
);
CREATE INDEX passkeys_user ON passkeys(user_id);

-- Server-side sessions. id_hash = HMAC-SHA256(SESSION_PEPPER, cookie value); the cookie value is never
-- stored. public_id is a separate random id shown in the session list (revoking one by it).
CREATE TABLE sessions (
  id_hash       TEXT PRIMARY KEY,
  public_id     TEXT NOT NULL UNIQUE,
  user_id       TEXT NOT NULL REFERENCES users(id),
  auth_method   TEXT NOT NULL CHECK (auth_method IN ('passkey', 'magic-link')),
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,           -- absolute timeout
  step_up_at    INTEGER,                    -- last fresh passkey / recovery code / magic link (no passkey)
  user_agent    TEXT,
  revoked_at    INTEGER
);
CREATE INDEX sessions_user ON sessions(user_id, revoked_at);

-- One-time challenges for WebAuthn ceremonies (sign-in, step-up, adding a passkey). Single use, short lived.
CREATE TABLE webauthn_challenges (
  id            TEXT PRIMARY KEY,
  challenge     TEXT NOT NULL,
  purpose       TEXT NOT NULL CHECK (purpose IN ('sign-in', 'step-up', 'register')),
  session_hash  TEXT,                       -- step-up and register: bound to the session that asked
  expires_at    INTEGER NOT NULL,
  used_at       INTEGER
);

-- Email links. token_hash = HMAC(SESSION_PEPPER, token); nonce_hash binds the link to the browser that asked
-- (cookie). Only created for known users: an unknown email gets the same answer and nothing is stored.
-- 'invite' links are made by the operator's provisioning script (no browser to bind to), single use, 24 h.
CREATE TABLE magic_links (
  token_hash    TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  purpose       TEXT NOT NULL CHECK (purpose IN ('sign-in', 'step-up', 'wallet-change', 'invite')),
  nonce_hash    TEXT,                       -- NULL only for 'invite' (printed once by scripts/provision.mjs)
  session_hash  TEXT,                       -- step-up and wallet-change: the session that asked
  request_id    TEXT,                       -- wallet-change: the change request it confirms
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  used_at       INTEGER
);
CREATE INDEX magic_links_user ON magic_links(user_id, created_at);

-- Recovery codes: 10 per user, single use, hashed. Regenerating replaces all of them.
CREATE TABLE recovery_codes (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  code_hash   TEXT NOT NULL UNIQUE,
  created_at  INTEGER NOT NULL,
  used_at     INTEGER
);
CREATE INDEX recovery_codes_user ON recovery_codes(user_id, used_at);

-- API keys made in the dashboard record who made them (user_id, from 0001) and show a non-secret prefix.
ALTER TABLE api_keys ADD COLUMN key_prefix TEXT;

-- Append-only audit log. Rows cannot be changed; they can be deleted only once older than 400 days
-- (the retention the cron applies). actor: a user id or an API key id. ip_hash is a truncated hash.
CREATE TABLE audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  store_id    TEXT,
  user_id     TEXT,
  api_key_id  TEXT,
  action      TEXT NOT NULL,
  outcome     TEXT NOT NULL DEFAULT 'ok' CHECK (outcome IN ('ok', 'fail')),
  ip_hash     TEXT,
  detail      TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_log_store ON audit_log(store_id, at);
CREATE INDEX audit_log_user ON audit_log(user_id, at);

CREATE TRIGGER audit_log_no_update
BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TRIGGER audit_log_retention_only
BEFORE DELETE ON audit_log
WHEN OLD.at > (CAST(strftime('%s', 'now') AS INTEGER) - 400 * 86400) * 1000
BEGIN
  SELECT RAISE(ABORT, 'audit_log rows are kept for 400 days');
END;

-- Wallet change requests (0002, 0004): the approval and cooldown of ADDR-01.
--   pending   filed by an owner, waiting for approval (old-wallet signature, or step-up + email link)
--   approved  approved; the cooldown runs until not_before; the old wallet stays active
--   applied   the cron made it the active wallet (new_wallet_id) and retired the old one
--   cancelled an owner cancelled it, or it was not approved before challenge_expires_at ('rejected')
ALTER TABLE wallet_change_requests ADD COLUMN old_wallet_id TEXT REFERENCES wallets(id);
ALTER TABLE wallet_change_requests ADD COLUMN script_type TEXT;
ALTER TABLE wallet_change_requests ADD COLUMN new_first_address TEXT;
ALTER TABLE wallet_change_requests ADD COLUMN new_fingerprint TEXT;
ALTER TABLE wallet_change_requests ADD COLUMN challenge TEXT;
ALTER TABLE wallet_change_requests ADD COLUMN challenge_expires_at INTEGER;
ALTER TABLE wallet_change_requests ADD COLUMN approved_at INTEGER;
ALTER TABLE wallet_change_requests ADD COLUMN approved_by TEXT REFERENCES users(id);
ALTER TABLE wallet_change_requests ADD COLUMN approval_method TEXT CHECK (approval_method IN ('signature', 'email'));
ALTER TABLE wallet_change_requests ADD COLUMN signature_format TEXT;
ALTER TABLE wallet_change_requests ADD COLUMN cancelled_by TEXT REFERENCES users(id);
ALTER TABLE wallet_change_requests ADD COLUMN applied_at INTEGER;
ALTER TABLE wallet_change_requests ADD COLUMN new_wallet_id TEXT; -- no FK: written in the same batch, before the wallet row
ALTER TABLE wallet_change_requests ADD COLUMN reminder_sent_at INTEGER;

-- Requests filed before this migration never had an approval path: never apply them.
UPDATE wallet_change_requests
   SET status = 'rejected', decided_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE status IN ('pending', 'approved');

-- At most one open (pending or approved) change per store.
CREATE UNIQUE INDEX wallet_change_requests_one_open ON wallet_change_requests(store_id) WHERE status IN ('pending', 'approved');
CREATE INDEX wallet_change_requests_due ON wallet_change_requests(status, not_before);

-- Webhook deliveries of store events (StoreWalletChange*) have no invoice: invoice_id stays NULL (allowed).

CREATE TRIGGER magic_links_nonce_required
BEFORE INSERT ON magic_links
WHEN NEW.nonce_hash IS NULL AND NEW.purpose <> 'invite'
BEGIN
  SELECT RAISE(ABORT, 'an email link must be bound to the browser that asked for it');
END;
