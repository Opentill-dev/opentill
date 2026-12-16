# ADR 0004: Post-quantum readiness

Status: accepted

## Context

An extended public key is a long-lived secret: it reveals every receive
public key the merchant will ever use. Today that is a privacy leak; against a
future quantum adversary, exposed public keys become a theft risk. New output
types (for example BIP-360 P2MR) may be needed before long.

## Decision

- Store only the receive-branch xpub (account/0), never the account xpub,
  and reject any private key material at input (security audit PRIV-01,
  PQ-01, ADDR-07).
- Encrypt wallet configs at rest with
  AES-256-GCM. The key lives outside D1 (a Worker secret), so a database leak
  alone does not reveal xpubs. Ciphertexts are bound to their row and field
  with AES-GCM associated data.
- Default to P2WPKH, whose addresses commit to a hash of the public key; the
  key is revealed only when spending. P2TR is supported but exposes the
  (tweaked) key in the address.
- Keep address types crypto-agile: the script type is an explicit enum
  behind a single `deriveAddress(config, index)` entry point in
  `packages/core/src/descriptor.ts`, so a new output type plugs in without
  redesign.

## Consequences

- Key rotation needs a re-encryption job; the ciphertext stores a key id.
- Adding P2MR (or similar) is a new enum member plus one derivation branch.
