# ADR 0008: Lazy on-chain address assignment

Status: accepted (code audit #1: CODE-01, CODE-05; design audit IDX-01/03; amended by audit #4: reveal budgets and the never-reuse rule, ADR 0005)

## Context

Every on-chain address spends a derivation index, indexes are never reused
(ADR 0005), and the merchant's wallet only discovers payments within its gap
limit. E-commerce plugins create an invoice as soon as an anonymous shopper
clicks "Place order", so with an address per invoice, abandoned checkouts (or
20 scripted ones) exhausted the gap window and blocked on-chain checkout for
the store (CODE-01). Most invoices are never paid on chain.

## Decision

- `POST /api/v1/stores/:storeId/invoices` validates the request (CODE-05),
  creates the invoice Durable Object and the D1 row, and allocates **no**
  address. `wallet_id`, `derivation_index` and `address` stay NULL.
- An address is assigned by the invoice Durable Object's `assignAddress()`,
  **once**: the per-store allocator remembers the assignment per invoice id, so
  concurrent or retried calls get the same index and address. The D1 row is
  then updated under the existing unique constraints (fail closed).
- Two callers trigger assignment:
  1. `POST /api/v1/stores/:storeId/invoices/:invoiceId/payment-methods/BTC-CHAIN/activate`
     (Greenfield, `btcpay.store.canmodifyinvoices`). Plugins that show the
     address themselves activate the method, then read it. `GET .../payment-methods`
     (`canviewinvoices`) is read-only and never assigns (REV-07): it shows
     `activated: false` until an address exists, so a reporting key or a poller
     cannot spend derivation indexes.
  2. `POST /checkout/:invoiceId/onchain`, public, for the hosted checkout:
     per-IP limit, Turnstile, a per-store burst brake, then the allocator's
     hourly store and shopper reveal budgets (ADR 0005, ADR 0007); all fail
     closed. It returns the address, amount and amount due in sats and BTC, a
     BIP21 URI and the expiry. A budget refusal is 429 `rate-limited` with
     `Retry-After`; it spends no index.
- Each invoice gets exactly one address, which is never issued to another
  invoice (ADR 0005); a repeat request returns the same address and does not
  count against the reveal budgets. Assignment is allowed only while the
  invoice is New and not expired. An
  assigned address is returned again while the invoice can still be paid (New
  or Underpaid, not expired). Otherwise 409 `invoice-not-payable`;
  payment-methods then shows the method as it is (`activated: false` when no
  address was ever assigned).
- The invoice Durable Object handles "no address yet": it does not poll the
  chain, and its only alarm is at expiry, which moves it to Expired (with an
  `InvoiceExpired` webhook). After assignment it starts polling.
- Greenfield invoice responses are unchanged (`checkoutLink`, status,
  timestamps, metadata); the extra `derivationIndex` is `null` until assigned.

## Consequences

- Creating invoices no longer spends anything scarce; only address reveals do,
  and those are bounded by Turnstile, the per-IP limit, the reveal budgets and
  the wallet gap limit (ADR 0005). Because addresses are never reused, a reveal
  that is not paid keeps its slot in the gap limit: see the residual risk in ADR
  0005 and the headroom alerts and merchant view there.
- Integrations that read the address from somewhere other than the checkout
  must call `activate` first.
- Reading payment methods has no side effect (REV-07, amended from the first
  version of this ADR).
- If the invoice expires while the allocator call is in flight, the address is
  still stored on the invoice (the index is spent, and the invoice is watched
  and released like any other) but the caller gets 409 `invoice-not-payable`
  and the payer is not shown it (REV-06).
- The hosted checkout UI must call the reveal route (with a Turnstile token)
  when the payer chooses on-chain.
