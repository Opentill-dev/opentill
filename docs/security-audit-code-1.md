# Code Security Audit #1 (main + PRs #1-#3)

- **Scope:** every file under `packages/core/src`, `apps/worker/src`, `apps/worker/migrations`, plus `apps/worker/wrangler.toml` and the lockfile. Tree audited: `ea1f85d` = `8c9630d` (initial scaffold) + PR #1 (`6c98cec`) + PR #2 (`d19df6a`) + PR #3 (`101a210`). After the audit started, all three PRs were merged. `origin/main` `cfc413f` has a tree identical to the audited tree (`git diff ea1f85d cfc413f` is empty), so these findings apply to current main.
- **Context:** the design audit is `docs/security-audit.md`. Finding IDs in brackets (IDX-01, CHAIN-01, ...) refer to it.
- **Method:** manual review of all files. I reproduced suspected bugs with throwaway vitest/node scripts in `/tmp`, run against the repo sources (core functions called directly, and migrations applied to `node:sqlite`).
- **Confidence:** *Confirmed* = reproduced. *Likely* = clear from the code but not executed (Workers runtime not emulated). *Possible* = depends on conditions or runtime behaviour. **[verify]** marks claims about Cloudflare or third-party behaviour that I could not check here.

## Summary

| ID | Title | Severity | Confidence |
|---|---|---|---|
| CODE-01 | 20 unpaid invoices permanently exhaust the gap window (store-wide on-chain outage) | High | Confirmed |
| CODE-02 | Wallet change-request route has no authentication | High | Confirmed |
| CODE-03 | Invoice alarm has no failure path; state is written before D1 and webhook, so a retry loses the transition | High | Likely |
| CODE-04 | Duplicate outpoints from one source pass `agree()` and inflate the paid total | High | Confirmed |
| CODE-05 | Invoice input validated after the index is spent; `expirationMinutes`, metadata and amount size are unbounded | Medium | Confirmed |
| CODE-06 | Seen/Confirming invoices never expire and poll forever (RBF free option, cost) | Medium | Confirmed |
| CODE-07 | 0-conf payments move the gap window even after they are replaced | Medium | Likely |
| CODE-08 | API key `permissions` are never checked | Medium | Confirmed |
| CODE-09 | Descriptor parser accepts wrong depths, conflicting script hints and any network | Medium | Confirmed |
| CODE-10 | Address-history check fails open on a malformed 200 response and trusts one source | Medium | Confirmed |
| CODE-11 | No watch after Settled (reorg) and PaidLate auto-settles at a 24 h old price | Medium | Likely |
| CODE-12 | Chain JSON is trusted; no raw-tx, merkle or PoW checks; the single-source "+1 conf" rule adds nothing against fake data | Medium | Likely |
| CODE-13 | Webhook consumer and cron are stubs that silently drop work; rates carry no timestamp | Medium | Confirmed |
| CODE-14 | `blockConcurrencyWhile` wraps an unbounded network loop | Low | Possible |
| CODE-15 | Same xpub on a new wallet row (or a second store) burns indexes on address conflicts | Low | Possible |
| CODE-16 | Alarm writes back a record read before its `await`s (lost updates) | Low | Likely |
| CODE-17 | Store and wallet rows have no bounds (`underpay_tolerance` 1.0 accepts 1 sat) | Low | Confirmed |
| CODE-18 | Turnstile test secret is accepted in production with action and hostname checks off | Low | Likely |
| CODE-19 | Rate limiting silently disabled if bindings are missing; runs only after a D1 lookup | Low | Likely |
| CODE-20 | One encryption key, `key_id` unused, no rotation and no crypto-shredding | Low | Confirmed |
| CODE-21 | Esplora address history is paginated; the ledger reads only page 1 | Low | Possible |
| CODE-22 | Minor input and hardening items | Info | Confirmed |
| CODE-23 | Supply chain | Info | Confirmed |

Counts: **Critical 0, High 4, Medium 9, Low 8, Info 2.**

---

## Findings

### CODE-01: 20 unpaid invoices permanently exhaust the gap window
- **Severity:** High. **Confidence:** Confirmed.
- **Where:** `packages/core/src/address-allocator.ts:52-66`, `apps/worker/src/index.ts:126-133`, `apps/worker/src/address-allocator-object.ts:52-62`.
- **Description:** Indexes are never reused (correct). An unpaid index is never released either, and `lastUsedIndex` only moves when an address receives funds. After 20 invoices in a row that are never paid, `allocate()` returns `GAP_WINDOW_FULL` for good. The error tells the merchant to "try again shortly" or to raise the gap limit "in store settings", but no such setting exists: `gapWindow` is never read from D1. The only ways out are a late payment to one of those addresses within 24 h, or a manual database edit.
- **Why this is reachable:** e-commerce plugins create an invoice when an anonymous shopper clicks "Place order". So "API-key authenticated" in practice means "any visitor to the shop". Abandoned checkouts alone brick a store. The PR #3 rate limits (30 per key and 60 per store per minute) do not help, because 20 requests are enough.
- **Reproduction:** call `allocate` 20 times from `{nextIndex:0,lastUsedIndex:-1}`. Call 21 returns `GAP_WINDOW_FULL`. Nothing short of a payment ever lowers `unpaidAhead`.
- **Fix:** (1) Lazy assignment, the design's IDX-01/03 fix: create the invoice without an address, and allocate one only when the payer reveals the on-chain address (Turnstile-gated public route). (2) Until then, a per-store setting `gap_window` (CHECK 20..1000) that the allocator reads, and a dashboard warning. Change the error text so it does not suggest waiting.

### CODE-02: Wallet change-request route has no authentication
- **Severity:** High (latent Critical). **Confidence:** Confirmed.
- **Where:** `apps/worker/src/index.ts:217-254`, `apps/worker/migrations/0002_no_address_reuse.sql:30-41`.
- **Description:** `POST /stores/:storeId/wallet/change-request` is protected only by Turnstile, which proves a human (or a CAPTCHA farm) solved a widget, not who they are. The `Authorization` check refuses requests that carry a header and is bypassed by leaving the header out. Anyone can file a `pending` request with *their own* descriptor against *any* store id.
  - Today nothing applies requests.
  - The table has no `requested_by` column, so these rows cannot be told apart from legitimate ones. Any future "apply pending requests after `not_before`" job would swap in attacker descriptors after 72 h (ADDR-01 → full redirection of a store's new invoices).
  - It is also a store-id existence oracle (404 vs 202), it has no rate limit, and once alerts exist it becomes an alert-spam vector.
- **Fix:** Until dashboard sessions with step-up exist, make the route return 501 (or drop it). Then add `requested_by_user_id NOT NULL REFERENCES users(id)` and require a session that owns the store. Delete any rows created before that. Return the same response whether or not the store exists.

### CODE-03: Alarm failure strands invoices; a retry loses the D1 update and the webhook
- **Severity:** High. **Confidence:** Likely.
- **Where:** `apps/worker/src/invoice-object.ts:89-164`, `apps/worker/src/index.ts:281-285`.
- **Description:**
  1. `alarm()` re-arms only at the end (`:136`). Any throw stops the chain once the runtime's alarm retries are exhausted **[verify retry count/backoff]**. Throws can come from D1 `UPDATE`, `ALLOCATOR.markUsed`, `WEBHOOKS.send`, or `agree()` on a bad `requiredConfirmations`. The invoice is then never checked again, and the Cron reconciler (DO-02) is a stub.
  2. `apply()` writes the new state to DO storage (`:145`) *before* the D1 update and the queue send. If either of those throws, the retry reads the already-advanced state, sees `before === after`, and skips both. D1 stays at the old status and `InvoiceSettled` is never enqueued. A Settled invoice is also terminal, so nothing repairs it. This assumes writes made before a throw are not rolled back **[verify Durable Object semantics]** (DO-03).
- **Fix:** Wrap the alarm body in `try { ... } finally { setAlarm(nextDue(state)) }`, where `nextDue` is computed from stored state. Use an outbox: in one `storage.transaction()`, write the new state plus an `outbox` entry `{version, d1Update, webhook}`. Drain the outbox idempotently (D1 `UPDATE ... WHERE version < ?`, queue message with a stable event id) and retry until it is empty. Implement the cron reconciler: query D1 for non-final invoices and call a DO `ensureAlarm()` on each.

### CODE-04: Duplicate outpoints from one source pass `agree()` and inflate the total
- **Severity:** High. **Confidence:** Confirmed.
- **Where:** `packages/core/src/chain/agreement.ts:132-146`, `packages/core/src/chain/ledger.ts:41-58`.
- **Description:** `agree()` checks `b.size === primary.entries.length` and that each primary entry exists in `b`. It never checks that primary keys are unique or that `b ⊆ primary`. `ledgerFromEsplora` does not dedupe outpoints either. A lying or MITM'd primary that returns tx X twice, while the honest secondary returns X and Y, reaches `final` with total 2·X. That is exactly the single-lying-source case the two-source rule exists to stop. The payer creates Y themselves (any small second payment).
- **Reproduction:** X = 150,000 sats, Y = 1,000 sats, primary `[X, X]`, secondary `[X, Y]` → `{status:'final', totalSats:300000}` (honest total 151,000).
- **Fix:** In `ledgerFromEsplora`, reject (treat as a source failure) any response with a duplicate `txid:vout`. In `agree()`, build both key sets and require set equality, comparing `height` too. Add this case as a test.

### CODE-05: Invoice input is validated after the index is spent
- **Severity:** Medium. **Confidence:** Confirmed.
- **Where:** `apps/worker/src/index.ts:102-152`.
- **Description:** `issue()` runs at `:128`. The following are checked only afterwards, or not at all:
  - `checkout.expirationMinutes`: unvalidated. `"abc"` gives `NaN` and then `NOT NULL constraint failed: invoices.expires_at` (reproduced with node:sqlite). Negative values create an already-expired invoice. `1e9` gives an invoice that never expires and polls every 30 s indefinitely.
  - `metadata`: size unbounded, so a large body fails the D1 insert **[verify D1 row/statement limits]**.
  - Amount: `SATS` and `BTC` have no upper bound. A 400-digit amount becomes `Infinity`, and `newInvoice` throws an unhandled 500.
  - Non-string `currency`: TypeError, 500.

  Every one of these post-allocation failures burns an index, which feeds CODE-01.
- **Fix:** Validate everything before `issue()`. Amount must be at most 21e14 sats and at least the dust limit (≥ 546). `expirationMinutes` must be an integer in 1..1440. `JSON.stringify(metadata)` must be at most 4 KB and an object. `currency` must match `^[A-Z]{3,5}$`.

### CODE-06: Seen/Confirming never expire and poll forever
- **Severity:** Medium. **Confidence:** Confirmed.
- **Where:** `packages/core/src/invoice-state.ts:118-124`, `apps/worker/src/invoice-object.ts:43-49,134-137`.
- **Description:** `expire` is ignored in Seen and Confirming, and polling for those states has no end. A payer can broadcast a low-fee, replaceable transaction and hold the invoice in Seen for as long as it stays in mempools **[verify default mempool expiry]**. They then let it confirm if the price fell, or double-spend it back to themselves if the price rose. Each such invoice also costs four chain-API calls per minute with no cap (DOS-01).
- **Reproduction:** `newInvoice → onchain_observed(conf 0) → expire(at = +115 days)` gives status `Seen`.
- **Fix:** Add a `seenDeadline` (for example expiry + 2 h for 0-conf; Confirming may continue). When it passes with no confirmation, treat the payment as late: Expired plus a manual-review flag, not auto-settle. Back off polling, and stop it after N days.

### CODE-07: 0-conf payments move the gap window even after they are replaced
- **Severity:** Medium. **Confidence:** Likely.
- **Where:** `apps/worker/src/invoice-object.ts:142-158`, `address-allocator-object.ts:57,89-94`.
- **Description:** `markUsed` and `seen_on_chain = 1` fire on any `paidSats > 0`, including a mempool-only payment. If that payment is later RBF-replaced to another address, the merchant's wallet sees no history at that index, but the allocator has moved `lastUsedIndex` past it. The reseed query also counts such rows. An attacker can repeat this: fill the window, pay the last address 0-conf, replace it. The result is runs of more than 20 addresses with no history, and later real payments fall beyond the wallet's gap limit. Funds are not lost, but they are invisible to the merchant until a rescan (IDX-03/04).
- **Fix:** Call `markUsed` (and set `seen_on_chain`) only for entries with at least 1 agreed confirmation.

### CODE-08: API key `permissions` are never checked
- **Severity:** Medium. **Confidence:** Confirmed.
- **Where:** `apps/worker/src/index.ts:24-37`, `0001_init.sql` `api_keys.permissions`.
- **Description:** Middleware checks only hash, store and revocation. A key with `permissions = '[]'` can create and read invoices, and any route added later inherits "all keys can do everything" (GF-01). `last_used_at` is never updated.
- **Fix:** Have the middleware load `permissions` and add a `requirePermission('btcpay.store.cancreateinvoice')` guard on each route, with a test that asserts every `/api/v1` route has one. Update `last_used_at` (throttled).

### CODE-09: Descriptor parser accepts wrong depths, conflicting script hints and any network
- **Severity:** Medium (payments go to addresses the merchant's wallet does not scan). **Confidence:** Confirmed.
- **Where:** `packages/core/src/descriptor.ts:108-183`.
- **Reproduced:**
  - BIP84, BIP49 and BIP86 test vectors derive correctly.
  - A depth-4 (receive-level) xpub is accepted and derives `…/0/0/i` (`bc1qjsgq…` instead of the wallet's address).
  - A depth-0 xpub is accepted.
  - `wpkh(ypub…)` silently becomes P2WPKH, and `tr(zpub…)` silently becomes P2TR.
  - A bare BIP86/BIP44 `xpub` is assumed P2WPKH.
  - An origin of `84'/1'/0'` with a mainnet key is accepted.
  - A `tpub` is accepted with no deployment-network pin. On a mainnet deployment, the history check then fails because Esplora rejects the address (fail closed, but confusing).
  - The `#checksum` is stripped, not verified.
- **Fix:** Require depth 3, or depth equal to the origin path length when an origin is given. Reject a SLIP-132 version that conflicts with the descriptor wrapper. Require the origin coin type to match the network, and add a `NETWORK` var that rejects other networks. Verify the descriptor checksum when present. Show addresses 0-2 for the merchant to confirm (ADDR-08).

### CODE-10: Address-history check fails open on a malformed response
- **Severity:** Medium. **Confidence:** Confirmed.
- **Where:** `apps/worker/src/address-allocator-object.ts:30-41`, `packages/core/src/chain/esplora.ts:62-65`.
- **Description:** `addressTxs` casts `res.json()` without checking it. A 200 response with `{}` or `{"error":…}` gives `.length === undefined`, so `undefined > 0` is false and the address counts as "no history". If one source is down, the other alone decides. Both cases contradict the "fail closed" rule in the allocator's header comment (IDX-04).
- **Fix:** In `addressTxs`, require `Array.isArray` and validate the shape of each element, else throw. In `hasHistory`, require both sources to answer (`HISTORY_CHECK_FAILED` otherwise), or accept one only under the store's single-source opt-in.

### CODE-11: No watch after Settled, and PaidLate auto-settles
- **Severity:** Medium. **Confidence:** Likely.
- **Where:** `packages/core/src/invoice-state.ts:81,100-101,148-156`, `apps/worker/src/invoice-object.ts:91,134`.
- **Description:** `Settled` is terminal and the alarm stops, so a reorg or double-spend after settlement is never detected (CHAIN-05). A payment within 24 h after expiry auto-settles with `PaidLate`, at the sats amount locked at creation (CHAIN-07).
- **Fix:** Keep polling Settled invoices until finality depth (for example 6) and add a `SettlementReversed` → Invalid transition. Make PaidLate settle only after merchant review, or within a short window (for example 1 h).

### CODE-12: Chain data is trusted, not verified
- **Severity:** Medium. **Confidence:** Likely.
- **Where:** `packages/core/src/chain/ledger.ts:41-58,112-121`, `agreement.ts:117-121`.
- **Description:** Matching uses `scriptpubkey_address` and `value` from JSON. `InclusionVerifier` is an unimplemented interface (CHAIN-01/03 are TODO). Under `allow_single_source = 1`, one source fully controls settlement: requiring one extra confirmation adds nothing when the data is fabricated. This is acknowledged in TODOs; it is listed because it is still the code's integrity model.
- **Fix:** As the design says: fetch `/tx/:txid/hex`, recompute the txid, match on scriptPubKey bytes, and verify the merkle proof against PoW-checked headers before `final`. Until then, cap the amount for single-source mode and show it on the invoice.

### CODE-13: Webhook consumer and cron are stubs that drop work
- **Severity:** Medium (if deployed as is). **Confidence:** Confirmed.
- **Where:** `apps/worker/src/index.ts:46-59,281-293`.
- **Description:**
  - The queue consumer `ack()`s every job without delivering it, so `InvoiceSettled` is lost silently, with `max_retries = 10` never used.
  - Cron does nothing: no rates (fiat invoices fail with "no rate"), no expiry sweep, no alarm reconciler (CODE-03).
  - Rates are a bare number in KV with no timestamp, so a stale rate is used forever (RATE-01).
  - `WebhookJob` has no state version, so it cannot be ordered or deduplicated.
- **Fix:** Until implemented, `msg.retry()` (or do not bind a consumer) instead of acking. Store rates as `{rate, source, fetchedAt}` and refuse anything older than 10 minutes. Add `version` and `eventId` to `WebhookJob`.

### CODE-14: `blockConcurrencyWhile` wraps an unbounded network loop
- **Severity:** Low. **Confidence:** Possible.
- **Where:** `apps/worker/src/address-allocator-object.ts:66-87`, `packages/core/src/address-allocator.ts:91-108`.
- **Description:** `issueAddress` loops over used indexes. Each iteration makes two fetches with a 10 s timeout, all inside `blockConcurrencyWhile`, which has a time limit after which the object is reset **[verify: 30 s]**. State is persisted only at the end. A wallet with a long run of used addresses (IDX-04), or slow APIs, therefore makes no progress and fails every time.
- **Fix:** Cap the skips per call (for example 10), persist after each skip, and lower the history-check timeout to about 3 s.

### CODE-15: Same xpub on a new wallet row burns indexes
- **Severity:** Low. **Confidence:** Possible (depends on the unwritten apply step).
- **Where:** `apps/worker/src/address-allocator-object.ts:52-62`, `0002` `invoices_address_unique`.
- **Description:** If a wallet change re-connects the same account (or the same xpub is used by two stores), the new wallet starts at `next_index = 0`. Old unpaid addresses have no history, so they are issued again, the D1 `UNIQUE(address)` insert fails (500), and the index is spent. This fails closed (good), but leads into CODE-01. The reseed also ignores `MAX(invoices.derivation_index)`.
- **Fix:** Before issuing, check `SELECT 1 FROM invoices WHERE address = ?` inside the allocator and skip without failing. On a wallet change, refuse an identical receive xpub, or seed from the old wallet's max index + 1.

### CODE-16: Alarm writes back a stale record
- **Severity:** Low. **Confidence:** Likely.
- **Where:** `apps/worker/src/invoice-object.ts:89-145`.
- **Description:** `alarm()` reads `rec`, then awaits four fetches. Other RPCs, such as `invalidate()`, can run during outbound I/O **[verify input-gate behaviour]**. The alarm then `put`s its stale copy and undoes them (DO-01). No route calls `invalidate()` yet.
- **Fix:** Re-read the record after the I/O and apply the chain event to the fresh state, or keep a version number and compare-and-set.

### CODE-17: Store and wallet rows have no bounds
- **Severity:** Low (needs D1 write access or a future settings bug). **Confidence:** Confirmed.
- **Where:** `apps/worker/migrations/0001_init.sql:13-18,42`.
- **Description:** node:sqlite accepts `underpay_tolerance = 1.0` (so `minAcceptable = 0`, and any 1-sat payment settles), `invoice_expiration_minutes = -5`, and `wallets.next_index = -100`, which makes `allocate()` throw. The code does not re-check these values. There is no MAC over `next_index` (ADDR-03).
- **Fix:** Add CHECKs: tolerance between 0 and 0.05, expiration between 1 and 1440, `next_index >= 0`. Clamp the values in code as well.

### CODE-18: Turnstile test secret accepted in production
- **Severity:** Low. **Confidence:** Likely.
- **Where:** `apps/worker/src/turnstile.ts:104,140-150`, `wrangler.toml` `TURNSTILE_SITE_KEY`.
- **Description:** If an always-pass test secret is set as `TURNSTILE_SECRET`, every token passes and the action and hostname checks are skipped, with no warning. The shipped `[vars]` site key is a test key. The rest of the verification is sound: single siteverify call with an idempotency key, retry only on 5xx or network error, fails closed, action and hostname bound.
- **Fix:** Refuse test secrets unless `PUBLIC_BASE_URL` is localhost. Remove the test site key from `[vars]`.

### CODE-19: Rate-limit fail-open is silent
- **Severity:** Low. **Confidence:** Likely.
- **Where:** `apps/worker/src/rate-limit.ts:43-61`, `index.ts:79-100`.
- **Description:** Failing open is a reasonable choice for an authenticated route. But a missing `[[ratelimits]]` binding disables limiting permanently, with only `console.error` per request. Requests with invalid keys are never limited and each costs a D1 query. Counters are per location, as the PR notes.
- **Fix:** Expose `degraded` on `/health` and alert on it. Add a per-IP limit before the API-key lookup.

### CODE-20: Encryption key handling
- **Severity:** Low. **Confidence:** Confirmed.
- **Where:** `apps/worker/src/crypto.ts`, `0001` `wallets.key_id`.
- **Description:**
  - What is sound: AES-256-GCM with a random 96-bit IV per encryption and AAD bound to `store|table.field|rowId`, so a ciphertext moved to another row or field fails to decrypt (ADDR-03, verified by reading).
  - What is missing: the `v1:` blob carries no key id, `key_id` is never read, there is one key for every class of secret, and there are no per-store data keys. Rotation and crypto-shredding are impossible (KEY-01, PQ-01/04).
- **Fix:** Use the format `v2:<keyId>:<iv>:<ct>`, keep a key map in env, and wrap per-store data keys under a key-encryption key. Shredding a store then means deleting its data key.

### CODE-21: Esplora pagination
- **Severity:** Low. **Confidence:** Possible.
- **Where:** `packages/core/src/chain/esplora.ts:61-65`.
- **Description:** `/address/:a/txs` returns a limited first page **[verify: about 50 mempool + 25 confirmed]**. An address with more transactions is undercounted, and the two providers may page differently, which leads to a permanent `disagree`.
- **Fix:** Follow `/txs/chain/:last_txid`, or use block-driven scanning (PRIV-02).

### CODE-22: Minor items
- **Severity:** Info.
- Fiat amounts parse with `Number()`, so `"0x10"` and `"1e3"` are accepted and the raw string is stored and echoed.
- `tipHeight` uses lenient `parseInt` (`"123abc"` → 123).
- There is no global `onError` (Hono's default 500 is fine, and nothing leaks).
- No security headers. No CORS headers are set (correct for now; never use `*` on future checkout routes).
- `checkoutLink` points to a route that does not exist.
- Ledger values are not bounded by 21e14.

**What is solid:**
- SQL is parameterised everywhere.
- Invoice GET is scoped by `store_id` before the Durable Object is touched (GF-03).
- API keys are store-bound and stored only as hashes.
- Wallet and payment-method writes via `/api/v1` return 403, and the hot-wallet routes return 501.
- Esplora paths take only locally derived addresses (`encodeURIComponent`) and regex-checked txids, and base URLs come from env, so there is no SSRF.
- Private-key rejection works: xprv, WIF, 64-hex and hardened wildcards were tested and are refused without echoing the input.
- Only the receive-branch key is persisted.

### CODE-23: Supply chain
- **Severity:** Info.
- **Runtime dependencies:** `hono` 4.13.23, `@scure/base` 1.2.6, `@scure/bip32` 1.7.0, `@scure/btc-signer` 1.8.1, `@noble/hashes` 1.8.0 (+ `@noble/curves` 1.9.7). The set is small and audited.
- **Lockfile:** all resolutions come from registry.npmjs.org.
- **Install scripts:** only `esbuild` and `workerd` have them, both dev/deploy tooling.
- **Gaps:** caret ranges, and no CI workflow, so there is no `npm ci` or provenance check (SC-01/02).
- **Fix:** CI with `npm ci`, Dependabot with diff review, and a pin on exact runtime versions.

---

## Design audit Top 5: implemented?

| # | Item | Status | Evidence |
|---|---|---|---|
| 1 | Address integrity anchored outside the worker | **Partial** | Yes: no API route can change wallet config (`index.ts:269-272`); AAD row binding (`env.ts:38`); `derivationIndex` exposed for plugin re-derivation. No: old-key signature, alerts, approval/apply, plugin check, canary, MAC on `next_index`. The change-request route is unauthenticated (CODE-02). No `descriptorChecksum` on invoices. |
| 2 | No index reuse, controlled index spend | **Partial** | Yes: no reuse; per-store allocator DO; `UNIQUE(wallet_id, derivation_index)` and `UNIQUE(address)` plus triggers; history check; per-key and per-store rate limits. No: lazy assignment (hence CODE-01). History check fails open on malformed data (CODE-10). Index is spent before validation (CODE-05). |
| 3 | Verify chain data, not vote | **Partial / mostly no** | Yes: per-outpoint ledger; single-source opt-in with default deny (PR #2). No: raw-tx parsing, merkle/PoW (`InclusionVerifier` is TODO), block scanning, post-settle reorg watch, cron reconciler. Agreement has a dedupe hole (CODE-04). |
| 4 | MCP safe by construction | **N/A (not built)** | No MCP code. Refund NWC is absent, and hot-wallet routes return 501. |
| 5 | Receive branch only, refuse spending credentials | **Partial** | Yes: receive xpub only (`descriptor.ts:165-182`); xprv/WIF/hex rejected (tested); P2WPKH default. No: per-store DEK and crypto-shredding, `AddressSource`/batch mode, key rotation (CODE-20). NWC is not applicable. |

**PQ items in code:**
- PQ-01: receive branch only (yes); stored in one place, D1 encrypted, never in Queue, DO or API payloads (yes); crypto-shred (no).
- PQ-02: no `AddressSource` abstraction; `deriveAddress` is called directly.
- PQ-03: P2WPKH default (yes).
- PQ-04: single env key, no key-encryption key (no).
- PQ-05: xpub is accepted only on the browser route, never via Greenfield (yes), but that route is unauthenticated.
- PQ-06: no NWC (N/A).
- PQ-07: the cooldown is stored but nothing enforces it (partial).

---

## Fix order (before any deployment)

1. **CODE-02:** disable the change-request route (501) and add `requested_by` to the schema. This is a one-line change.
2. **CODE-01 + CODE-05:** validate all input before `issue()`, and add a configurable gap window now. Plan lazy address assignment as the real fix.
3. **CODE-04:** dedupe outpoints and require set equality in `agree()`, with a regression test.
4. **CODE-03 + CODE-13:** alarm `finally` re-arm, outbox for D1 and webhooks, cron reconciler. Make the queue consumer `retry()` instead of `ack()` until delivery exists. Add timestamps to rates.
5. **CODE-10, CODE-07, CODE-06:** fail-closed history check, `markUsed` only on confirmed payments, Seen deadline.
6. **CODE-09, CODE-08, CODE-17:** descriptor depth, type and network checks; permission enforcement; DB CHECK constraints.
7. Then the remaining hardening: CODE-11, CODE-12 (merkle/PoW verification before raising single-source limits), then CODE-14 to CODE-21.
