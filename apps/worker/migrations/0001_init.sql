-- Initial schema. Times are unix milliseconds. Amounts are integer sats.

CREATE TABLE users (
  id          TEXT PRIMARY KEY,
  email       TEXT NOT NULL UNIQUE,
  created_at  INTEGER NOT NULL
);

CREATE TABLE stores (
  id                          TEXT PRIMARY KEY,
  owner_user_id               TEXT NOT NULL REFERENCES users(id),
  name                        TEXT NOT NULL,
  default_currency            TEXT NOT NULL DEFAULT 'BTC',
  invoice_expiration_minutes  INTEGER NOT NULL DEFAULT 15,
  required_confirmations      INTEGER NOT NULL DEFAULT 2 CHECK (required_confirmations >= 1),
  underpay_tolerance          REAL NOT NULL DEFAULT 0.005,
  created_at                  INTEGER NOT NULL
);

-- Only the SHA-256 hash of an API key is stored.
CREATE TABLE api_keys (
  id            TEXT PRIMARY KEY,
  key_hash      TEXT NOT NULL UNIQUE,
  store_id      TEXT NOT NULL REFERENCES stores(id),
  user_id       TEXT NOT NULL REFERENCES users(id),
  label         TEXT,
  permissions   TEXT NOT NULL DEFAULT '[]', -- JSON array of Greenfield permissions
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER,
  revoked_at    INTEGER
);
CREATE INDEX api_keys_store ON api_keys(store_id);

-- Watch-only wallet configs, encrypted with AES-256-GCM (key outside D1).
-- onchain: descriptor or xpub; nwc: Nostr Wallet Connect URI.
CREATE TABLE wallets (
  id                TEXT PRIMARY KEY,
  store_id          TEXT NOT NULL REFERENCES stores(id),
  kind              TEXT NOT NULL CHECK (kind IN ('onchain', 'nwc')),
  encrypted_config  TEXT NOT NULL, -- "v1:<iv b64>:<ciphertext b64>"
  key_id            TEXT NOT NULL DEFAULT 'k1',
  next_index        INTEGER NOT NULL DEFAULT 0, -- onchain only
  created_at        INTEGER NOT NULL,
  retired_at        INTEGER -- set when replaced by an approved wallet change; never reactivated
);
-- A changed wallet is retired, not deleted: earlier invoices (and late payments
-- to them) still point at it. Only one wallet per store and kind is active.
CREATE UNIQUE INDEX wallets_active_unique ON wallets(store_id, kind) WHERE retired_at IS NULL;
CREATE INDEX wallets_store ON wallets(store_id);

CREATE TABLE invoices (
  id                 TEXT PRIMARY KEY,
  store_id           TEXT NOT NULL REFERENCES stores(id),
  wallet_id          TEXT REFERENCES wallets(id),
  status             TEXT NOT NULL DEFAULT 'New'
                     CHECK (status IN ('New','Seen','Confirming','Settled','Underpaid','Expired','Invalid')),
  additional_status  TEXT NOT NULL DEFAULT 'None',
  amount             TEXT NOT NULL,       -- as requested, decimal string
  currency           TEXT NOT NULL,
  amount_sats        INTEGER NOT NULL,
  paid_sats          INTEGER NOT NULL DEFAULT 0,
  derivation_index   INTEGER,
  address            TEXT,
  ln_payment_hash    TEXT,
  seen_on_chain      INTEGER NOT NULL DEFAULT 0,
  index_reused       INTEGER NOT NULL DEFAULT 0, -- index handed to a newer invoice
  metadata           TEXT NOT NULL DEFAULT '{}',
  created_at         INTEGER NOT NULL,
  expires_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX invoices_store ON invoices(store_id, created_at);
CREATE INDEX invoices_wallet_index ON invoices(wallet_id, derivation_index);
CREATE INDEX invoices_status ON invoices(status, expires_at);

CREATE TABLE webhooks (
  id                TEXT PRIMARY KEY,
  store_id          TEXT NOT NULL REFERENCES stores(id),
  url               TEXT NOT NULL,
  encrypted_secret  TEXT NOT NULL,
  enabled           INTEGER NOT NULL DEFAULT 1,
  events            TEXT NOT NULL DEFAULT '["*"]', -- JSON array of Greenfield event types
  created_at        INTEGER NOT NULL
);
CREATE INDEX webhooks_store ON webhooks(store_id);

CREATE TABLE webhook_deliveries (
  id            TEXT PRIMARY KEY,
  webhook_id    TEXT NOT NULL REFERENCES webhooks(id),
  invoice_id    TEXT REFERENCES invoices(id),
  event_type    TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  http_status   INTEGER,
  last_error    TEXT,
  created_at    INTEGER NOT NULL,
  delivered_at  INTEGER
);
CREATE INDEX webhook_deliveries_webhook ON webhook_deliveries(webhook_id, created_at);
