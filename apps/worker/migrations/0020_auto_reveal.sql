-- 0020: per-store opt-in for the click-free payment reveal (ADR 0005 addendum).
--
-- Default 0: the shopper clicks "Show payment address" and passes Turnstile, so a human decision bounds how many
-- wallet addresses a link can use up. With 1 the checkout page starts the Turnstile check by itself and shows the
-- address as soon as it passes; link previews and crawlers that run scripts can then use up addresses, so an owner
-- turns it on knowingly. Additive: one column with a default. Apply this migration BEFORE the code that selects it.
ALTER TABLE stores ADD COLUMN auto_reveal INTEGER NOT NULL DEFAULT 0 CHECK (auto_reveal IN (0, 1));
