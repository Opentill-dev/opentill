# Final security audit before real-money use

Commit audited: `9b5c975` (main). Date: 2026-12-04.

Three independent AI auditors that did not write the code each took one area: the money path (`FINAL-M-*`), login and web
surface (`FINAL-W-*`), and deployment and operations (`FINAL-O-*`, full text in
[security-audit-final-operations.md](security-audit-final-operations.md)). This document combines them. No product code was
changed. Nothing was run on a real Cloudflare account, against the real chain sources by the service, or with real bitcoin.

## Verdict

| Use | Verdict |
|---|---|
| Capped trial on mainnet | **NOT READY** |
| Unrestricted use | **NOT READY** |

| Area | Capped trial | Unrestricted |
|---|---|---|
| Money path | Not ready (M-01) | Not ready |
| Login and web | Ready with conditions | Not ready |
| Deployment and operations | Not ready (O-01) | Not ready |

One code defect blocks the trial: **migration 0011 does not apply to D1** (found independently as M-01 and O-01). The trial
also depends on the conditions below.

## What was checked, and by whom

- Baseline: typecheck and build pass; tests core 290, worker 432, checkout 234, scripts 26. CI on `main` is green.
- `npm audit --omit=dev`: 0. Full tree: 6 (2 critical, 3 high, 1 moderate), development tooling, including `wrangler`.
- Coordinator re-checks: M-01 reproduced with `wrangler` 4.170.0 on a local D1; the auditors' behaviour tests rerun and
  passing (money 8, web 28, operations 14; a pass means the behaviour is present or the assurance holds); M-02, M-03, M-04,
  W-01, W-02, O-03 and O-09 also read in the code. Everything else rests on the auditor's report.

## Findings

42 distinct findings: 1 blocker, 2 High, 10 Medium, 20 Low, 9 Info.

**Status** (updated 2026-12-10, against `main` after #47 plus the PR that added this column): **Fixed** means changed in
code or docs with a regression test where code changed; **Partly** says what is left; **Open** means no fix was made.
A PR number is where the fix landed. Statuses were not re-audited by an independent reviewer.

### Blocker

**M-01 / O-01 (rated High and Critical). Confirmed locally.** `apps/worker/migrations/0011_no_reuse.sql:42` uses
`CREATE TEMP TABLE`; D1 answers `not authorized: SQLITE_AUTH`. 0001-0010 apply, 0011-0014 do not, so the never-reuse
triggers and merchant sign-in schema are missing. Tests use `node:sqlite` and CI never applies migrations to D1.
Fix: use an ordinary table (the file already drops it), add a CI step running `wrangler d1 migrations apply DB --local` on
empty and populated databases, then apply all 14 to a remote staging D1. Editing 0011 in place is safe only where it was never
applied.
**Status: Fixed** (#25; CI applies all migrations to a local D1). Not yet applied to a remote D1.

### High

**O-02. A D1 restore can issue an already issued address again.** Confirmed on the test harness. Needs a restore that goes
back past a wallet connect or change, or loss of the allocator's Durable Object storage too. The addresses re-issued are ones
shown but not yet paid; one later payment then settles two invoices. `docs/operations.md` ("Backup and restore") says the
history check prevents this; it does not.
**Status: Fixed** (#25): the allocator remembers wallets outside D1. Needs Durable Object storage intact.

**O-03. A D1 restore can revive a cancelled wallet change, and cron applies it.** Confirmed on the test harness. New invoices
then pay the cancelled wallet. `MAINTENANCE=1` does not stop it; `WALLET_CHANGE_REQUESTS_ENABLED="false"` does.
**Status: Fixed** (#25): cancelled changes are remembered outside D1; maintenance holds wallet changes.

### Medium

| ID | Finding | Where | Fix | Status |
|---|---|---|---|---|
| M-02 | The proof cache is keyed on outpoint and block, not value. A lying source (both, or one on a single-source store with the other down) can settle a large invoice after a real dust proof | `invoice-object.ts:459`, `:479`, `:531` | Include the value, or re-check all values at settlement | Fixed (#25) |
| M-03 | One unconfirmed dust output from anyone holds a fully paid invoice until it expires into review. 25 outputs make both sources unreadable (REV-15, still open) | `chain/agreement.ts:105`, `:63` | Settle on the sum of deep enough entries; page the history | Partly (#25): confirmed money settles despite dust; 25+ outputs still unreadable (no paging) |
| M-04 | Invoices expire even when the chain was never read. After an outage past expiry + 24 h, a proven on-time payment is not recorded and no webhook says so | `invoice-object.ts:521`, `invoice-state.ts:144` | Expire only after an agreed observation; always record a proven payment and send it to review | Fixed (#25); a rare drop-and-return case stays open |
| M-05 | The same wallet key on another deployment, staging or BTCPay yields the same unpaid addresses; one payment settles both | `address-allocator-object.ts` | Require a dedicated account at connect and provisioning, and document it | Partly (#29, this PR): documented; one deployment refuses the same account on two stores (dashboard); another deployment or BTCPay cannot be checked |
| W-01 | An owner's email-link session, even when the owner has a passkey, can mark an unpaid invoice `Settled`, change gap limit and caps, revoke keys and cancel a wallet change, with no step-up. It cannot move the receiving wallet | `store-routes.ts:69`, `:243`; `store-auth.ts` | Strong step-up for these (cancel may stay open); email owners on manual marking | Fixed (#25) |
| O-04 | A restore revives revoked sessions, API keys, passkeys and disabled stores | restore procedure | Post-restore revocation script and runbook step | Fixed (#31): `scripts/after-restore.sql` and runbook |
| O-05 | Invoices newer than the restore point return 404; their webhooks are re-sent, then dead-lettered | `webhook-consumer.ts:173` | Reconciliation tool; tolerate a missing row | Fixed (this PR): the row is rebuilt from the invoice object on the first API read or webhook; creation data is kept in the object from now on (older invoices get BTC amount and empty metadata) |
| O-06 | Health stays green with both sources down for 24 h; no cron heartbeat or push alerting | `app.ts`, `header-chain-object.ts` | Alert on sync age; external dead-man check | Fixed (#31, #33, #34): `/health/chain`, `/health/sources` |
| O-07 | A webhook job that throws before recording leaves no row and cannot be redelivered | `webhook-consumer.ts:202` | Record every failure; watch the dead-letter queue | Partly (#33): unreadable secret recorded, `/health/webhooks` alerts; other exceptions before recording are not |
| O-09 | Runbooks are stale. The "page the merchant" gap-limit alert matches a string the code never logs; docs deny the kill switch, caps and observability that exist | `docs/operations.md:50`, `:369` | Rewrite against the code; test alert strings | Fixed (#25): runbooks rewritten, doc strings tested |

### Low

| ID | Finding | Status |
|---|---|---|
| M-06 | A late-payment review keeps showing a paid amount that was since double-spent | Fixed (#49; regression test this PR): once a conflicting transaction confirms, the review clears and the paid amount returns to 0 |
| M-07 | The 60 s expiry grace never applies; a payment seen just after expiry goes to review | Fixed (this PR): the expiry itself waits out the grace, so `InvoiceExpired` comes up to 60 s after `expirationTime` |
| M-08 | Two stores on one key can lock each other into the gap limit (reasoned only) | Fixed (this PR) for the dashboard: connect and change requests refuse an account another store uses (wallets and open requests), and the cron re-checks before applying a change; two connects racing in the same moment are not excluded (no unique column), and `provision.mjs --wallet` cannot check (it writes SQL offline) |
| M-09 | A master public key with a fingerprint-only origin is accepted; wallets do not scan its addresses (`descriptor.ts:297`) | Fixed (#29) |
| W-02 | "This was not me" leaves pending email links usable, contrary to ADR 0011 (`auth/not-me.ts`) | Fixed (#51): the report voids every open email link of the user |
| W-03 | Removing a passkey leaves its sessions signed in and stepped up | Fixed (this PR): removing a passkey signs out every other session of the user |
| W-04 | A not-me link sent to a store owner can cancel a member's wallet change on another store | Fixed (#51): a link remembers its recipient (migration 0019); a co-owner's link cancels changes only in stores they own too |
| W-05 | A URL in a passkey name reaches genuine alert emails | Fixed (this PR): dots and schemes in names are defanged (`evil[.]example`) in every mail |
| W-06 | `provision.mjs --reset-access` leaves an approved wallet change, API keys and not-me links live | Fixed (#53): the reset also voids not-me links, revokes the user's API keys and cancels open wallet changes of their stores |
| W-07 | Overlapping checkout polls can show the QR again after "Payment detected" (double-payment risk); a hung request stalls polling | Fixed (#29) |
| W-08 | An underpaid invoice past expiry still shows QR, address and amount | Fixed (#25) |
| W-09 | The page stops polling after 12 h but keeps the QR; invoices can live 24 h | Fixed (this PR): the page hides the payment and asks for a reload when it stops polling |
| W-12 | No HSTS or COOP header; JSON answers lack `nosniff` | Fixed (this PR): HSTS and nosniff on every answer, COOP on the pages; set HSTS with subdomains at the zone |
| O-08 | A missing or wrong `WALLET_ENC_KEY` still accepts invoices; reveal returns 500, health is green | Fixed (#54): invoice creation, activation and reveal answer 503 and `/health/config` is red until the key decrypts the newest wallet |
| O-10 | Preflight passes dangerous configurations, e.g. `MAINTENANCE="enabled"`, which is treated as off | Fixed (#29, this PR): `MAINTENANCE` and the cap ceiling are checked; preflight now also rejects identical chain sources, observability off, a Turnstile test site key (outside localhost), a bad `PROOF_TX_BUDGET` and auth headers in `[vars]`. `MAINTENANCE` now fails closed: an unrecognised value is on |
| O-11 | Deployment steps omit the checkout build | Fixed (docs/deployment.md step 6) |
| O-12 | No key rotation or key-loss tooling (reasoned only) | Fixed (this PR): `scripts/rotate-wallet-key.mjs` with a tested runbook; key loss runbook. `SESSION_PEPPER` rotation was already documented |
| O-13 | Integrator guide denies the per-store cap and omits `Opentill-Delivery-Sig` | Fixed (docs/integrator-guide.md) |
| O-14 | Licences are compatible; the build strips licence texts and I found no source link in the UI | Fixed (this PR): both pages link to `/source` (redirects to `SOURCE_URL` or upstream); the build ships `LICENSE.txt`, `NOTICE.txt` and `THIRD-PARTY-LICENSES.txt` under `/static/` |
| O-15 | CI has no real-D1 test, dependency audit or secret scan | Partly (#25, #38, this PR): local D1 migration check; CI runs `npm audit --audit-level=high` and a gitleaks scan of the whole history; actions pinned by commit; `esbuild` declared at the root for `provision.mjs`. Still no test on real (remote) D1 |

### Info

Status: not tracked; unchanged unless a fix above covers them.

- M-10: coinbase outputs accepted at normal depth; cached proofs can settle during a chain hold; two empty answers turn
  `Settled` into `Invalid`; default 0.5% underpay tolerance reports `Settled`; response body reads lack a timeout; one
  throwing webhook stops those after it; webhooks give up after about 2.4 h.
- W-10: the remainder after underpayment can be below dust. W-11: pay panel uses the last polled amount.
- W-13: viewers read full webhook URLs, including tokens (fixed 2026-12-24: a viewer gets the site only). W-14: some invisible characters survive in labels.
- W-15: IP limits key on the full IPv6 address; `workers_dev` not set. W-16: cron `LIMIT 20` queries can be starved.
- W-17: the API `paymentLink` asks the full amount when nothing is due.
- O-16: minor hardening (`workers_dev`, `.gitignore` for the staging config).

## What held up

- With two honest chain sources, no way was found for a shopper or outsider to get a false `Settled`.
- No way was found for an outsider, another store or a viewer to change where funds go. A tenant sweep of the store routes
  gave no cross-store data or change.
- Address, amount, QR, BIP21 link and copy buttons matched in every case tested (112 QR codes decoded), apart from the
  staleness cases W-07, -08, -09 and -11.
- A scan of all git refs found no real secrets. All 14 migrations preserve seeded data on `node:sqlite`.

## Conditions for a capped trial

1. M-01/O-01 fixed; all 14 migrations applied on the remote D1; never-reuse triggers confirmed present.
2. Restore rule: before any D1 restore set `MAINTENANCE=1` and `WALLET_CHANGE_REQUESTS_ENABLED="false"`. Afterwards cancel open
   wallet requests, revoke sessions and API keys, rotate `SESSION_PEPPER`, re-apply known revocations, and move affected stores
   to never-used wallet accounts before any address reveal.
3. Operator-run, a few known merchants, wallets set at provisioning, each a dedicated account never used elsewhere.
4. `MAX_INVOICE_SATS_CEILING` set to the trial cap (per invoice, not a total); default confirmation tiers;
   `allow_single_source` off; invoice lifetime 12 h or less.
5. Every owner has a passkey and recovery codes; preferably two owners per store; owner mailboxes use phishing-resistant 2FA.
6. The shop does not ship on `additionalStatus: Marked` without a human check; every `Expired` invoice is checked against the
   merchant's wallet before it is cancelled or marked.
7. Paid Workers plan; external monitoring of chain sync age and a `metrics.tick` heartbeat; log alerts using the strings the
   code emits; webhook dead letters watched.
8. Custom domain with HSTS at the zone; `workers.dev` and preview URLs off; email binding configured; configuration checked
   by hand beyond preflight; checkout built before each deploy.
9. `WALLET_ENC_KEY` and `SESSION_PEPPER` backed up offline.
10. On the real deployment: `scripts/verify-checkpoint.mjs` passes; headers, rate limits, Turnstile and alert email delivery
    checked; one small real payment scanned by QR with a real wallet reaches `InvoiceSettled` and shows in the merchant's wallet.

## Needed for unrestricted use

- M-01 to M-05, W-01 and O-01 to O-07 and O-09 fixed with regression tests (or, for W-01, an explicit recorded decision).
- M-06, M-07, W-02, -03, -04, -06, -07, -08 and -12 fixed or accepted in writing; a key rotation and loss procedure (O-12).
- Testing on real Cloudflare (D1, Queues and dead-letter queue, alarms, rate limits, a restore drill) and against the real
  chain sources under load; a contracted or self-hosted Esplora as at least one source; real wallet and device tests.

## Not covered

Remote Cloudflare of any kind; live chain sources; load, concurrency races and platform limits; derivation against independent
wallet software; the testnet/signet unanchored path; real email delivery and Turnstile; Safari, Firefox and phones; the
dashboard in a real browser; review of third-party libraries; most earlier-audit fixes were not re-verified. The secret scan
used a regex scanner, not a dedicated tool. These are AI reviews, not a human third-party audit.
