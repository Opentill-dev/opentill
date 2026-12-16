# ADR 0001: Watch-only, no spending keys

Status: accepted

## Context

Self-hosted payment servers often keep a hot wallet for refunds, payouts or
Lightning channel management. A hosted, serverless service that held spending
keys would be a custodian: a single breach would drain every merchant, and it
would carry the regulatory weight of custody.

## Decision

The service never receives, derives or stores a key that can spend. On-chain
it holds only public key material (descriptor or extended public key). For
Lightning it holds an NWC connection whose permissions are limited to creating
and looking up invoices and receiving payment notifications. Features that
need to spend (refunds, payouts, pull payments, channel management) are not
offered; their Greenfield endpoints return `501 Not Implemented` with a reason.

## Consequences

- A full compromise leaks privacy (addresses, payment history), not funds.
- Refunds and payouts are done by the merchant from their own wallet.
- Some e-commerce plugin features that assume a hot wallet will not work.
