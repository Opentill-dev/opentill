# Code Review + Security Audit #2 (PR #5, `fix/code-audit-1`)

- **Scope:** `git diff origin/main...origin/fix/code-audit-1`: 54 files, about 4.9k additions. That covers every changed source file, migrations 0004-0006, tests, ADRs 0002/0005/0007/0008/0009, and `wrangler.toml`.
- **Baseline:** `docs/security-audit-code-1.md` (CODE-01..23), `docs/security-audit.md` (design audit), and the PR body.
- **Reviewer:** independent. I did not write this code.
- **Method:** manual review of every changed file. I reproduced suspected bugs with throwaway vitest files, run against the real Hono app and the DO classes in the PR's own harness (`apps/worker/test/harness.ts`) and against core functions directly; the files were deleted afterwards. Migrations were applied to `node:sqlite` with `PRAGMA foreign_keys = ON` over pre-existing data.
- **Confidence:** *Confirmed* = reproduced. *Likely* = clear from the code but not executed. *Possible* = depends on runtime or third-party behaviour.

## Checks run

| Check | Result |
|---|---|
| `npm test -w @opentill/core` | 173 passed (13 files) |
| `npm test -w @opentill/worker` | 85 passed (7 files) |
| `npx tsc -p packages/core --noEmit` | clean |
| `npx tsc -p apps/worker --noEmit` | clean |
| `npm run build -w @opentill/worker` (wrangler dry run) | builds; bindings listed as expected |
| Migrations 0001→0006 on node:sqlite (FK on, existing rows) | all apply; `foreign_key_check` and `integrity_check` clean (details below) |

## Verdict

**Merge after fixes.** The PR is substantial, well-structured work. Most findings are genuinely closed, with tests that assert the audit reproductions rather than just running the code. However, one new High issue reintroduces CODE-01's failure mode in a permanent form (REV-01). Two Medium issues should also be fixed before this ships: wallet gap-limit overflow by design (REV-02), and pre-PR Durable Object records breaking after deploy (REV-03). The PoW-anchoring gap (REV-04) can follow, but it must land before single-source mode is offered on mainnet.

## CODE-01..13 status

| ID | Status | Evidence |
|---|---|---|
| CODE-01 gap window exhausted | **Partially closed** | Lazy assignment (`app.ts:104-161`, `invoice-object.ts:87-127`), per-store `gap_window`, release and a correct error text are in place, and the tests assert the audit repro (`lazy-address.test.ts`). Gaps: (a) **REV-01**: replaced 0-conf payments pin slots forever, so the window locks for good. (b) Plain reveals still block a store for expiry + 24 h at the cost of 20 Turnstile solves and 20 shop orders. (c) `GET payment-methods` assigns on read (REV-07). |
| CODE-02 unauthenticated change request | **Closed** | `app.ts:358-363` returns 501 before Turnstile or any lookup; 0004 adds `requested_by` FK and rejects old pending rows (verified on sqlite). Minor: new rows with NULL `requested_by` are still accepted by the schema (REV-11). |
| CODE-03 alarm failure / lost transition | **Closed** (one upgrade caveat) | State and outbox are written in one `put` (`invoice-object.ts:209-210`), drained in order and idempotently (`:215-257`), with a `finally` re-arm and backoff (`:145-159`) and a cron reconciler (`cron.ts:14-39`). The tests inject D1 and queue failures. Caveats: REV-03 (pre-PR records) and REV-09 (reconciler starvation). |
| CODE-04 duplicate outpoints | **Closed** | `agreement.ts`: `indexByOutpoint` refuses duplicates, sets must be equal, and value, address, state, height and hash are compared. The audit repro is a test. |
| CODE-05 validation after index spend | **Closed** | `parseInvoiceRequest` runs before any side effect, and no index is spent at creation any more. Bounds checked: amount, currency, expiry and 4 KB of metadata. |
| CODE-06 Seen/Confirming never expire | **Closed** | `invoice-state.ts:195-197`: Seen deadline of expiry + 2 h, then Expired + review. Polling stops (`invoice-events.ts:93-123`). |
| CODE-07 0-conf moves window | **Closed** (as stated) | `markUsed` and `seen_on_chain` are set only after an agreed confirmation (`invoice-object.ts:355-357`, `invoice-outbox.ts:100-111`). But the new `everSeen` flag reintroduces a 0-conf effect on the window from the other side (REV-01). |
| CODE-08 permissions ignored | **Closed** | `permissions.ts`: BTCPay names and hierarchy, plus `:storeId` scopes. The guard is on every `/api/v1` route, and the test iterates `app.routes`. The status route uses `canmanageinvoicestatus` and activate uses `canviewinvoices`, both matching BTCPay's swagger. |
| CODE-09 descriptor strictness | **Closed** | Depth, SLIP-132 versus wrapper, origin purpose and coin, BIP-380 checksum, and the `NETWORK` pin. A bare xpub/tpub is refused (`descriptor.ts`, `!scriptType && !info.impliedType`). UX note in REV-14. |
| CODE-10 history check fails open | **Closed** | Strict `parseAddressTxs`. `hasHistory` needs both sources unless the store opted in (`address-allocator-object.ts:52-68`). Tested with `{"error":…}` and one source down. |
| CODE-11 no reorg watch / PaidLate auto-settles | **Closed** | Settled is watched to 6 agreed confirmations, or at most 14 days, and reverses to Invalid. A late payment becomes Expired + PaidLate + review, and the merchant marks it via the status route. |
| CODE-12 chain data trusted | **Partially closed** | Raw tx, txid, exact scriptPubKey and value, merkle proof, header PoW and linkage are all implemented and correct (endianness, nBits, witness stripping). But the header chain is **unanchored**: the first header's `prevHash` is never checked, and the floor of difficulty 1e13 is about 7% of today's network difficulty (REV-04). Proof depth is unbound (REV-05). Single-source mode has no amount cap, and test networks get no protection (REV-13). |
| CODE-13 webhook consumer / cron stubs | **Closed** | A real consumer with `BTCPay-Sig: sha256=<hex HMAC-SHA256(UTF8(secret), body)>`, which matches BTCPay's swagger text. Stable delivery ids, `msg.retry()` on failure, timestamped two-source rates, and pricing refuses rates older than 10 min. Remaining items are Low (REV-08). |

## New findings

| ID | Title | Severity | Confidence |
|---|---|---|---|
| REV-01 | Replaced 0-conf payments pin gap-window slots forever: cheap permanent store-wide on-chain lockout | **High** | Confirmed |
| REV-02 | Safe release lets the unused run exceed the merchant wallet's gap limit (default 20 vs ceiling 1000) | Medium | Confirmed |
| REV-03 | Invoice DO records created before this PR have no `version`; after deploy they stop progressing (NaN) | Medium | Confirmed |
| REV-04 | PoW check is not anchored to the real chain; forging a proof costs about 0.07 block rewards per header | Medium | Confirmed (logic) |
| REV-05 | Merkle proof length not bound to the tree depth (CVE-2017-12842 shape) | Low | Confirmed (logic) |
| REV-06 | Reveal racing expiry can assign an address to an invoice that just expired | Low | Likely |
| REV-07 | `GET payment-methods` (view-only permission) spends a derivation index | Low | Confirmed |
| REV-08 | Webhooks: no ordering across retries, no DLQ, no redelivery route | Low | Possible |
| REV-09 | Cron reconciler is starved by unassigned invoices that do not need it | Low | Likely |
| REV-10 | Marked (Invalid/Settled) or reviewed invoices never release their slot | Low | Likely |
| REV-11 | Schema gaps: `required_confirmations` unbounded (>99 never settles); NULL `requested_by` still insertable | Low | Confirmed |
| REV-12 | Greenfield compatibility gaps | Info | Confirmed |
| REV-13 | Proof verification gives no protection on testnet/signet | Info | Confirmed |
| REV-14 | Bare-xpub refusal: UX impact | Info | Confirmed |
| REV-15 | An address with ≥ 25 confirmed txs blinds the watch (`requireComplete`) | Low | Likely |

### REV-01: Replaced 0-conf payments pin gap-window slots forever
- **Severity:** High. **Confidence:** Confirmed.
- **Where:** `packages/core/src/invoice-events.ts:131-133` (`mayReleaseAddress` needs `!everSeen`), `apps/worker/src/invoice-object.ts:302` (`everSeen` set if *either* source lists *anything*, 0-conf included, agreement not required), `packages/core/src/address-allocator.ts:84-99`.
- **Description:** An address whose invoice ever had a payment visible to one source is never released. A 0-conf payment that is replaced never confirms, so `lastUsedIndex` does not move (CODE-07). The slot therefore counts toward `gap_window` forever. Once `gap_window` such slots are outstanding, `allocate()` refuses every reveal. The only thing that would move the window is a confirmed payment to a *higher* index, and no higher index can be issued. That is a deadlock.
  - The merchant has no route to raise `gap_window`.
  - The error message wrongly says "Unpaid addresses also stop counting 24 hours after their invoice expires".
  - ADR 0005 acknowledges the slot is occupied "until a later payment confirms" but misses that no later payment can then exist.
- **Cost to attacker:** 20 shop orders, 20 Turnstile solves (the per-IP limit is 20/min, so one IP is enough), 20 low-fee payments and their RBF replacements back to self (about 20 × a few hundred sats of fees). This is cheaper and more durable than the original CODE-01. The attacker does not need both sources: one mempool seeing the tx is enough.
- **Reproduction:** harness with `gapWindow: 2`: reveal 2 invoices, `mempool.pay` 0-conf on one source only, then `clear`. Run alarms for 10 days: both rows are `Expired`, `address_released_at` NULL, `watching 0`. The next reveal gets **429 gap-window-full**.
- **Fix:** Release on "no *confirmed* payment and both sources currently agree the address is empty" (`!confirmedPayment && lastCheck.status === 'unseen'`) instead of `!everSeen`. A dropped 0-conf leaves no on-chain history, so releasing it is exactly as safe for the wallet as releasing an unseen address. Keep the late-payment watch as it is. Also: only set `everSeen` from agreed observations; give merchants a way to raise `gap_window`; fix the message text; add the repro as a regression test.

### REV-02: Releases push payments past the wallet's gap limit
- **Severity:** Medium (funds are not lost, but they are invisible in the merchant's wallet). **Confidence:** Confirmed.
- **Where:** `address-allocator.ts:84-104` (released indexes are excluded from `unpaidAhead`; only `MAX_UNUSED_RUN = 1000` bounds the run), ADR 0005.
- **Description:** With the defaults (`gap_window` 20, wallet gap limit 20 in Sparrow, Electrum, Ledger Live and BlueWallet), three rounds of 20 abandoned reveals plus their release let the allocator issue index 60 with no payment since index -1 (reproduced with `allocate`/`release`). A customer who then pays at index 60 settles in Opentill, but the merchant's wallet stops scanning at index 19 and never shows the funds. Nothing tells the merchant, and the run grows by itself on busy stores (checkout abandonment, bots). ADR 0005 documents this, but the default configuration violates the invariant "`gap_window` ≤ wallet gap limit ⇒ the wallet finds every payment".
- **Fix:** Bound the consecutive unused run by a merchant-declared `wallet_gap_limit` (default 20, max 1000), not by the constant 1000. With the default, releases then only help when the merchant has raised their wallet's limit. Show the current run on the dashboard and in the error. (This trades back some availability; combined with REV-01's fix and Turnstile it is acceptable.)

### REV-03: Pre-PR invoice records break after deploy
- **Severity:** Medium (only if any invoice DO exists when this deploys; Low for a fresh deploy). **Confidence:** Confirmed.
- **Where:** `invoice-outbox.ts:104` (`rec.version + 1`), `invoice-object.ts:122,335`.
- **Description:** Records written by main's `InvoiceObject.init` have no `version` field. The first transition sets `version = NaN`, and from then on `fresh.version !== rec.version` (NaN ≠ NaN) drops every observation. The invoice never confirms, settles or expires. In addition:
  - D1 is never updated: `state_version <= NaN` is false.
  - Event ids become `<id>:NaN:<type>`, so later events of the same type collide on delivery id and are skipped as "already delivered".
- **Reproduction:** create and reveal, delete `version` from the stored record, then pay. The record goes to `Seen` with version `NaN` while D1 stays `New` / `state_version 1`. After 5 confirmations it is still `Seen`, and the queue holds `…:NaN:InvoiceReceivedPayment` and `…:NaN:InvoiceProcessing`.
- **Fix:** Normalize on read in `get()`: `version ??= 1`, `network ??= networkOf(env)`, `watching ??= true`. Add a test that loads a main-format record. Alternatively, document "deploy only with no live invoices" in the PR's deploy notes.

### REV-04: PoW check is not anchored to the real chain
- **Severity:** Medium (matters when both sources lie, or one lies in single-source mode). **Confidence:** Confirmed (logic plus arithmetic).
- **Where:** `packages/core/src/chain/verify.ts:45,52-54,187-197`.
- **Description:**
  - The first header's `prevHash` is never checked, and the heights it is fetched at are not committed by the header. The test fixture itself mines on `prevHash = 11…11`. A liar therefore needs only `depth` headers at the floor, mined on nothing.
  - Network difficulty is about 134.8 T after the 14 Nov 2026 retarget ([news](https://news.bitcoin.com/bitcoin-mining-hits-breaking-point-as-difficulty-plunges-9-13)). The floor (1e13) is about 7.4% of that. One header is 1e13·2³² ≈ 4.3e22 hashes ≈ 500 PH-days, which is about 0.07 of a block's work, or about $16k at 2026 hashprice (~$32/PH/day).
  - With the default 2 confirmations (3 when degraded), forging a settlement costs roughly $30-50k of rented hash. Single-source mode has no amount cap, so invoices above that are profitable targets for whoever controls the one feed.
  - The floor is static, so the ratio worsens as difficulty grows. If difficulty falls 4× (allowed per retarget), honest invoices hold instead.
- **Fix (any of these):**
  - Make the floor dynamic: keep the last nBits that both sources agreed on per 2016-block epoch, and require headers within the consensus ×4 band of it.
  - Require `blockHashAtHeight(entry.height)` and the next `depth-1` hashes to match on **both** sources whenever both are up.
  - Cap amounts in single-source mode (already deferred in the PR) and require depth ≥ 3 there.

### REV-05: Merkle proof depth not bound
- **Severity:** Low. **Confidence:** Confirmed (logic).
- **Where:** `verify.ts:106-117`, `esplora.ts:122-133`.
- **Description:** The verifier refuses a 64-byte *proved* transaction (the inner-node-as-leaf direction of CVE-2012-2459 / CVE-2017-12842). It does not stop the other direction: a fake transaction proved one level *below* a real 64-byte transaction `T = A‖fakeTxid` mined in the block. I built a 2-leaf block where `merkleRootFromProof(fakeTxid, [A, other], pos=1)` equals the real root. Exploitation needs a mined non-standard 64-byte tx whose last 32 bytes equal the fake txid, which means heavy grinding plus miner help.
- **Fix:** Bind the proof length to the tree depth: fetch the coinbase merkle proof (position 0) for the same block and require equal length, or use `/block/:hash` `tx_count` from both sources.

### REV-06: Reveal racing expiry
- **Severity:** Low. **Confidence:** Likely.
- **Where:** `invoice-object.ts:91-126`.
- **Description:** `payable()` is checked before the allocator RPC. If the alarm commits `expire` while the RPC is in flight, the record is re-read (`fresh`), and the address is still written and returned even though `fresh` is Expired. The payer is shown an address for an invoice that has expired, and their payment becomes PaidLate and goes to review.
- **Fix:** After `issue()`, store the assignment (the index is spent), but return `NOT_PAYABLE` if `!payable(fresh)`.

### REV-07: `GET payment-methods` spends an index
- **Severity:** Low. **Confidence:** Confirmed (by design, ADR 0008).
- **Where:** `app.ts:232-242`.
- **Description:** Any key with `canviewinvoices` (reporting tools, read-only dashboards) assigns addresses just by listing payment methods. Integrations that call it right after creating an invoice bring CODE-01 back for abandoned checkouts. This is not CSRF: auth is a header token, so prefetchers cannot trigger it.
- **Fix:** Only `POST …/activate` and the checkout route assign. GET returns `activated: false` until an address is assigned. BTCPay's own lazy mode behaves this way for unactivated methods.

### REV-08: Webhook delivery semantics
- **Severity:** Low. **Confidence:** Possible.
- **Where:** `webhook-consumer.ts`, `wrangler.toml`.
- **Description:** Delivery is at-least-once. That is fine, and the stable `deliveryId` lets receivers dedupe. But:
  - Events of one invoice are separate messages, and a retried `InvoiceProcessing` can arrive *after* `InvoiceSettled`. Plugins that map events directly to order states can regress an order.
  - There is no dead-letter queue. After 11 attempts (about 2.5 h) the message is dropped, recorded as `failed`, and there is no redelivery route.
  - SSRF: `checkWebhookUrl` blocks IP literals and local suffixes and uses `redirect: 'manual'`, which is reasonable for Workers. Note that no webhook-management route exists yet, so URL validation must also run when one is created.
  - Payloads carry no xpub, address or ledger data, only merchant metadata. That is good.
- **Fix:** Per (webhook, invoice), skip events with a version lower than the last delivered one, or document "fetch the invoice on every webhook". Add a DLQ binding and a redeliver route later.

### REV-09: Reconciler starvation
- **Severity:** Low. **Confidence:** Likely.
- **Where:** `cron.ts:15-21`.
- **Description:** Unassigned invoices have `watching = 1` and `last_checked_at` NULL until they expire (up to 24 h), so every cron run nudges them. They have exactly one alarm and need no nudge. A store that creates about 60 invoices per minute keeps thousands in this set, and with 200 per run a genuinely stuck invoice can wait hours. Each nudge is also a DO invocation.
- **Fix:** Add `AND address IS NOT NULL` (or `expires_at < now`) to the query, or set `last_checked_at` at creation.

### REV-10: Marked or reviewed invoices never release
- **Severity:** Low. **Confidence:** Likely.
- **Where:** `invoice-events.ts:131-133`.
- **Description:** `mayReleaseAddress` requires `Expired`. An invoice the merchant marks Invalid (or Settled) during the late window keeps its slot until a higher index confirms. The same applies to Expired invoices under review with `paidSats > 0` that are then dropped. The effect is smaller than REV-01 because it needs merchant action, but it adds up over time.
- **Fix:** Release any non-Settled invoice with no confirmed payment once its watch ends.

### REV-11: Schema gaps
- **Severity:** Low. **Confidence:** Confirmed (node:sqlite).
- **Where:** migrations 0004, 0005.
- **Description:**
  - `UPDATE stores SET required_confirmations = 1000000` is accepted. Above 99, `verifyEntry` returns "invalid depth", so invoices sit in Confirming forever.
  - 0004 leaves `requested_by` nullable, and a new pending row without it inserts fine.
  - Existing out-of-range store rows are not repaired (the code clamps them, which is acceptable).
- **Fix:** Add a trigger for `required_confirmations BETWEEN 1 AND 99` (or a lower cap), and a trigger that rejects `requested_by IS NULL` on INSERT.

### REV-12: Greenfield compatibility
- **Severity:** Info. **Confidence:** Confirmed against BTCPay's swagger.
- **Matches BTCPay:**
  - `BTCPay-Sig` format: `sha256=HMAC256(UTF8(webhook's secret), body)`.
  - Base event fields (`deliveryId, webhookId, originalDeliveryId, isRedelivery, type, timestamp, storeId, invoiceId, metadata`).
  - Per-event fields (`overPaid`, `manuallyMarked`, `partiallyPaid`, `afterExpiration`).
  - Status route body (`{"status":"Settled"|"Invalid"}`) and its permission.
- **Gaps:**
  - No `InvoiceCreated` or `InvoicePaymentSettled` events.
  - `InvoiceReceivedPayment` lacks the `payment` object.
  - The payment method has `rate: null`, where BTCPay sends a decimal string; strict typed clients may fail to deserialize it.
  - `payments[].status` is `Settled` at 1 confirmation regardless of the store's confirmation policy.
  - `checkoutLink` still points at `/i/:id` (deferred in the PR).

### REV-13: Test networks
- **Severity:** Info.
- **Description:** On testnet the floor is difficulty 1. Testnet3/4's 20-minute rule lets anyone mine such headers, and signet's block signature is not checked. Verification there only catches malformed data. The PR states this; it should also be shown in the UI or logs for testnet deployments.

### REV-14: Bare xpub refused
- **Severity:** Info. **Confidence:** Confirmed.
- **Description:** This is correct for safety: BTCPay reads a bare xpub as P2PKH. But Ledger Live and some other wallets export plain `xpub` for native-segwit accounts, so those merchants must build `wpkh([fp/84'/0'/0']xpub…/0/*)` themselves. The error text explains this.
- **Suggestion:** In the future dashboard, offer "xpub + choose address type" and show addresses 0-2 for confirmation (ADDR-08).

### REV-15: Invoice address with ≥ 25 confirmed txs
- **Severity:** Low. **Confidence:** Likely.
- **Where:** `esplora.ts:116`, `agreement.ts:63`.
- **Description:** `requireComplete` makes the observation fail on both sources, so the result is `unavailable` and the invoice holds. A payer can do this to their own settled invoice by sending 25 dust outputs, which blinds the reorg watch for its remaining life. The impact is small because they would also need a deep reorg.
- **Fix:** Follow `/txs/chain/:last_seen_txid` pagination (bounded) for invoice addresses.

## Code-review notes (non-security)

- **Structure:** Splitting the code into `app.ts`, `invoice-outbox.ts` (pure `commitTransition`), `webhook-consumer.ts` and `cron.ts`, with pure scheduling (`nextCheckAt`) and event derivation in core, is clean and testable. Recomputing alarms from stored state, instead of incrementally, is the right call.
- **Tests:** Strong. Most tests name the CODE id and assert the audit reproduction and the D1, queue and allocator side effects; they do not merely exercise the code. The route-permission test that iterates `app.routes` is a good pattern. Gaps:
  - The worker harness stubs `InvoiceObject.verify()` entirely, so the real Esplora proof endpoints (`/tx/:id/hex`, `/merkle-proof`, `/block/:h/header`, `/block-height/:n`) are never exercised end to end. Add one harness test with the synthetic block from `verify.test.ts` served by the fake fetch.
  - The harness's `blockConcurrencyWhile` does not serialize, so "concurrent reveals get one index" is tested only sequentially.
  - There is no test that loads a record written by main (REV-03).
- **Migrations:** All three are additive and safe on existing data. Verified: 0004 rejects the old pending row and enforces the FK for new values. 0005 triggers fire only on the named columns (an unrelated update of an out-of-range row passes), `next_index` cannot decrease or be NULL, and `gap_window` CHECK works. 0006 defaults are correct (`state_version 0`, `watching 1`). FK and integrity checks are clean.
- **`commit()` builds SQL column names** from `Object.keys(e.set)`. Every key comes from code (`d1Snapshot`, release/unwatch), so this is not injectable today, but an allow-list would keep it that way.
- **Rates:** With two sources the "median" is the mean, so the 2% check allows about 4% between sources. Cron runs every 5 min and the maximum age is 10 min, so two missed runs refuse fiat invoices. That is the right direction, but alert on it.
- **Dead code:** `WALLET_CHANGE_REQUESTS_ENABLED` and the session stub keep a disabled path compiling, which is fine; a test asserts the 501. `Opentill-Sig` is a reasonable extra and not over-engineering.
- **Docs:** ADR 0005 should be corrected for REV-01 (the "until a later payment confirms" reasoning) and REV-02 (the default configuration does not meet the invariant). The deploy notes should mention REV-03.

## Must fix before merge

1. **REV-01:** release addresses with no *confirmed* payment that both sources agree are empty, not "never seen". Set `everSeen` only from agreed observations. Fix the 429 message, and add the repro test.
2. **REV-02:** bound the unused run by a merchant-declared wallet gap limit (default 20) instead of 1000, or disable release until the merchant raises it.
3. **REV-03:** normalize legacy DO records (`version ??= 1`, `network`, `watching`) with a test, or state "no live invoices at deploy" in the deploy notes.

**Before single-source mode or large mainnet invoices:** REV-04 (anchor or dynamic PoW floor, plus a single-source amount cap).
**Follow-ups:** REV-05 to REV-11 and REV-15. REV-12 is compatibility polish.
