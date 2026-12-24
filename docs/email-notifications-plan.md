# Email notifications: plan and setup

Status: **built** (owner chose: Cloudflare only, owners only, shopper receipts opt-in). Code: `apps/worker/src/payment-email.ts`, migration 0022. Item 13 of [redesign-plan.md](redesign-plan.md).

## What exists today

Opentill sends email only for merchant sign-in links and security alerts, through one small interface
(`EmailSender` in `apps/worker/src/auth/email.ts`) backed by the Cloudflare Email Service `EMAIL` binding and the
`EMAIL_FROM` variable. Without both, those emails are off. Payments send no email. Shop systems learn about payments
from webhooks, and merchants from the dashboard.

## Owner setup: Cloudflare email (needed once, for sign-in links and everything below)

1. In the Cloudflare dashboard, open **Email Service** (sending) and onboard the domain you will send from, for example
   `pay.example.com` or `example.com`. Email Sending needs the Workers **Paid** plan and is in public beta.
2. Add the DNS records the dashboard shows (SPF, DKIM, and a DMARC policy). Wait until the dashboard checks show green.
3. In `apps/worker/wrangler.toml`, uncomment the block

   ```toml
   [[send_email]]
   name = "EMAIL"
   ```

   Do **not** restrict it to fixed destination addresses; merchants' and shoppers' addresses are not known in advance.
4. Set `EMAIL_FROM` in `[vars]`, for example `"Shop Pay <no-reply@example.com>"`, on the onboarded domain.
5. Run `npm run preflight`, apply any new D1 migrations, then deploy.
6. Check: open `/dashboard`, choose "Email me a link", and confirm the mail arrives and is not in spam.
7. Alert on the log lines `email.send_failed` and `email.not_configured` ([operations.md](operations.md#monitoring-and-alerting)).

## Proposed design

**Provider.** Keep the existing `EmailSender` interface and the Cloudflare binding. No new third-party service, no new
secret. Another provider can be added later as a second `EmailSender`.

**Events and recipients** (each store chooses; defaults in bold):

| Mail | To | When | Default |
|---|---|---|---|
| Payment received | store owners | invoice settles | **on** |
| Needs your attention | store owners | underpaid, paid late, reorged, or held for approval | **on** |
| Invoice expired unpaid | store owners | expiry | off |
| Receipt | the shopper, from `metadata.buyerEmail` | invoice settles | **off** (opt-in per store) |

Merchant mails contain the store name, order reference, amount, status and a link to the dashboard invoice. Shopper
receipts contain the store name, order reference, amount, date and a link to the printable receipt page. No
transaction id, address or private link is put in a shopper email.

**Delivery.** Mail is sent from the existing per-invoice outbox ([ADR 0009](adr/0009-outbox-and-webhooks.md)), one
message per invoice and kind (idempotent, so a retry never sends twice), with the same retry and give-up rules as
webhooks. A failed or missing sender never blocks or delays settlement; it raises `email.send_failed`.

**Abuse limits.** The shopper address only comes from the merchant or the shop's API call, never from the checkout page,
and gets at most one receipt per invoice. Per-store daily cap (200) so a leaked API key cannot turn Opentill
into a mail relay, counted apart for paid mails with receipts, attention mails and expired mails, so none silences another. Plain text only, no tracking pixels, no links other than to Opentill.

**Settings.** A "Notifications" panel in the dashboard settings (owner only, step-up like other sensitive settings, audit
event `notifications_changed`). Migration 0022 adds the per-store flags. Owners are the only recipients in this round;
extra addresses are a later option because they are a way to redirect payment information.

**Tests and docs.** Worker tests for each mail, idempotency, opt-in, the daily cap and the "sender failed" path;
a dashboard test; a short ADR; updates to deployment.md and the integrator guide.

## Open choices

1. Provider scope: Cloudflare only now (recommended), or also an adapter for another service.
2. Shopper receipts: opt-in per store (recommended), or on whenever a buyer email is present.
3. Merchant recipients: owners only (recommended), or also viewers.
