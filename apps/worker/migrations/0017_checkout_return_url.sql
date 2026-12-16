-- 0017: send the shopper back to the shop after the hosted checkout (Greenfield `checkout.redirectURL`, ADDR-04).
--
-- A redirect URL can send a payer anywhere, so an invoice may carry one only when its origin is one the merchant
-- allowed in the dashboard (stores.redirect_origins, a JSON array of origins like https://shop.example.com; empty by
-- default, so nothing is accepted until an owner adds a site). The invoice keeps the URL it was created with; the
-- shopper status route checks it against the store's CURRENT list every time, so removing an origin stops the return
-- for invoices already created. Additive: new columns with defaults, no data changes. The code before this migration
-- never reads them, but the code that uses it selects them, so apply this migration BEFORE that code (deployment.md).
ALTER TABLE stores ADD COLUMN redirect_origins TEXT NOT NULL DEFAULT '[]';
ALTER TABLE invoices ADD COLUMN redirect_url TEXT;
ALTER TABLE invoices ADD COLUMN redirect_automatically INTEGER NOT NULL DEFAULT 0 CHECK (redirect_automatically IN (0, 1));
