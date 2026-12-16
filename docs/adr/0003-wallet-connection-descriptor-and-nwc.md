# ADR 0003: Wallet connection by output descriptor and Nostr Wallet Connect

Status: accepted, amended by ADR 0005 (no index reuse) and ADR 0006 (Lightning deferred)

## Context

Merchants need to receive on-chain and over Lightning without giving the
service spending power, and without running a server of their own.

## Decision

- On-chain: the merchant pastes an output descriptor (`wpkh(...)`, `tr(...)`,
  `sh(wpkh(...))`, single key, receive branch `/0/*`) or a bare
  xpub/ypub/zpub (and testnet tpub/upub/vpub). Each invoice gets a fresh
  address from the next derivation index; indexes are never reused (ADR 0005,
  `packages/core/src/address-allocator.ts`). Private key material is rejected,
  and only the receive-branch xpub (account/0) is stored, never the account xpub.
- Lightning: the merchant pastes a Nostr Wallet Connect (NIP-47) URI. The
  service uses only `make_invoice`, `lookup_invoice` and `payment_received`
  notifications.
- Both configs are stored encrypted (see ADR 0004).

## Consequences

- Works with any wallet that exports a descriptor/xpub or offers NWC.
- Multisig and miniscript descriptors are out of scope for now.
- Address reuse is avoided by index allocation; the gap limit keeps the
  merchant's wallet able to discover every payment.

## Amendment: bare xpub onboarding (audit REV-14)

A bare xpub/tpub does not say its address type, so it is never guessed (BTCPay
reads it as legacy P2PKH, which is not supported here). The merchant's wallet
onboarding is two steps: `POST /stores/:storeId/wallet/preview` returns the
first receive address of every supported type (native SegWit, nested SegWit,
Taproot), the merchant picks the one their wallet shows as its first address,
and `POST /session/v1/stores/:storeId/wallet/connect` (or `.../wallet/change-request`, ADR 0011) carries that `scriptType` and the confirmed first address.
Without the pick it answers 422 `address-type-required` with the same choices
and saves nothing. zpub/ypub (type implied) and descriptors go straight
through. Both routes sit behind the merchant session gate (501 until login
ships, CODE-02).
