-- Shop page hardening (review of PR 81).
-- The price list is quoted in the currency the store had when it was published; a later currency change stops
-- purchases until the owner publishes again, so "4.50" can never silently change unit.
ALTER TABLE stores ADD COLUMN shop_currency TEXT;
UPDATE stores SET shop_currency = default_currency WHERE shop_slug IS NOT NULL;

-- The 24-item limit is also enforced by the database, not only by the publish handler.
CREATE TRIGGER shop_items_limit BEFORE INSERT ON shop_items
WHEN (SELECT COUNT(*) FROM shop_items WHERE store_id = NEW.store_id) >= 24
BEGIN
  SELECT RAISE(ABORT, 'shop item limit reached');
END;
