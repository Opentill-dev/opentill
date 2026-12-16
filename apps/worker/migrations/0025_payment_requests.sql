-- Payment requests (docs/adr/0017-payment-requests.md): a reusable pay link an owner makes in the dashboard and shares.
-- Each visit that pays creates an ordinary invoice. `amount` is NULL for an open amount (the payer types it).
-- The currency is the store's currency when the request was made; paying stops if the store currency changes.
CREATE TABLE payment_requests (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  amount TEXT,
  currency TEXT NOT NULL,
  expires_at INTEGER,
  closed_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX payment_requests_store ON payment_requests (store_id, created_at DESC);

-- At most 200 open (not closed) requests per store, enforced here as well as in the handler. Closing frees a slot.
CREATE TRIGGER payment_requests_limit BEFORE INSERT ON payment_requests
WHEN (SELECT COUNT(*) FROM payment_requests WHERE store_id = NEW.store_id AND closed_at IS NULL) >= 200
BEGIN
  SELECT RAISE(ABORT, 'payment request limit reached');
END;
