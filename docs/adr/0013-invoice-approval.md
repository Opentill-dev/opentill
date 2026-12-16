# ADR 0013: Holding invoices for an owner's decision (manual approval)

Status: accepted.

## Context

Some shops cannot quote a final price when the order is placed: shipping depends on the address, stock has to be
checked, or the order is a request that a person accepts. They need the invoice to exist, so that the shopper has
a link and the shop's software has an id, without the shopper being able to pay it yet, and they need to be able to
change the amount before it can be paid. BTCPay Server has a "manual" mode for this on the store; this service had
nothing, so a shop could only create the invoice after the decision.

Releasing a held invoice opens a payment (an address, a price, a clock). That decision must not be available to
whoever can create invoices: a leaked API key that creates invoices must not also be able to release them.

## Decision

- **A per-store setting** (`stores.invoice_approval`, `off` by default or `manual`, and
  `stores.approval_hold_hours`, 72 by default, 1 to 720). Each invoice **snapshots the mode when it is created**
  (`invoices.approval`, and the object's state), so switching the setting off later does not release invoices that are
  already held, and switching it on does not hold invoices that already exist.
- **A held invoice is Greenfield `New`** with one additive field, `approval: { status, requestedAmount, decidedTime }`.
  A client that does not know the field sees a `New` invoice that nobody pays, which is what it is. The invoice
  state carries `approval: 'pending'`; `status` stays `New`. The satoshi amount computed at creation is only
  indicative and `expiresAt` is the **end of the hold**, so the existing alarm expires an undecided invoice
  (`Expired`, `InvoiceExpired`) with no new timer.
- **A held invoice cannot be paid, in every layer.** The state machine ignores every payment event while
  `approval` is `pending` (`acceptsPayment`), and the Durable Object's single address gate (`assignAddress`) refuses
  to issue an address (`409 invoice-not-payable`, "waiting for the shop's approval"), for the shopper's reveal and for
  the API's `activate` alike. With no address there is nothing to pay to.
- **Approving and declining are dashboard actions.** `POST .../invoices/:id/approve` and `.../decline` need a
  signed-in **owner** with a **strong step-up** (passkey or recovery code). An API key gets
  `403 dashboard-required`, whatever permissions it has, because a key that could approve would make the gate
  pointless. Both are audit-logged (`invoice_approved`, `invoice_declined`). Changing the setting is the same kind
  of action as webhooks and return addresses: owner, strong step-up, dashboard only, audit-logged
  (`invoice_approval_changed`), mailed to every owner, and applied only over the values that were read
  (`409 conflict` otherwise).
- **Approve** may carry a new `amount` in the invoice's currency (the default is the amount the shop asked for).
  It is validated like a new invoice, **re-priced at the rate of that moment** (`422 rate-unavailable` if there is
  none), checked against the store's cap (`422 amount-too-large`), and the confirmation depth is recomputed for the
  approved amount. The **time to pay starts at approval** (the invoice's `expirationMinutes`, as asked at creation).
  The decision is taken inside the invoice's Durable Object, so two owners, or a decision racing the end of the hold,
  cannot both win (`409 invoice-not-pending` / `approval-expired`). The invoice then behaves like any other.
- **Decline** makes the invoice `Invalid` with the additional status `Marked`, final: nothing approves, pays or
  changes it afterwards.
- **Webhooks**: approving sends one new event, **`InvoiceApproved`** (`amountChanged`: whether the owner changed the
  price). Declining sends the existing `InvoiceInvalid` with `manuallyMarked: true` and an added `declined: true`;
  no new event is needed and a BTCPay plugin handles it as an invalid invoice. An undecided hold sends
  `InvoiceExpired`. A held invoice sends nothing at creation (as before: there is no `InvoiceCreated`).
- **The shopper's checkout** shows "Waiting for the shop to confirm your order" while the invoice is held: no amounts,
  no address, no payment form, polled every 15 s, with the return link if the shop gave one. It shows the payment
  details when the owner approves, and "The shop did not accept this order" if it is declined. The status
  answer carries `approval: 'pending' | 'declined'` and zero satoshi amounts while held; a page that gets a value it
  does not know refuses the answer instead of showing a payable invoice.
- **The dashboard** lists held invoices (pill "Awaiting approval", filter `?approval=pending` on the list route, on a
  partial index) and decides them in the invoice's drawer: an amount box, then two clicks to approve or to decline.
  Viewers see the invoice and that an owner decides. Settings has the on/off choice and the hold hours.

## Consequences

- A shop that turns approval on and then does nothing leaves its shoppers waiting until the hold ends; the
  dashboard and the setting's pending count are the signal, and there is no email per held invoice (it would be one
  mail per order). A hold that nobody decides ends as `InvoiceExpired`, so a shop that subscribes to it hears of it.
- An owner who approves late prices at the rate of that day; the shopper sees the approved amount.
- The cap is checked at creation on the indicative amount and again at approval on the approved one, so an owner
  cannot approve above the store's limit.
- Migration 0018 is additive (two columns on `stores`, one on `invoices`, a partial index). Code from before it never
  reads them; apply it **before** the code that uses it.
- A compromised owner session with a strong step-up can approve. That is the trust boundary of the wallet and the
  webhooks too; the audit log is the record.

## Not done

- An email to the owners for each held invoice, and auto-approval rules (by amount, by customer): those are
  decisions a shop's own software can make before it creates the invoice.
- Letting an API key approve with a separate, narrow permission: it would make a leaked key as strong as the owner for
  this step. A shop that wants automatic approval should not turn approval on.
- Moving an approved invoice back to held, or reopening a declined one: create a new invoice.
