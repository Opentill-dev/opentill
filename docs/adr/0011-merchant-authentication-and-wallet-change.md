# ADR 0011: Merchant authentication and the protected wallet change

Status: accepted (closes the authentication part of REV-37 and CODE-02's prerequisites; implements ADDR-01
items 1-3 and ADDR-06 within the worker; amends ADR 0005 and ADR 0007). Amended after the independent review
(docs/security-review-login.md): see "Amendment: login review" at the end, which supersedes the step-up,
approval, cooldown and alert rules below where they differ.

## Context

Until now the dashboard worked with an API key typed into the page, the wallet could only be set by the
operator (`scripts/provision.mjs`), and the wallet change routes answered 501 (CODE-02). A real merchant needs to
sign in, connect a wallet and, rarely, change it. Changing the wallet is the attack that matters (ADDR-01): whoever
controls it receives every new payment. The design audit lists what a change must survive: a stolen session, a
leaked API key, write access to D1, and a merchant who simply lost the old wallet.

## Decision

### Sign-in
- **Passkeys first** (WebAuthn, user verification required, discoverable credentials, `attestation: none`),
  verified with `@simplewebauthn/server` 14. We checked that it runs on workerd, not only Node:
  `node scripts/verify-webauthn-workerd.mjs` bundles it as wrangler does and runs a full registration and
  assertion with a simulated ES256 authenticator inside Miniflare. The browser side is
  `@simplewebauthn/browser`, bundled by esbuild (no CDN). The relying party id is the `PUBLIC_BASE_URL` host and
  the only accepted origin its origin. A signature counter that goes backwards is refused.
- **Email link fallback.** 256-bit token, stored as `HMAC(SESSION_PEPPER, "link|" + token)`, single use, 15
  minutes, and bound to the browser that asked by a nonce cookie (`__Host-ot_link`, hashed in the row). The link
  is `/dashboard#link=<token>`: in the fragment, so mail scanners that fetch it do not consume it; the page removes
  it from the address bar before POSTing it. Requests are limited per IP and per address (rate-limit bindings,
  fail closed) and to 5 links per user per hour (D1). **No enumeration:** an unknown address gets the same 202,
  the same cookie, nothing stored and nothing sent; the work for a known address runs after the response
  (`waitUntil`). Email goes through a small `EmailSender` interface: Cloudflare Email Service (`[[send_email]]`
  binding `EMAIL` plus `EMAIL_FROM`), or a development logger that only exists when `PUBLIC_BASE_URL` is local.
- **No passwords.** API keys stay for plugins and scripts only; the dashboard no longer accepts one (the
  API-key mode is removed from the page: a key in page memory or `sessionStorage` is weaker than an HttpOnly
  session, and two modes would double what an audit has to check).
- **Turnstile** on `POST /auth/passkey/options` (action `sign-in`) and `POST /auth/magic-link` (`email-link`).

### Sessions
- Opaque 256-bit id in `__Host-ot_session` (HttpOnly, Secure, SameSite=Strict, Path=/). D1 keeps
  `HMAC(SESSION_PEPPER, "session|" + id)` only. Idle timeout 30 minutes, absolute 12 hours. The id is replaced at
  sign-in (the previous session in that browser is revoked), at every step-up and when a passkey is added; a
  rotation never extends the absolute expiry. Users see their sessions, revoke one, or sign out everywhere.
- **CSRF**: SameSite=Strict, plus on every state-changing session request the `Origin` header must equal the
  `PUBLIC_BASE_URL` origin (and `Sec-Fetch-Site`, when sent, `same-origin`), plus a synchronizer token in
  `X-CSRF-Token` = `HMAC(SESSION_PEPPER, "csrf|" + session hash)`, compared in constant time. The public sign-in
  routes check the Origin too. Session routes refuse an `Authorization` header; `/api/v1` never reads cookies.
- **Step-up**: wallet preview, connect and change request, the email approval of a change, webhook create and
  update, adding or removing a passkey, new recovery codes and creating an API key need a fresh confirmation
  (5 minutes). *Amended:* for all of these except enrolling the first passkey it must be a **passkey assertion or a
  recovery code** ("strong"); an email link is never enough. An email sign-in by a user who has a passkey is not a
  step-up at all. The page opens a "confirm it is you" dialog on `403 step-up-required` and retries once.
- **Recovery**: up to 10 passkeys per user (named); the last one cannot be removed unless email sign-in is
  configured. 10 single-use recovery codes (50 bits each, HMAC-stored, shown once, regenerating replaces all),
  usable as a step-up. There is **no support backdoor**: the only recovery is the operator's
  `scripts/provision.mjs --user-id <id> --reset-access` (removes the user's passkeys and codes, ends their
  sessions, prints a one-time invite link), see docs/operations.md.

### Users, stores, roles
- `memberships(user, store, role)` with `owner` (everything) or `viewer` (read only). Migration 0012 makes every
  existing `stores.owner_user_id` an owner. The provisioning script creates the first owner and prints a one-time
  invite link (24 h, single use, HMAC-stored).
- The store routes the dashboard uses are one Hono app mounted twice: `/api/v1/stores/:id` behind the API key,
  `/session/v1/stores/:id` behind the session. Both end in the same handlers, which see only `storeId`,
  `permissions` and `actor`: an owner gets `canmodifystoresettings:<store>`, a viewer
  `canviewstoresettings:<store>`. A user who is not a member gets 404, the same as an unknown store. Wallet, API
  key management and the activity log exist only under `/session/v1`. Invoice creation is also reachable there (`POST /session/v1/stores/:id/invoices`, an owner; plan item 1): the same handler, kill-switch, approval hold and rate limits as the API route, behind the same Origin and `X-CSRF-Token` checks as every session write. Its rate-limit counter is `key:user:<userId>`, which cannot equal an API key id.
- API keys made in the dashboard: owner + step-up, 256-bit `otk_` token shown once, SHA-256 stored (the existing
  lookup), scoped to the store, revocable; a non-secret prefix is stored for recognition.

### Wallet connect and change (ADDR-01)
- **Connect** (store without an active wallet): owner + step-up, preview (a bare xpub lists the first address of
  each type and needs a pick; zpub/ypub/descriptors show the first address), the merchant confirms that address
  (the request must carry it), saved with the existing AES-GCM row binding. Refused if the wallet was used by the
  store before or its first address is on any invoice.
- **Change** (store with an active wallet):
  1. Owner + step-up files the new wallet. The answer is a one-line challenge:
     `Opentill wallet change | host <host> | store <id> | new first address <addr> | new wallet <fingerprint> | request <id> | valid until <UTC>`.
     Every owner is emailed and the store's webhooks receive `StoreWalletChangeRequested`.
  2. Approval within 24 hours by EITHER a signature of that exact text by the **old** wallet's first receive
     address, OR (the old wallet cannot sign) a fresh **strong** step-up plus a link sent to the requesting owner's
     account email and opened in the same session (*amended*, with a longer cooldown, see below). Signatures: BIP-322 "simple" for P2WPKH and P2TR (tested against the
     BIP's vectors), and legacy `signmessage` (recoverable ECDSA, Bitcoin Core / Electrum / BIP-137) for P2WPKH,
     P2SH-P2WPKH and P2PKH. Legacy is accepted because Electrum and most hardware wallets sign nothing else; the
     header byte is not trusted, the recovered key must hash to the expected address (compressed keys only for
     segwit), which is what proves control. A signature by the NEW wallet (the attacker's) never approves.
  3. Cooldown `WALLET_CHANGE_COOLDOWN_HOURS` (default 72, never less than 24) from approval. The old wallet stays
     active, so new invoices keep its addresses. Owners are emailed at approval and 24 hours before; webhooks get
     `StoreWalletChangeApproved`; any owner can cancel (no step-up: stopping an attack must be fast); existing
     webhooks cannot be edited or disabled while a change is open (the alerts go to the channels configured
     before the request; there is no email change at all).
  4. The cron applies due changes in one D1 batch: mark applied (with a fresh wallet id), retire the old wallet
     (`retired_at`), insert the new one, the wallet writes conditioned on that run's status flip, so two runs or a
     retry apply it once. Owners are emailed, webhooks get `StoreWalletChangeApplied` (`Cancelled` on cancel).
  At most one open request per store (unique partial index). Going back to a wallet the store used before is
  refused (its indexes would restart at 0 and reissue addresses, ADR 0005).
- `WALLET_CHANGE_REQUESTS_ENABLED` stays as a deployment kill switch: `false` turns connect and change off
  (501). Unset or `true` means on, but only while the sign-in config is complete (SESSION_PEPPER and
  TURNSTILE_SECRET set); a change also needs an email sender, because its alerts are a control.

### Audit log
Append-only `audit_log` (UPDATE refused, DELETE refused for rows younger than 400 days by trigger; the cron prunes
older ones): sign-ins (success and failure), step-ups, passkeys, recovery codes, sessions, email links sent, API
keys, wallet connect and every wallet change step, webhook changes, the gap limit and invoice cap, invoice review
decisions, and operator access resets. The client IP is stored as a truncated hash. Owners read it as
"Activity"; each row is also an `audit.<action>` log line.

## Consequences

- New secret `SESSION_PEPPER`; new optional `[[send_email]]` binding and `EMAIL_FROM`; new rate-limit bindings
  1010-1013 (deployment.md). Rotating the pepper signs everyone out and voids links and recovery codes.
- A merchant whose old wallet is gone and who also lost access to their email cannot change the wallet without
  the operator. That is deliberate.
- What this does NOT stop (ADDR-01 (c), ADDR-02): code running in this worker (a malicious dependency, a stolen
  deploy token) can skip every check. The cooldown and the alerts to channels the attacker does not control,
  and the plugin-side address check (ADDR-02), are the controls for that case.
- An attacker with the merchant's session AND email AND a fresh passkey or recovery-code step-up can approve a
  change by email; every owner is then alerted and can cancel for at least 7 days (see the amendment).
- Turnstile is no longer on the wallet change route (ADR 0007 amended): a passkey step-up is a stronger proof of
  a person than a CAPTCHA, and Turnstile guards the sign-in that precedes it.
- Library choice: `@simplewebauthn/server` brings `@peculiar/*` ASN.1/X.509 packages (used for attestation
  formats we do not request) and `reflect-metadata`; the worker bundle grew to about 265 KiB gzip. Pinned by the
  lockfile; review on upgrade (SC-02).

## Amendment: login review (LOGIN-01 to LOGIN-09)

An independent review of the first version (docs/security-review-login.md) found that the wallet change was only as
strong as the owner's mailbox. What changed, and why. Migration 0013 adds `sessions.step_up_method` and
`wallet_change_requests.request_alerted_at` / `approval_alerted_at`.

**LOGIN-01: an email link is not a step-up for money, alerts or keys.**
- A session records how it was last stepped up: `passkey`, `recovery-code` or `magic-link`. Only the first two are
  "strong". A user who has no passkey can still sign in by email link, and that link is a weak step-up that is
  accepted only to enrol the **first passkey**. Wallet preview, connect, change request, the email approval, webhook
  create and update, API key creation, removing a passkey and generating recovery codes need a strong step-up. A user
  who has a passkey and signs in by email gets no step-up at all, as before. Sessions that exist when 0013 runs have no
  recorded method and count as weak.
- Consequence for the merchant: **an owner with no passkey must add one (or use a recovery code) before connecting a
  wallet, requesting a change, adding a webhook or creating an API key.** The dashboard says so.
- The email approval path stays, because a merchant can lose the old wallet and the alternative is the operator. It is
  now passkey or recovery code **plus** a mailbox link, the link is refused to a session that is not strongly stepped
  up, and the change waits `max(7 days, 2 x WALLET_CHANGE_COOLDOWN_HOURS)` (168 h by default) instead of the 72 h of a
  signature approval. Every owner is alerted at each step, as for a signature.
- Not done, on purpose: a passkey enrolled through the email link counts as strong from the moment it exists. For a
  single-owner store with no passkey, a mailbox compromise can therefore still end in a wallet change that waits 7
  days and alerts only that same mailbox. The new notifications (LOGIN-02), the audit rows and the long cooldown are
  the controls; the structural answer is a second owner, or a passkey registered before the mailbox is exposed. A
  waiting period before a new passkey may confirm a wallet change is a possible follow-up. Likewise a step-up is
  still inherited from a passkey sign-in for 5 minutes (a cookie copied right after sign-in carries it); the
  notifications are the detection.

**LOGIN-02: notifications and audit.** The user and the owners of the stores they belong to are emailed when a passkey
is added or removed, recovery codes are generated, or a recovery code is used; every owner when an API key is created
or revoked or a webhook is created or changed. Each already had an audit row. The mails never contain a secret (no API
key, no webhook secret, only the host of a webhook URL).

**LOGIN-03: webhooks are security settings.** Create and update need the strong step-up from a signed-in owner and are
audited and mailed to every owner. API keys (including the provisioned default) may create and read webhooks, since
plugins register themselves, but **cannot change, redirect or disable an existing one** (`403 dashboard-required`).
The freeze while a change is open is part of the `UPDATE` statement. The wallet alerts do not depend on webhooks: they
are emailed to every owner whatever the webhooks are subscribed to. We deliberately did **not** deliver `StoreWallet*`
events to webhooks that did not subscribe to them (the review's suggestion): the email is the guaranteed channel, and
sending unsubscribed event types to a plugin's webhook breaks receivers that reject unknown types. A webhook that
subscribes to `*` or to those types still gets them.

**LOGIN-04: no apply without a delivered alert.** The request alert and the approval alert are recorded when the email
service accepts a message for at least one owner. The cron retries missing alerts, applies an approved change only
when both are recorded, and otherwise holds it with `ALERT wallet_change.held_not_alerted`; the dashboard shows a
warning. A late approval alert moves the start back so that owners keep at least 24 h after it.

**LOGIN-06:** with `WALLET_CHANGE_REQUESTS_ENABLED=false` the cron holds due changes (`ALERT
wallet_change.held_kill_switch`). **LOGIN-07:** the audit `ip_hash` is an HMAC with `SESSION_PEPPER` (null without a
pepper). **LOGIN-08:** Activity shows account events (sign-ins, passkey names) of the store's owners only.
**LOGIN-09:** `--reset-access` invite links last 1 hour (first-owner invites keep 24 h).

**Open, accepted:** LOGIN-05 (the signature path is optional for an attacker; mitigated by the longer email cooldown, a
"require the old wallet's signature" store setting is not built); LOGIN-10 (passkey rename and single-session revoke
need no step-up; viewers cannot cancel a change); LOGIN-11 (the audit log is append-only only against the app); LOGIN-12
(no enumeration timing difference measurable in tests).

## Amendment 2: review of the login fixes (LOGINFIX-01 to LOGINFIX-11)

The second independent review (docs/security-review-login-fixes.md, verdict: merge after fixes, no High, two
Medium) found that a mailbox-only attacker could still enrol a passkey, which then counted as strong at once, and
that the owner had no way to notice and undo it quickly. Migration 0014 (additive) adds `sessions.step_up_factor_at`
and the table `not_me_links`, and corrects the open email approvals left behind by 0013.

**LOGINFIX-01: a new factor is held before it can move money or widen access.**
- A passkey, or a set of recovery codes, younger than `NEW_FACTOR_HOLD_HOURS` (default 72, minimum 24; a lower or
  non-numeric value is refused by `authConfig().problems`, by the wrangler config check in `npm run preflight`, and
  the default is used) cannot be the strong factor for: a wallet change request, the email approval of a wallet
  change (when the link is opened), removing a passkey, and replacing an existing set of recovery codes (not the first set). The answer is
  `403 new-factor-hold` with `holdUntil`, `holdHours` and a message that names the time (UTC).
- The age is the `created_at` of the passkey that was asserted, or of the newest recovery-code set when a code was
  used (regenerating the codes starts the clock again). It is recorded on the session at passkey sign-in and at every
  passkey or recovery-code step-up (`sessions.step_up_factor_at`). Confirming with an older passkey or an older
  recovery-code set lifts the hold at once, even in a session that signed in with a young passkey.
- Sessions that exist when 0014 runs, and any strong session without a recorded age, count as **age unknown =
  quarantined** for these four actions: they get `step-up-required` once, and the next passkey or recovery-code
  confirmation records the age. This costs existing merchants one extra confirmation.
- **Not covered, on purpose:** signing in (a young passkey signs in normally), enrolling more passkeys, cancelling a
  wallet change (always allowed, so a defender is never blocked), approval by the **old wallet's signature** (the
  proof there is the old wallet, not the account), API keys and webhooks (their alerts and the freeze while a change
  is open are the controls), and the **first wallet connect on a store that has no wallet**. That last one is a
  trust-on-first-use gap: until a wallet exists there is nothing to protect and no old wallet to compare with, so
  whoever first holds an owner session with a passkey, new or not, can connect the wallet. Operators close it by
  provisioning the wallet themselves (`scripts/provision.mjs --wallet`) or by connecting it right after the owner
  signs up and before sharing the store. Once a wallet exists, every later change goes through the hold.
- **The first recovery-code set is not held** (correction after review): generating codes when the user has no unused
  code needs only a strong step-up (a passkey, new or not). Replacing an existing active set is held. Reason: new codes
  are themselves held as a step-up factor for the whole hold time, so an attacker gains nothing by creating them,
  while an owner who loses their only passkey in the first 72 h would otherwise have no fallback. When every code of
  a set is used up there is no active set, so the next generation counts as a first set again; its codes are held
  like any new set.

**LOGINFIX-02: "this was not me".** The mail about a new passkey, and the mail about new recovery codes, carry a
personal link, `/dashboard#notme=<token>`, one per recipient (the account owner and the other owners).
- It works with the link alone, no sign-in, and it can only **reduce** access: it removes the passkeys and recovery
  codes created in the last `NEW_FACTOR_HOLD_HOURS`, ends every session of that user, voids that user's open email
  links (every purpose), cancels the open wallet change of every store the user owns (a link mailed to a co-owner: only
  the stores that co-owner owns too, final audit W-04), writes an audit row and mails every owner. It
  never signs anyone in, adds a factor, or reveals a secret; the answer holds counts only.
- The token is 256 random bits, stored only as an HMAC with `SESSION_PEPPER` (own purpose), single use (a conditional
  `UPDATE`), and valid for the hold time. Unknown, used, expired or malformed all answer the same `400 link-invalid`.
- CSRF and scanners: the link is a fragment, so a mail scanner or a prefetch that fetches it sends nothing to the
  server. The dashboard shows a confirm page and sends one `POST /auth/not-me` (Origin check, Turnstile not needed:
  it can only take access away, and the token is the proof). A GET of `/auth/not-me` is a 404.
- **The link is a bearer link, and it is not harmless to a mailbox reader.** Anyone who can read the account's mail can
  use it. It adds nothing by itself (no session, no factor), but it can remove the owner's own fresh passkey and recovery
  codes, and an attacker who then enrols a passkey of their own through the email link gets back to the baseline:
  a new passkey held for `NEW_FACTOR_HOLD_HOURS`, then a wallet change that waits through the 7-day email-approval
  cooldown, with every step mailed to every owner. That end state is the accepted baseline of this design, not a hole
  the link closes or opens. What the link does give the owner is a one-click reaction when they are the one who sees the
  mail first; older passkeys and recovery codes (older than the hold) are never touched by it, so an owner who has one
  is not locked out. Corrects the earlier wording that the link "never gives them access".

**LOGINFIX-03: open email approvals from before the 168 h rule.** Migration 0014 moves `not_before` of every open
email-approved request to `approved_at + 168 h` (never earlier than before) and clears its 24 h reminder. The cron
also refuses to apply an email-approved request before `approved_at + 168 h`, whatever `not_before` says (the select
and the status flip both carry the condition).

**LOGINFIX-04: link budgets are per kind.** Anonymous sign-in link requests count only against the sign-in budget
(5 per hour per user). Step-up links have their own budget, and the wallet-change approval link has its own budget of
3 per hour **per request**, so a stranger who knows an address cannot stop the signed-in owner from getting the
approval link. What remains: the per-user sign-in cap is a mail-bomb guard, so a stranger can still delay the email
sign-in of an owner who has no passkey for up to an hour. Passkey sign-in is not affected.

**LOGINFIX-05, -09: nothing the attacker writes, and nothing of a key, goes into a mail.** Passkey names and API key
labels are cut to 40 characters, stripped of control, bidi and zero-width characters, defanged so no URL or domain in
them becomes a link (`evil[.]example`, final audit W-05), quoted, and followed by "a name
chosen by whoever added it: do not trust what it says". They never go in a subject line. The API key mails carry the
label, the permissions and the last-used time, never a character of the key.

**LOGINFIX-06:** tests now fail if the enrolment gate stops asking for a strong step-up once the user has a passkey,
and the cron's due select and apply batch are pinned to require both alert stamps.

**Not done, on purpose (notes):**
- **LOGINFIX-12, optional hardening not built:** after a "this was not me" that leaves the user with **no** passkey,
  refuse the weak first-passkey enrolment (the email link) for the hold time, so a mailbox reader cannot use the report
  to clear the way for their own passkey. It costs an owner who really lost everything a wait of that length (the
  operator path still exists), so it is a decision for later.
- **Final audit W-03:** removing a passkey signs out every other session of the user, since a session does not record
  which passkey signed it in. The session that removed it stays signed in.
- **LOGINFIX-16:** removing a passkey leaves the recovery codes. The first set stays valid after the only passkey is
  removed (it is not tied to a passkey), but a set made inside the hold window is held as a factor until it is old
  enough, like any new factor.
- **LOGINFIX-18:** `lockAfterNotMe` removes factors, ends sessions and voids links in one D1 batch (one transaction);
  cancelling each open wallet change is a separate step per change (it has its own checks and alerts), so a failure
  there leaves the earlier removals in place, which is the safe direction. `NEW_FACTOR_HOLD_HOURS` above 720 is capped
  at 720 and now reported as a config problem (validation and preflight).
- **LOGINFIX-07:** an API key with the settings permission can still create a webhook (plugins register themselves).
  Owners get an email with the host. Option for later: webhooks created by a key start disabled until enabled in the
  dashboard, or a separate permission for registration.
- **LOGINFIX-08:** an alert is "accepted by the email service for at least one owner", not delivered. Alerts for
  factor, key and webhook changes are best effort and not gated; only the wallet apply is. The `/email` and sign-in
  link routes answer 202 even if the send failed (so as not to reveal an address); the audit log has the attempt.
- **LOGINFIX-10:** the webhook freeze lasts from filing to apply (up to about 8 days for an email approval), and the
  email-approval link is not gated by the kill switch (the apply is). The cron re-alert select is `LIMIT 20`.
- **LOGINFIX-11:** `--reset-access` invites count their hour from running the script, not from applying it. Apply
  the SQL and hand over the link at once. A step-up is still inherited from a passkey sign-in for 5 minutes.

**Future work, not built (do not assume it exists):**
- A second authority: a wallet change, or a new passkey's first use for money, must be approved by **another owner**,
  or a second alert address that can only be added with an aged strong factor. This would close the single-owner
  case in which the mailbox and a fresh passkey both belong to the attacker for 72 hours.
- A per-store setting "the old wallet must sign" that turns on automatically once the store has a settled invoice,
  which would remove the email-approval path for stores that have real history.

Remaining risk, unchanged: an attacker who controls the mailbox of a single-owner store and is not noticed for
`NEW_FACTOR_HOLD_HOURS` plus the 7-day email-approval cooldown can still redirect new invoices. Detection is the
owner reading the alert mails; the "not me" link makes the reaction one click.
