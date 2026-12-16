# ADR 0017: Payment requests (pay links)

Status: accepted (owner decision, redesign plan item 11)

## Context

An owner wants to send one customer, or post for many, a link that asks for a payment: "Deposit for order 42, 120 USD",
or a tip jar where the payer types the amount. Like the shop page (ADR 0016) this is a public route that **creates
invoices**, so it follows the same rules.

## Decision

- An owner makes a request in the dashboard (Settings, Payment requests): title, optional note, a fixed amount or none
  (open amount), and an optional expiry up to a year away. It lives at `/pay/<uuid>`; the random id is the secret, there is
  no listing. Owner only, dashboard only (an API key cannot), recent step-up, audit-logged (`payment_request_changed`).
- Closing stops new payments and cannot be undone; invoices already made keep working. At most 200 open requests per
  store (closing frees a slot), also enforced by a database trigger. There is no delete route.
- A request is reusable: every payment creates its own ordinary invoice with `metadata.source = "payment-request"`,
  `metadata.paymentRequestId` and `metadata.itemDesc` (the title). No partial-payment bookkeeping on the request itself:
  an invoice already handles under and over payment.
- The currency is the store's currency when the request was made. If the store currency changes, paying stops (503).
- Fixed amount: the server uses its own amount and ignores anything the client sends. Open amount: the payer's amount is
  validated (up to 9 digits and 8 decimals, above zero); the store's invoice cap and every other invoice check still apply.
- Guards are the shop's: maintenance guard, per-IP limit (fails closed), Turnstile action `pay-request`, then an own
  invoice-creation counter (`pay:<store>`, so it cannot use up the owner's API budget), the currency check, and a cap of 25
  public invoices waiting for manual approval (expired holds do not count) and, inside it, at most 10 per link so one
  link cannot fill the queue for the others (the shared 25 can still be filled by several links together). The shared code is `createPublicInvoice`.

## Consequences

- Migration 0025 adds `payment_requests`. It must be applied before the code is deployed.
- Anyone who has the link and passes the bot check can make invoices up to the rate limit. Close the request to stop it.
- Open amounts let a payer pick any amount up to the store's cap; use a fixed amount when the price matters.
