-- 0021: store branding on the hosted checkout (plan item 10): a brand colour and a small logo.
--
-- The colour is `#rrggbb` text. The logo is a PNG, JPEG or WebP of at most 32 KB, kept as base64 in the row and served
-- only through GET /i/:invoiceId/logo (same origin, so the page's CSP needs no new source). Both are NULL by default:
-- the checkout then looks as it always did. Additive: three nullable columns. Apply before the code that selects them.
ALTER TABLE stores ADD COLUMN brand_color TEXT;
ALTER TABLE stores ADD COLUMN logo_mime TEXT;
ALTER TABLE stores ADD COLUMN logo_b64 TEXT;
