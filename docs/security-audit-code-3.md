# Code Review + Security Audit #3 (PRs #7 and #8: REV-01..04 fixes)

- **Scope:** `git diff 0ee018f..da8e7fb` (main after the merge of PR #8): 46 files, about 2.9k additions. PR #7 (`fix/rev-01-03-xpub`): release rule, `wallet_gap_limit`, record normalization, bare-xpub onboarding, migration 0007, ADR 0005. PR #8 (`fix/rev-04-anchored-chain`): checkpoint, `HeaderChain`, header sync, `HeaderChainObject`, `reorged` event, ADR 0010 and the ADR 0002 amendment. The two PRs were developed in parallel and merged textually, so their interaction in `invoice-object.ts` is in scope.
- **Baseline:** `docs/security-audit-code-2.md` (REV-01..15), `docs/security-audit-code-1.md`, `docs/security-audit.md`, ADRs 0002, 0005, 0008 and 0010. I did not rely on the PR descriptions, the ADRs or the tests as proof.
- **Reviewer:** independent. I did not write this code.
- **Method:** read every changed source file. Suspected bugs were reproduced with throwaway vitest files, run against the real Hono app and the DO classes in the repo's harness (`apps/worker/test/harness.ts`) and against core functions directly. The throwaway files were deleted and are not in this commit. Consensus arithmetic was checked against the four vectors in Bitcoin Core's `pow_tests.cpp` and by re-hashing the committed checkpoint headers. Migration 0007 was applied to `node:sqlite` with `PRAGMA foreign_keys = ON` over populated rows.
- **Confidence:** *Confirmed* = reproduced. *Likely* = clear from the code but not executed. *Possible* = depends on runtime or third-party behaviour.
- **Not verified:** the checkpoint against the live chain. The sandbox proxy returns 403 for mempool.space and blockstream.info, so `scripts/verify-checkpoint.mjs` could only run its local half (see "Checkpoint").

## Checks run

| Check | Result |
|---|---|
| `npm run typecheck` (core, worker) | clean |
| `npm test` | core 233 passed (16 files); worker 115 passed (11 files) |
| `npm run build -w @opentill/worker` (wrangler dry run) | builds; `HEADER_CHAIN` DO binding and migration `v3` present |
| Checkpoint headers re-hashed locally | both hash to the constants in `checkpoints.ts`, meet their own nBits target, share nBits `0x1701f0a3` (difficulty 145,088,938,867,954); 977760 % 2016 = 0; the next retarget is at 979776, 1,376 blocks after the checkpoint |
| Bitcoin Core `pow_tests.cpp` retarget vectors (4) | all match `retargetBits` (normal, powLimit cap, lower and upper 4x clamp) |
| `targetToCompact` / `compactToTarget` edge cases (sign bit, exponent <= 3, zero, round trips) | match Core's `GetCompact` / `SetCompact` |
| Allocator fuzz: 300 rounds x 300 random steps of allocate / markUsed / release / limit change, plus the history-skip path | `index <= lastUsedIndex + limit` never violated |
| Migration 0007 on populated rows (limits 1, 20, 500, 1000) | values carry; CHECK 1..1000 and NOT NULL still enforced; no schema text left mentioning `gap_window`; `foreign_key_check` empty, `integrity_check` ok |
| Combined behaviour of both PRs (`invoice-object.ts`) | the existing suite passes, and the semantic checks below found no state-machine conflict; two migrations (D1 0007, DO `v3`) are independent |

## Verdict

**The PoW-anchoring and the wallet-gap invariant are implemented correctly; the PRs are not ready for a mainnet deployment with real value.** The consensus code is accurate where I could check it. The merge did not break the combined state machine. But the fixes for REV-01 and REV-02 together turn the old gap-window lockout into one that never clears by itself, and the shared header chain has three operational defects that can stop all settlement for every store.

Must fix before real value (details below):

1. **REV-16 (High).** Twenty public address reveals lock on-chain checkout for the whole store until a payment confirms or the merchant raises the limit. REV-01's own reproduction still ends in `429`.
2. **REV-17 (Medium).** A checkpoint refresh, which ADR 0010 tells maintainers to do at each release, makes the header-chain object throw forever.
3. **REV-18 (Medium).** The chain cannot be loaded once about 100k headers are stored (about two years).
4. **REV-19 (Medium).** One stale source, or a deep reorg, puts the shared chain on hold for all stores. There is no recovery path or alert.

## REV-01..04 status

| ID | Status | Evidence |
|---|---|---|
| REV-01 replaced 0-conf pins slots | **Partially closed** | The mechanism is fixed. `mayReleaseAddress` (`invoice-events.ts`) needs final state, past the late watch, no confirmed payment, and a latest check made after the watch that is `unseen`, not degraded, i.e. both sources answered and agreed. `everSeen` now comes only from agreed entries (single-source claim leaves it `undefined`, reproduced). Invalid invoices are checked only to decide release. I reproduced: a replaced 0-conf is released; a dead source gives `degraded-hold` and no release; polling stops 30 days after the watch (`watching 0`, `address_released_at NULL`); a confirmed payment after release is not credited and does not move the allocator. **But the goal is not met:** REV-01's own repro (limit 2, two reveals, 0-conf then replaced, 10 days) now releases both rows and the next reveal still returns **429**, because release no longer frees anything (REV-02 made it bookkeeping). The lockout needs no payment at all (REV-16). |
| REV-02 gap overflow | **Closed** (invariant), with a cost | `allocate` enforces `nextIndex <= lastUsedIndex + limit` on the only assignment path (the allocator DO, single writer, `blockConcurrencyWhile`; `markUsed` and `release` go through the same gate). The boundary is right: limit 20 from a fresh wallet issues indexes 0..19, which is what a wallet with gap limit 20 scans. The fuzz found no violation, including limit changes and the history-skip path. The limit is read from D1 on every issue, so lowering takes effect at once (reproduced: lowering below the current run refuses; raising resumes at the next index with no gap). The GET/PUT route has the right auth (see "wallet-gap-limit route"). The price is availability (REV-16), upgrade behaviour (REV-25) and that `lastUsedIndex` advances on unverified claims (REV-26). |
| REV-03 legacy records | **Closed** | `get()` normalizes `version` (non-integer or NaN becomes 1), `network` (deployment network), `watching` and `ledger`. Every read of the record goes through `get()`: `init`, `assignAddress`, `mark`, `rearm`, `deliver`, `check`, `commit`. The alarm reads only the `failures` key directly. The main-era reproduction (confirm, settle, D1 `state_version`, no `NaN` in event ids, `markUsed`) passes. Defaulting `network` is right unless `NETWORK` is changed between deploys. The defaults are persisted by the next commit, and a lastCheck-only commit counts. `seenGraceMs` and `singleSource` are absent on old records and the readers default them. |
| REV-04 PoW not anchored | **Closed** (anchoring claim) | The checkpoint is self-consistent (see Checks). `connect` matches Core: the retarget uses block `height-2016` as the first block and `height-1` as the last (the 2015-interval quirk), clamps the timespan to 1/4..4x, caps at powLimit, compares nBits as exact compact integers, and rejects sign-bit or overflow targets. Work is `2^256/(target+1)`. Reorg adoption needs strictly more work, counted from the fork point (equal work rejected, reproduced). The fork cap is exactly 20 (depth 19 and 20 adopted; 21 and 25 refused). Mainnet cannot reach the unanchored path: `networkOf` defaults to mainnet unless `NETWORK === 'testnet'`, and the allocator refuses a wallet for another network. Cost of a forgery is now one real block per header. **Residuals, not part of the anchoring claim:** REV-05 (merkle depth) is still open as documented; the epoch-start header's height and time are trusted data (see "Checkpoint"); operational defects REV-17..22. |

## New findings

| ID | Title | Severity | Confidence |
|---|---|---|---|
| REV-16 | Gap-limit lockout never clears by itself and costs the attacker only public reveals | **High** | Confirmed |
| REV-17 | Checkpoint refresh, or any failed chain load, bricks the header-chain object; unguarded `blockReorged` | Medium | Confirmed |
| REV-18 | Chain load fails with `RangeError` once about 100k headers are stored | Medium | Confirmed (Node 22) |
| REV-19 | One stale source (or a deep reorg) holds settlement for every store; no recovery path | Medium | Confirmed |
| REV-20 | Reorg detection is racy: a reorg can be hidden, or flagged although the payment survived | Low | Confirmed |
| REV-21 | A `unavailable` sync clears a hold; the reorg watch ignores holds | Low | Confirmed |
| REV-22 | A reorg review emits `InvoiceExpired` after `InvoiceSettled` | Low | Confirmed |
| REV-23 | `resolveWalletInput` throws (500) for a bare xpub at the wrong depth; origin-prefixed bare xpub gets a dead end | Low | Confirmed (function level; routes unreachable today) |
| REV-24 | The public `429` message exposes the store's unused run and wallet gap limit to shoppers | Low | Confirmed |
| REV-25 | Migration 0007 on populated stores: immediate lockout and no flag for addresses already beyond the wallet's scan | Low | Confirmed |
| REV-26 | `lastUsedIndex` advances on unverified, never-reverted "confirmed" claims | Low | Likely |
| REV-27 | A 40-header sync run makes about 124 subrequests (ADR says it fits the limit) | Low | Confirmed (count); Possible (plan limit) |
| REV-28 | Payments confirmed in blocks below the checkpoint can never verify | Low | Likely |
| REV-29 | Smaller items: settings route has no audit trail; README wording; memory growth; checkpoint provenance | Info | mixed |

### REV-16: Gap-limit lockout never clears by itself
- **Severity:** High. **Confidence:** Confirmed.
- **Where:** `address-allocator.ts` (`allocate`, release is bookkeeping), `invoice-object.ts` (release path), `app.ts` (`POST /checkout/:invoiceId/onchain`).
- **Description:** After REV-02, a released address still counts toward the run. Nothing in the system ever lowers the run except a confirmed payment at a higher index (which no abandoned invoice can produce) or the merchant raising the limit. So `wallet_gap_limit` reveals (default 20) block on-chain checkout store-wide, permanently, with no payment from the attacker. Before audit #2 the same attack blocked a store for expiry plus 24 h; it is now unbounded.
  - Attacker cost: one shop order per reveal, one Turnstile solve per reveal (a few cents of solving service in total), 20 reveals from one IP inside the 20/min limit.
  - The merchant's remedy (raise the limit in the wallet and in the store) only moves the goalposts: at 1000, one IP needs about 50 minutes.
  - REV-01 is therefore "fixed" in mechanism but not in outcome. ADR 0005 states the trade-off openly; I rate it by the outcome.
- **Reproduction:** harness, `walletGapLimit: 5`, five reveals, alarms at day 1, 3 and 10 (all five released, `address_released_at` set), next reveal: `429 gap-limit-reached`. REV-01's original repro (`walletGapLimit: 2`, two reveals, 0-conf on one source then cleared, 10 days): both rows released, next reveal `429`. The repo's own test `REV-02: released addresses count toward the limit` asserts the same refusal.
- **Fix (options, pick at least two):**
  - Cap reveals per store per hour and reserve most of the window for addresses that were *created by the merchant's own integration and paid*: for example, refuse reveals once the unpaid run reaches 50% of the limit unless the invoice has a minimum age or a prior interaction.
  - Alert (webhook or dashboard) when the run exceeds 50% of the limit, and recommend raising the wallet gap limit to 100+ at onboarding.
  - If the project wants slots to actually free up, record an explicit ADR decision to re-issue a *released* index only after both sources have shown it empty for a long quarantine (for example 30 days), accepting the IDX-01 late-payment risk for that case. Without something like this the invariant and availability cannot both hold.
  - Do not show the shopper the merchant instruction (REV-24).

### REV-17: Header-chain object cannot recover from a failed load
- **Severity:** Medium. **Confidence:** Confirmed.
- **Where:** `header-chain.ts` constructor (re-validates every stored header against the checkpoint), `header-chain-object.ts` `load()`, `invoice-object.ts` `blockReorged` (not in a try/catch).
- **Description:** ADR 0010 says to refresh the checkpoint at releases. The chain DO stores headers from the *old* checkpoint. With a newer checkpoint the first stored header does not link, the constructor throws, and `lookup()` and `sync()` throw on every call, forever. There is no migration and no fallback to "drop the stored headers and re-sync", although the stored data is a cache of public data. The same happens with any corrupted chunk (the existing test asserts the throw as "fails loudly" but nothing is raised).
  - Effect on invoices: `verify()` catches the error, so Confirming invoices stay pending for ever. `blockReorged` does not catch it, so every `check()` of a Settled invoice throws before it commits: `lastCheck` freezes, the alarm failure counter climbs (reproduced: `failures` 2, `lastCheck` unchanged).
  - Cron `ensureAlarm` keeps the sync alarm armed, so the sync throws every minute.
- **Reproduction:** DO with chunks stored under checkpoint A; restart it with a checkpoint 30 blocks higher: `lookup` and `sync` both reject with `stored header chain is invalid`. Core: `new HeaderChain(rules, cp2, storedFromCp1)` throws.
- **Fix:** Store the checkpoint hash next to the chunks. On load, if the checkpoint differs or the stored headers fail validation, keep any prefix that still validates (or none), log loudly, and re-sync from the checkpoint. Wrap `blockReorged` in a try/catch that treats an error as "no evidence" and records it. Add a test that refreshes the checkpoint.

### REV-18: Chain load time bomb
- **Severity:** Medium (latent, about two years out, but unrecoverable without a code change). **Confidence:** Confirmed in Node 22; the argument limit of workerd's V8 may differ slightly, so the exact count is Possible.
- **Where:** `header-chain.ts` `extend()` (`this.entries.push(...r)`), used by the constructor with *all* stored headers.
- **Description:** Spreading more than roughly 100k-125k arguments throws `RangeError: Maximum call stack size exceeded`. At about 52.5k blocks per year the stored chain reaches that in about two years. `load()` then throws every time (as in REV-17). Related costs, measured: re-validating 60,000 headers took about 1.1 s of CPU, and 130,000 about 2.7 s, on each cold load; the in-memory `HeaderEntry` objects (four hex strings each) will be several times the 8 MB/year of stored hex, which approaches the 128 MB DO memory limit after a few years.
- **Reproduction:** synthetic chain with easy PoW, 130,000 headers: `new HeaderChain(rules, cp, all)` throws `RangeError`; 60,000 loads fine.
- **Fix:** append in a loop (or `concat`). Plan pruning: keep only the last N headers plus the epoch-start timestamps and a checkpoint that moves forward (which requires REV-17's fix).

### REV-19: One stale source, or a deep reorg, holds all stores
- **Severity:** Medium. **Confidence:** Confirmed.
- **Where:** `header-sync.ts` (`syncHeaderChain` fork search), `header-chain-object.ts` (`lookup` holding).
- **Description:**
  - The fork search starts at `min(agreedTop, chain.tip)` and gives up with `rejected` if that is more than 20 below the tip. So when **either** source reports a tip height more than 20 blocks (about 3 h) behind our chain, the status is `rejected` ("sources disagree with the chain more than 20 blocks deep") although nothing disagrees. Reproduced with both sources stale and with one stale and one current. A stuck or lagging indexer (or a lying one) therefore holds settlement for every store at once. The agreement rule always allowed a source to *delay*, but the chain is now one shared object, so the blast radius is global and the message is misleading.
  - A genuine reorg deeper than 20 (heavier branch, both sources agree) is also `rejected`, on every run, with the chain unchanged. Depth 21 and 25 reproduced, repeated sync gives the same result. ADR 0010 says "needs a human", but no runbook, alert, admin route or reset exists. The chain would stay stuck, and invoices in Confirming would poll for ever (no timeout; `Confirming` has no deadline) with the reason only in `record.verification`.
- **Fix:** Distinguish "sources behind us" (no hold; ignore) from "sources on a different chain". Alert on `rejected` and on a hold longer than a threshold. Add an operator action to reset to the checkpoint (see REV-17), and surface `holding` on a status endpoint. Consider a per-height rather than global hold.

### REV-20: Reorg detection is racy
- **Severity:** Low. **Confidence:** Confirmed.
- **Where:** `invoice-object.ts` `check()` (`blockReorged(rec)` uses the stored ledger; then `patch.ledger = result.entries` overwrites it) and `blockReorged`.
- **Description:** The ledger holds the block hash the invoice settled on, and it is replaced by the sources' current view on every check. The shared chain adopts a reorg only on its own alarm (up to 60 s, versus 10 min between Settled-invoice checks).
  - **Hidden:** if the invoice checks inside that window, after the sources flipped but before the chain adopted the branch, the ledger is overwritten with the new (here: unconfirmed, no block hash) entries. When the chain then adopts the heavier branch, `blockReorged` finds no ledger block to compare. Reproduced: the invoice stays `Settled` with an unconfirmed (mempool) payment. A control run (chain adopts first) correctly goes to `block-reorged` review. The window is small and needs a reorg at least as deep as the confirmation depth, so likelihood is low.
  - **Flagged although fine:** if the chain adopts first and the tx was re-mined in the new block, the invoice still goes to review (the repo's test `review even if the same payment was re-mined` asserts it). Whether a review happens for the same event therefore depends on timing.
- **Fix:** Keep `settledBlocks` (hash and height at settlement) separately from the rolling ledger and compare those, or do not overwrite ledger block hashes for a Settled invoice until the chain agrees. Decide explicitly whether a re-mined payment needs review.

### REV-21: Holds are not sticky and the reorg watch ignores them
- **Severity:** Low. **Confidence:** Confirmed.
- **Where:** `header-chain-object.ts` `lookup` (hold only if the *last* status is `disagree` or `rejected`), `runSync` (always overwrites `status`), `invoice-object.ts` `blockReorged` (never reads `holding`).
- **Description:** After `rejected` (sources far off), one `unavailable` run (a source times out) removes the hold (reproduced: `holding` becomes `undefined`), and new payments can verify against the unchanged chain even though the previous run saw the sources on a different chain. Separately, the reorg watch for Settled invoices does not look at `holding`, so during exactly the situation where a reorg is likely (sources disagree or reject) it reports "no reorg".
- **Fix:** Keep a hold until a run reports `unchanged` or `advanced`. Treat `holding` as "unknown", not "no reorg", and surface it on the invoice.

### REV-22: `InvoiceExpired` after `InvoiceSettled`
- **Severity:** Low. **Confidence:** Confirmed.
- **Where:** `invoice-state.ts` `settledTransition` (`reorged` becomes Expired + `block-reorged`), `invoice-events.ts` `webhookEventsFor`.
- **Description:** A reorg review of a settled invoice emits `InvoiceReceivedPayment, InvoiceSettled, InvoiceExpired` (reproduced). Plugins that treat `InvoiceExpired` as terminal can cancel an order that was paid and then shipped. The payload carries `partiallyPaid: true` but nothing that says "was settled, needs review". BTCPay has no Settled-to-Expired edge.
- **Fix:** Emit a distinct event or `additionalStatus` for review (BTCPay uses `PaidLate`, `PaidPartial` and the like), and document that Greenfield consumers must not treat Expired as final when `paidSats > 0`.

### REV-23: Bare-xpub input handling
- **Severity:** Low. **Confidence:** Confirmed at function level. The preview and change-request routes cannot be reached today (the gate returns 501, and `merchantSessionUserId` is a stub), so this is latent.
- **Where:** `wallet-onboarding.ts` `resolveWalletInput` (the `previewBareXpub` call sits inside the `catch` block), `descriptor.ts` (`isBareXpub` accepts only a lone base58 string).
- **Description:**
  - `AddressTypeRequiredError` is thrown before `checkDepthAndOrigin`, so a bare xpub at the wrong depth (a master xpub is the likely paste) reaches the catch block. `previewBareXpub` then calls `parseWallet` with a scriptType, which throws a `DescriptorError` from *inside* the handler, where the same `try` cannot catch it. Reproduced: `resolveWalletInput(masterXpub)` throws `DescriptorError: expected the account-level key (depth 3), got depth 0`, which would be an unhandled 500 on both routes. With a scriptType given the same input returns a clean 422.
  - A bare xpub with a key origin (`[fp/84'/0'/0']xpub...`, a normal Sparrow export) is not recognised by `isBareXpub`, so the answer is `invalid-wallet` with the text "pick the type your wallet shows", but no choices. A dead end in the preview. Submitting with an explicit `scriptType` works.
- **What held:** a conflicting pick is refused (`wpkh(xpub)` with `p2tr`; zpub with another type; origin purpose 84' with `p2tr`; unknown, null, numeric, array or object picks); wrong-network keys are refused before the type question (xpub on testnet deployment, tpub on mainnet); private key material is refused first; no code path saves a wallet without the pick (`parseWallet` throws without it, and no other caller saves one); both routes are behind `WALLET_CHANGE_REQUESTS_ENABLED` and refuse API keys.
- **Residual risk (UX):** choosing the type is a manual comparison with the wallet. Show indexes 0-2 and the derivation path hint, and say which wallet screen to compare. A wrong pick derives addresses from the right keys with a script type the wallet does not watch: funds are not lost, but are hard to find.
- **Fix:** Move the `previewBareXpub` call out of the catch, or wrap it. Let `isBareXpub` accept an origin prefix. Add a test with a depth-0 key.

### REV-24: Public `429` leaks store state
- **Severity:** Low. **Confidence:** Confirmed.
- **Where:** `app.ts` `assignError`, `address-allocator.ts` `gapLimitMessage`; `apps/checkout/README.md` ("show the message").
- **Description:** The reveal route is public (Turnstile only). On refusal it returns the full merchant message, including how many addresses were handed out since the last confirmed payment, the wallet gap limit and wallet-vendor advice. That discloses order-flow volume and wallet settings to any shopper, and the checkout README tells integrators to display it.
- **Fix:** Return a generic "on-chain payment is temporarily unavailable" to the public route and keep the detail on the merchant API and webhooks.

### REV-25: Upgrade of a populated store
- **Severity:** Low. **Confidence:** Confirmed.
- **Where:** `0007_wallet_gap_limit.sql`, `README.md` upgrade notes.
- **Description:** The rename keeps the values, which is correct, but under the old semantics (`gap_window` counted unpaid, unreleased addresses) a store's issued run could already exceed the limit. Reproduced: allocator state `nextIndex 60, lastUsedIndex -1, released [5..44]`, limit 20: the first reveal after the upgrade returns `429`, with no migration check, log or notice. Any address already issued beyond the wallet's scan is not reported either. The code and the schema must also change together (no compatibility window: the old code reads `gap_window`, the new code reads `wallet_gap_limit`).
- **Fix:** Add a one-off report (a script or a startup log) listing stores whose run exceeds the limit, and tell the operator to raise the wallet's gap limit first. Document the deploy order.

### REV-26: The gap bound moves on unverified claims
- **Severity:** Low. **Confidence:** Likely (from `check()`: `confirmedPayment` is set when agreed entries carry a `blockHash` and the status is `confirming` or `final`; no local proof, no depth).
- **Where:** `invoice-object.ts` `check()`, `address-allocator.ts` `markUsed` (monotonic).
- **Description:** `lastUsedIndex` only ever moves up, and it moves on the sources' agreed view of one confirmation. A payment that is later reorged out or replaced leaves the bound too high, so the allocator can issue an index that the wallet (which no longer sees a used address there) does not scan. In single-source mode ('allow') one lying source can advance it freely. The effect is limited to wallet visibility, never to credit.
- **Fix:** Advance only on a locally verified entry (the same `verify` as settlement), and recompute the bound if the payment disappears.

### REV-27: Request count of a sync run
- **Severity:** Low. **Confidence:** count Confirmed (124 requests for a 40-header run: 2 tips, 2 for the fork, 3 per header); the plan limit is Possible.
- **Where:** `header-sync.ts`, ADR 0010 ("keeps one run inside the Workers subrequest limit").
- **Description:** 124 exceeds the 50-subrequest limit of the Workers free plan; the run fails as a whole and saves nothing, so a free-plan deployment can never catch up when more than about 15 blocks behind. At the 5 s catch-up cadence the two public APIs see about 25 requests per second, which can trigger their own rate limits (reported as `unavailable`).
- **Fix:** Lower `MAX_HEADERS_PER_SYNC` to about 15 (or fetch each header from one source only after both agree on the hash, which is already the case, and skip the per-height hash calls for heights the first source's batch already covers), and state the plan requirement in the ADR.

### REV-28: Blocks below the checkpoint
- **Severity:** Low. **Confidence:** Likely (`entryAt(height)` is `undefined` below the checkpoint).
- **Description:** A payment whose block is older than the checkpoint can never pass `verifyEntry` ("block is not in the verified header chain yet"). At the first deploy of this build, invoices that were paid up to the checkpoint's age (hours to days, depending on how old the checkpoint is) and are still unsettled hold forever; the merchant only sees Processing.
- **Fix:** Choose the checkpoint no older than the shortest invoice life at release time, drain or review invoices at deploy, and surface the reason on the invoice.

### REV-29: Smaller items
- **Settings route:** `PUT /api/v1/stores/:storeId/wallet-gap-limit` is a payment-safety parameter changeable by any key with `canmodifystoresettings`. Auth, store scoping, validation (integer 1..1000, strings, floats, null, arrays refused; `1e2` accepted as 100) and permissions are correct, and a CSRF attack is not possible with header tokens. But there is no audit trail, and a leaked key can raise the limit to 1000 (payments invisible in the wallet) or lower it to 1 (lockout). The comment above the auth middleware still says no `/api/v1` route can change wallet configuration; it should mention this one.
- **README wording:** "Unpaid addresses are released after their 24 h late-payment watch" reads as if release frees room. ADR 0005 is accurate; the README should say that release is bookkeeping only (REV-16).
- **Checkpoint provenance:** the header hashes and PoW are real, so a typo or invention is impossible, but whether 977760 is really the first block of the epoch is not provable locally (any block of that epoch has the same nBits). A wrong epoch-start time makes `retargetBits` return the wrong value at 979776, and the chain would reject every real block from there (a hold, REV-19). `verify-checkpoint.mjs` fails closed when it cannot reach the sources, but I could not run its network half. Run it from an unrestricted machine before the first deploy.
- **REV-05** (merkle depth) is still open, as ADR 0010 says. REV-13 (test networks) is handled explicitly: `rulesFor('testnet')` is undefined and the unanchored path is labelled.
- **Cron alarm on testnet:** the header-chain alarm re-arms every minute and returns `unavailable`; harmless, but wasteful.

## Interaction between the two PRs

No semantic conflict found. Checked:
- `check()` has PR #7's Invalid-release branch before the settlement logic and PR #8's `blockReorged` after it; an Invalid invoice returns before either of PR #8's additions matter, and a reorg review (Expired with `paidSats > 0`) is not `releasePending` and not `mayReleaseAddress`, so it never releases its slot (correct; a merchant "Invalid" mark keeps `paidSats`, so it does not release either).
- `onchain_dropped` is ignored while `reviewReason === 'block-reorged'` (so a vanished payment does not clear the review), but `onchain_observed` in that state follows the ordinary late-payment rules.
- The alarm for a reorged review invoice stops once `expiresAt + 7 d` has passed, which is usually immediately for a long-settled invoice; later chain changes are then not watched (consistent with the finality design, but note it).
- DO migration `v3` and D1 migration 0007 are independent; the harness runs both.

## Test-coverage gaps

- No test refreshes the checkpoint over stored chunks, reloads a chain of realistic length, or covers a failed chain load for a Settled invoice (REV-17, REV-18).
- No test for sources more than 20 blocks behind, for a hold that is cleared by `unavailable`, or for a hold lasting several runs (REV-19, REV-21).
- No test for the sync-versus-poll race of REV-20; the existing reorg tests always adopt the branch before the invoice checks.
- The harness `blockConcurrencyWhile` still does not serialize, so "concurrent reveals get one index" is exercised only sequentially (unchanged since audit #2). My fuzz covers the pure allocator only.
- No test for `resolveWalletInput` with a wrong-depth bare xpub or an origin-prefixed one; the onboarding routes themselves are unreachable, so they have no route-level test.
- Migration 0007 is tested with a single value (75); not with an allocator state that already exceeds the limit.
- Mainnet checkpoint tests prove the committed headers, but no test mines at real difficulty (impossible); the retarget logic is covered by Core's vectors plus synthetic chains, which is adequate.
- The harness still stubs `InvoiceObject.verify()`; the anchored path (`verifyEntry` with the real chain view and Esplora proof endpoints) is tested in core with a fake `AnchoredChain` but not end to end through the DO with real proof endpoints.

## Docs gaps

- ADR 0010 says a refresh of the checkpoint is routine and "an older checkpoint is still safe", but not that stored headers must be dropped (REV-17); it says a sync run "stays inside the subrequest limit" (REV-27) and that deep forks "need a human" without a procedure (REV-19).
- ADR 0005 is accurate about the trade-off, but "the merchant can raise the limit" understates REV-16 (an attacker can refill any limit cheaply). README says unpaid addresses "are released", which suggests availability returns (REV-29).
- The checkout README tells integrators to display the merchant message to shoppers (REV-24).
- The upgrade notes should say that stores may be locked out immediately after 0007 and which order to deploy in (REV-25).

## Recommended fix order

1. **REV-16:** decide the availability policy (reveal budget plus alerting, and/or an explicit quarantine-and-reuse ADR). Without it the REV-02 invariant is a standing denial of service.
2. **REV-17 and REV-18:** make the chain load tolerant (checkpoint hash in storage, reset-and-resync, loop instead of spread, guard `blockReorged`), then add the tests. Do this before the first checkpoint refresh.
3. **REV-19 and REV-21:** separate "sources behind" from "sources disagree", make holds sticky until a clean run, add alerting and a reset path.
4. **REV-24, REV-25, REV-27, REV-28:** quick, mostly message and deploy-note changes.
5. **REV-20, REV-22, REV-26:** correctness polish in the reorg and gap bookkeeping.
6. **REV-23, REV-29** and the still-open **REV-05** with the next dashboard work.
