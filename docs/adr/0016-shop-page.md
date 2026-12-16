# ADR 0016: Public shop page

Status: accepted (owner decision, redesign plan item 12)

## Context

Point of sale in the dashboard needs a signed-in cashier. Owners also asked for a link they can put on a sign or in a
bio: a page where a shopper picks an item and pays. That is the first public route that **creates invoices**, so it
needs its own rules.

## Decision

- An owner publishes a price list (up to 24 items, prices in the store's default currency) at `/shop/<slug>` from the
  dashboard (Settings, Shop page). Owner only, dashboard only (an API key is refused), recent step-up, audited as
  `shop_changed`. No slug means no page (the default).
- The page lists the items and nothing else about the store (name, currency, brand colour, items). It is a static page
  plus `GET /shop/<slug>/items`; unknown, unpublished and disabled shops all answer 404.
- Buying is `POST /shop/<slug>/buy` with **only an item id**. The server reads the price from its own table, so a
  shopper can never choose an amount. The call is guarded like the address reveal: maintenance guard, per-IP rate limit
  (fails closed), Turnstile with its own action (`shop-buy`), then the store's invoice-creation limit. It returns the
  normal `/i/<invoiceId>` link; the checkout page then works as for any invoice (address reveal keeps its own Turnstile,
  budgets and gap-limit protection).
- Invoices go through the same `createInvoiceCore` as the API and the dashboard, so caps, confirmation tiers, approval
  holds and kill switches apply unchanged. They carry `metadata.source = "shop"` and `itemDesc`.

## Consequences

- A bot can still create invoices at the speed the per-store limit allows. An invoice allocates no address (ADR 0008) and
  expires on its own, so the cost is rows and storage, not wallet addresses. The limit is the same one an API key hits.
- The slug is public by design. Changing it breaks old links; there is no redirect.
- Needs migration 0023 (a nullable column and a table). Apply it before deploying.
- Not included: stock counts, quantities, a cart, per-item images, payment requests (a separate feature).
