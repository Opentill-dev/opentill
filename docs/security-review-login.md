# Security review: merchant login, roles, wallet connect and protected wallet change (PR #19)

Reviewer: independent (did not write the code). Branch `feat/merchant-login` against `origin/main`, December 2026.
Scope: every changed file in the PR, ADR 0011, `docs/security-audit.md` (ADDR-01, ADDR-02, ADDR-06, GF-01) and
`docs/security-audit-code-4.md` (REV-37, REV-43).
Method: code reading plus throwaway vitest cases on the real harness (not committed) and an independent run of the
migrations with `node:sqlite` and foreign keys on.

## Verdict

**Merge after fixes.** The building blocks are solid. WebAuthn is set up correctly, sessions and CSRF are done well,
link tokens are stored hashed with the pepper and used once, store isolation holds, the BIP-322 / legacy signature
verifier is correct, and the cron apply is idempotent. Migration 0012 is safe on existing data.

The weak part is the wallet change (ADDR-01). It is only as strong as the weakest approval path, and that path is
"the owner's mailbox":

1. For an owner who skipped the passkey (the dashboard allows "later"), the mailbox alone is enough to redirect
   funds (LOGIN-01).
2. The alert channels can be silenced before a change is filed (LOGIN-03).
3. The alerts are best effort (LOGIN-04).

Fix these three before merging. LOGIN-02 is cheap and should go in with them.

## Test results (this branch, unchanged)

| Check | Result |
|---|---|
| `@opentill/core` | 290/290 pass |
| `@opentill/checkout` | 223/223 pass |
| `@opentill/worker` | 374/374 pass |
| scripts (`node --test scripts/preflight.test.mjs`) | 25/25 pass |
| `npm run typecheck` | pass |
| `npm run build` | pass (wrangler dry run) |
| `npm run preflight` | only the 4 documented placeholder errors of the template (as on main) |
| `node scripts/verify-webauthn-workerd.mjs` | `{"runtime":"Cloudflare-Workers","registration":true,"authentication":true,"newCounter":1,"wrongOrigin":"refused"}` |
| Review cases (throwaway `apps/worker/test/zz-review19.test.ts`, 8 cases) | all reproduce as described below |
| Migrations 0001..0012, `node:sqlite`, `foreign_keys=ON`, seeded with users, 3 stores, wallet, pending + approved + applied requests, API key | apply cleanly, `foreign_key_check` empty, every store owner backfilled, pending/approved rejected, applied untouched |

## Findings

| ID | Title | Severity | Confidence |
|---|---|---|---|
| LOGIN-01 | Mailbox alone redirects funds of a passkey-less owner (email sign-in = step-up, email approval, alerts to the same mailbox) | High | Confirmed |
| LOGIN-02 | Silent persistence: new passkey, new recovery codes, new API key and webhook edits alert nobody | Medium | Confirmed |
| LOGIN-03 | Alert channels (webhooks) are not protected as security settings: they can be edited or disabled before the request, by session or by API key without step-up, and the events filter can drop the store events | Medium | Confirmed |
| LOGIN-04 | Alerts are best effort: a change is filed, approved and applied when no alert email could be sent | Medium | Confirmed |
| LOGIN-05 | The email fallback is always available, so the signature path adds no protection against an attacker (they pick email) | Low (design) | Confirmed |
| LOGIN-06 | Kill switch `WALLET_CHANGE_REQUESTS_ENABLED=false` does not stop already approved changes | Low | Confirmed (documented) |
| LOGIN-07 | Audit `ip_hash` is unsalted SHA-256 of the IP: IPv4 hashes are reversible by enumeration | Low | Confirmed |
| LOGIN-08 | Activity shows members' account events (sign-ins, passkey names, step-ups) to owners of every store they belong to | Low | Confirmed |
| LOGIN-09 | Invite links are unbound bearer tokens for 24 h that grant step-up | Low | Confirmed |
| LOGIN-10 | Minor session/account items: passkey rename and session revoke need no step-up; viewers cannot cancel a change; webhook freeze check is not atomic with the update | Info | Confirmed |
| LOGIN-11 | Audit log append-only only against the app (a D1 writer can drop the trigger) | Info | Confirmed |
| LOGIN-12 | Magic-link timing: identical status, body and cookie confirmed; timing not measurable in the harness | Info | Likely fine |

### LOGIN-01: Mailbox alone redirects funds of a passkey-less owner (High, Confirmed)

**Where:** `auth/routes.ts:304-309` (a link sign-in is a step-up when the user has no passkey),
`session-store-routes.ts:199-229` (email fallback), `wallet-change.ts:254` (approval by email),
`checkout/src/dashboard/app.ts:165` (the first-run passkey can be skipped with "later").

**Scenario:** A single-owner store whose owner never registered a passkey. The attacker has the owner's mailbox and
nothing else.

1. The attacker asks for a sign-in link from their own browser. The nonce cookie binds the link to the browser that
   asked, which is the attacker's.
2. They open the link. The session is stepped up because the user has no passkey.
3. They disable the webhook, or change its URL or events (not frozen yet, see LOGIN-03).
4. They file the change and ask for the email approval. The link goes to the same mailbox.
5. They open the link in the same session, so the change is approved.
6. Every alert (request, approval, reminder, apply) goes only to that mailbox, where the attacker can delete it or
   filter it. The cron applies the change after 72 h.

The case `LOGIN-01` reproduces this end to end: `applied: 1`, every email went to `a@example.com`, and the webhook
was left disabled.

ADR 0011 says an attacker needs "session AND email AND a fresh step-up". For this owner the step-up *is* the email,
so the requirement collapses to "email". The threat model in the PR body ("a phished or stolen session cannot change
the wallet") holds for passkey users only.

**Fix (any of these, ideally the first two):**
- Do not accept a link-based step-up for the wallet routes (`preview`, `connect`, `change-request`,
  `.../email`) or for webhook writes. Require a passkey or a recovery code. A user with no passkey must register one
  first. Registering it can itself need the link, which is fine, because the next step then needs the passkey.
- Give email approvals a longer cooldown than signature approvals (for example 7 days instead of 72 h). Stop
  counting email-only owners as an alert channel independent of the approver.
- Make the first-run passkey mandatory for owners, or at least before any wallet action. Show this in the UI.

### LOGIN-02: Silent persistence after one step-up (Medium, Confirmed)

**Where:** `auth/routes.ts:449-486` (passkey add), `:516` (recovery codes), `session-store-routes.ts:270`
(API key create), `store-admin.ts` (webhook writes). None of them call `alertOwners` or email the user.

**Scenario:** An info-stealer copies the session cookie right after a passkey sign-in. Passkey sign-in sets
`step_up_at`, so the copied cookie has a fresh step-up for 5 minutes. Copying the cookie and reading the CSRF token
from `GET /auth/session` is enough. The case `LOGIN-02` shows that from a different IP the attacker can:
- register their own passkey (permanent step-up ability),
- regenerate the recovery codes (the owner's codes are deleted),
- create an API key with `canmodifystoresettings`.

Zero emails are sent. "Sign out everywhere" does not undo any of this: passkeys and API keys survive it. The wallet
itself still needs the email or the old wallet's signature. But the attacker now holds the step-up factor for good,
which removes one of the two factors that LOGIN-01's fix relies on.

**Fix:**
- Email the user (and every owner, for store-level items) on: new passkey, passkey removed, recovery codes
  regenerated or used, API key created, webhook created or changed, and sign-in from a new device.
- Optionally require a step-up made *after* sign-in (not inherited from it) to add a passkey.
- Let "sign out everywhere" offer to remove passkeys added in the last N hours.

### LOGIN-03: Webhooks are not protected as alert channels (Medium, Confirmed)

**Where:** `store-admin.ts:173-233`, `session/requireStepUp` (skips API keys), `core/webhooks.ts` `webhookWants`.

The freeze applies only to `PUT` while a change is open. The PR body says so, and this was the question to assess.
- **Before filing**, a session attacker with a step-up (see LOGIN-02, or LOGIN-01) can disable every webhook,
  point it elsewhere, or set `events` so it no longer includes the `StoreWallet*` types. The frozen state is then the
  silenced state.
- **API keys bypass the step-up** (`requireStepUp` returns early for `api-key` actors). Any key with
  `canmodifystoresettings` can do the same without a session. That includes the provisioning default and keys the
  dashboard now lets owners mint with that permission. The case `LOGIN-03` changes the URL and the events of a
  webhook with the harness API key and no step-up. GF-01 asked for "webhook URL changes via API go through the
  cooldown and alert", and ADDR-01 item 3 asked for alert channels to have the same cooldown. Both are still open.
- Store events reach only webhooks that subscribe to them or to `*`. Webhooks that plugins created for invoice
  events never receive them, and BTCPay-style receivers ignore unknown types. In practice, webhooks are rarely an
  alert channel at all.

**Fix:**
- Treat a change to webhook URL, `enabled` or `events` like a security setting. Either refuse a wallet change
  request for the cooldown period after any such change, or send wallet-change alerts to the webhook configuration
  as it was N days before the request.
- Email every owner on each webhook change.
- Deliver `StoreWallet*` events to every enabled webhook regardless of its events filter.
- Refuse webhook URL, disable and events edits through API keys, or put them through the same cooldown.

### LOGIN-04: Alerts are best effort (Medium, Confirmed)

**Where:** `auth/email.ts:37-66` (`sendEmail` never throws; `alertOwners` returns a count nobody checks),
`wallet-change.ts:191, 218, 362`.

The case `LOGIN-04` makes `EMAIL.send` throw on every call (quota, Email Service beta outage, or a bad `EMAIL_FROM`).
The request is filed, the signature approval succeeds, and the cron applies the change. The only signal is an
`ALERT email.send_failed` log line. Without `[observability]` (REV-35) that line is lost. The ADR calls the alerts
"a control" and gates the whole feature on an email sender existing, but nothing checks that an email was actually
sent.

**Fix:**
- Record per-request alert delivery (at least one owner alert accepted at request and at approval).
- Hold the apply (do not flip it to applied) while that is not true, and retry the alerts from the cron.
- Surface "owners were not alerted" in the dashboard banner.

### LOGIN-05: The email fallback makes the signature path optional for an attacker (Low, design)

Approval needs a signature by the old wallet OR step-up plus email. An attacker always picks the email path, so the
signature path adds assurance only to honest approvals. That is still useful for audit, but it is not a barrier.

**Fix:**
- Combine with LOGIN-01: a longer cooldown for email approvals.
- Add a per-store setting "require the old wallet's signature" (off by default, changed only with the same
  protections as a wallet change).

### LOGIN-06: Kill switch does not stop approved changes (Low, Confirmed, documented)

`applyDueWalletChanges` (`index.ts:23`) ignores `WALLET_CHANGE_REQUESTS_ENABLED`. docs/operations.md says to cancel
approved changes first. In an incident, the operator's first move is usually to flip the switch.

**Fix:** with the switch off, the cron skips the apply step and logs that it is holding approved changes.

### LOGIN-07: `ip_hash` is reversible (Low, Confirmed)

`audit.ts:112` computes `sha256("audit-ip:" + ip)` truncated to 64 bits, with no secret. The IPv4 space is 2^32, so a
reader of the table can recover every IPv4 address in minutes. The comment says "not reversible by a reader of the
table alone", which is not true.

**Fix:** `pepperedHash(SESSION_PEPPER, 'ip', ip)`. Add `'ip'` to `HashPurpose`.

### LOGIN-08: Cross-store account events in Activity (Low, Confirmed)

`session-store-routes.ts:309-316` shows an owner every `store_id IS NULL` row (sign-ins, step-ups, passkey names,
session revocations) of every member of the store, whichever store the member was working in. With multi-store
users, an owner of store A sees when a viewer signs in to work on store B.

**Fix:**
- Show account rows only of the store's owners, or only counts.
- Or store the store context with the step-up.

### LOGIN-09: Invite links (Low, Confirmed)

`provision.mjs` invite links have no browser nonce (`purpose 'invite'` skips the check in `routes.ts:291`). They are
valid for 24 h, used once, and give a step-up because the invited user has no passkey yet. If the operator mails
them, a mailbox compromise is the same as LOGIN-01, but only until the user registers a passkey.

**Fix:** shorter TTL (for example 1 h) on `--reset-access`. Recommend delivering invites over a different channel
than the account email.

### LOGIN-10: Minor items (Info)

- Passkey rename (`PATCH /account/passkeys/:id`) and revoking a single session need no step-up. A session thief can
  rename the owner's passkeys to confuse them, or end the owner's other sessions.
- Viewers can see an open change but cannot cancel it. Consider letting viewers cancel (cancelling is safe by
  design).
- The webhook freeze (`store-admin.ts:199`) checks for an open request and then updates in a separate statement. A
  request filed between the two is a negligible race. Add the `NOT EXISTS` condition to the `UPDATE` to close it.

### LOGIN-11: Audit log immutability (Info)

The triggers stop the app, and the case confirms `UPDATE` and young `DELETE` are refused. An attacker with D1 write
access (ADDR-03) can `DROP TRIGGER` and rewrite rows (shown with `node:sqlite`). The `audit.*` log lines are the
copy that survives, but only with log retention (REV-35).

### LOGIN-12: Magic-link enumeration (Info)

Known and unknown addresses get the same 202, the same body and the same cookie name and attributes (case
`enumeration`). The insert and send run after the response through `waitUntil`. The harness has no execution
context, so it runs them inline (1.8 ms vs 0.6 ms) and timing cannot be judged there. In production the shared user
lookup is the only difference. The per-user 5 links/hour cap also answers 202. Accept.

## What I checked and found sound

- **WebAuthn:**
  - RP ID and origin come from `PUBLIC_BASE_URL`, with an exact origin match.
  - User verification is required on every ceremony.
  - Attestation is `none`, and credentials are discoverable (resident key).
  - Challenges are single use (conditional `UPDATE ... used_at IS NULL`) with a 5-minute expiry. Step-up and
    register challenges are bound to the session hash.
  - Counter regression is refused by the library.
  - `allowCredentials` is sent only on step-up, and only the session user's own credentials.
  - Passkey removal and rename are scoped by `user_id`.
  - It runs on workerd (the verify script).
- **Email links:**
  - 256-bit token, HMAC-stored, URL fragment (not sent to the server), page strips it.
  - Single use under concurrency: case `LOGIN-05` gives exactly one 200 and one 400.
  - 15-minute expiry, nonce cookie bound to the asking browser (enforced by trigger in the schema).
  - Step-up and wallet-change links are bound to the asking session.
  - Link host comes from config, not the Host header.
  - Per-IP, per-address and per-user rate limits, Turnstile, and an Origin check.
- **Sessions:**
  - `__Host-` cookie, Secure, HttpOnly, SameSite=Strict, Path=/.
  - 256-bit id, stored as an HMAC with the pepper.
  - 30-minute idle and 12-hour absolute timeouts, enforced on load.
  - Rotation on sign-in, step-up and new passkey, without extending the absolute expiry.
  - Sign out everywhere works.
  - CSRF: Origin plus `Sec-Fetch-Site` plus a synchronizer token in constant time, on every non-GET session route.
  - No CORS headers anywhere.
  - Step-up is enforced server-side on every sensitive session route listed in the ADR.
- **Authorization:**
  - Membership is checked on every `/session/v1/stores/:id` request. A removed member loses access on the next
    request, and other stores answer 404 (case `LOGIN-06`).
  - Viewers get read permission only, and owner-only routes are guarded.
  - `/session/v1` refuses `Authorization`, and `/api/v1` never reads cookies.
  - API keys: SHA-256 stored, shown once, store-scoped, revocation effective at once.
  - The provision script's `--role` and `--reset-access` are operator-side only.
- **Signatures (core):**
  - BIP-322 `to_spend` / `to_sign`, BIP-143 and BIP-341 sighash construction match the BIPs.
  - Only witness shapes for P2WPKH and P2TR key path are accepted.
  - Legacy: the header is not trusted, the recovered key must hash to the address, and segwit needs a compressed
    key.
  - Spot cases: a new-wallet key, a changed message and an uncompressed key are refused.
  - The challenge binds host, store, new first address, fingerprint, request id and expiry, so it cannot be
    replayed.
- **Cron apply:** one batch, wallet writes conditioned on this run's status flip, and a race with cancel is safe
  (cancel flips the status first, then the apply `UPDATE` matches nothing). Retired wallets stay readable for old
  invoices, and invoices during the cooldown use the old wallet (covered by the PR's tests).
- **Dashboard:**
  - No `innerHTML`, `insertAdjacentHTML` or `eval` sinks.
  - CSP unchanged (self + Turnstile).
  - `sessionStorage` holds only the selected store and the "passkey later" flag. No secrets in storage.
  - The CSRF token is held in memory and cleared on sign-out.
  - The API-key mode is gone.
- **Email headers:** structured fields through the Cloudflare binding. Store names refuse control characters at
  provisioning, and no route renames stores.

## Must fix before merge

1. **LOGIN-01:**
   - Wallet routes (and webhook writes) must not accept an email-link step-up. Require a passkey or recovery code;
     owners register a passkey first.
   - Longer cooldown for email-approved changes.
2. **LOGIN-03:**
   - Webhook URL, `enabled` and `events` changes become security settings: email every owner, and do not let them
     silence wallet-change alerts filed within the cooldown after the edit.
   - Store events go to every enabled webhook.
   - API keys cannot edit webhook URL or disable webhooks without the same protection.
3. **LOGIN-04:** hold the apply (and retry the alerts) while no owner alert was delivered for the request and for
   the approval.
4. **LOGIN-02** (cheap, strongly recommended in the same change): email notifications for new passkey, recovery
   codes regenerated or used, API key created, and webhook changed.

LOGIN-06 and LOGIN-07 are one-line fixes worth taking now.

## Non-security review notes

- `session-store-routes.ts:199-229` reimplements `issueLink` (rate count, insert, mail text). Extract it so the two
  copies cannot drift. The per-hour check here hardcodes `5` instead of `LINKS_PER_HOUR`.
- `WalletChangeView.cancelledAt` and `appliedAt` are always `null`. Remove them, or fill them for the last closed
  request.
- An email-approval link is bound to the session hash at the time it was asked for. Any rotation before the click
  (another step-up, a new passkey) silently invalidates it with the generic "link cannot be used" text. Consider a
  specific message.
- The `/session/v1/stores/:storeId/*` middleware runs `requireSession` by wrapping it in a callback (`passed` flag).
  That works, but composing it as Hono middleware would be clearer.
- `cooldownHours`: a value between 0 and 24 becomes 24, but `0` or a negative value becomes 72. Fine, but document
  it next to the var.
- Bundle size (about 265 KiB gzip) and the `@peculiar/*` and `reflect-metadata` transitive dependencies: as noted
  under SC-02, pin them and review them on upgrade.
- The PR body and ADR are accurate about what is tested. The threat-model sentence "A stolen session cannot change
  the wallet" should add "for an owner with a passkey" (LOGIN-01).
