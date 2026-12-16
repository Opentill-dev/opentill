# ADR 0006: On-chain first; Lightning out of scope for v0

Status: accepted (defers the Lightning part of ADR 0003)

## Context

Lightning via Nostr Wallet Connect adds relays, wallet-as-oracle trust,
pay-capable connection strings that can enter by accident, and invoice spam
against the merchant's wallet (audit LN-01..04, ADDR-07, DO-04). The on-chain
path already carries the core risks that need solving first (address
integrity, index allocation, chain-data verification).

## Decision

- v0 accepts on-chain payments only.
- The invoice state machine keeps its Lightning branch, gated behind a feature
  flag (`features.lightning`) that defaults to off; with it off, Lightning
  payment events are ignored.
- The worker has no NWC code; Greenfield Lightning routes return 501 with a
  reason.

## Consequences

- Smaller attack surface and simpler operations for v0.
- No instant small payments until Lightning returns; when it does, it must
  reject pay-capable NWC connections at connect time (ADDR-07).
