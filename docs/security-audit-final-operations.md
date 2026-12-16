# Opentill final audit: deployment and operations

One of three parts; the combined verdict is in [security-audit-final.md](security-audit-final.md).

Commit audited: 9b5c975 (main). Date: 2026-12-04. Scope: deployment, configuration, migrations, keys, dependencies, CI, secrets in history, runbooks, monitoring, kill switch, backup/restore. No product code was changed. Nothing was pushed. No remote Cloudflare account was used.

The repro scripts are not committed. Paths below are relative to the repository root.

Labels: **Confirmed** = reproduced by a test or script (locally; restore cases use the test harness, see limits). **Plausible** = reasoned from code only.

## Verdicts

### (a) Capped trial on mainnet: NOT READY

FINAL-O-01 blocks it: the migrations do not apply to D1, so a working deployment cannot be made from this commit.

It becomes READY for a capped trial when all of these hold:
1. O-01 is fixed and all 14 migrations are shown applied on the real remote D1 (`wrangler d1 migrations list DB --remote`).
2. A written restore rule is in force: never restore D1 in place before setting `MAINTENANCE=1` **and** `WALLET_CHANGE_REQUESTS_ENABLED="false"`; after restoring, cancel all open wallet change requests, revoke sessions and API keys, rotate `SESSION_PEPPER`, re-apply known revocations, and move every affected store to a never-used wallet account before any address reveal (O-02 to O-04).
3. External monitoring exists for chain sync staleness (`/health/chain` with `HEALTH_TOKEN`) and a heartbeat on the `metrics.tick` log line, and log alerts use the strings the code really emits (O-06, O-09).
4. Configuration is checked by hand beyond preflight (O-10); checkout is built before every deploy (O-11).
5. `WALLET_ENC_KEY` and `SESSION_PEPPER` are backed up offline.
6. `scripts/verify-checkpoint.mjs` passes from an unrestricted machine.
7. One store, small per-invoice caps, and one real dust payment taken end to end before any customer.

### (b) Unrestricted use: NOT READY

Needs, in addition to the above: O-01 to O-07 and O-09 fixed in code or runbook; a restore drill on real Cloudflare resources; CI that applies migrations to workerd D1; and a decided key rotation and key loss procedure with tooling (O-12). The areas under "Not checked" must also be covered.

## Findings

### FINAL-O-01. Migration 0011 fails on D1; 0012-0014 never apply
**Critical. Confirmed** on local workerd D1 (not tried on remote).
- Where: `apps/worker/migrations/0011_no_reuse.sql:42` (`CREATE TEMP TABLE reuse_pairs AS`). Introduced in 51e3392.
- Scenario: `wrangler d1 migrations apply` fails with `not authorized: SQLITE_AUTH`, even on an empty database. 0001-0010 apply, 0011 rolls back as a whole, 0012-0014 are never reached.
- Impact: no memberships or sessions tables; sign-in and `provision.mjs` fail. An operator who "unsticks" this by marking 0011 applied would lose the never-reuse triggers.
- Why tests miss it: the harness uses node:sqlite and CI never applies migrations to D1.
- Fix: use an ordinary table (the file already drops it later). With that change all 14 applied locally and a smoke test passed (health, session, create, activate, gap, cron, per-store disable 503). Editing 0011 in place is safe only if the remote list shows it was never applied. Add `wrangler d1 migrations apply DB --local` to CI.

### FINAL-O-02. A D1 restore re-issues used bitcoin addresses; one payment settles two invoices
**High. Confirmed** (restore tests R1-R4; control R9).
- Where: `apps/worker/src/address-allocator-object.ts:164` (reseed whenever the stored wallet row id differs or state is missing), `:185` (seed from D1), `:116` (used-address check is the D1 `invoices` table plus chain history); `apps/worker/src/wallet-change.ts:445` and `:122` (a random new wallet id on every apply or connect).
- Scenarios reproduced:
  - R1: backup taken with an approved, not yet applied wallet change. Change applies, invoice issued, D1 restored, cron applies again with a new id: the same address is issued to a second invoice, and one payment of 150000 sats settles **both**.
  - R2: restore to before a wallet change: the retired wallet is active again and its first address is issued again.
  - R3: restore to before the first wallet connection, reconnect the same wallet: index starts at 0.
  - R4: allocator state and D1 both lost or old: re-issue. With the same wallet row and the allocator DO intact there is no re-issue.
  - R9: allocator DO rolled back with D1 intact: no re-issue.
- Why the safety net fails: a restored D1 no longer has the invoice, and chain history says nothing about an issued but still unpaid address.
- Impact: two orders share an address; a merchant ships twice for one payment, or a shopper's payment is credited to another order.
- The claim at `docs/operations.md:359` that the history check protects against this is wrong.
- Fix: keep a high-water mark in the allocator DO keyed by wallet fingerprint (not row id) and never reset it; keep an issued-address ledger outside D1; derive the wallet id deterministically on re-apply; until then, the runbook must require a never-used wallet account after any restore.

### FINAL-O-03. A restore revives a cancelled wallet change, cron applies it, and the kill switch does not stop it
**High. Confirmed** (R5, R8).
- Where: `apps/worker/src/wallet-change.ts:391` (`applyDueWalletChanges`), `:424` (only `WALLET_CHANGE_REQUESTS_ENABLED` holds it); `docs/operations.md:345` (quiesce means the kill switch only).
- Scenario: an attacker's wallet change is requested and the owner cancels it. D1 is later restored to a point where it was still approved and pending. Within 5 minutes of its due time (immediately if past) cron applies it; new invoices pay the cancelled wallet. `MAINTENANCE=1` does not prevent this. The only mail is "Wallet changed" after the fact.
- Impact: loss of funds to whoever controls that wallet.
- Fix: now, set `WALLET_CHANGE_REQUESTS_ENABLED="false"` **before** any restore and cancel open requests before re-enabling. In code, keep cancellation tombstones outside D1 or a restore epoch that voids all open requests; have maintenance mode hold wallet changes too.

### FINAL-O-04. A restore revives revoked sessions, API keys, passkeys and disabled stores
**Medium. Confirmed** (R7). Plausible for used recovery codes and emailed links, removed memberships, webhook changes and limit changes.
- Scenario: after restore a revoked session cookie works, a revoked API key works, a deleted passkey signs in, and `stores.disabled` is 0 again.
- Fix: a post-restore script (revoke all sessions and keys, rotate `SESSION_PEPPER`, which voids sessions, links and recovery codes but **not** passkeys or API keys; re-apply revocations from retained logs). Add it to the runbook.

### FINAL-O-05. After a restore, newer invoices are orphaned and their webhooks fail
**Medium. Confirmed** (R6). The reverse direction is Plausible.
- Where: `apps/worker/src/webhook-consumer.ts:173` (delivery insert), `apps/worker/src/store-routes.ts:84`, `wrangler.toml:49-50`.
- Scenario: invoices created after the restore point return 404 on the API and checkout, while their DO still watches and settles. The webhook is POSTed, then the delivery insert fails `FOREIGN KEY constraint failed`, so the job is retried and **POSTed again** (up to 11 times in total by configuration), then dead-lettered. No delivery row, not redeliverable, `metadata` is `{}` so the merchant cannot match the order.
- Reverse (invoice DO lost or reset): rows stay watched with nobody watching; there is only the `reconciler.missing_do_state` alert (`apps/worker/src/cron.ts:54`) and I found no rebuild tool.
- Fix: a reconciliation tool that rebuilds D1 rows from DO records (needs an index of invoice ids kept outside D1); tolerate a missing invoice row in delivery recording.

### FINAL-O-06. Health checks and alerts do not see a chain outage or a dead cron
**Medium. Confirmed** (M1) for the chain outage.
- Where: `apps/worker/src/app.ts:26` (static `/health`), `:33`; `apps/worker/src/header-chain-object.ts:290` (alert only on a hold), `:53`.
- Scenario: both chain sources down for 24 h: `/health` 200, public `/health/chain` `{"ok":true,"alert":false}`. Only the token-gated detail shows `lastSync` unavailable and a frozen tip.
- Also: no cron heartbeat monitor and no push alerting (all alerts are log lines).
- Impact: payments go undetected with every monitor green.
- Fix: alert on age of the last successful sync; an external dead-man check on `metrics.tick`.

### FINAL-O-07. Webhook events can be lost without any record
**Medium. Confirmed** (M3).
- Where: `apps/worker/src/webhook-consumer.ts:202` (secret decryption throws before `record()` at `:256`), `:304`.
- Scenario: wrong `WALLET_ENC_KEY` (or a D1 outage): the job retries to the end, writes no delivery row, logs no `webhook.failed`, cannot be redelivered. The dead letter queue has no consumer.
- Impact: a settled payment is never reported; the only trace is `webhook job failed`.
- Fix: record a failed row for any exception; consume or alert on the DLQ.

### FINAL-O-08. A missing or wrong WALLET_ENC_KEY fails open at invoice creation
**Low. Confirmed** (M2).
- Scenario: invoices are accepted, address reveal returns 500 (`docs/operations.md:314` says 503 `address-unavailable`), health stays green. No startup or canary check; `provision.mjs` cannot detect that its key differs from the Worker secret.
- Fix: store an encrypted canary and check it in health and preflight; refuse invoice creation if it fails.

### FINAL-O-09. Runbooks do not match the code
**Medium. Confirmed** (text and grep; `doc-strings.sh` covers part).
- `docs/operations.md:50` pages on `gap limit reached`; the code logs `wallet_gap_limit_reached` (`address-allocator-object.ts:280`). **The "page the merchant" alert never fires.**
- `docs/operations.md:57` alert `audit: wallet_gap_limit changed` matches no source line.
- `docs/operations.md:369` and `docs/deployment.md:29-30` say there is no kill switch and no cap; both exist. An operator in an incident would revoke all keys or remove the Turnstile secret instead.
- `docs/operations.md:16`, `docs/deployment.md:32` say there is no `[observability]`; `wrangler.toml:159` enables it.
- `docs/operations.md:353`, `docs/deployment.md:233` list migrations only to 0009 (there are 14).
- The older documents were written against 574de6e. The alert table in launch-controls section 6 omits `wallet_change.*`, `email.*`, `wallet_gap_headroom`, `wallet_reveal_budget_exceeded`.
- `docs/deployment.md:476` says "four" rate limits for staging; there are 13.
- Fix: rewrite against the current code; add a test that every alert string in the docs exists in the source.

### FINAL-O-10. Preflight passes dangerous configurations
**Low. Confirmed** (`preflight-gaps.mjs`).
- Passes with 0 errors and 0 warnings: `MAINTENANCE="enabled"` (`apps/worker/src/launch-controls.ts:26-28` treats it as OFF, so a mistyped kill switch fails open), identical chain sources, observability off, `MEMPOOL_AUTH_HEADER` in `[vars]`, the Turnstile test site key, junk `MAX_INVOICE_SATS_CEILING` / `PROOF_TX_BUDGET`. It cannot check that secrets exist.
- Fix: error on each; treat any unrecognised non-empty `MAINTENANCE` value as ON.

### FINAL-O-11. Deployment steps omit the checkout build
**Low. Confirmed.**
- `docs/deployment.md` section 7 (around lines 400-415); `apps/worker/wrangler.toml:211-212`.
- A clean checkout fails to deploy (`assets.directory ... does not exist`). Plausible: an upgrade ships a stale `dist`.
- Fix: add the build step, or make the deploy script build first.

### FINAL-O-12. No key rotation; key loss recovery has no tooling
**Low. Plausible.**
- `wallets.key_id` (`migrations/0001_init.sql:41`) is unused; the docs say rotation is unsupported (`docs/operations.md:314-316`; an earlier audit item, REV-43, is still open).
- Key loss: the advice to preserve `next_index` has no tool. `scripts/provision.mjs:237` inserts a wallet with `next_index` defaulting to 0 and does not retire the old one; re-provisioning is likely to hit `GAP_LIMIT_REACHED` or need hand-written SQL.
- Pepper rotation leaves dead recovery codes counted as unused (`apps/worker/src/auth/routes.ts:579-603`), so the UI overstates what the owner has and replacing them is treated as replacing a live set.
- Fix: dual-key decrypt with key id and a re-encrypt script; a tested recovery script; delete recovery codes on pepper rotation.

### FINAL-O-13. Integrator guide errors
**Low. Confirmed** (M4).
- `docs/integrator-guide.md:88` says there is no per-store cap; the default is 0.01 BTC and 0.02 BTC gets 422 `amount-too-large`, which the guide does not list.
- `Opentill-Delivery-Sig` (the header to use for replay windows) is documented only in `docs/launch-controls.md:270-277`.
- The TypeScript and Python signature samples verify correctly.

### FINAL-O-14. Licences are compatible; notices are incomplete
**Low. Confirmed** (build output and manifests). Not legal advice.
- Shipped dependencies are MIT, BSD-3-Clause, Apache-2.0 or 0BSD; fonts are OFL. All compatible with AGPL-3.0-or-later. LGPL `sharp-libvips` is development only.
- `apps/checkout/scripts/build.mjs:18` `legalComments: 'none'`: the built JS carries no licence texts. `@simplewebauthn/browser` (MIT) is bundled and shipped but listed as a devDependency (`apps/checkout/package.json:18`), so `npm audit --omit=dev` does not cover it.
- `NOTICE` lists fonts only. I found no source-code link in the UI for AGPL section 13.
- Fix: emit a third-party licence file, move the package to dependencies, add a source link.

### FINAL-O-15. CI and supply chain gaps
**Low. Confirmed** (reading `.github/workflows/ci.yml` and manifests; baseline audit counts).
- No real D1/workerd test, no `npm audit`, no secret scan; actions pinned by tag (`ci.yml:21,24`).
- Full `npm audit`: 6 (2 critical vitest/tinypool, 3 high ws/miniflare/wrangler, 1 moderate @vitest/mocker). Development only, but `wrangler` is the deploy tool.
- `scripts/provision.mjs:46` imports `esbuild`, which is not a declared dependency, in a process that holds `WALLET_ENC_KEY`.

### FINAL-O-16. Minor hardening
**Info.** Confirmed by reading, except the last item which was seen in `migrate-data.mjs`.
- `workers_dev` is not disabled in `wrangler.toml` (an extra public hostname may exist).
- `wrangler.staging.toml` is not in `.gitignore`.
- A legacy store row with an out-of-range value refuses later updates of that column.

## What held up
- Secret scan of all refs (own regex scanner, 1502 objects): only public test vectors, fake `otk_` strings in `apps/checkout/scripts/preview-server.ts`, test constants, the Turnstile test secret and placeholders. No secret files found.
- All 14 migrations apply over seeded data in node:sqlite with foreign keys on; integrity check ok. (0011 reports reuse conflicts, 0004/0012 reject old pending requests, 0014 moves email approvals to approved_at + 168 h.)
- `wrangler d1 export` then import into a fresh local D1 works. A failed migration file rolled back locally, as Cloudflare documents.
- Missing `TURNSTILE_SECRET`, `SESSION_PEPPER` and reveal rate limit bindings fail closed. Invoice rate limits fail open (documented).
- Dry-run build lists all bindings; preflight rejects placeholders as documented.
- Checkpoint: `verify-checkpoint.mjs` failed here for lack of network (it fails closed). By web fetch, the block hash at 978400 matched on mempool.space and blockstream.info; 977760 matched on mempool.space only. Hashes only, not headers.
- Baseline as given to me (not re-run by me): typecheck passes; core 290, worker 432, checkout 234, scripts 26 tests pass. I re-ran only my own 14 repro tests, all passing.

## Not checked or not verified
- Anything on remote Cloudflare: D1, Time Travel, Queues and DLQ, Durable Objects, KV, rate limits, Turnstile, email, secrets, DNS. O-01 was reproduced on local workerd only.
- Restores were simulated by swapping a SQLite file under the test harness with in-memory fake Durable Objects. Time Travel and real DO point-in-time recovery were not exercised.
- `wrangler rollback`, the staging procedure, and code/schema skew during deploy and rollback: reading only. Plausible: new code on an old schema fails closed; DO migration tags cannot be rolled back.
- Durable Object storage upgrades: reading only (`normalizeRecord`, removal of allocator `free`, `HeaderChain.restore`).
- Interrupted migrations beyond the observed 0011 failure: no fault injection.
- Secret scan used regexes, not gitleaks or similar (not installed); a high-entropy secret of an unusual format could be missed.
- Load, cost limits, GitHub repository settings and branch protection.
- Areas outside operations (consensus and header verification, payment logic, authentication, frontend security).
