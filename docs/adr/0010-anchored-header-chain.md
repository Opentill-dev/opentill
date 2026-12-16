# ADR 0010: Anchored header chain

Status: accepted (closes audit REV-04; amends ADR 0002 step 3 and 4 of the
local proof; REV-13 handled explicitly). Amended by the hardening pass for
REV-05, REV-17 to REV-22, REV-27 and REV-28: see "Amendments" at the end.

## Context

ADR 0002 verifies a payment locally: raw transaction, merkle proof, then the
block header and the next `depth - 1` headers. The headers were checked
against themselves only: each links to the previous one and meets its own
nBits, which had to be no easier than a static floor of difficulty 1e13.

Code audit #2 (REV-04) showed that this check is not anchored to the real
chain:

- The first header's `prevHash` was never checked, so a liar could mine
  `depth` headers "on nothing".
- The static floor (1e13) is far below the real network difficulty, so each
  forged header costs a small fraction of a real block.

### Cost of a forgery before (recomputed)

Real difficulty at the checkpoint (block 978400, nBits `0x1701f0a3`) is
145,088,938,867,954 (145.1 T, as reported by mempool.space and recomputed
from nBits).

| | per header | hashes |
|---|---|---|
| Real block | 145.09 T x 2^32 | 6.23e23 (7,212 PH-days) |
| Old floor | 1e13 x 2^32 | 4.29e22 (497 PH-days) |

So one forged header cost **0.0689 of a block's work** (the audit's "about
0.07"), about 1/14.5 of a real block. At the audit's hashprice of about
$32 per PH-day that is about $16k per header, and about $32k to $48k for the
default 2 or 3 confirmations. The floor is static, so the ratio only gets
worse as difficulty grows. A forged chain also needed no link to the real
chain.

### Cost of a forgery after

Headers are accepted only if they extend the checkpoint under Bitcoin's header
rules, so nBits cannot be chosen:

- inside an epoch nBits must equal the previous header's;
- at every 2016th block nBits must be exactly the retarget value (timespan
  clamped to 1/4 .. 4x, capped at the proof-of-work limit);
- every header must meet that target and link by `prevHash`.

A forged header therefore costs **one real block of work at the real
difficulty: 6.23e23 hashes, about 7,200 PH-days, about $0.23M at $32 per
PH-day** (and in practice the forgone block reward: the forger must mine a
block it cannot publish, about 3.1 BTC plus fees). That is **14.5x more per
header** than before, a forgery for 2 confirmations costs about $0.46M, and
the price follows network difficulty instead of falling behind it. Difficulty
can only be bent by the retarget rules: the first retarget after the
checkpoint is 1,376 blocks away (979776), and one epoch can at most make
targets 4x easier, which needs mining a full epoch first.

An attacker with real hashpower can still do what any such attacker can do
(a 51 percent style attack). What no longer works is faking a chain cheaply
through the data sources.

## Decision

1. **Checkpoint.** `packages/core/src/chain/checkpoints.ts` holds a real
   mainnet block: height 978400, hash
   `00000000000000000000b6405cda226668ea04e0cde76ea25b2d56ea4ba6172a`, its
   80-byte header (nBits `0x1701f0a3`, time 1796173473), plus the header of the
   first block of its epoch (977760, hash
   `0000000000000000000141189eb49e8b217f8e8dc9871358c4661d9f13f345cc`, time
   1795756640), whose timestamp anchors the next retarget.
2. **One shared chain.** `HeaderChain` (`chain/header-chain.ts`, pure) holds
   headers from the checkpoint and enforces the rules above. A Durable Object
   (`HeaderChainObject`, one per network) owns it, syncs by alarm (every 60 s,
   every 5 s while catching up, 20 headers per run by default, see Amendments) and persists it in
   chunks; on load every header is re-validated (and repaired, not refused:
   see Amendments).
3. **Agreement.** The chain only follows blocks that **both** sources report at
   the same height (`chain/header-sync.ts`). If the sources disagree about a
   block, are down, or send data that fails the rules, the chain does not move
   and reports a hold. Invoices that need a proof then stay pending
   (Confirming) and retry; nothing settles on one source.
4. **Fork choice.** A competing branch is adopted only if every header passes
   the rules and its total work is **strictly greater** than the work it
   displaces (counted from the fork point, so equal work never flips the
   chain). Forks deeper than 20 blocks are refused.
5. **Invoices.** `verifyEntry` no longer fetches or checks headers on mainnet.
   After the raw tx and merkle proof it asks the chain: is this block the best
   chain's block at its height, does its merkle root match, and is the tip at
   least `depth` blocks above it? No answer, a different block, too shallow, or
   a chain on hold: the invoice holds.
6. **Reorgs of paid invoices.** While a Settled invoice is watched, each check
   asks the chain whether the blocks of its payments are still on the best
   chain. If a block is not, the invoice goes to **merchant review** with the
   existing review state: `Expired` with `reviewReason: 'block-reorged'`, the
   paid amount kept. The merchant marks it Settled or Invalid through the
   existing status route. Unlike a late-payment review, a vanished payment does
   not clear this review (the merchant already received an `InvoiceSettled`).
   A chain that has not reached the height is "no evidence", never a reorg.
7. **Other networks (REV-13).** Testnet and signet have no checkpoint here
   (testnet3's 20-minute minimum-difficulty rule and signet's signed blocks
   need their own rules). They keep the old per-invoice check, explicitly
   unanchored: `rulesFor('testnet')` is `undefined`, `verifyEntry` uses
   `verifyUnanchored` there, and the header-chain object reports "no verified
   header chain". Do not run a deployment with real value on those networks.

### How the checkpoint was verified

The block hash at each height (`/api/block-height/:h`) and the 80-byte header
(`/api/block/:hash/header`) were fetched from both mempool.space and
Blockstream (esplora) for both blocks, and committed only because both
returned identical answers. `/api/block/:hash` (height, nBits, timestamp,
previous hash) was also fetched from both for both blocks and matched. The
header was then hashed locally (double SHA-256 equals the block hash) and its
fields (time, nBits, previous hash) compared with that metadata.
The shell used for development could not
reach those hosts, so the values were fetched through the web-fetch tool
instead; the double SHA-256 check is what protects against a transcription
error. `scripts/verify-checkpoint.mjs` repeats all of it against live data
(`node scripts/verify-checkpoint.mjs`, exit code 0 only if both sources match
the committed values) and `packages/core/test/header-chain.test.ts` asserts the
committed headers. Refresh the checkpoint at releases: copy a block that is
several hundred blocks deep **that is on the chain the object has stored**
(any recent block of the real chain is), run the script, and update the
constants. The object re-anchors on its own (Amendments, REV-17). An older
checkpoint is still safe; it only means more headers to download at first
start (about 144 per day, 20 per run by default).

## Alternatives considered

- **Dynamic floor from the last agreed nBits** (audit option 1). Keeps the
  per-invoice header check but moves the floor with agreed difficulty. It is
  still unanchored (no link to the real chain) and allows 4x easier headers per
  epoch, so a forger would pay at best a quarter of a block. Rejected.
- **Require block hashes to match on both sources** (audit option 2). Helps
  against one lying source, not against two, and does nothing for single-source
  mode. It is still done here, for blocks entering the chain, but on top of PoW.
- **Cap amounts and require depth 3 in single-source mode** (audit option 3).
  Limits the damage, does not fix the verification. A sensible add-on, tracked
  separately.
- **Minimum chainwork constant** (like Bitcoin Core's `nMinimumChainWork`).
  Needs a cumulative work value that also has to be fetched and cross-checked,
  and a constant that is only useful for one checkpoint. Work is counted from
  the checkpoint instead.
- **Own bitcoind or a light client (BIP 157/158)**. Strongest, but the service
  is serverless and has no long-lived process or peers. Out of scope for v0.
- **Full chain from genesis**. about 978k headers (78 MB) for no extra security over
  a reviewed checkpoint.
- **Per-invoice anchored check** (each invoice verifies from the checkpoint).
  Repeats the same work for every invoice and cannot see reorgs between checks.

## Consequences

- Forging a proof costs real proof of work at real difficulty (about 14.5x
  more per header than before, and tracking difficulty).
- The sources can no longer settle an invoice by themselves (the proof is
  self-verifying), but they can still delay: both must be up and agree for the
  chain to advance. A single-source merchant (`allow_single_source`) therefore
  only gets an advancing chain while both are reachable; blocks already agreed
  keep verifying. Chain advance is the cost of the strictest reading of the
  agreement rule; relaxing it for single-source stores is a possible follow-up.
- Settlement waits for the chain to catch up (a few seconds to a minute behind
  the tip) on top of the confirmation depth.
- One extra Durable Object and about 8 MB of storage per year. A cron tick
  keeps its alarm armed; pruning old headers is possible later.
- Not checked: median-time-past and the 2 h future limit on timestamps (they
  limit timestamp games at a retarget but do not change the cost of a header),
  and soft-fork rules beyond PoW.
- The checkpoint must be refreshed by a release, and the trust in it is the
  trust in this repository.

## Amendments (hardening pass: REV-05, REV-17 to REV-22, REV-27, REV-28)

### Stored chain: refresh, repair, size (REV-17, REV-18)

The stored headers are a cache of public data, so the loader never refuses
them. `HeaderChain.restore` rebuilds the chain from whatever is stored and
reports what it did:

| Report | When | Effect |
|---|---|---|
| `ok` | every stored header validates on the current checkpoint | nothing |
| `rebased` | the checkpoint was refreshed and is a block of the stored chain | headers up to the checkpoint are dropped, the rest are re-validated and kept |
| `truncated` | a header fails (damage, wrong order) | the valid prefix is kept, the rest is re-synced |
| `reset` | the checkpoint is not on the stored chain (another branch, newer than it), or nothing validates | back to the checkpoint, re-sync |

Any report other than `ok` is logged with `console.error`, the repaired chain
is written back, the old hold and the below-checkpoint cache are dropped (they
belonged to the old chain), and the report is kept for `GET /health/chain`.
**A checkpoint refresh therefore needs no manual step**: release a newer
checkpoint and the object trims itself, which is also how stored history is
pruned (about 8 MB per year grows only until the next refresh). Each header is
still validated on the way in, so a refresh cannot be used to smuggle headers
in. The checkpoint stays a hard-coded, reviewed constant.

The loader appends in loops (a `push(...headers)` threw `RangeError` above about
125,000 headers) and persists only the chunks that changed: headers hash-link,
so the last header of a chunk identifies the whole chunk. Tests load 130,000
(worker) and 300,000 (core) headers.

### Why a run ends the way it does (REV-19, REV-21, REV-27)

Two sources that name the same block at height H agree on every ancestor of
it, because each header commits to its parent. A run therefore asks both
sources for the tips (2 requests) and for the block at the top of the range
(2 requests), and then fetches the headers by walking `prevHash` down from that
block until it meets a block of our own chain: one request per header, and the
fork point falls out of the walk. A 20-header run is 24 requests; the old
40-header run was 124 (2 tips, 2 for the fork, 3 per header), which can never
fit the Workers free plan (50 subrequests). Where the sources disagree, a
bisection over at most 2 x log2(range) requests finds the agreed prefix, which
the chain still follows. Worst cases (a reorg plus a disagreement) stay below
about 4 + batch + 20 + 12 requests: comfortably inside the 1000 of a paid plan;
on the free plan set `HEADER_SYNC_BATCH` to 10 or less. The batch is
`HEADER_SYNC_BATCH` (default 20, at most 200).

Run results, and what each does to the hold:

| Result | Meaning | Hold |
|---|---|---|
| `unchanged`, `advanced`, `reorg` | both sources are at or past our tip and agree with the chain | ends a hold (not if `disagreedAt` is set: the sources still differ above the agreed prefix) |
| `stale` | a source is **behind** us (any distance), or the sources agree on a branch with less work | none, set or cleared |
| `unavailable` | a source errored or sent malformed data | none, set or cleared |
| `disagree` | the sources name different blocks at a height | set |
| `rejected` | agreed data that fails the header rules | set |
| `deep-reorg` | the sources agree on a branch that forks more than 20 blocks below our tip, or does not contain the checkpoint | set, alert |

A source that lags (a stuck indexer) no longer holds settlement for every
store: the chain follows the agreed prefix or the shorter source's tip, and
nothing is held. Holds are **sticky** (REV-21): a hold is set by a conflict and
ends only when a run finds both sources at our tip agreeing with the chain; a
source timing out in between does not clear it. Invoices see the hold through
`lookup` (verification refuses while it lasts). The reorg watch of a Settled
invoice reads the chain as three-valued: a header that differs from the settled
block is a reorg (the chain only holds verified headers, so this counts even
during a hold); a matching header during a hold, a block the chain has not
reached, or an unreadable chain is **unknown**, which is recorded on the
invoice (`reorgWatch`) and keeps the invoice from being finalized. It is never
read as "no reorg", and a failing chain read can no longer stop an invoice's
check.

### Recovery from a reorg deeper than the fork cap (REV-19)

A `deep-reorg` run is the one state the code cannot resolve by itself: the
sources agree on a chain that forks more than 20 blocks below ours. It has never
happened on mainnet; if it does, either the sources are wrong or our chain is on
the losing side of the biggest reorg in Bitcoin's history. The object does not
guess:

1. **Detect.** The run sets a hold (verification and finalization pause for all
   stores, nothing is wrongly settled) and logs an `ALERT` once; `GET
   /health/chain` returns 503 with `hold.kind: "deep-reorg"`, and for any other
   hold older than 15 minutes (re-alerted every 10 minutes).
2. **Decide (human).** Compare at least two independent explorers and your own
   node. If our chain is right, do nothing: wait for the sources to return to
   it (the hold then ends by itself). If the new chain is right:
3. **Re-anchor (explicit, by a deploy).** Set `HEADER_CHAIN_RESET` to a new value
   (a date and a reason, e.g. `2026-12-04-deep-reorg`) and deploy. On start the
   object sees the changed value, drops its stored headers and hold, and
   re-syncs from the checkpoint over the blocks both sources agree on, with the
   usual proof-of-work and fork-choice rules, so it ends on the heavier chain.
   If the fork is *below* the checkpoint, release a new checkpoint on the new
   chain instead (verify it with `scripts/verify-checkpoint.mjs`): the object
   resets itself because the new checkpoint is not on the stored chain. Settled
   invoices whose blocks are not on the new chain go to merchant review through
   the reorg watch, as for any reorg.

Nothing an attacker or a single source can do triggers a reset: it needs a
changed environment value or a code release, both of which are deploys. The
worst an attacker who controls both sources can do is cause a hold, which was
always possible (they can delay), and which is now visible and bounded by a
documented procedure.

### Payments in blocks below the checkpoint (REV-28)

A block below the checkpoint is an ancestor of it, so it is proven by
hash-linking back from the checkpoint header: a header whose hash equals the
`prevHash` committed in the block above it *is* that block (no proof of work
check is needed or possible below a trusted anchor). When an invoice asks for a
height below the checkpoint, the object records the want, answers "its headers
are being fetched" (the invoice stays Confirming and retries), and the alarm
fetches the missing headers (one request each, from either source, at most one
batch per alarm and only when the sync itself is idle) into `b:<height>` keys.
Once present, the block verifies exactly like one above the checkpoint
(including the merkle root and the reorg watch). At most 1008 blocks (about a
week) below the checkpoint are fetched; an older payment is reported on the
invoice (`verification.reason`: the block is N blocks below the checkpoint
(limit 1008), the merchant must review) and waits for the merchant. The cache
is dropped when the checkpoint changes. Releases should still pick a checkpoint
no older than the shortest invoice life, so none of this triggers in practice.

### Reorg review of a Settled invoice (REV-20, REV-22)

- **Which blocks.** At settlement the invoice records the blocks its payments
  were verified in (`settledBlocks`). The rolling ledger, which follows the
  sources' latest view, no longer decides. A reorg is judged against what the
  merchant was told, so it does not matter whether the shared chain adopted the
  heavier branch before or after the invoice's own check.
- **Two witnesses.** The review also starts when both sources agree that a
  settling payment is now in a different block or unconfirmed, without waiting
  for the chain's alarm (that closes the window in which the invoice used to
  stay `Settled` with a mempool payment).
- **Re-mined payments are reviewed too.** The decision is explicit: if a
  settling block left the best chain the invoice goes to merchant review even if
  the transaction was re-mined in the new chain. The merchant had already been
  told "settled" and a reorg at least as deep as the confirmation depth is rare
  enough that a look is cheap; the answer no longer depends on timing.
- **Events.** A reorg review emits `InvoicePaymentReorged`
  (`reviewRequired: true`, `partiallyPaid`) **instead of** `InvoiceExpired`, and
  the REST status is `Expired` with `additionalStatus: "PaymentReorged"`.
  Consumers must not treat `Expired` as final when `paidSats > 0` or
  `additionalStatus` is `PaymentReorged`: the order may have been paid and
  shipped. The merchant's decision then arrives as `InvoiceSettled`
  (`manuallyMarked: true`) or `InvoiceInvalid`. BTCPay has no Settled to Expired
  edge, so plugins that only know BTCPay events ignore the new event and see
  no change instead of a cancellation; subscribe to `InvoicePaymentReorged` (or
  `*`) to be told.

### Merkle proof depth (REV-05)

Decision: **bind the proof's length to the block's tree depth using the
block's `tx_count`, and keep the 64-byte transaction refusal.** Both esplora
sources return `tx_count` in `GET /block/:hash` (mempool.space and Blockstream),
so no coinbase proof is needed. `verifyEntry` requires the proof to have
exactly `ceil(log2(tx_count))` siblings and a position inside the block; a
shorter proof (an inner node posing as a transaction, the CVE-2017-12842
shape) or a longer one is refused. `tx_count` is not committed to by the header,
so this is a consistency check against a source, not a proof: a source that
lies about both the proof and the count is not caught by it. What stops that
forgery is the other half of the defence, which was already in place: a
transaction whose stripped serialization is 64 bytes (the only way an inner
node can be parsed as a leaf) is refused, and the txid must hash from the raw
transaction. A coinbase-proof scheme (checking the depth against the coinbase's
proof, which the header does commit to through the same root) would close the
residual but needs a second proof per block from sources that serve it
differently; it is not done and is not needed while the 64-byte rule holds. The
count request is one extra request per verified entry, made to the same source
that serves the proof (a failure there is a source error, and the other source
is tried).

### Operations summary

- `HEADER_SYNC_BATCH` (default 20, max 200): headers per run. Free plan:
  10 or less; paid plans: up to 200.
- `HEADER_CHAIN_RESET`: set to a new value in a deploy to reset the chain to the
  checkpoint (recovery, above). Unset normally.
- `GET /health/chain`: tip, checkpoint, last sync result, hold and its age,
  last repair, backfill state; 503 while an alert is open.
- A checkpoint refresh needs nothing else.
