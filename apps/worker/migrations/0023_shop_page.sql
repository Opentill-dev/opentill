-- 0023: the public shop page (docs/adr/0016-shop-page.md).
--
-- A store with a `shop_slug` has a page at /shop/<slug> listing its price list; a shopper taps an item and gets an
-- ordinary invoice for the owner's price. NULL slug = no shop page (the default). Items are priced in the store's
-- default currency. Additive: one nullable column, a partial unique index and a new table. Apply BEFORE the code.
ALTER TABLE stores ADD COLUMN shop_slug TEXT;
CREATE UNIQUE INDEX stores_shop_slug ON stores (shop_slug) WHERE shop_slug IS NOT NULL;

CREATE TABLE shop_items (
  id        TEXT PRIMARY KEY,
  store_id  TEXT NOT NULL REFERENCES stores(id),
  name      TEXT NOT NULL,
  amount    TEXT NOT NULL,
  position  INTEGER NOT NULL
);
CREATE INDEX shop_items_store ON shop_items (store_id, position);
