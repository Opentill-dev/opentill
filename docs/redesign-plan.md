# Checkout and dashboard redesign plan

Status: proposal, for the owner to prioritise. Built so far: the per-store automatic reveal (PR 64), items 1 and 4 (PR 65), items 2 and 3 (PR 66), and parts of 6 and 9 (PR 67), and item 7 (marked Done below; underpayment already had its screen, the overpayment notice is new).
Reference: BTCPay Server's public docs and UI (invoices, checkout, Point of Sale, Payment Requests, Pull Payments).

## What BTCPay gets right (and we should match)

- **Dashboard invoice creation**: a merchant can create an invoice from the UI (amount, currency, order id, item, buyer email, expiry, redirect, notification URL) and get a shareable link and QR. Opentill is API-only today.
- **Checkout**: one clear payment screen, QR plus copy-able BIP21, a visible countdown, live status, a short success screen with a redirect, store logo and brand colour, a language picker, and a dark/light theme.
- **Point of Sale and Payment Requests**: a shareable shop page or keypad, and a reusable pay-link with a fixed or open amount, partial payments and an expiry.
- **Operations**: a searchable invoice list with filters and export, refunds (as a pull payment), email notifications, and store branding settings.

Opentill's differentiators to keep: non-custodial, a fresh address per order, Turnstile-gated reveal, held-invoice approval, a passkey login.

## Already done in this PR set

- **Checkout fix (this PR)**: a per-store setting, off by default, lets the checkout skip the "Show payment address" click. When an owner turns it on in the dashboard, the bot check starts by itself and the QR and address appear as soon as it passes. Turnstile is kept: it protects the address gap limit, because each reveal assigns a fresh wallet address. The default stays the click; ADR 0005 has an addendum. The safety line ("Send exactly this amount... cannot be reversed") stays as one small line under the QR.

## Prioritised feature list

Effort: S is under a day, M is 1 to 3 days, L is a week or more. "API" means the Greenfield-compatible API already supports it, "UI" means only the dashboard or checkout needs work, "NEW" means new API or storage work.

### Phase 1: invoice creation in the dashboard (highest value)

| # | PR | Item | Effort | Support |
|---|----|------|--------|---------|
| 1 | **Done.** Create invoice form | Amount, currency, order id, expiry minutes, then copy link and show QR of the checkout URL | M | API exists (`POST .../invoices`); UI only. Needs a session-authenticated create route, or reuse the API with a short-lived key |
| 2 | **Done.** Extra invoice fields | Item description, buyer email, notification and redirect URL, "redirect automatically" | M | `checkout.redirectURL`/`redirectAutomatically` exist; item description and buyer email are NEW (metadata keys `itemDesc`, `buyerEmail`, same as BTCPay) |
| 3 | **Done (partly).** Invoice list upgrades | Search by id and order id, status chips, date range, CSV export (of the invoices on screen), exact order-id search; not done: bulk mark-invalid | M | List API has status, orderId, date range; CSV is UI only |
| 4 | **Done (partly).** Invoice detail view | Progress timeline (derived from the invoice and its payments; no event log is stored), copy buttons, explorer links. Not done: confirmations count and a real event history. | S | Mostly API data already returned; UI only |

### Phase 2: checkout polish

| # | PR | Item | Effort | Support |
|---|----|------|--------|---------|
| 5 | **Done (two passes).** Checkout visual pass (dashboard polish also done) | Store name and logo, brand accent colour, tighter layout, larger QR, mobile first, success animation | M | UI only; logo and colour are NEW store settings |
| 6 | **Done (partly).** Wallet-friendly payment | "Open in wallet" deep link first on mobile, copy buttons with feedback, amount shown as sats and BTC with fiat | S | UI only |
| 7 | **Done.** Underpayment and overpayment states | Clear "send the remaining X" and "paid too much, contact shop" screens, partial payment progress | M | Status data partly present; verify in worker, then UI |
| 8 | Languages and themes | Language picker (strings are already in `i18n.ts`), light/dark toggle, RTL check | M | UI only |
| 9 | **Done (partly).** Receipt | Print button and print layout on the paid card, with invoice reference and the time it is viewed or printed (no paid-at time is exposed publicly). Not done: txid and explorer link (the public status does not carry the txid; adding it is a privacy decision for the owner) | S | UI only |

### Phase 3: merchant features

| # | PR | Item | Effort | Support |
|---|----|------|--------|---------|
| 10 | **Done.** Store branding settings | Logo, colour, support email, custom checkout footer | M | NEW |
| 11 | Payment requests | Reusable pay-link with fixed or open amount, expiry, title and description | L | Done (ADR 0017; no partial-payment ledger on the link, each payment is an invoice) |
| 12 | **Done (keypad and shop page).** Point of Sale | Simple keypad PWA plus a product-list "shop" mode with a shareable URL | L | NEW; creates invoices through item 1 |
| 13 | Email notifications | Merchant email on paid or expired, optional buyer receipt | M | NEW (needs an email sender; one exists for login links) |
| 14 | Refunds | A refund link the customer fills with their own address | L | NEW; currently `501 not-implemented`; non-custodial design needs thought |
| 15 | Rates and pricing | Show which rate source and time was used, optional spread or discount | S | Rate is stored at creation; UI only for display |

### Phase 4: later

Lightning (L, large, depends on a node or LSP choice), pull payments and payouts (L), multi-user roles (L), an invoice-level "speed policy" for confirmations (M), plugins (Shopify, WooCommerce) on top of the existing API (M each).

## Next to build

The README refresh (final PR). Items 11 to 15 and phase 4 wait for the owner's go-ahead. Item 5 was done as a first pass: store name, logo and brand colour, light and dark following the device, a price-lock chip under the amount, a larger QR on desktop, and refreshed screenshots; a bigger redesign can follow once the owner has seen it. Owner decisions: light and dark following the device setting; no txid on the public receipt.

## Suggested PR groups (small, shippable)

1. Items 1 and 4: create-invoice form and a better detail view.
2. Item 2 and 3: extra fields, search, export.
3. Items 5, 6, 9: checkout visual pass, mobile wallet flow, receipt.
4. Item 7: under/overpayment states.
5. Items 8 and 10: languages, themes, store branding.
6. Item 13: email notifications.
7. Items 11 and 12: payment requests, then Point of Sale.
8. Item 14: refunds, after a design decision.

## API compatibility notes

- Supported today (Greenfield subset): create, get, list invoices, payment methods, status change, webhooks, API keys, store info, held-invoice approval, checkout redirects.
- Not implemented (`501`): refunds, payouts, pull payments, wallet transactions, Lightning.
- UI-only work (items 3, 4, 6, 8, 9, 15) needs no API change. Items 2, 10, 11, 12, 13, 14 add storage and routes; where BTCPay has an equivalent, copy its shape so BTCPay-aware plugins keep working.

## Open questions for the owner

1. Is the first goal the operator's own shop use (so: invoice creation and checkout polish), or a product other merchants self-host (so: branding and Point of Sale earlier)?
2. Should the dashboard create invoices through a server session route? A key held by the dashboard is a security decision that needs its own ADR; the session route is the recommendation.
3. (Decided: automatic reveal is a per-store opt-in, default off.)
4. Refunds in a non-custodial flow: customer-supplied address link (BTCPay style), or manual only?
5. Is Lightning in scope? It changes the checkout layout (a second tab) and needs infrastructure.
6. Brand: keep the current dark teal look, or add a light theme as the default?
7. Which languages beyond English?

## Notes
- The dashboard links addresses and transactions to mempool.space (a third-party site, opened only when the merchant clicks). Test-network links assume signet; other test networks are not supported.
