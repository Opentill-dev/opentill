-- 0002: no address reuse (audit IDX-01/02, ADR 0005) and wallet change requests (ADDR-01).

-- An index or address is never issued to two invoices. A violation fails the
-- insert (fail closed). Indexes are unique per wallet: a new wallet (after an
-- approved wallet change) restarts at index 0. Addresses are unique globally.
CREATE UNIQUE INDEX invoices_wallet_derivation_index_unique ON invoices(wallet_id, derivation_index);
CREATE UNIQUE INDEX invoices_address_unique ON invoices(address);

-- NULLs are never equal in a UNIQUE index, so (wallet_id, derivation_index)
-- only protects rows that carry a wallet. An on-chain invoice without a wallet
-- is a bug: refuse it.
CREATE TRIGGER invoices_index_requires_wallet_insert
BEFORE INSERT ON invoices
WHEN NEW.derivation_index IS NOT NULL AND NEW.wallet_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'invoice with a derivation_index must have a wallet_id');
END;

CREATE TRIGGER invoices_index_requires_wallet_update
BEFORE UPDATE OF wallet_id, derivation_index ON invoices
WHEN NEW.derivation_index IS NOT NULL AND NEW.wallet_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'invoice with a derivation_index must have a wallet_id');
END;

-- invoices.index_reused (from 0001) is obsolete: indexes are never reused.

-- Pending wallet config changes. Never applied by an API key or MCP call.
-- Approval (old-key signature + cooldown + alerts to prior channels) is TODO (ADDR-01).
CREATE TABLE wallet_change_requests (
  id                TEXT PRIMARY KEY,
  store_id          TEXT NOT NULL REFERENCES stores(id),
  kind              TEXT NOT NULL CHECK (kind IN ('onchain')),
  encrypted_config  TEXT NOT NULL, -- receive-branch config only, AAD-bound to this row
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled', 'applied')),
  requested_at      INTEGER NOT NULL,
  not_before        INTEGER NOT NULL, -- requested_at + cooldown
  decided_at        INTEGER
);
CREATE INDEX wallet_change_requests_store ON wallet_change_requests(store_id, status);
