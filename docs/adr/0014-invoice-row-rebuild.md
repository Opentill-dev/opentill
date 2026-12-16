# ADR 0014: Rebuilding an invoice row from its Durable Object after a D1 restore

Status: accepted.

## Context

The invoice Durable Object is the source of truth for an invoice in flight; the D1 row is its projection (ADR 0009).
A D1 restore to a point before an invoice was created removes the row while the object keeps watching the address
(final audit O-05). The API then answered 404 for an invoice the shop knows, and its webhooks went out without
metadata.

## Decision

- The object keeps what D1 gets at creation (`creation`: amount, currency, metadata, created time, redirect). For
  these fields the object is a second copy, written once at creation and never changed.
- `restoreRow(storeId)` inserts the missing row (`INSERT OR IGNORE`) from the record: creation data, address,
  wallet and index, and the current state projection. It acts only when the record belongs to `storeId`.
- It runs on two paths only: the Greenfield read of one invoice by a UUID-shaped id, with a key of that store, and
  the webhook consumer when an event's row is missing. A failure logs `invoice.row_restore_failed` and the read
  answers 404 as before.

## Consequences

- A GET can write to D1. The write is idempotent, bounded to the caller's own store by the object's check, and
  only ever adds a row that a restore removed: it cannot change an existing row.
- Rebuilt rows are not exact: `address_assigned_at` and `address_released_at` are the rebuild time. Invoices
  created before this change also get the amount in BTC, empty metadata (an `orderId` is lost) and the rebuild time
  as `created_at`; the log line says `fromCreation: false`.
- Lists and counts read D1, so they miss an invoice until it is read by id or sends a webhook. There is no bulk
  rebuild: the operator runbook says to have the shop read its open invoices by id.
