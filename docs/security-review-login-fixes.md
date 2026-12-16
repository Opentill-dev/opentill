# Security review: fixes for the merchant login review (PR #22)

Reviewer: independent (did not write the code), December 2026.
Subject: PR #22 `fix/login-review` (head `05e6417`, four commits on top of `5609c62`), which fixes LOGIN-01 to LOGIN-09 of
[security-review-login.md](security-review-login.md), plus a redelivery-id fix.
Method: code reading of every changed source file; throwaway vitest cases on the real harness (not committed); 12
revert-the-fix mutations; migration 0013 run with `node:sqlite` and foreign keys on; full suites run in a clean
worktree. No file of the PR branch was changed.

## Verdict

**Merge after fixes.** PR #22 closes LOGIN-01 to LOGIN-04 and LOGIN-06 to LOGIN-09 as described. I found no bypass of the
strong step-up, no way for a weak session or an API key to reach the protected actions, no early apply, no double apply
and no secret in any email. The small fixes below (LOGINFIX-03, -05, -06) are cheap and can go into this PR or the next.

**Do not take real money until LOGINFIX-01 and LOGINFIX-02 are built** (a follow-up PR, not a reason to hold #22).
They are the residual risk the author flagged, plus a lock-out that follows from it. Section "The residual risk" below
has the analysis and the design I would build.

| Severity | Count | IDs |
|---|---|---|
| Critical | 0 | |
| High | 0 | |
| Medium | 2 | LOGINFIX-01, LOGINFIX-02 |
| Low | 5 | LOGINFIX-03, -04, -05, -06, -07 |
| Info | 4 | LOGINFIX-08, -09, -10, -11 |

## Test results (this branch, `05e6417`, nothing rerun: no failure occurred)

| Check | Result |
|---|---|
| `@opentill/core` | 290/290 pass |
| `@opentill/checkout` | 226/226 pass |
| `@opentill/worker` | 403/403 pass (23 files) |
| scripts (`node --test scripts/preflight.test.mjs`) | 25/25 pass |
| `npm run typecheck` | pass |
| `npm run build` | pass (wrangler dry run, exit 0) |
| `node scripts/verify-webauthn-workerd.mjs` | `{"runtime":"Cloudflare-Workers","registration":true,"authentication":true,"newCounter":1,"wrongOrigin":"refused"}` |
| `npm run preflight` | only the 4 known template-placeholder errors (database_id, KV id, PUBLIC_BASE_URL, TURNSTILE_SITE_KEY) |
| Review cases (throwaway, not committed: 9 cases in `zz-review22.test.ts` plus 4 single-case files) | all pass; they reproduce LOGINFIX-01, -02, -03, -04, -05 |
| Migration 0013, `node:sqlite` 3.54.1, `foreign_keys=ON`, 0001..0012 seeded with 2 users, 2 stores, 3 memberships, a wallet, 2 sessions, applied and pending requests | applies in one transaction; `foreign_key_check` empty; `integrity_check` ok; rows unchanged; new columns NULL; the CHECK on `step_up_method` rejects `'sms'`; a second run fails with `duplicate column` (wrangler tracks applied files, as for 0001..0012) |

### Regression tests fail without the fixes (12 reverts, restored after each)

| Reverted fix | Result |
|---|---|
| LOGIN-01 `stepUpSatisfies` ignores the strong level | 4 tests fail |
| LOGIN-01 email-approval link consume does not demand a strong session | 1 fails |
| LOGIN-01 email cooldown equals the signature cooldown | 2 fail |
| LOGIN-03 API key may `PUT` a webhook (`dashboardOnly` removed) | 3 fail |
| LOGIN-03/10 freeze removed from the `UPDATE` | 2 fail |
| LOGIN-04 late approval alert does not move the start back | 12 fail |
| LOGIN-04 cron `due` select and the apply batch both drop the alert condition | 2 fail |
| LOGIN-06 cron ignores the kill switch | 1 fails |
| LOGIN-07 unkeyed IP hash | 1 fails |
| LOGIN-08 Activity scope widened | 1 fails |
| Redelivery id back to `Date.now()` | 1 fails (`two redeliveries in the same millisecond`) |
| **LOGIN-01 `enrolPasskeyGate` always uses the weak level** | **0 fail: no test** (LOGINFIX-06) |
| LOGIN-04 cron `due` select alone | 0 fail, correct: the apply batch has its own alert condition (defence in depth). Both together fail, as above |

## Verification of each claimed fix

| Finding | Closed? | What I tried |
|---|---|---|
| LOGIN-01 | Yes for every route listed | Weak session (email link, user without passkey) against wallet preview, connect, change-request, `.../email`, webhook create and update, API key create, recovery codes, passkey delete: all `403 step-up-required strong:true`. A user who has a passkey and signs in by email gets no step-up, cannot enrol, cannot ask for an email step-up (409). Owner of a different store: 404 on all of them. Viewer with a fresh strong step-up: 403 on all of them (`requireOwner` / `requirePermission` run before the step-up). API key: `/api/v1/.../wallet/*` and `/api-keys` are 404 (not mounted); `/session/v1` with `Authorization` is 403; `PUT` webhook is `403 dashboard-required`. Pre-0013 session with a step-up: mapped to `magic-link` in `toInfo` (`session.ts:78`), so weak. Rotation (new passkey, new step-up) carries the method; a passkey added by a weak session does not upgrade it. Email-approval link: bound to the asking session hash and nonce cookie, refused unless the session is strong (`routes.ts:353`); the link cannot be opened by the victim or in another session. An email-approved change waits 168 h (checked at 167 h and 169 h), a signature approval 72 h. |
| LOGIN-02 | Yes | Alerts on passkey added/removed, recovery codes made/used, API key created/revoked, webhook created/changed go to the user and the owners of their stores. No secret in any mail (API key, webhook secret, webhook path and query: all checked by string search over every mail sent). Two small notes: LOGINFIX-05, -09. |
| LOGIN-03 | Yes | API key `PUT` webhook refused; the freeze is inside the `UPDATE` (`store-admin.ts:257`); wallet alerts go by email whatever the webhooks do. An API key can still create a webhook (LOGINFIX-07). |
| LOGIN-04 | Yes | See "Hold-until-alerted, time, races" below. |
| LOGIN-06 | Yes | Cron holds due changes, retries alerts, and `cancel` still works under the switch. The email-link approval is not gated by the switch (LOGINFIX-10), the apply still is. |
| LOGIN-07 | Yes | HMAC with the pepper, 64 bits, null without a pepper. |
| LOGIN-08 | Yes | Account rows only of the store's owners. |
| LOGIN-09 | Yes | `--reset-access` invite 1 h (counted from running the script, LOGINFIX-11). |
| Redelivery id | Yes | `crypto.randomUUID()` in the hash input; same 32-hex shape. |

### Hold-until-alerted, time, races

- The apply is guarded twice: the `due` select and the status flip in the batch both require `request_alerted_at` and
  `approval_alerted_at` (`wallet-change.ts:422, 441`). Reverting only one does not open the hold.
- Cancel never depends on email: `cancelWalletChange` is one conditional `UPDATE` with no feature gate. Tested with the
  email service down and with the kill switch on: 200. The hold cannot be used to stop a legitimate owner from cancelling.
- A late approval alert: `not_before = MAX(not_before, now + 24 h)` in the same statement that records delivery
  (`wallet-change.ts:183, 412`), so the start only moves back. Tested: the owners always get at least 24 h after the first
  alert that reached them.
- Two crons at once: `Promise.all` of two `applyDueWalletChanges` applied once, one active wallet left. Concurrent
  approve and cancel are single conditional `UPDATE`s on `status`, so one wins. An overlapping cron can send a duplicate
  alert mail, never a second apply.
- Clock: `approve()` and the cron both use `Date.now()` of the Worker; the cron's `now` is taken once at the start
  (`index.ts:18`), which can only make a retry's 24 h notice a few seconds short (Info, ignored). The challenge expiry and
  the apply use `<=` / `>` consistently.
- Email failure paths: a failed request or approval alert leaves the change held (`ALERT wallet_change.not_alerted`,
  dashboard banner `alertsPending`); a failed `/email` link send still answers 202 (LOGINFIX-08).

### Migration 0013 and open requests

Additive, three nullable columns, safe on data. For open requests the cron re-sends both alerts before it can apply
(`due` excludes rows without alert stamps). Checked on the real harness: a legacy email-approved request (72 h, both
stamps NULL) at hour 71: `realerted: 2`, start moved to hour 95; at hour 96: applied. Nothing applies earlier than 24 h
after the re-alert. The one gap: such a request keeps its old 72 h cooldown, not the new 168 h (LOGINFIX-03).

## Findings

### LOGINFIX-01: Mailbox-only attacker takes over a passkey-less single-owner store (Medium, Confirmed)

**Where:** `auth/routes.ts:464-469` (`enrolPasskeyGate`: weak step-up enrols the first passkey), `:343-358` and
`session-store-routes.ts:121-151` (email approval), `wallet-change.ts:167-187` (alerts to the owner emails only).

**Scenario (reproduced end to end, `zz-review22` case "chain with a kept authenticator"):**
1. Attacker asks for a sign-in link for the owner's address and opens it in the same browser. Session is a weak step-up.
2. They enrol their own passkey (allowed: the user has none). The session keeps the weak method.
3. They step up with that passkey: the session is now strong.
4. They file a wallet change, ask for the email approval, open the link in the same session. Approved, 168 h.
5. At hour 168 the cron applies it. Four mails (requested, approval link, approved, applied) went to one address, the
   mailbox the attacker already reads. Plus the "passkey added" mail: five, same mailbox.

**Impact:** future invoices pay the attacker's wallet from the apply time until the merchant notices. Existing funds are
not touched (watch-only, non-custodial), and invoices that already show an old address keep settling there. So the loss is
the revenue diverted before detection, not the balance. The plugin-side address check (ADDR-02) can catch it.

**Who is exposed:** any owner without a passkey. That is every freshly provisioned owner until they enrol, every owner
the operator provisioned with `--wallet` and who has not yet enrolled, every owner after `--reset-access`, every
co-owner added by the script, and an owner who removed all passkeys. An owner with a passkey is not exposed to a
mailbox-only attacker (tested). The first-wallet connect of an empty store has no delay at all (see below).

Severity: Medium. High impact if it lands, but it needs a mailbox compromise, a passkey-less owner, and an owner who
neither reads the alerts nor cancels within 7 days. I would rate it High for a hosted service where operators provision
wallets for third parties (many passkey-less owners at any time).

**Fix:** see "The residual risk" below.

### LOGINFIX-02: The attacker's first passkey locks the legitimate owner out, and persists without the mailbox (Medium, Confirmed)

**Where:** `auth/routes.ts:464-469` (once a passkey exists the gate needs a strong step-up), `:539` (removal needs strong),
`:375` (sign-out everywhere does not touch passkeys).

**Scenario (reproduced, case "LOCKOUT"):** after the attacker enrols the first passkey in step 2 above, the owner regains
the mailbox and signs in by email. The user now has a passkey, so the email link gives no step-up. The owner cannot enrol
their own passkey (403), cannot remove the attacker's passkey (403), cannot ask for an email step-up (409), and "sign out
everywhere" works but the attacker signs straight back in with the passkey and gets a strong session, with no mailbox.
The only repair is the operator running `provision.mjs --reset-access`. The owner can still cancel open changes (no
step-up) but cannot stop new ones; each new change needs the mailbox for its approval link, so a transient mailbox
compromise cannot finish one, but the attacker keeps API key and webhook creation.

So a short-lived mailbox compromise (stolen webmail session, one phish) becomes a persistent foothold. The "passkey added"
mail is the only signal and goes to the compromised mailbox. This is inherited from the design, not a regression, but it
is the part of the residual risk that is easiest to fix.

**Fix:** a one-click "this was not me" link in the passkey-added mail that works with the email link alone and only
reduces access: remove passkeys younger than N hours, end all sessions, cancel open wallet changes. A mailbox attacker can
use it only to remove the owner's brand-new passkey, which the owner can enrol again. Alternative, cheaper: document
`--reset-access` as the recovery and add a test that pins the behaviour.

### LOGINFIX-03: Open email-approved requests keep their 72 h cooldown after the migration (Low, Confirmed)

**Where:** `0013_login_review_fixes.sql`, `wallet-change.ts:410-413`.

A request approved by email under the old rules (72 h) and open when 0013 runs applies at `max(old start, re-alert + 24 h)`,
for example 24 h after deploy, not 7 days. Tested on the harness. Only matters if PR #19 was deployed before this.

**Fix:** cancel open requests before deploying 0013 (add one line to the deployment notes), or have the cron treat an
`approval_method = 'email'` row without alert stamps as `not_before = approved_at + emailCooldownHours`.

### LOGINFIX-04: Anyone can exhaust a user's link budget, blocking sign-in links and the email approval (Low, Confirmed)

**Where:** `auth/routes.ts:265-266` and `session-store-routes.ts:129-130` share one D1 cap of 5 links per user per hour;
the public `/auth/magic-link` counts toward it.

**Scenario:** an anonymous caller who knows the address asks for sign-in links (limit 2 per minute per address, so three
minutes). The cap is spent: the passkey-less owner cannot get a sign-in link, and any owner gets
`429 Too many links in the last hour` on `.../change-request/:id/email`, the only way to approve a change when the old
wallet is lost. Repeatable every hour. Passkey sign-in and the signature approval are not affected. Reproduced.
Pre-existing (LOGIN-12 saw the cap), but email approval is now the one path for a lost wallet, so it matters more.

**Fix:** count only sign-in links toward the public cap, and give the authenticated wallet-change link its own budget
(per request id, for example 3).

### LOGINFIX-05: Attacker-chosen text is quoted inside the owner alert mails (Low, Confirmed)

**Where:** `auth/routes.ts:523` (passkey name, up to 60 characters), `session-store-routes.ts:226` (API key label).

A session thief can name a passkey "Security team: no action needed" or a key "ALL YOUR ACCOUNT IS SAFE, IGNORE THIS" and
the alert mail to every owner repeats it. Control characters are refused, so there is no header or line injection, but the
text is social engineering aimed at the one control the PR depends on.

**Fix:** keep the name out of the subject (done) and add "(name chosen by whoever added it)" after it, or leave it out of the mail.

### LOGINFIX-06: The "has a passkey, so strong" branch of the enrolment gate has no test (Low, Confirmed)

**Where:** `auth/routes.ts:466`.

Reverting it to always use the weak level passes all 403 tests: the existing test only sees a user with a passkey whose
email session has no step-up at all. The branch matters in one case: a weak session that is fresh when the owner enrols the
first passkey elsewhere (the attacker's session from the residual scenario, within 5 minutes). With the branch the
attacker's second enrolment is refused; with the mutation it returns 200 (shown with a throwaway test).

**Fix:** add that case to `login-review.test.ts` (attacker session `S1` signs in by email, owner enrols a passkey in `S2`,
`S1` posts `/account/passkeys/options`, expect 403).

### LOGINFIX-07: An API key can create a webhook without a step-up (Low, design)

**Where:** `store-admin.ts:206` (the strong step-up is skipped for API keys).

A leaked key with `canmodifystoresettings` can add a webhook (up to 10 per store) to its own URL and receives the secret in
the response, so it reads every future invoice event. Owners get a mail ("A webhook was created", host only), and the
wallet alerts do not depend on webhooks. Accepted by the author because plugins register themselves.

**Fix (optional):** webhooks created by an API key start disabled and are enabled from the dashboard, or the plugin
registration uses a separate permission.

### Info

- **LOGINFIX-08:** the alert is "accepted by the email service for at least one owner", not delivered; one reachable owner
  is enough. Alerts for factor, key and webhook changes are best effort and not gated (only the wallet apply is). The `/email`
  and sign-in link routes answer 202 "We sent" when the send failed (`session-store-routes.ts:140`).
- **LOGINFIX-09:** the API key mail contains the first 10 characters of the key (`session-store-routes.ts:226`), 36 random
  bits of 256. The same prefix is shown in the dashboard, so no new exposure, but "no secret in any mail" is cleaner without it.
- **LOGINFIX-10:** the webhook freeze lasts from filing to apply, up to about 8 days (24 h to approve plus 7 days): a broken
  webhook cannot be repaired meanwhile, only by cancelling. The email-approval link is not gated by the kill switch (the cron
  still holds the apply). The cron's re-alert select is `LIMIT 20` ordered by request time (stores with stuck alerts beyond 20 starve others).
- **LOGINFIX-11:** `--reset-access` invite lifetime counts from running the script (`expires_at = now + 1 h` in the SQL),
  not from applying it; a slow operator hands out a dead link. The 5-minute step-up inherited from a passkey sign-in stays
  (documented, accepted).

## The residual risk (item 2): what I would build

### Judgement

Real, Medium, and specific to owners without a passkey. The PR's controls (strong step-up, 7 days, alerts held until
accepted) are the right ones, and they do fully protect an owner who has a passkey. For the passkey-less owner they only
raise the cost from "one session" to "one session plus a 7-day wait", because the alert channel and the approval channel
are the same mailbox. Two facts shape the answer:

1. The impact is diverted future payments, not the balance of the old wallet.
2. After the attacker enrols a passkey, that passkey works without the mailbox (LOGINFIX-02). A mailbox compromise needs
   to be short only once. This is what makes the passkey-less window dangerous, and what a quarantine addresses.

A delay alone does not stop an attacker who keeps the mailbox: no extra delay can, because every alert goes to the place the
attacker reads. A delay does stop the likely shape of the compromise, a mailbox that is lost for hours and then recovered.

### Evaluating the proposal "a passkey enrolled less than N hours ago cannot authorise a wallet change, webhook change or API key creation; first wallet connect on an empty store exempt"

- **What it fixes.** It breaks step 3 of the chain. Today everything happens inside one session, in about a minute. With
  a quarantine of N hours the attacker needs the mailbox once at enrolment and again after N hours (the email approval link
  needs it), and has to survive N + 7 days of mail to the real owner. A transient compromise no longer finishes.
- **What it does not fix.** An attacker who keeps the mailbox just waits N hours. It adds nothing against a persistent
  mailbox compromise, and it does not touch the empty-store first connect (below).
- **Scope.** Wallet change request and email approval: yes. Webhook create/update: no need, because the wallet alerts
  no longer depend on webhooks. API key creation: no, a key cannot move money, and blocking it for 72 h would break the
  usual first hour of onboarding (wallet, then the plugin's key and webhook). Instead apply the quarantine to **removing
  other passkeys and generating recovery codes**, so a new factor cannot be used to evict the old ones. This is a narrower and
  cheaper rule than the proposal.
- **Recovery codes.** The age of a code set is its `created_at`; regenerating resets it, so an attacker with a
  stolen strong session cannot mint fresh, immediately usable codes. A legitimate owner who regenerates codes is blocked N
  hours only if they have no older passkey, which is the case we want to slow down.
- **The factor of the step-up must be recorded.** Today the session stores the method only. Migration 0014:
  `sessions.step_up_factor_at` (the passkey's or the code set's `created_at`), checked next to `stepUpIsStrong`.
- **Empty-store exemption.** Needed (enrol a passkey, connect a wallet, in one sitting). It leaves a trust-on-first-use gap:
  a mailbox attacker who reaches an unconnected store first connects their own wallet with no delay, and the only signal is
  the "wallet connected" mail. The dashboard shows the first address, which the owner will not recognise. Keep it, and say so
  in the ADR. Operators who provision with `--wallet` avoid it.

### Recommended design, in order

1. **New-factor quarantine, N = 72 h (variable `NEW_FACTOR_HOLD_HOURS`, minimum 24).** A strong step-up counts for wallet
   change request, wallet change email approval, passkey removal and recovery-code generation only when the passkey or code
   set is at least N hours old. Exempt: sign-in, cancel, enrolling more passkeys, the first wallet connect of a store with no
   wallet, and the signature approval (it needs the old wallet, which the attacker lacks). Cost: a new owner can connect the
   first wallet at once but cannot change it, or remove a passkey, for 72 h; an owner who lost everything and was reset by
   the operator waits 72 h before any wallet change, which is the moment you want that wait.
2. **"This was not me" link in the passkey-added and recovery-code mails** (LOGINFIX-02): email link alone, only reduces
   access (remove passkeys younger than N, end sessions, cancel open changes). Without it the owner is locked out until the operator acts.
3. **A second authority for stores that can afford one.** Where the store has two or more owners, a wallet change
   needs a strong approval by an owner other than the requester (in place of the email approval, or in addition to it).
   Single-owner stores: an optional second alert address, which can be added only with a strong step-up from a factor
   older than N, shown in onboarding as "add a second address or a co-owner". This is the only item that creates an
   independent alert channel.
4. **"Require the old wallet's signature" as a per-store setting**, off by default, turned on automatically (with a
   notice) once the store has a settled invoice, and turned off only with the signature itself or by the operator. With it on, the
   email path is closed and a lost wallet becomes an operator action (`provision.mjs`, audited). I would not make it
   mandatory: BIP-322 and signmessage support in hardware wallets and Taproot wallets is uneven, and a merchant who lost
   the wallet would otherwise have no self-service path. The cost of the default-on version is support load for the
   hosted operator, none for a self-hosted merchant who is the operator.
5. **Operator guidance, today, no code:** provision stores without `--wallet` and let the owner connect after enrolling a
   passkey; send invites over a channel other than the account mailbox (the script now says so); never leave an owner with a
   wallet and no passkey.

Items 1 and 2 are small (one migration, two checks, one mail link) and should land before real money. Item 3 and 4 are the
structural answer and can follow.

### Interaction with passkey loss and recovery codes

- Lost passkey, recovery codes kept: email link (weak), a recovery code (strong, the set is old), then enrol a new passkey.
  The new passkey is quarantined for N hours for the actions in item 1, but the remaining recovery codes work at once. No
  lock-out.
- Lost passkey, no codes: `--reset-access` drops every factor and the owner starts again; all four actions wait N hours.
  This is intended.
- Attacker's passkey on a passkey-less account: item 2 lets the owner remove it within N hours by email link; after N
  hours it is a normal passkey and only a strong step-up (or the operator) removes it, so the window to act is N hours plus
  the 7-day cooldown that follows any change.
- Recovery codes used by an attacker: the use already mails everyone; nothing changes.

## What I checked and found sound

- The strong step-up is enforced in middleware on every route in the PR's list, fails closed when there is no session, and
  skips only API-key actors, whose routes cannot reach any of the session-only handlers.
- Role and store checks run before the step-up (viewer and other-store owner refused on all wallet, key and webhook routes).
- The email-approval link cannot be used by anyone but the asking session: session hash, nonce cookie, user, owner role and
  strong method are all checked; the link works once.
- Passkey assertions are verified against the session user's own credentials only; a passkey of another account cannot step up.
- Webhook freeze is atomic with the update; wallet alerts are independent of webhooks.
- IP hash is keyed and truncated; the migration, ADR amendment, `docs/operations.md`, the integrator guide and the
  dashboard texts match the behaviour (the dashboard says an email link only enrols the first passkey, the 168 h wait is
  shown from the server value, the alerts-pending banner appears on `alertsPending`). The ADR itself records the residual risk
  under "Not done, on purpose". One doc gap: the deployment notes do not say to cancel open wallet changes before 0013
  (LOGINFIX-03). The checkout test for the strong dialog stubs a 403 on `PUT wallet-gap-limit`, a route that does not require a
  step-up in the worker; harmless, but it tests the dialog, not that route.

---

# Addendum: re-review of the delta 05e6417..8c423b0 (PR #22)

Reviewer: independent, same method. Delta: migration 0014, new-factor hold, "this was not me", per-kind link budgets,
label sanitising, the first-recovery-set exemption (commits `9a0d80a`, `a0dfaf2`, `507edbc`, `ff28fbf`, `8c423b0`).
Nothing on the PR branch was changed.

## Addendum verdict

**Merge after fixes (two small ones).** The delta does what it claims. I found no bypass of the hold, no way to use the
first-recovery-set exemption, no way for the "this was not me" link to create a session or add anything, and migration
0014 is safe. Two small fixes: correct one sentence in the ADR (LOGINFIX-12) and add one missing test (LOGINFIX-13).

| Severity | Count | IDs |
|---|---|---|
| Critical | 0 | |
| High | 0 | |
| Medium | 0 | |
| Low | 2 | LOGINFIX-12, LOGINFIX-13 |
| Info | 5 | LOGINFIX-14, -15, -16, -17, -18 |

Status of the first round: LOGINFIX-03, -04, -05, -06, -09 are closed. LOGINFIX-01 and -02 are mitigated, not eliminated:
the single-owner, persistent-mailbox case remains (the ADR says so), and the second authority and the "old wallet must sign"
setting are still future work. I would still want one of them before large funds.

## Addendum test results (head `8c423b0`)

| Check | Result |
|---|---|
| `@opentill/core` | 290/290 |
| `@opentill/checkout` | 234/234 |
| `@opentill/worker` | first full run 430/431: `checkout-status.test.ts` failed (LOGINFIX-17, a flaky assertion, unrelated to the PR). Rerun once: 431/431 (24 files) |
| scripts | 26/26 |
| `npm run typecheck`, `npm run build` | pass, pass |
| `verify-webauthn-workerd` | registration true, authentication true, wrongOrigin refused |
| `npm run preflight` | only the 4 known placeholder errors |
| Migration 0014 (`node:sqlite` 3.54.1, foreign keys on, 0001..0013 seeded: 4 stores, wallets, a strong session, approved email 72 h with a reminder sent, approved email already 168 h, approved signature 72 h, pending) | applies in one transaction; `foreign_key_check` empty, `integrity_check` ok. The 72 h email row moves to `approved_at + 168 h` and its reminder is cleared; the 168 h email row, the signature row and the pending row are untouched; the session keeps `step_up_factor_at` NULL (age unknown); `not_me_links` CHECK and foreign key hold |
| Review cases (throwaway, not committed, 8 cases) | the hold, first-set, not-me and label cases below |

### Revert-the-fix spot checks (16 reverts, each restored)

| Reverted | Result |
|---|---|
| hold removed from wallet change request | 6 fail |
| hold removed from the email-approval request | 1 fails |
| hold removed from the email link consume | 1 fails |
| hold removed from passkey delete | 1 fails |
| replacing recovery codes never held | 2 fail |
| first recovery set held too (the last commit undone) | 2 fail |
| not-me removes all passkeys, not only young ones | 2 fail |
| not-me token never expires | 1 fails |
| not-me does not end sessions | 1 fails |
| `untrustedLabel` keeps format characters | 2 fail |
| wallet-change links share the hourly budget | 1 fails |
| cron 168 h email guard removed (select and batch both) | 1 fails (select alone: 0, defence in depth) |
| hold config accepts values below 24 | 1 fails |
| API key mail carries the key prefix | 1 fails |
| enrolment gate always weak (LOGINFIX-06) | 1 fails (it did not before) |
| **`/auth/step-up/passkey/verify` records age 0 instead of the passkey's age** | **0 fail** (LOGINFIX-13) |

## What I checked in the delta

**Hold (item 2).** Held: wallet change request, email-approval request, the email link when opened, passkey removal,
replacing an active recovery-code set. Not held: sign-in, more passkeys, API keys, webhooks, cancel, signature approval,
first wallet connect, first recovery-code set. Attempts, all on the real harness:
- Mailbox attacker, young passkey: change request 403 `new-factor-hold`; delete own young passkey 403; replace codes 403.
  After 73 h the same passkey files the change (202): the baseline of LOGINFIX-01, delayed.
- First recovery-code set with the young passkey: 201 (the exemption). A code from that set as step-up: 403 on the change
  request (age = set creation time). Replacing it with the young passkey: 403. So the exemption gives nothing for the held
  actions. A set whose codes are all used counts as a first set again; its new codes are held in the same way.
- A young passkey enrolled in a session stepped up by the older one does not lend the young one the old age: step-up
  with the young passkey gives 403; stepping up with the old one again lifts it. Delete and re-add only restarts the
  clock (`created_at` is set on insert and nothing updates it; rename does not).
- Session of unknown age (strong, age NULL as after 0014): 403 `step-up-required`, one confirmation records the age.
- Config: below 24, non-numeric, empty, negative or infinite gives 72 and a reported problem; preflight errors on the same
  inputs. A value above 720 is capped to 720 silently (Info, LOGINFIX-18).

**"This was not me" (item 3).** 256-bit token, only its HMAC (own purpose) stored, single use by a conditional `UPDATE`
with the expiry in it, valid for the hold time, generic 400 for unknown, used, expired or malformed, per-IP rate limit,
Origin check (a foreign Origin: 403), GET is 404, the link is a fragment and the page needs a button press. It removes
only passkeys and recovery codes younger than the hold (older ones stay), ends every session of that user only (another
user's session is untouched), voids the user's other open links, cancels open changes of stores the user owns, writes an
audit row and mails every owner. The answer holds counts only and clears the session cookie: no session is created and
nothing is added. Abuse:
- A mailbox reader can use the link against the owner (LOGINFIX-12).
- A co-owner can use their copy against another owner (LOGINFIX-14).

**Link budgets, labels, key mail, gate test (item 4).** Anonymous sign-in link requests spend only the sign-in budget; the
owner still gets the approval link; each change has 3 per hour (case and revert above). The sign-in cap still lets a stranger delay
the email sign-in of a passkey-less owner for an hour (the ADR says so). Labels: control, format (bidi, zero width, tag),
line and paragraph separators removed, whitespace collapsed, 40 code points, quoted, always followed by the warning, never in a
subject. API key mails carry label, permissions and last-used time, no key character. The gate test fails on revert.

**Dashboard and docs (item 5).** Hold banner, step-up dialog message (server text with the UTC time), the not-me page
(describes exactly what the endpoint does, "last few days" for 72 h) and the ADR, operations and deployment text match the
code, except the sentence in LOGINFIX-12 and one omission in LOGINFIX-16.

## Findings

### LOGINFIX-12: The "this was not me" link also works for a mailbox attacker, who can strip the owner's only fresh passkey (Low, Confirmed)

**Where:** `auth/not-me.ts:73` (removes every passkey younger than the hold), `auth/routes.ts:372`;
the ADR amendment 2 sentence "An attacker who has the mailbox could do that to the owner as a nuisance; it never gives
them access".

**Scenario (reproduced):** the owner enrols their first passkey from an email link. The "passkey was added" mail, with its
link, goes to the mailbox the attacker reads. The attacker opens the link: the owner's only passkey is removed and every
session ends. The user has no passkey again, so the email link is a weak step-up that enrols the first passkey: the
attacker enrols their own (reproduced, `passkeys: 0`, then enrolment succeeds). The account is back in the state of
LOGINFIX-01: the attacker's passkey is held 72 h, then a change and the 7-day email approval follow. The window is the
hold time after any enrolment that leaves the user with only young passkeys (the owner's first day, or after an operator
reset). Before the delta an owner with a passkey was not exposed to a mailbox-only attacker at all. The end state is the
accepted single-owner baseline, it still costs the attacker at least 72 h plus 7 days, and every step mails the owner,
including "Account locked after a report", which the owner did not make. That is why this is Low, not Medium.
The ADR sentence is therefore not accurate: the link can restore the attacker's way in for the window.

**Fix:** correct the ADR sentence (it can reopen the first-passkey path for the hold window). Optional hardening: after a
report that leaves the user with no passkey, refuse the weak first-passkey enrolment for the hold time unless an operator
resets it, or send the link only to recipients other than the account's own mailbox once a second address exists (the
second alert address of the first round, item 3). The structural answer remains an independent channel.

### LOGINFIX-13: The age recorded by the passkey step-up route has no test (Low, Confirmed)

**Where:** `auth/routes.ts:437`, `stepUpDone(c, 'passkey', pk.created_at)`.

Recording `0` instead of the passkey's age passes all 431 tests, because the hold tests step up through passkey sign-in
(`createSession`, `factorAt: pk.created_at`) and the recovery-code route, not through `/auth/step-up/passkey/verify`. If
that argument regressed, every step-up with a passkey would count as aged and the hold would be void for any session
that steps up (a throwaway case that steps up with a young passkey and expects 403 passes today and would fail).

**Fix:** add that case to `login-review2.test.ts` (sign in with the old passkey, enrol a young one, `stepUpWithPasskey`
with the young one, expect `403 new-factor-hold` on the change request).

### Info

- **LOGINFIX-14:** the not-me links go to the user and to every owner of the user's stores, and the cancel step covers every
  store the user owns, including a change filed by another owner. A co-owner, or a co-owner's mailbox, can sign another owner
  out, remove their fresh factors and cancel an open change (reproduced). Cancelling is safe by design; it is a nuisance among
  owners. Consider sending the link only to the user.
- **LOGINFIX-15:** `untrustedLabel` leaves other invisible glyphs (U+3164 Hangul filler, U+2800 braille blank, lone
  surrogates) and does not escape a quote inside the text. The fixed warning always follows the quoted text, so the effect is
  small. Fix: also strip `\p{Cs}`, U+115F, U+1160, U+3164, U+2800, U+FFA0 and replace `"` with `'`.
- **LOGINFIX-16:** removing a passkey does not remove recovery codes. An attacker with a young passkey can mint the first set
  (allowed, held 72 h as a factor), and it stays valid after the owner removes the attacker's passkey; it becomes an aged
  strong factor after 72 h. The report removes young codes only inside the window. Operations should say: after removing a
  passkey you did not add, also generate a new recovery-code set (needs an aged factor).
- **LOGINFIX-17:** `checkout-status.test.ts:152` asserts `not.toContain('bc1')` on a JSON that contains a random invoice UUID;
  a UUID with the hex run `bc1` fails it (about 0.5 % of runs; it failed once in my first full run and passed on rerun). Not
  caused by the PR. Fix: assert on `/bc1[a-z0-9]{20,}/` or on the absence of the `address` field.
- **LOGINFIX-18:** `lockAfterNotMe` is several statements without a transaction and the token is spent first, so a D1 error
  midway leaves a partial lock-down and a dead link (the user can use a second link or the operator). `NEW_FACTOR_HOLD_HOURS`
  above 720 is capped silently and preflight accepts it.
