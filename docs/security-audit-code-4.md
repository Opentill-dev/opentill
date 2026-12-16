# Code Review + Security Audit #4 (PRs #7, #8, #10, #11, #12 and a whole-codebase real-money pass)

- **Scope:** `git diff 0ee018f..574de6e` (main after PR #12): 58 files, about 6.1k additions. PR #10 (docs and wrangler notes, audit #3 report, PR #9), PR #11 (`fix/gap-allocation-rev16`: reuse of released addresses, migrations 0008 and 0009, webhook ordering and DLQ, settings hardening), PR #12 (`fix/chain-hardening-rev17`: header-chain restore, holds, reorg watch, below-checkpoint backfill), plus PR #7 and #8 as already reviewed in audit #3. In addition a fresh pass over all of `packages/core/src`, `apps/worker/src`, migrations 0001 to 0009, `wrangler.toml`, the ADRs and the README for anything a real-money launch would trip on.
- **Baseline:** `docs/security-audit-code-1.md` (CODE-01..23), `-2.md` (REV-01..15), `-3.md` (REV-16..29, read from the PR #9 worktree), `docs/security-audit.md` and ADRs 0001 to 0010. I did not rely on PR descriptions, ADRs or tests as proof.
- **Reviewer:** independent. I did not write this code.
- **Method:** read every source file in the two packages (about 6k lines). Suspected bugs were reproduced with throwaway vitest files run against the real Hono app and the real Durable Object classes in the repo's harness (`apps/worker/test/harness.ts`, D1 on `node:sqlite` with the real migrations) and against core functions directly. The throwaway files were deleted and are not in this commit. BIP86 and BIP49 derivation was checked against the published test vectors. The mainnet checkpoint was spot-checked against live Blockstream and mempool.space data through the web-fetch tool.
- **Confidence:** *Confirmed* = reproduced against the real Hono app or the DO classes in the harness (or, where stated, at function level). *Likely* = clear from the code but not executed. *Possible* = depends on runtime or third-party behaviour.
- **Not verified:** workerd runtime behaviour (the harness is Node: `blockConcurrencyWhile` does not serialize there, DO input and output gates are not modelled, subrequest and CPU limits are not enforced); the Workers Rate Limiting binding; Queues and DLQ behaviour; D1 itself (SQLite semantics only); `scripts/verify-checkpoint.mjs` (the sandbox proxy blocks the explorers for curl; see "Checkpoint").

## Checks run

| Check | Result |
|---|---|
| `npm run typecheck` (core, worker) | clean |
| `npm test` | core 267 passed (17 files); worker 176 passed (11 files) |
| `npm audit` | 6 findings (2 critical, 3 high, 1 moderate), **all dev-only**: `vitest` (direct) with `tinypool` and `@vitest/mocker`, `wrangler` (direct) with `miniflare` and `ws`. `npm audit --omit=dev`: **0 vulnerabilities**. Runtime dependencies are `hono`, `@noble/hashes`, `@noble/curves`, `@scure/base`, `@scure/bip32`, `@scure/btc-signer`, `micro-packed`. Nothing in the Worker bundle is affected, but there is no CI, no Dependabot and no lockfile policy (REV-44). |
| `npm run build -w @opentill/worker` (`wrangler deploy --dry-run`) | builds, 407 KiB (106 KiB gzip); bindings: 3 DOs, KV, Queue, D1, 4 rate limits, vars. The dry run accepts the placeholder ids; a real deploy fails on the all-zero D1 id and the KV id, but **not** on `PUBLIC_BASE_URL = pay.example.com` or `TURNSTILE_SITE_KEY = REPLACE_...` (REV-44). |
| BIP86 (`tr`) and BIP49 (`sh(wpkh)`) vectors, "abandon x11 about", index 0 and 1 | match (`bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr`, `bc1p4qhjn9zdvkux4e44uhx8tc55attvtyu358kutcqkudyccelu0was9fqzwh`, `37VucYSaXLCAsxYyAPfbSi9eh4iEcbShgf`). BIP84 is covered by the repo's own vector. |
| Mainnet checkpoint vs live data | block 978400 hash, its 80-byte header (byte for byte) and the epoch-start hash at 977760 match what Blockstream returned; mempool.space returned the same hash for 978400; the tip was 978521 at the time. This went through a model-mediated fetch tool, so treat it as a spot check and run `scripts/verify-checkpoint.mjs` from an unrestricted machine before the first deploy. |
| Reproductions R1..R10 | see the findings below; all run against the harness |

## Verdict

**Not ready for real money.** The consensus and proof code is careful and, where I could check it, correct. The state machine, outbox, header chain, restore path and webhook code are solid engineering, and most of audit #3 is genuinely closed. Nothing I found lets a payment be forged or a payer be double credited for one confirmed payment. But the address-reuse design (ADR 0005, REV-16) trades one set of risks for another, and the launch lacks the operational controls that a non-custodial processor needs on day one.

What exactly blocks launch:

1. **REV-30 (High).** A single replaced 0-conf transaction that pays the revealed addresses pins their slots *forever* ("quarantine"). The attacker needs `wallet_gap_limit` reveals (default 20) and about one RBF replacement. Reproduced: still `429` after 30 days. This is audit #2's REV-01 lockout again, with a different price tag, and the ADR's "costs real transactions" understates it.
2. **REV-31 (High by your misattribution rule, low likelihood).** A late payment to a released address is credited to the next invoice that receives it, as an on-time payment with no review. Reproduced. This is the accepted IDX-01 exposure, but ADR 0005's own Consequences section claims the opposite, and nothing alerts anyone.
3. **REV-32 and REV-33 (Medium).** The allocator's used-address skip path and a non-idempotent `release` both let the wallet-gap invariant (REV-02) be broken on unverified input. Reproduced. This reopens REV-26 in a narrower form.
4. **REV-34, REV-35, REV-36, REV-37 (Medium, absent controls).** Per-invoice polling of two free public APIs with no shared cache and no self-hosted source; no log retention or alerting (`[observability]` is not enabled, so every `ALERT` line is lost); no kill switch, amount cap or amount-tiered confirmations; no way to create a store, API key, wallet or webhook except hand-written SQL, and no hosted checkout page.
5. **A rollout plan.** Testnet and signet are explicitly unanchored and use a different verification path, so the production path (anchored chain) can only be rehearsed on mainnet, with caps. See REV-44.

Items I would call safe as they are: AES-GCM use (random 96-bit IV, AAD binds row and field), descriptor parsing and the network pin, store scoping of API keys, the permission hierarchy, Turnstile fail-closed, D1 migration upgrade safety, the header-chain consensus code, and the settlement rules (two sources, local proof, anchored depth, reorg review).

## REV-05..29 status

| ID | Status | Evidence |
|---|---|---|
| REV-05 merkle depth | **Partially closed** | `checkMerkleShape` (`verify.ts:148`) now requires `merkle.length === ceil(log2(txCount))` and `pos < txCount`, with `txCount` from `/block/:hash` (`esplora.ts` `blockTxCount`). But `tx_count` is not committed to by the header, and `verify()` (`invoice-object.ts:344`) accepts a proof from *either* source with *that source's* count, so a lying source supplies both the proof and the count. The residual needs a mined 64-byte transaction whose second half equals the fake txid (heavy grinding plus miner help). ADR 0010 says this. Low. Fix: take the count from the other source, or require both to agree. |
| REV-06 reveal racing expiry | **Closed** | `assignAddress` (`invoice-object.ts:122-150`) stores the assignment, re-watches an invoice that expired meanwhile, and returns `NOT_PAYABLE` if `!payable(stored)`. Read, not reproduced (the harness cannot interleave). |
| REV-07 GET assigns an index | **Closed** | `GET .../payment-methods` (`app.ts:297`) only reads; `activated: false` until checkout or `POST .../activate` (`canmodifyinvoices`). |
| REV-08 webhook ordering, DLQ, redelivery | **Partially closed** | Delivered-newer skip (`webhook-consumer.ts:110`), `sequence` in the body and `Opentill-Sequence` header, DLQ binding in `wrangler.toml`, capped failed set with payload, and a store-scoped, rate-limited, fail-closed redeliver route are all present and correctly scoped. Still open: no route creates a webhook, so URL validation never runs at creation (REV-40); a *failed* redelivery overwrites a delivered row with `failed` (REV-39, Confirmed); the DLQ has no consumer or alert (REV-35). |
| REV-09 reconciler starvation | **Closed** | `cron.ts:257-262` selects `watching = 1` and `(address IS NOT NULL OR expires_at < ?)`, oldest check first, and writes `last_checked_at` after every nudge or failure; index `invoices_reconcile` (0009). |
| REV-10 marked or reviewed invoices never release | **Closed** (one residue) | `Invalid` invoices keep being checked for release (`pendingRelease`), and `onchain_dropped` zeroes `paidSats` so an Expired invoice whose payment vanished can release. Residue: a merchant marking an Expired, never-paid invoice `Settled` leaves its slot outstanding forever (merchant-controlled, Info). |
| REV-11 schema gaps | **Closed** | 0009 triggers: `required_confirmations` 1..99 on insert and update, `requested_by` required on insert. Verified on a populated database with `foreign_keys = ON` (existing out-of-range rows are not repaired, by design; the app does not clamp above 99 either: `app.ts` `Math.max(1, Math.floor(...))`, Info). |
| REV-12 Greenfield compatibility | **Open** (Info) | Unchanged: no `InvoiceCreated`/`InvoicePaymentSettled`, `rate: null`, `checkoutLink` is `${PUBLIC_BASE_URL}/i/:id` and nothing serves `/i/:id` (REV-37). New event `InvoicePaymentReorged` is not a BTCPay type; document it for plugin authors. |
| REV-13 test networks | **Open** (by design) | `rulesFor('testnet')` is undefined, the unanchored path is labelled. This matters for the rollout plan (REV-44). |
| REV-14 bare xpub UX | **Closed** | Pick flow with first address per type; origin prefix accepted by `isBareXpub`. |
| REV-15 (audit #2, not in your range) | **Open** (Low) | `requireComplete: true` still fails an invoice address with 25 or more confirmed transactions (`esplora.ts` `parseAddressTxs`). |
| REV-16 lockout never clears | **Partially closed** | Abandoned reveals are now reissued (ADR 0005 rule 4), the allocator invariant holds on that path, and the shopper gets a generic 429. But a burst of more than the limit inside the invoice life plus 24 h still locks checkout for about 24 h 15 min (seen as `429` in R1's run), and the quarantine variant locks it for good (REV-30). The reuse itself creates REV-31 to REV-33. |
| REV-17 chain object bricked by a failed load | **Closed** | `HeaderChain.restore` (`header-chain.ts`) keeps the valid prefix, rebases onto a newer checkpoint or resets, and `load()` (`header-chain-object.ts:131`) writes the repair back and records `loadReport`. `reorgVerdict` (`invoice-object.ts:315`) catches chain read errors and returns "unknown". Read and traced; the unit tests cover the restore kinds. |
| REV-18 chain load `RangeError` | **Closed** | Loops instead of spread in `extend`, `extendPrefix` and `load()`. Memory and CPU are still linear in stored headers (REV-44, Info). |
| REV-19 stale source holds every store | **Closed** | `syncHeaderChain` returns `stale` (no hold) when sources are behind, `deep-reorg` only when sources agree on a branch forking more than 20 deep; `/health/chain` returns 503 on an alert; `HEADER_CHAIN_RESET` re-anchors. See "Header chain" for the one thing to watch. |
| REV-20 racy reorg detection | **Closed** | `settledBlocks` is recorded at settlement and never overwritten by the rolling ledger; `sourcesMovedSettledBlock` adds the sources' view. |
| REV-21 holds not sticky | **Closed** | `updateHold`: only `unchanged`, or `advanced`/`reorg` without `disagreedAt`, clear a hold; `unavailable` and `stale` neither set nor clear it. The reorg watch is three-valued (`reorgWatch`) and an invoice with an undecided watch is not finalized. |
| REV-22 `InvoiceExpired` after `InvoiceSettled` | **Closed** | New `InvoicePaymentReorged` event and `PaymentReorged` additional status (`invoice-events.ts:37`, `invoice-state.ts`). |
| REV-23 bare-xpub handling | **Closed** | Reproduced: a depth-0 bare xpub now returns `invalid-wallet` ("expected the account-level key (depth 3), got depth 0"), and an origin-prefixed bare xpub returns `address-type-required`. |
| REV-24 public 429 leaks state | **Closed** | `assignError(..., { shopper: true })` returns generic text; the run and limit stay on the merchant route. Confirmed in R1 and R7 (shopper sees `onchain-unavailable`). |
| REV-25 populated-store upgrade | **Partially closed** | `overLimit` and a warning on `GET .../wallet-gap-limit`, and released rows are reissued first. There is still no one-off report of stores over their limit, and the 0008 carry-over is inaccurate (REV-41). |
| REV-26 gap bound moves on unverified claims | **Partially closed** | The invoice path is fixed: `confirmedPayment` needs `final` plus a locally verified proof for every entry (`invoice-object.ts:463-470`). The allocator's own skip path is not: any address history, including a 0-conf transaction that never confirms, calls `markUsed` (`address-allocator.ts:280`). See REV-32 and REV-33 (Confirmed). |
| REV-27 sync run subrequests | **Closed** | Default 20 headers per run (about 24 requests), bisection bounded, `HEADER_SYNC_BATCH` documented (10 or less on the free plan). The invoice alarm has its own, unbounded per-entry cost (REV-38). |
| REV-28 blocks below the checkpoint | **Closed** (with a limit) | On-demand backfill of up to 1008 blocks (`belowCheckpoint`, `backfillStep`), hash-linked from the checkpoint; older payments say they need review. Fine given a fresh checkpoint (978400 is about 120 blocks old today). |
| REV-29 smaller items | **Partially closed** | Gap-limit changes are logged (`console.info`, no audit table, and nothing retains the log: REV-35); README and ADR wording updated, but ADR 0005 Consequences now contradicts itself (see "Docs gaps"); the comment above the auth middleware is correct now. |

## New findings

| ID | Title | Severity | Confidence |
|---|---|---|---|
| REV-30 | Quarantine lockout: one replaced 0-conf transaction pins the whole window for good; the burst variant locks for about 24 h | **High** | Confirmed |
| REV-31 | A delayed payment to a released address is credited to the next holder as an on-time payment, with no alert | **High** (misattribution; low likelihood; documented design) | Confirmed |
| REV-32 | Allocator skip path advances `lastUsedIndex` on any history (0-conf dust), breaking the wallet-gap invariant and dropping free slots | Medium | Confirmed |
| REV-33 | `release` is not idempotent against reissue: a re-delivered release makes a live address "free" and ends in the same corruption | Medium | Confirmed (allocator level); trigger Possible |
| REV-34 | Chain data availability and scale: per-invoice polling of two free public APIs, no shared cache, one hot header-chain object | Medium | Likely |
| REV-35 | No log retention, metrics or alerting: `ALERT` lines and `webhook.failed` metrics go nowhere | Medium | Confirmed (absence) |
| REV-36 | No kill switch, per-store or per-invoice amount cap, amount-tiered confirmations, or single-source cap | Medium | Confirmed (absence) |
| REV-37 | No provisioning path, no hosted checkout, no unmatched-payment detection; wallet-change flow unfinished (prerequisites listed) | Medium | Confirmed (absence) |
| REV-38 | Local proof costs about 4 subrequests per ledger entry and entries are unbounded: a many-output payment can make an invoice unsettleable | Low | Likely |
| REV-39 | A failed merchant redelivery overwrites a delivered row with `failed` | Low | Confirmed |
| REV-40 | Webhook URL check: trailing-dot hosts pass, any port, no creation-time validation (no route) | Low | Confirmed (function level) |
| REV-41 | Migration 0008 marks every pre-existing released row reusable, though PR #7's rule released addresses that both sources had seen | Low | Confirmed (statement) |
| REV-42 | `/health/chain` is unauthenticated, unthrottled and runs the object every verification depends on | Low | Likely |
| REV-43 | One static `WALLET_ENC_KEY`, no key id, no rotation or backup procedure; DO and D1 backup and restore undocumented | Info | Confirmed |
| REV-44 | Deploy defaults, supply chain and rollout: placeholders that deploy, `workers.dev`, no CI, dev-dependency advisories, no network to rehearse the anchored path | Info | Confirmed |

### REV-30: Quarantine lockout
- **Severity:** High. **Confidence:** Confirmed.
- **Where:** `invoice-object.ts:225` (`reusable = next.everSeen !== true`), `address-allocator.ts` (`release` without `reusable` stays bookkeeping; `reusableIndexes` filters on `free`), ADR 0005 "Consequences".
- **Description:** If both sources agree, at any one check during an invoice's life, that a payment reached its address, `everSeen` is set. When that payment later disappears (RBF replacement, double spend to self), the invoice is released as *quarantined* (`address_reusable = 0`) and the index is never reissued. A quarantined index still counts toward `nextIndex <= lastUsedIndex + limit`, so it consumes the window for good. With `wallet_gap_limit` such slots, `allocate` refuses every reveal. Nothing frees them: no payment can confirm at a higher index because none can be issued, and the merchant's only remedy (raise the limit in the wallet and the store) just moves the goalposts.
  - **Cost to the attacker:** `wallet_gap_limit` reveals (default 20: 20 shop orders and 20 Turnstile solves, which the 20/min per-IP limit allows from one IP), then **one** transaction paying all of the revealed addresses with outputs just above dust, seen by both public mempools within the 30 s poll, then **one** RBF replacement paying the attacker. The replacement is the only fee that is ever really spent, a few thousand sats, so a few dollars. ADR 0005 says "that costs real transactions"; it costs one. The merchant "sees it in `GET .../wallet-gap-limit`" (`quarantined: 20`) but cannot act on it.
  - **Burst variant (no payment at all):** more than `wallet_gap_limit` reveals inside the invoice life plus the 24 h late-payment watch also stops checkout, until the first release, about 24 h 15 min after the first reveal. The attacker can repeat this daily at the cost of 20 orders and 20 Turnstile solves. REV-16's "abandoned reveals can no longer exhaust it" holds only for reveals that were released before the burst.
- **Reproduction (R7):** harness, `walletGapLimit: 5`, five reveals; at minute 1 every address is paid 0-conf on both sources and the invoices are polled (`Seen`); the payments are then removed from both sources (replacement); alarms run past the watch. Result: all five invoices `Expired`, released, `address_reusable = 0`; allocator `{"nextIndex":5,"lastUsedIndex":-1,"released":[0,1,2,3,4],"free":[]}`. Thirty days later a new reveal returns `429 onchain-unavailable`.
- **Fix (decide the availability policy, pick at least two):**
  - Give quarantined slots a lifetime: after a long quarantine (for example 30 to 90 days) and an empty answer from both sources, move the slot to `free` again, and accept the residual of REV-31 for that case explicitly in the ADR. A replaced transaction that never confirms in 90 days is far likelier to be dead than a delayed payment.
  - Cap reveals per store per hour and per invoice-creation source, and alert when `run` passes 50% of the limit or `quarantined` is above 25%.
  - Do not let an attacker's reveal count: require the invoice to be at least N seconds old, or to have been created by the merchant's own integration with a minimum amount.
  - Alert (webhook and log) at the thresholds above, and tell merchants in onboarding to run a wallet gap limit of 100 or more.
  - Add R7 and the burst case as regression tests that assert the intended policy.

### REV-31: A delayed payment is credited to the next holder
- **Severity:** High by the misattribution rule; **likelihood Low** (the payment must first reach the address more than about 24 h 15 min after the earlier invoice ended, and after release). It is the documented IDX-01 residual, but its consequences are worse than the ADR says. **Confidence:** Confirmed.
- **Where:** `address-allocator-object.ts:50-62` (the reissue history check), `invoice-object.ts` (`observeAddress` credits every output to the address), `invoice-state.ts` (`onchain_observed` treats `paymentSeenAt` as the time of *our* first sighting), ADR 0005 "Consequences".
- **Description:** After A's address is released and reissued to B, the sources show an empty address, so nothing distinguishes a signed-but-unbroadcast transaction, a delayed exchange withdrawal, or a payment A's customer makes from a stale checkout tab from a payment made for B. B's ledger sees one new output and credits it as an on-time payment (`firstSeen` is the moment of our observation, so it is never "late"). The `InvoiceSettled` webhook fires, the order ships, and nothing flags that the payer is not B's customer. The funds reach the merchant's own key, so the merchant is not out of pocket. The loser is A's customer, who paid and gets neither goods nor an explanation, and B's customer, who gets goods without paying. If the amount differs, B becomes `Underpaid` or `PaidOver` and a human may notice; if it matches (same price list), nobody does.
  - There is no unmatched-payment alert either: a payment that lands on a released, not yet reissued address is skipped at reissue as "used" and nothing records it (REV-37).
  - ADR 0005 contradicts itself. The Decision section states this exposure; the Consequences section says "A payment that arrives at a released address after its watch ended is not credited to any invoice ... never credited to the wrong invoice". That is false for an address that has been reissued.
- **Reproduction (R3):** `walletGapLimit: 4`; reveal A; run alarms past the watch (A `Expired`, released, reusable); reveal B: B gets the same address. Then both sources show a 150,000 sat payment confirmed 2 deep at that address, and B's alarm runs: B is **`Settled`, `paidSats 150000`, `reviewReason` undefined**; A stays `Expired`, `paidSats 0`.
- **Fix (any of these reduce it; none removes the unbroadcast case):**
  - A long quarantine before reissue (see REV-30), so the exposure is days rather than one day. Make the minimum age a named constant and put it in the ADR.
  - Treat a payment to a *reused* address as unproven until reviewed: set a `reusedAddress` flag on B's record and route any settlement through the same merchant review as `paid-late`, or require the amount to match B's amount within tolerance and flag everything else.
  - Never reissue an address that was shown to a payer who reached the "copy address" or "open wallet" step, if checkout can report that.
  - Record and alert on any payment to a released address (REV-37) and put the txid in B's webhook payload so reconciliation is possible.
  - Fix the ADR text.

### REV-32: The allocator's skip path advances `lastUsedIndex` on any history
- **Severity:** Medium. **Confidence:** Confirmed.
- **Where:** `address-allocator.ts:276-282` (`current = markUsed(r.next, r.index)` for any `hasHistory === true`), `address-allocator-object.ts:44-66` (`hasHistory` counts mempool transactions), ADR 0005 ("moves `lastUsedIndex` only for a payment that both sources agree is confirmed and that passed local proof").
- **Description:** REV-26 closed the invoice path, but when a reissue candidate (or a fresh index) shows any history on either source, the allocator treats it as a used address and calls `markUsed`, which raises `lastUsedIndex` to that index and drops every `released` and `free` entry at or below it. A 0-conf transaction that never confirms counts. An attacker knows the addresses of their own abandoned reveals, so after one is released they send dust (0-conf, then replace it) and the next reveal advances the bound. Consequences:
  - `nextIndex <= lastUsedIndex + limit` now permits indexes the wallet does not scan (the wallet finds the dust only if it confirms). Payments to those addresses are credited by Opentill but are invisible in the merchant's wallet, which is exactly what REV-02 exists to prevent.
  - Free slots at or below the skipped index are discarded, which shrinks availability for the attacker's benefit elsewhere (it does not help the attacker lock the store).
  - Fresh-index skips are not attacker-reachable (the attacker does not know future addresses), but a merchant who reuses the account elsewhere sees the same effect, with confirmed history, which is correct there.
- **Reproduction (R1):** `walletGapLimit: 5`, three reveals released and free (`[0,1,2]`); 600 sats 0-conf on both sources at index 1; three reveals return indexes 0, 2, 3 and the state is `{"nextIndex":4,"lastUsedIndex":1,...}` although nothing ever confirmed. The dust is then removed; reveals continue until index **6** is issued with no confirmed payment ever (a wallet with gap limit 5 scans 0..4).
- **Fix:** For a skipped *reissue candidate*, drop it from `free` and `released` bookkeeping (it is quarantined) but do not call `markUsed`. For any skip, advance `lastUsedIndex` only when a *confirmed* transaction is present (and ideally verified); treat mempool-only history as "quarantine, do not reuse, do not move the bound". Add R1 as a test and correct the ADR sentence.

### REV-33: `release` is not idempotent against reissue
- **Severity:** Medium. **Confidence:** Confirmed at the allocator (the DO method and the allocator state); whether the outbox ever re-delivers after a reissue is Possible.
- **Where:** `address-allocator.ts:204-217` (`release` only checks `index <= lastUsedIndex || index >= nextIndex`), `address-allocator-object.ts:212` (`release` RPC), `invoice-object.ts:248-256` (`drain`: `deliver` then a separate `put` of the shortened outbox).
- **Description:** The outbox is at-least-once: if the allocator call succeeds and the invoice DO fails before it removes the entry (a restart, a failed storage write, a timeout after the callee committed), the same `release` RPC is sent again. If, in between, the index was reissued to invoice B, the duplicate marks B's *live* address released and free again. The next reveal then picks it as a reissue candidate, the D1 check (`address_released_at IS NULL`) correctly says "in use", the allocator treats that as used and calls `markUsed` (REV-32), so `lastUsedIndex` jumps over an index that never received a confirmed payment. D1's uniqueness and the 0008 trigger keep a second invoice from ever getting B's address, so this is not a double-credit path; the damage is the REV-02 invariant.
- **Reproduction (R2):** reveal A; release A (reusable); reveal B (gets index 0 again); call `allocator.release('w1', 0, true)` again. State becomes `released [0], free [0]` while B holds it. The next reveal (C) gets index 1 and the state is `lastUsedIndex 0`, with no payment.
- **Fix:** `release` should refuse an index that is outstanding on a live invoice (check D1, or keep a `live` set in the allocator and remove an index from it on release); make the allocator ignore a release whose invoice is not the index's current holder (pass `invoiceId` and keep `holder[index]`). Add R2 as a test.

### REV-34: Chain data availability and scale
- **Severity:** Medium. **Confidence:** Likely.
- **Where:** `invoice-object.ts:368-372`, `esplora.ts`, `header-chain-object.ts`.
- **Description:**
  - Every invoice that has an address polls both sources independently every 30 s: `addressTxs` and `tipHeight` on each, four requests per poll. 100 open checkouts are about 13 requests per second to two free public APIs; 1,000 are about 130 per second. Both providers rate-limit and ask heavy users for a paid or self-hosted instance. A 429 is an error, so the result is `unavailable`/`degraded-hold` for every invoice at once: nothing is lost, but nothing progresses, and the failure mode is all stores together.
  - The tip height is fetched per invoice per poll although the header-chain object already knows it.
  - Every verification and every Settled-invoice reorg check calls `lookup` on **one** Durable Object per network. That is fine at launch volume, but it is a single hot object (the DO also serves `/health/chain`, REV-42).
  - `MEMPOOL_URL` and `BLOCKSTREAM_URL` are plain env vars with no API key or fallback list, and the Workers subrequest limit (50 on free, 1000 on paid) applies to each alarm run (REV-38).
- **Fix:** Run a self-hosted or contracted Esplora (or electrs) as at least one source, make the two sources configurable with optional auth headers, share the tip and recent-block data through the header-chain object, and load-test with, say, 500 concurrent invoices before launch. State the plan requirement (paid) in the README.

### REV-35: No log retention, metrics or alerting
- **Severity:** Medium. **Confidence:** Confirmed (absence).
- **Where:** `wrangler.toml` (no `[observability]`, no Logpush), `header-chain-object.ts` (`console.error('ALERT ...')`), `webhook-consumer.ts` (`metric(...)` writes JSON lines to `console.log`), `app.ts:115` (the gap-limit audit line), `cron.ts:52` (`reconciler: N watched invoices have no Durable Object state`).
- **Description:** Every signal the code emits (header-chain holds and deep reorgs, `webhook.failed`, `gap limit reached`, `payment proof not verified; holding`, single-source checks, reconciler gaps, rate-refresh failures, the settings audit line) is a `console` call. Workers keep no logs unless `[observability] enabled = true` or a tail or Logpush is attached, and nothing in the repo turns that on or defines any alert. The DLQ has no consumer and no depth alert, `/health` only returns `{ok:true}`, and only `/health/chain` can page (it covers one subsystem). A merchant locked out by REV-30 or a chain stuck on hold would be discovered by customers.
- **Fix:** Enable observability with an adequate sampling rate, define alerts (header-chain hold age and `alert`, DLQ depth, `webhook.failed` rate, `rate for X not refreshed`, 429s from the allocator, `quarantined` and `run` ratios, outbox age, reconciler `missing`), write the audit trail for settings changes to D1, and add `/health` checks for D1, KV, the queue and the allocator.

### REV-36: No kill switch, amount caps or amount-tiered confirmations
- **Severity:** Medium. **Confidence:** Confirmed (absence).
- **Where:** `invoice-request.ts` (`MAX_INVOICE_SATS` is 21 million BTC), `app.ts` invoice and reveal routes, `agreement.ts`.
- **Description:**
  - There is no switch to stop new invoices, reveals or settlement globally or per store. Stopping a live incident means a redeploy or deleting a binding.
  - There is no per-store, per-invoice or daily amount cap. Reproduced (R5): `amount 20999999.99999999 BTC` is accepted with `200`.
  - Confirmations are a flat store setting (default 2) with no tiering by amount, so a very large payment settles at the same depth as a small one, and single-source mode (`allow_single_source`) still has no amount cap or depth floor (the REV-04 follow-up "cap amounts in single-source mode" was deferred in audit #2 and is still not done).
  - Prices are locked for up to the invoice expiry, 1440 minutes with `checkout.expirationMinutes`; an API key holder can create 24 h price locks.
- **Fix:** `ONCHAIN_ENABLED` and per-store `enabled` flags checked on create, reveal and (optionally) settle; a per-store `max_invoice_sats` and daily cap with a conservative default for launch; confirmations that scale with amount (for example 2 below a threshold, 6 above); an amount cap and depth 3 or more for single-source stores; a launch cap on the expiry.

### REV-37: Provisioning, hosted checkout, unmatched payments, and the wallet-change prerequisites
- **Severity:** Medium (blocks launch, does not break safety). **Confidence:** Confirmed (absence).
- **Description:**
  - **No way to create a store, API key, wallet or webhook** except hand-written SQL: the schema stores a SHA-256 of the key (so key entropy is the operator's), wallet configs encrypted with an AAD of `${storeId}|wallets.encrypted_config|${walletId}` (undocumented), webhook secrets with `${storeId}|webhooks.encrypted_secret|${webhookId}`. There is no script and no documented procedure, and `checkWebhookUrl` never runs at creation.
  - **No hosted checkout.** `apps/checkout` is a README. `checkoutLink` points at `/i/:id`, which returns 404. The reveal route needs a Turnstile widget on the `PUBLIC_BASE_URL` host and there is no page. There is no CORS policy either (acceptable today, same-origin only; do not add `*`).
  - **No unmatched-payment detection.** A payment to a released address, to an address whose invoice expired more than 24 h ago, or to an address that was skipped at reissue because it has history, produces no event and no log. The merchant's wallet shows it and nobody is told (see REV-31).
  - **Wallet change flow (`WALLET_CHANGE_REQUESTS_ENABLED`) before it may be turned on.** `merchantSessionUserId` returns `undefined`, so both routes answer 501/401 today (verified in the route test). Before enabling:
    1. Real merchant authentication, and the lookup must prove the user *owns or administers that store* (the handler only receives a `userId`; nothing else checks ownership).
    2. Step-up authentication; the BIP-322 signature by the currently active key; alerts to channels configured before the request (all TODO in the code).
    3. If sessions use cookies, CSRF and Origin checks and a CORS decision, which the current header-token design never needed.
    4. An applier that actually applies a pending request after `not_before`. **No code does** (`status 'pending'` is written and never read). It must re-encrypt with the *wallet* AAD (the request row uses a different AAD), retire the old wallet (`retired_at`) and let the allocator re-seed (the allocator already re-seeds when `walletId` changes).
    5. Turnstile and a rate limit on `/stores/:storeId/wallet/preview` (it has neither; it derives three addresses per call), a limit on pending requests per store, and cancellation.
    6. The audit trail and a "wallet changed" webhook to the merchant.
- **Fix:** Ship a provisioning script (or minimal admin routes behind an operator secret) that creates stores, keys with a printed-once high-entropy token, wallets and webhooks with the same validation as the runtime, and document it; build the checkout page; add an unmatched-payment report; implement the applier and the other prerequisites before flipping the flag.

### REV-38: Local proof costs about 4 subrequests per ledger entry, unbounded
- **Severity:** Low. **Confidence:** Likely (counted from the code; not run under workerd limits).
- **Where:** `invoice-object.ts:403-412` (one `verify` per entry), `verify.ts:220-246` (`txHex`, `merkleProof`, `blockTxCount`, and the chain `lookup` per entry), `ledger.ts` (one entry per output).
- **Description:** Anyone who can pay the address (the payer, or a third party who knows it) can fund it with a transaction that has many outputs to it (up to `MAX_VOUTS` 50,000 are parsed). Each output becomes an entry and each entry is verified separately, re-fetching the same raw transaction. About 12 outputs exceed the free plan's 50 subrequests and about 250 exceed the paid plan's 1,000; the alarm then throws, backs off, and the invoice sits in `Confirming`, never settling. The attacker's money goes to the merchant, so this is griefing (or a customer's own batched payment), not theft, but a payer of a legitimate transaction with many outputs to the address would be stuck until the merchant intervenes.
- **Fix:** Verify per *transaction*, not per output (fetch the raw tx and proof once, then check all outputs to the address in it), cap entries per invoice, and surface "too many outputs" as a review reason.

### REV-39: Failed redelivery marks a delivered row as failed
- **Severity:** Low. **Confidence:** Confirmed (R10).
- **Where:** `webhook-consumer.ts:122-132` (`ON CONFLICT(id) DO UPDATE SET status = excluded.status ...`), `redeliver` calls `deliverOne` with `final: true`.
- **Description:** After a successful delivery, a merchant redelivery that fails (receiver down) leaves the original row `failed` with `attempts: 2` (reproduced: `delivered` then `failed`). The delivery list then shows a failure for an event that was received, and the ordering check (`status = 'delivered' AND event_version > ?`) loses that row, so an older queued event could now overtake it.
- **Fix:** Do not downgrade `delivered` to another status; record redelivery attempts in a separate column or table.

### REV-40: Webhook URL validation gaps
- **Severity:** Low. **Confidence:** Confirmed at function level; exploitability Possible (Workers refuses private addresses at the platform level).
- **Where:** `webhooks.ts:90-106`.
- **Description:** `https://localhost./`, `https://foo.localhost./` and `https://x.local./` are accepted (the suffix checks do not strip a trailing dot); any port is accepted (`https://example.com:22/`); IP literals in decimal, octal and hex forms and IPv6 are blocked (the URL parser normalizes them, verified); `.internal`, `.localhost`, `.local` and dotless hosts are blocked. DNS rebinding is not covered (the comment says so). Because no route creates webhooks, the only check is at delivery, where a bad URL becomes a `failed` row, which is acceptable but hides a typo from the merchant until an event fails.
- **Fix:** Strip trailing dots before the checks, restrict ports to 443 (or an allow-list), validate at creation, and keep relying on the platform for private ranges.

### REV-41: Migration 0008 carry-over is inaccurate
- **Severity:** Low. **Confidence:** Confirmed (statement versus the code in PR #7).
- **Where:** `0008_address_reuse.sql:15`.
- **Description:** The comment says rows released before 0008 "were released under a rule that also required that nothing at all had been seen". That is not what audit #3 reviewed: PR #7's rule released an address whose replaced 0-conf payment *both* sources had seen (`everSeen` was informational). D1 never stored `everSeen`, so the `UPDATE ... SET address_reusable = 1 WHERE address_released_at IS NOT NULL` makes those rows reusable too; the only safeguard left is the empty-history check at reissue. This only matters if a database that ran the PR #7 build holds released rows, and only for a replaced-payment case, so I rate it Low.
- **Fix:** If any such database exists, carry rows over as `reusable = 0` (quarantined) and let operators release them by hand; otherwise correct the comment.

### REV-42: `/health/chain` is unauthenticated, unthrottled and shares the hot object
- **Severity:** Low. **Confidence:** Likely.
- **Where:** `app.ts:43-46`, `header-chain-object.ts:278` (`status` calls `load()`).
- **Description:** Anyone can call it at any rate. Each call enters the one header-chain Durable Object per network, the same object every verification and reorg check uses, and a cold object re-validates every stored header (about 1.1 s of CPU per 60,000, measured in audit #3). It returns the checkpoint height, tip, header count, last sync reason, hold reason and last repair report (no secrets, but internal state). It is useful for uptime monitors, so keep it public but cheap.
- **Fix:** Serve a cached copy (KV or a short Cache API entry) and add an IP rate limit; put the detail behind an operator token and leave only `{ok}` public.

### REV-43: Key management and backups
- **Severity:** Info. **Confidence:** Confirmed.
- **What is right:** AES-256-GCM, a random 96-bit IV per encryption, AAD that binds ciphertext to store, table, field and row id, the key never in D1, and a rejection of keys that are not exactly 32 bytes.
- **Gaps:** `WALLET_ENC_KEY` is one static secret protecting every wallet config and webhook secret. The ciphertext format is `v1:<iv>:<ct>` with no key id (the `wallets.key_id` column defaults to `'k1'` and is never read or written), so rotation requires a script that does not exist, and losing the secret makes every stored wallet unreadable with no recovery procedure. Wallet configs hold only receive-branch public keys, so a leak is a privacy issue (an attacker learns every address and balance) and an integrity issue only together with write access to D1 (they could swap a ciphertext for another row's, which the AAD prevents). There is no documented backup and restore plan for D1 (Time Travel), for Durable Object storage (the invoice records are the source of truth for state not yet mirrored), or for the secret.
- **Fix:** Add a key id to the ciphertext and a rotate script (decrypt with old, encrypt with new, in a transaction per row), escrow the key offline, and write the backup and restore runbook; test a restore.

### REV-44: Deploy defaults, supply chain and rollout
- **Severity:** Info. **Confidence:** Confirmed.
- **Description:**
  - `PUBLIC_BASE_URL`, `TURNSTILE_SITE_KEY` and the rate-limit `namespace_id` values (1001..1004) are placeholders that deploy; the first two fail closed at runtime (Turnstile hostname mismatch), but `checkoutLink` and the Turnstile hostname are wrong until set. `workers_dev` is not disabled, so a second public URL serves the whole API. There is no `app.onError`; unhandled errors give Hono's plain 500 (no leak), but also no structured log.
  - What fails open when a binding is missing: the invoice-creation and reveal rate limits (documented; Turnstile and the gap limit remain), nothing else. Turnstile, the encryption key, the header chain, the queue and KV all fail closed or fail the request.
  - No CI, no Dependabot, no lockfile policy. The 6 dev-only advisories (`vitest`, `wrangler`) do not ship, but `tinypool` and `vitest` are marked critical, so developer machines and any future CI are exposed; upgrade or accept explicitly. Runtime dependencies are few and from the noble/scure family.
  - **Rollout:** anchoring exists only for mainnet. `NETWORK=testnet` has no checkpoint, no header-chain object, and uses `verifyUnanchored`, so a testnet or signet rehearsal does not exercise the production verification path or the shared chain at all. The first time the anchored path runs with real conditions is mainnet. Plan a mainnet canary: one store, a small cap (REV-36), the kill switch, alerts in place, a self-hosted source, and an operator watching `/health/chain`.
  - DO memory: each stored header costs roughly 0.5 KB in memory, so about 100,000 headers (two years) is on the order of 50 MB against a 128 MB limit (Possible; not measured under workerd). Refresh the checkpoint at least once a year (the object re-anchors itself) and alert on `headerCount`.
  - Growth: `webhook_deliveries` (with the job payload), `invoices` and the allocator's `assign:<invoice>` keys have no retention or archival.

## Review notes by area

### REV-16 address reuse (ADR 0005, migration 0008): what holds
Besides REV-30 to REV-33, I checked the points you listed and they hold:
- **Two live invoices never share an address or index.** The partial unique indexes (`address_released_at IS NULL`) and the insert and update triggers enforce this in D1 whatever the allocator believes. In R2 a corrupted allocator state still could not give C the live address.
- **Release versus reissue.** The invoice commits the D1 `address_released_at` and `address_reusable` first and tells the allocator second, and the allocator re-checks D1 (`live` row, `address_reusable = 0` row) and both sources before every reissue. Release and `issue` serialize through `blockConcurrencyWhile` in the real DO (the harness does not model it, so concurrent reveals are untested here; see "Test-coverage gaps").
- **Quarantine logic** matches the ADR (agreed observation means never reissued), subject to REV-30.
- **A candidate that cannot be verified** (one source down) stays free and a fresh index is used, else a temporary 503, not a 429. Reviewed and correct.
- **A dropped assignment** (the D1 write fails after the allocator stored `assign:<invoice>`) is retried to the same address, so it is idempotent. If the invoice then expires without a stored address it is never released and the slot leaks (Possible, needs a crash between two writes).

### Payment crediting end to end
Traced and reproduced through the real app where noted; no defect found beyond the findings above.
- **Amounts.** `minAcceptable = ceil(amount * (1 - tolerance))`, tolerance clamped to 0..0.05 (default 0.5%, so on a 100 BTC invoice 0.5 BTC may be missing, a merchant policy). Overpayment settles with `PaidOver`. Underpayment gives `Underpaid` and a second payment adds to the first (the ledger sums outpoints).
- **Multi-output, split payments, duplicate outpoints.** One entry per outpoint; the same outpoint listed twice by one source is a `disagree` (CODE-04); both sources must list the same set with the same value, address, state, height and block hash.
- **RBF, double spend, reorg.** A replaced 0-conf payment disappears from both sources; `onchain_dropped` resets the invoice. A settled invoice is watched to 6 confirmations or 14 days; two agreed "unseen" checks reverse it to `Invalid`; a block that leaves the verified chain sends it to review (`InvoicePaymentReorged`). Settlement needs both sources at depth, a local raw-tx hash, exact scriptPubKey and value, a merkle proof, and the anchored header chain.
- **Late payments** never settle on their own (24 h window, then review). The 2 h Seen grace and the 60 s expiry grace are as documented.
- **Fiat conversion.** `Math.ceil(amount / rate * 1e8)` in floating point, bounded 546 sats to 21M BTC and checked `isSafeInteger`; rounding favours the merchant by at most a satoshi. Rates come from KV, must be younger than 10 minutes and from two sources within 2% of their median; with two sources the median is the mean, so one compromised source can move the price by about 2%. The cron runs every 5 minutes against a 10-minute maximum age, so two missed runs refuse fiat invoices (alert on it, REV-35). Currency is validated as 3 to 5 letters and must have a stored rate; unknown ones return 422.
- **Invoice amount manipulation.** Creation needs an API key with `cancreateinvoice`; the amount is converted once and stored in the Durable Object; the checkout route returns it but cannot change it.
- **Dust.** Minimum invoice 546 sats; outputs of any positive value count toward the total.

### Header chain (ADR 0010)
- **Consensus code:** re-read `connect`, `retargetBits`, `targetToCompact`, `workForTarget` and `offerBranch` against Bitcoin Core's rules (2015-interval retarget quirk, 1/4..4x clamp, compact rounding, sign bit, strictly-more-work adoption counted from the fork point); correct. The checkpoint is real (see Checks run).
- **Holds and recovery:** `stale` no longer holds (REV-19), holds are sticky, `deep-reorg` alerts, `HEADER_CHAIN_RESET` is deploy-only and idempotent per value, a refreshed checkpoint rebases the stored chain, and a damaged chunk keeps the valid prefix. The reorg watch reads `holding` three-valued.
- **What to watch:** (a) a hold stops *all* settlement for *all* stores, by design; with no alerting (REV-35) a long hold is only seen by customers. (b) Single-source stores still only advance while both sources are up (ADR 0010 says so); a long outage of one source freezes new blocks for them. (c) An unauthenticated `/health/chain` (REV-42). (d) Single hot object and memory growth (REV-34, REV-44). (e) Alarm cadence is 60 s, 5 s while catching up, backfill 20 per run: no storm, and failures re-arm in `finally`. Invoice alarms back off exponentially to 30 minutes.

### Webhooks
- **Signature:** `BTCPay-Sig: sha256=<hmac(secret, body)>` plus `Opentill-Sig: t=<ts>,v1=<hmac(secret, "ts.deliveryId.body")>`; receivers can reject replays with the second. Stable delivery ids, `sequence` and `Opentill-Sequence` give ordering to consumers that apply the highest sequence. Redirects are not followed, 10 s timeout, https only, no credentials in the URL, secrets encrypted with AAD and never logged.
- **Replay:** `BTCPay-Sig` alone does not authenticate time, so a receiver that only checks it is replayable (BTCPay compatibility); document that receivers should verify `Opentill-Sig` with a tolerance window.
- **Redelivery route:** store-scoped (`webhooks.store_id`, `job.storeId`), `canmodifystoresettings`, rate limited per store and fail closed; the replayed payload is the stored job, so it cannot be used to forge an event. See REV-39, REV-40.
- **Head-of-line blocking:** one consumer batch processes messages and hooks sequentially with a 10 s timeout, so one slow receiver can delay other stores' webhooks in that batch (Low; consider `max_concurrency` and per-hook timeouts shorter than 10 s).

### AuthN/AuthZ, CORS, errors, logging
- **Every route reviewed.** `/health`, `/health/chain` and `POST /checkout/:invoiceId/onchain` are public (rate limit, then Turnstile, then a UUID-shaped id); every `/api/v1/stores/:storeId/*` route goes through the API-key middleware (key hash and `store_id` in one query, so a key never works for another store) and `requirePermission` (the route test iterates `app.routes`); `/api/v1/server/lightning/*`, hot-wallet and payment-method routes return 501 or 403. Every invoice, webhook and delivery query filters by `store_id`; I found no IDOR.
- **Permissions:** names and hierarchy follow BTCPay; scoped permissions (`...:storeId`) for another store grant nothing; malformed `permissions` JSON grants nothing.
- **Turnstile:** fails closed on a missing secret, token, siteverify error, action mismatch and hostname mismatch; test secrets are refused off localhost. **Rate limits** fail open for invoice creation and reveal (documented) and closed for redelivery.
- **CORS:** none configured. Errors: Hono's default 500 text, no stack; `greenfieldError` messages are fixed strings (the merchant route echoes allocator messages, the shopper route does not). Logs: no key, secret, xpub or address ever reaches a `console` call; invoice and store ids do.
- **API key checks hit D1 on every request** with no throttle on failures (Low cost amplification; keys are expected to be high entropy and are only stored as SHA-256).

### Wallet config storage
AES-GCM, IV and AAD handled correctly (REV-43 for rotation). Descriptor parsing refuses private material (xprv family, WIF, 64-hex, hardened wildcards), checks the BIP-380 checksum, the account depth (3, or the origin path length), the origin's purpose and coin type against the script type and network, SLIP-132 versus wrapper conflicts, and a key for another network; a bare xpub needs an explicit pick (REV-14, REV-23 closed). P2TR (BIP86 no-script tweak), P2SH-P2WPKH and P2WPKH derivations match the published vectors. Only the receive-branch key is stored. `NETWORK` defaults to mainnet unless exactly `testnet` (a typo fails towards the safer, stricter network and refuses testnet wallets).

### D1 migrations 0001..0009 on a populated database
Applied in order to a database populated at 0006 (stores, wallets, invoices with released and unreleased rows, deliveries) with `foreign_keys = ON`: all apply, `foreign_key_check` and `integrity_check` are clean, the 0007 rename keeps values and the CHECK, the 0008 index swap and triggers apply and fire on both insert and update (a live address, or one whose earlier invoice is not reusable, cannot be reissued), and 0009 triggers refuse out-of-range and unattributed rows without touching existing ones. Findings: REV-41 (carry-over comment). Operational notes: 0007 changes a column name the old code reads, so migrate and deploy together; D1 migrations are not reversible and there is no down path; the new indexes (`invoices_reconcile`, `webhook_deliveries_order`) are appropriate for the queries that use them.

## Test-coverage gaps

- The harness still does not serialize `blockConcurrencyWhile` (`harness.ts:111`), so "concurrent reveals get one index" and "a release racing a reissue" are never exercised. My reproductions ran sequentially for the same reason.
- No test of REV-30 (quarantine lockout), REV-32 (0-conf dust on a free address) or REV-33 (duplicate release after reissue); the existing tests assert the intended behaviour of each mechanism, not the combination.
- No test of REV-31's end state: B credited with A's late payment, and no test that a payment to a released address is reported anywhere.
- The harness still stubs `InvoiceObject.verify()` (`harness.ts`, `TestInvoiceObject`), so the worker never runs `verifyEntry` against the real Esplora proof endpoints and the real header-chain object together; only core tests cover that, with a fake chain. Add one end-to-end test that serves a synthetic block and its merkle proof through the fake fetch and the real chain object.
- No test with many outputs on one address (REV-38), no test that a failed redelivery leaves a delivered row alone (REV-39), no test for trailing-dot hosts (REV-40).
- No load test (REV-34), no workerd-level test (subrequest limit, DO memory, input gates), and no test of the `[[queues.consumers]]` and DLQ configuration.
- No test that a store at its limit stays recoverable by a merchant action (raise limit) after a quarantine lockout.

## Docs gaps

- ADR 0005 "Consequences" says a payment to a released address "is not credited to any invoice" and is "never credited to the wrong invoice". Both are false for a reissued address (REV-31). Its statement that the allocator moves `lastUsedIndex` only for a payment that both sources agree is confirmed and locally proved is false for the skip path (REV-32). The quarantine "costs real transactions" sentence needs the real cost (REV-30).
- README says the header proof of work is verified "up to the required depth (ADR 0002)" and describes the old per-invoice header check; ADR 0010 replaced it. README also says "Releasing an unpaid address ... does not widen that limit", which is right, but not that quarantined addresses never free up.
- Migration 0008's comment (REV-41).
- No runbooks: header-chain hold and deep reorg (ADR 0010 has the steps, but no on-call procedure), gap-limit lockout, DLQ draining, key rotation and loss, D1 and DO backup and restore, the checkpoint refresh schedule (at least yearly; a CI check on its age would help), kill-switch use, and incident contacts.
- No documented provisioning procedure or AAD scheme (REV-37), no webhook receiver guide (verify `Opentill-Sig` with a timestamp window, apply the highest `sequence`, `InvoicePaymentReorged` semantics, never treat `Expired` as final when `paidSats > 0`), and no statement of the Workers plan required (REV-34).
- No rollout plan or launch limits (REV-44, REV-36).

## Recommended fix order

1. **Decide the address-reuse availability and attribution policy in one ADR** and implement it: REV-30 (quarantine lifetime, reveal budgets, alerts) and REV-31 (long quarantine before reissue, review for payments to a reused address, unmatched-payment alerts). These two share the same knobs, so decide them together.
2. **REV-32 and REV-33:** keep the wallet-gap invariant by moving `lastUsedIndex` only on confirmed history, and make `release` aware of the current holder. Add R1, R2 and R7 as tests. Small changes.
3. **REV-35 and REV-36:** turn on observability and define alerts; add the kill switch, amount caps, tiered confirmations and the single-source cap. Do this before any real invoice.
4. **REV-34:** secure a self-hosted or contracted chain source, share tip data, and load test.
5. **REV-37 and REV-44:** provisioning tooling, the checkout page, unmatched-payment report, the mainnet canary plan with caps and a kill switch; wallet-change prerequisites before enabling that flag.
6. **REV-38 to REV-43:** per-transaction verification, redelivery status, URL checks, migration comment, health caching, key id and rotation, backup runbook.
7. REV-05 (take the tx count from the other source), REV-15 (paginate invoice-address history), and the Info items.
