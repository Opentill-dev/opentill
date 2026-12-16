# ADR 0002: Chain data from two independent sources

Status: accepted (amended: single-source mode is opt-in, default off; amended
by code audit #1: outpoint set equality, strict validation, local proofs)

## Context

Without its own node, the service depends on third-party chain indexers. A
single indexer can be down, lag, or (if compromised) lie about a payment.

## Decision

Use two Esplora-style REST APIs: mempool.space (primary) and Blockstream
Esplora (second check). Both expose `/api/address/:addr/txs`,
`/api/blocks/tip/height`, `/api/tx/:txid/hex`, `/api/tx/:txid/merkle-proof`,
`/api/block/:hash/header` and `/api/block-height/:height`.

- **Strict validation** (CODE-10, CODE-12). Every response is validated at
  runtime: types, hex formats, value and height ranges, array caps. A
  malformed 200 is an error, never "no history" or "no payment". An invoice
  address history that may be paginated (a full page of 25 confirmed txs) is
  refused (CODE-21).
- **Same set of outpoints** (CODE-04). Both sources must report the same set
  of outpoints, each with the same value, address, confirmation state, height
  and block hash. A source that lists an outpoint twice disagrees; it is never
  summed.
- A payment is final only when both sources agree at the required number of
  confirmations, **and** its proof checks out locally (below).
- If the sources disagree the invoice holds its current state and polls again.
- If one source is unreachable, the invoice holds its state by default
  (`degraded-hold`), exactly as if both were down. Single-source mode is a
  merchant opt-in (store setting `allow_single_source`, default off; audit
  CHAIN-01): only then does the service proceed on the one source, requiring
  one extra confirmation and marking the check as degraded. The policy is
  snapshotted onto each invoice at creation, and single-source checks are
  recorded on the invoice (`degradedChecks`) and logged.
- With single-source mode off, a 0-conf payment seen by one source is not
  surfaced as `Seen` either.
- If both are unreachable, nothing changes.
- **Local proof before settlement** (CODE-12, CHAIN-01/03,
  `packages/core/src/chain/verify.ts`). For every confirmed entry:
  1. the raw transaction hashes (without witness) to the txid, and its output
     at `vout` pays exactly the invoice address's scriptPubKey bytes with
     exactly the agreed value;
  2. the Electrum-style merkle proof reaches the header's merkle root and has
     exactly the tree depth of the block's `tx_count` (REV-05, ADR 0010);
  3. the header is the best chain's block at its height in the shared,
     checkpoint-anchored header chain, and the chain is at least `confirmations`
     blocks deep from it (ADR 0010; this replaced a per-invoice check of the
     header and the next `confirmations - 1` headers against a static
     difficulty floor, audit REV-04). Testnet and signet have no checkpoint and
     keep the old unanchored check.
  The data is self-verifying, so either source may serve it. If no proof
  checks out, the invoice stays Confirming and retries.
- **Reorg watch** (CODE-11). A Settled invoice is watched until every payment
  has 6 agreed confirmations. If both sources agree twice in a row that the
  payment is gone, or that it now pays less than the minimum, the settlement is
  reversed: Invalid (`settlement-reversed`) with an `InvoiceInvalid` webhook.

The agreement rule is a pure function in `packages/core/src/chain/agreement.ts`.

## Consequences

- Settlement can be slightly slower than with a single source, and costs a few
  extra requests per payment for the proof.
- A single lying or broken indexer cannot settle an invoice, unless the
  merchant has opted in to single-source mode; even then it must produce a
  proof that passes the checks above.
- **Limit of the PoW check** (superseded by ADR 0010). Headers are anchored
  to a hard-coded checkpoint and must follow Bitcoin's difficulty rules, so a
  forged header costs a real block of work instead of a fraction of one. The
  per-invoice check described in earlier versions of this ADR (static floor of
  difficulty 1e13, about 0.07 block rewards per forged header) is gone on
  mainnet. Merchants should still use more confirmations for large amounts.
- With the default policy, an outage of either source stalls settlement until
  it recovers.
- Base URLs are configuration (`MEMPOOL_URL`, `BLOCKSTREAM_URL`), so a
  merchant's own Esplora or mempool instance can replace either one.
- CHAIN-06: a payment that leaves both sources is dropped only when both
  report that one of its inputs is spent by another, confirmed transaction
  (`conflictConfirmed`). Absence from the mempools alone holds the invoice; a
  Seen payment that never returns reaches its deadline and goes to review.
