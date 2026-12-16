# Signet rehearsal checklist (go-live Stage 1)

The 48-hour rehearsal on signet that [deployment.md, section 10](deployment.md#10-staged-go-live-plan) calls
Stage 1. It is a checklist for the owner to run; nothing here is run for you. Commands come from
[deployment.md](deployment.md), [operations.md](operations.md) and [launch-controls.md](launch-controls.md); flags
marked **(verify)** are there too, so run `npx wrangler <command> --help` first. The rehearsal proves the plumbing
(Cloudflare bindings, queues, alarms, webhooks, sign-in, restore). It does **not** prove the chain defences: signet is
unanchored (ADR 0010; deployment.md, section 9).

The worker is `opentill-signet`. A separate `opentill-staging` worker also exists: do not deploy to it, share its
secrets, queues or rate-limit namespaces with it, or mix up the two in `-c` files and log filters.

Record the start time. The 48 hours begin when section 4 is complete, not at deploy.

## 1. Before you deploy

- [ ] On the commit to deploy (latest `main`, all audit PRs 48 to 60 merged): `npm ci && npm run typecheck && npm test`.
- [ ] Working tree is clean and the commit hash is written down. `SOURCE_URL` (below) must point at that code if you changed it.
- [ ] Your deploy config for signet is a copy of `apps/worker/wrangler.toml` (never commit real ids; `wrangler.staging.toml` is not git-ignored, see FINAL-O-16, so check `git status` before every commit).
- [ ] Config values, from deployment.md sections 3 and 9:
  - [ ] `name = "opentill-signet"`, its **own** D1, KV, queues and DLQ, its own `[[ratelimits]]` `namespace_id`s (not shared with any other worker).
  - [ ] `NETWORK = "testnet"` (signet shares testnet formats; there is no separate value).
  - [ ] `MEMPOOL_URL = "https://mempool.space/signet"`, `BLOCKSTREAM_URL = "https://blockstream.info/signet"` (base only, no `/api`).
  - [ ] Both sources answer address history, not only the tip: `curl -s <base>/api/address/<a tb1 address>/txs` on each returns JSON.
  - [ ] `PUBLIC_BASE_URL` = the signet hostname (https). `TURNSTILE_SITE_KEY` from a widget on **that** hostname.
  - [ ] `SOURCE_URL` set to the repository and commit you deploy (AGPL section 13), https only.
  - [ ] `MAINTENANCE = "0"` (or unset). Anything else, a typo included, is on and every invoice answers 503.
  - [ ] `WALLET_CHANGE_COOLDOWN_HOURS` and `NEW_FACTOR_HOLD_HOURS`: the production values (72) test the real flow but take days. For the rehearsal set both to `"24"` (the minimum) so the wallet-change test fits in the window, and write down that you changed them. Production keeps 72. **The 24 h shortcut only works with approval by the current wallet's signature.** Email approval waits at least 7 days (`max(7 days, 2 x cooldown)`), so it cannot finish inside 48 hours: test it only by filing and confirming the wait, or cancel it.
  - [ ] **Timing:** the new-factor hold (24 h) and the cooldown (24 h) run one after the other. Enrol the second passkey (scenario 8) and, once the hold ends, file the wallet change (scenario 9) **in the first hours**, or they will not finish by hour 48.
  - [ ] `MAX_INVOICE_SATS_CEILING` set (for example `"1000000"`), so the cap path is exercised.
  - [ ] `RATE_CURRENCIES`: leave as is; price every rehearsal invoice in `BTC` or `SATS` (signet prices are meaningless).
  - [ ] `HEADER_CHAIN_RESET` unset.
  - [ ] Email: with `EMAIL` and `EMAIL_FROM` set if you want to test email links and the wallet-change approval mail. Without it, wallet changes answer 501 and passkey sign-in is the only path. Decide now, and note which.
- [ ] Secrets on the signet worker, **different from any other worker's**: `WALLET_ENC_KEY` (`openssl rand -base64 32`, copy kept offline before use), `TURNSTILE_SECRET` (the real secret for the signet widget; Cloudflare's test secrets are refused off localhost), `SESSION_PEPPER` (`openssl rand -base64 32`; also needed by `provision.mjs`). `npx wrangler secret list -c <config>` shows all three.
- [ ] `npm run preflight -- --config <config> --queue <webhooks queue>` has **no errors**. Read the warnings and note any you accept.
- [ ] Back up the existing D1 before touching it (the worker exists, so it may hold data): `npx wrangler d1 export <db> --remote --output pre-rehearsal.sql`. Note the Time Travel bookmark (`d1 time-travel info`).
- [ ] If the database has invoices, run the 0016 check from deployment.md section 7 (`SELECT COUNT(*) FROM invoices WHERE NOT json_valid(metadata)` must be 0) before migrating.

## 2. Deploy (you, in your own terminal)

- [ ] `npm run build` (builds checkout and dashboard assets, then a dry run). It lists every binding; compare with the config.
- [ ] `npx wrangler d1 migrations apply DB --remote -c <config>`.
- [ ] `npx wrangler deploy -c <config>` from `apps/worker`. Note the version id it prints (the rollback target is the previous one: `npx wrangler rollback` **(verify)**).
- [ ] Hostname reaches the worker (custom domain or route, a dashboard step). If `workers_dev` is on there is an extra public hostname; note it (FINAL-O-16).
- [ ] Liveness, with `BASE` as the signet URL:
  - [ ] `curl -s $BASE/health` gives `{"ok":true}`.
  - [ ] `/health/config` and `/health/webhooks` give 200; `/health/sources` gives 200 after the first cron tick (5 to 10 minutes).
  - [ ] `/health/chain` shows `anchored: false` (expected on signet) and HTTP 200 once the sources agreed lately.
  - [ ] No `rate refresh failed` lines are a problem; fiat is not used here.
  - [ ] `curl -s $BASE/auth/session` shows `"signIn":true`. `false` means `SESSION_PEPPER` or `TURNSTILE_SECRET` is missing.
  - [ ] A new invoice with `MAINTENANCE` on answers 503 (flip it in section 5, not now).
- [ ] Wire the four external monitors (chain, webhooks, sources, config) as in operations.md, and **send a test notification to yourself**. Set a log alert on `level: "alert"` if your plan allows.

## 3. Test wallet and store

- [ ] Create a **new** signet wallet account used for nothing else, ever (deployment.md section 6, audit M-05). A wallet that supports signet (Sparrow, or Bitcoin Core with `-signet`) works. Never reuse its account in another store or deployment.
- [ ] Export the account's **receive** descriptor (`wpkh([fp/84'/1'/0']tpub.../0/*)#checksum`, `tpub`, not `xpub`). Check the first address the wallet shows at index 0 and keep it, so you can compare it with what Opentill shows.
- [ ] Get signet coins from a faucet (needs a human check, so it cannot be automated). Keep enough for about a dozen small payments. A second wallet or a second account in the same wallet is the payer; the payer must not be the receiving account.
- [ ] A webhook receiver you control that logs headers and raw body: a small script, or a request-bin service. It must be able to return 500 on demand, and keep a copy of the signing secret.
- [ ] Provision the store: `WALLET_ENC_KEY=... SESSION_PEPPER=... PUBLIC_BASE_URL=... node scripts/provision.mjs --email <you> --store-name "Signet test" > provision.sql`, then `npx wrangler d1 execute <db> --remote --file provision.sql -c <config>`. Send yourself the one-time invite link (24 h).
- [ ] Open the invite link, register a passkey, then connect the wallet (paste the descriptor, **compare the first address with the one you recorded**, confirm). Create an API key with `cancreateinvoice` and `canviewinvoices`, and a second with `canmanageinvoicestatus` for the review tests.
- [ ] Create a webhook on the store pointing at the receiver; keep its secret. Set `required_confirmations` to 1 or 2 so tests finish in about an hour (signet blocks come about every 10 minutes, but vary).

## 4. Test scenarios

Run every scenario once, in this order, and tick it only when the **invoice status, `additionalStatus`, the webhook events and the log lines** all matched. Use amounts of `0.00005` BTC or similar. Write the invoice id next to each.

| # | Scenario | Do | Expect |
|---|---|---|---|
| 1 | Normal payment | Create invoice, reveal on the checkout page, **compare the address with the wallet's address at that index**, pay the exact amount. | `New`, then `Processing` (both sources agree), then `Settled` at the required confirmations. Events `InvoiceReceivedPayment`, `InvoiceProcessing`, `InvoiceSettled` with rising `Opentill-Sequence`. |
| 2 | Underpayment | Pay less than amount minus the store tolerance. | `New` + `PaidPartial`, `InvoiceReceivedPayment`. Pay the rest: it settles. Repeat once and let it expire: `Expired` + `PaidPartial`, `InvoiceExpired` with `partiallyPaid: true`. |
| 3 | Overpayment | Pay more than the amount. | `Settled` + `PaidOver`; `paidAmount` is what arrived. |
| 4 | Expiry | Create, reveal, do not pay, wait out the expiry (use a short one if the API allows it). | `Expired`, `InvoiceExpired`, no leftover alert, address returns to the pool (ADR 0005). |
| 5 | Late payment | Pay an expired invoice's address (it is watched for 24 h). | `Expired` + `PaidLate`, `InvoiceReceivedPayment` with `afterExpiration`. Mark it with `POST .../status` as `Settled`, then repeat on another and mark `Invalid`. |
| 6 | Replacement or dropped payment | Pay with RBF enabled and a low fee, then replace the transaction (higher fee, same outputs) before it confirms. Then, separately, pay and let a transaction be replaced by one that no longer pays the invoice (double-spend yourself, from a payer wallet that is not the receiving account) while still unconfirmed. | Replacement paying the same address: the invoice follows the new transaction and settles once. Payment that disappears: it never settles; if it already settled, it goes `Invalid` (watched to 6 confirmations). Check the logs for a clear event each time. If a reorg is not possible to produce, say so in the record instead of ticking it. |
| 7 | Webhook delivery and signature | On scenarios 1 to 3, verify each delivery in your receiver: `Opentill-Delivery-Sig` (HMAC over `t.deliveryId.body`, replay window 300 s) and `BTCPay-Sig` (HMAC of body). Tamper with one byte and confirm your check fails. Return 500 from the receiver for one event. | Verifier passes untouched and fails tampered. 500: delivery `failed`, retried, after 11 attempts in the DLQ, `/health/webhooks` turns 503 and your monitor notifies; `redeliver` (new `deliveryId`, `originalDeliveryId` set) turns it green. Deduplicate on `deliveryId`; apply the highest sequence. |
| 8 | Passkey login | Sign out, sign in with the passkey; add a second passkey; try the email link if email is on; generate recovery codes. Try to use the **new** passkey as the factor for a wallet change. | Sign-in works. The new passkey is refused with `403 new-factor-hold` until `NEW_FACTOR_HOLD_HOURS` has passed (the hold is correct behaviour, not a failure). The "this was not me" link appears in the mail, if email is on. |
| 9 | Wallet change | After the hold, in the dashboard: file a change to a second signet wallet account, approve it with the **current** wallet's signature (not email: email approval takes 7 days or more), wait the cooldown, watch the cron apply it. Cancel a second change before it applies. | Owner alerts at each step (if email is on); `StoreWalletChange*` webhooks; audit lines; after the cooldown the new wallet's addresses are used; the cancelled one never applies. A new invoice after the change pays to the new account. |
| 10 | Gap limit and public 429 | Reveal abandoned invoices one past the store's wallet gap limit (25 is the figure in deployment.md section 10; read the store's actual limit from `wallet-gap-limit` first). | Merchant sees `gap-limit-reached`; the public checkout sees the generic `429 onchain-unavailable`. Read `wallet-gap-limit`. |
| 11 | Kill switch | Set `MAINTENANCE = "1"` in the config, deploy; a new invoice must answer 503; an invoice already revealed still settles. Set it back, deploy, confirm 200. | Do not run this while a wallet change is waiting to apply: a due change is held while `MAINTENANCE` is on and looks stuck. See launch-controls.md section 1. Note a dashboard-only change is overwritten by the next deploy. |
| 12 | Per-store invoice cap | Create an invoice above the store cap and above `MAX_INVOICE_SATS_CEILING`. | Both refused. |
| 13 | Backup and restore | See section 6. | Restore drill passes. |

## 5. What to watch over the 48 hours

Look at least at hour 1, 4, 12, 24, 36 and 48, and after every deploy or config change. Write each look and its result
in the record.

- [ ] `/health`, `/health/chain`, `/health/webhooks`, `/health/sources`, `/health/config`: all 200, `/health/chain` with `alert: false`.
- [ ] Logs (Workers Logs for `opentill-signet`): search `ALERT` / `"level":"alert"` and `error`. `metrics.tick` lines arrive about every 5 minutes (none for 15 minutes means a dead cron).
- [ ] Webhook failures: `/health/webhooks` counts, DLQ empty except while a test is in progress.
- [ ] Stuck invoices: nothing sits in `Processing` for hours without a reason (operations.md, "Stuck invoices").
- [ ] Alarms and reconciler: no `reconciler.missing_do_state`.
- [ ] Cloudflare dashboard: Worker errors, CPU time, D1 and Queue usage and any plan limit hit.
- [ ] Rate limits: the real signet usage stays well under them; any `429` was caused by a test you ran.

**Expected, not an error:** the header-chain alarm returning `unavailable` every minute on a non-mainnet network (REV-29);
`anchored: false`; `new-factor-hold` refusals; `/health/webhooks` turning 503 during the deliberate 500 in scenario 7 (it must go green after `redeliver`); the generic 429 in scenario 10; `InvoiceExpired` logs for invoices you
left unpaid; the 500 you returned on purpose and its retries; sources briefly disagreeing around a new block.

**An unexplained error is** any `level: "alert"` line, any `error` line, any failed delivery, DLQ message, 5xx, 503 on a
health route, invoice in a wrong state, or address that does not match the wallet, that you **cannot tie to a
scenario you ran at that time** and explain from the docs. One of those restarts the 48 hours after the cause is
fixed. Write down every such event: time, log line, invoice id, cause, fix. A signet outage at mempool.space or
Blockstream, or a faucet problem, is explained but still worth noting; an outage that stopped settlement beyond what
operations.md describes is not.

## 6. Backup and restore drill, and the remote D1 test

These cover the item still marked **Partly** in
[security-audit-final.md, O-15](security-audit-final.md): CI has a local D1 migration check, but no test on real
(remote) D1. This is that test, run by hand.

- [ ] Export: `npx wrangler d1 export <db> --remote --output backup.sql`. Treat the file as sensitive.
- [ ] Create a scratch D1 database, import the export (`wrangler d1 execute <scratch> --remote --file backup.sql`), and check: row counts of `users`, `stores`, `wallets`, `invoices`, `webhooks` match; `PRAGMA integrity_check` and `PRAGMA foreign_key_check` are clean.
- [ ] **Remote migrations over real data:** note which migrations already applied (`wrangler d1 migrations list DB --remote`). Apply all pending ones to the scratch copy first if any remain, then to the live database; both must finish without error, and the 0016 `json_valid` check was 0.
- [ ] Time Travel: `d1 time-travel info`, restore the **scratch** database (or live, only after reading operations.md, "A restore rewinds security decisions", and doing its steps in order) to a bookmark from before a test invoice; confirm the invoice row is gone, note the bookmark printed, and restore forward again to undo.
- [ ] If you restore the live database, follow operations.md exactly: `MAINTENANCE = "1"` and `WALLET_CHANGE_REQUESTS_ENABLED = "false"` first, rotate `SESSION_PEPPER`, afterwards compare revoked sessions, keys and passkeys, and expect the Durable Object state not to rewind (the reconciler alert `reconciler.missing_do_state` is the thing to watch afterwards).
- [ ] Write down the real timings (export, import, restore) and any difference from the local check. Anything that differs from the docs is a finding.
- [ ] After the rehearsal, tell whoever tracks O-15 what was done. It should move from **Partly** to done only with this record.

## 7. Exit criteria for Stage 2 (tiny mainnet payments on the operator's own store)

All must hold, with the evidence kept in the rehearsal record:

1. Scenarios 1 to 13 each done at least once, with the recorded result as expected. Where a scenario could not be produced (for example a real reorg), it says so and why.
2. 48 hours with **no unexplained error** as defined in section 5, counted from the last fix.
3. `/health/chain` (alert false), `/health/webhooks`, `/health/sources` and `/health/config` were 200 at every check, and the monitors fired at least once in a test and reached a person.
4. Webhook failure drill done: 500, retries, DLQ, `redeliver` clean, DLQ empty at the end.
5. Wallet change applied once and cancelled once; every address ever shown matched the wallet.
6. Kill switch flipped on and off, with the correct 503 and 200.
7. Backup, scratch import and Time Travel drill done, timings recorded, and the remote-D1 result for O-15 written down.
8. Anything found has an issue or a fix merged, and the version deployed for Stage 2 includes it.
9. Stage 2 prerequisites from deployment.md section 10 are ready: `node scripts/verify-checkpoint.mjs` passes on the commit to deploy (section 11), `WALLET_ENC_KEY` is backed up offline, a production worker with its own secrets, mainnet `NETWORK`, the operator's own store and a wallet account (new, never used elsewhere), `required_confirmations` 3 or more, `allow_single_source = 0`, and invoice amounts of a few thousand sats (above 546).
10. You decide to go ahead, in writing, in the record. Signet success does not tell you the mainnet checkpoint, the anchored chain or the real sources behave; Stage 2 is where that is first tested, so keep amounts tiny.

## 8. After the rehearsal

- [ ] Remove or disable the signet worker's public access if you are not keeping it, or keep it as the staging environment and note which commit it runs.
- [ ] Keep the backup and the record. Delete signet wallet descriptors you no longer need from your notes.
- [ ] Anything marked **(verify)** that turned out different goes back into the docs as a fix.
