<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo.svg">
  <img alt="Opentill" src="docs/assets/logo.svg" width="260">
</picture>

# Accept bitcoin. Nothing to host. Nothing to hold.

Opentill is an open-source, non-custodial bitcoin payment processor that runs on
Cloudflare Workers. Shoppers pay straight to your wallet. Opentill only watches.

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Status: 1.0 release candidate, capped use](https://img.shields.io/badge/status-1.0%20RC%20%C2%B7%20capped%20use-orange.svg)](#status)
[![CI](https://github.com/opentill-dev/opentill/actions/workflows/ci.yml/badge.svg)](https://github.com/opentill-dev/opentill/actions/workflows/ci.yml)
[![BTCPay Greenfield compatible](https://img.shields.io/badge/BTCPay%20Greenfield-compatible-0B6B5C.svg)](docs/integrator-guide.md)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

[Quick start](#quick-start) · [Docs](docs/README.md) · [Deploy](docs/deployment.md) · [Integrate](docs/integrator-guide.md) · [Security](SECURITY.md)

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png">
  <img alt="Opentill: the merchant dashboard on desktop and the hosted checkout on a phone" src="docs/assets/hero-light.png" width="900">
</picture>

</div>

<a id="status"></a>

> [!WARNING]
> **1.0 release candidate, for capped use. Not audited by a human.** The `v1.0.0` tag
> follows the first real mainnet payment; from then on the API, the webhook format and
> the database migrations change only in compatible ways. Neither the label nor the tag
> means the money path is proven. Opentill has had a design review, four code audits, a
> login review and a [final audit](docs/security-audit-final.md), all done by AI
> reviewers. The final audit's verdict was **not ready** for real money. Its blocker has
> been fixed since, but some findings are only partly fixed, not all of its conditions
> are met, and the fixes were not independently re-audited. Run it with hard invoice caps
> ([launch controls](docs/launch-controls.md)), a wallet used for nothing else, and
> the [staged go-live plan](docs/deployment.md#10-staged-go-live-plan). Read
> [what is still open](CHANGELOG.md#known-limitations) before you take real money,
> and report what you find ([SECURITY.md](SECURITY.md)).

## Why Opentill

Self-hosted processors such as BTCPay Server proved that merchants can take
bitcoin without a middleman. The price is a server to run: a node or indexer, a
database, updates, backups and, in many setups, a hot wallet. Opentill keeps the
non-custodial part and removes the server.

- **Nothing to host.** One Cloudflare Worker with Durable Objects, D1, KV, Queues
  and Cron. No node to sync and no machine to patch.
- **Nothing to hold.** The service is watch-only. You connect an output
  descriptor or xpub, and private keys are refused. It has nothing it could spend.
- **Money goes to you.** Each shopper pays a fresh address from your own wallet.
  Funds never pass through Opentill, so there is no balance to sweep.
- **Drop-in for integrators.** A subset of BTCPay's Greenfield API, with the same
  permission names and webhook format.

## Features

<table>
  <tr>
    <td valign="top" width="33%"><b>Nothing to hold</b><br>Watch-only. A descriptor or xpub goes in, private keys are refused. It has nothing it could spend.</td>
    <td valign="top" width="33%"><b>Nothing to host</b><br>One Cloudflare Worker with Durable Objects, D1, KV, Queues and Cron. No node, no server to patch.</td>
    <td valign="top" width="33%"><b>A fresh address per invoice</b><br>Never reused, never reissued. The shopper pays straight to your wallet.</td>
  </tr>
  <tr>
    <td valign="top"><b>Two sources must agree</b><br>By default payments are checked on two chain sources, then against a local proof-of-work header chain.</td>
    <td valign="top"><b>Drop-in for integrators</b><br>A subset of BTCPay's Greenfield API, with the same permission names and signed webhooks.</td>
    <td valign="top"><b>Dashboard, POS, shop page</b><br>Invoices, payment links, a keypad for in-person sales and a public price list.</td>
  </tr>
</table>

<details>
<summary><b>Full feature list</b></summary>

**Checkout (shoppers)**
- Hosted page at `/i/:invoiceId`: QR code, BIP21 link and a copyable address and amount
- "Open in wallet" first on phones, with a sticky button
- Live status (waiting, in mempool, confirming, paid) with a price-lock countdown
- Every invoice state has its own screen: expired, underpaid, partial, late, reorged, held, declined, maintenance
- Overpayment notice, and a printable receipt with the invoice reference (no transaction ID is shown)
- Your store's name, logo and brand colour; light and dark following the device
- Optional per-store automatic address reveal (off by default)
- Accessible, self-hosted fonts; the only third-party script is Cloudflare Turnstile

**Dashboard (merchants)**
- Create invoices: amount, currency, order ID, item, buyer email, time to pay and return address; hand over a link and QR
- Invoice list with filters, date ranges, search by ID or exact order ID, and CSV export of what is on screen
- Invoice details with a progress timeline, copy buttons and block-explorer links; review actions for held, underpaid and late payments; optional owner approval of new invoices
- **Payment requests**: a reusable pay link with a title, a note, a fixed or open amount and an optional expiry; each payment becomes a normal invoice, and you can close a link at any time
- **Shop page**: a public price list at a web address you choose; a shopper taps an item and lands on a normal payment page at your price
- **Point of sale**: a keypad that creates an invoice and shows a large QR with live status, for taking payments in person
- Wallet: connect a descriptor or xpub/ypub/zpub, address preview, gap-limit view and alerts, protected wallet change
- Webhooks with a delivery log and redelivery; activity log; API keys; security settings
- Checkout look (logo and colour) and the automatic reveal switch
- Pinned sidebar, light, dark or auto theme (true white and true black), mobile layout

**API and integrations**
- BTCPay Greenfield-compatible subset: create, get, list, activate and mark-status invoices, payment methods, BTCPay permission names
- Signed webhooks: BTCPay-compatible events plus `InvoicePaymentReorged` and `InvoiceApproved`, `BTCPay-Sig` and a timestamped `Opentill-Sig`
- Per-store API keys with scoped permissions; the same invoice-create route also works from the dashboard session

**Operations**
- Global and per-store kill switch, invoice caps, tiered confirmations
- Health routes for an uptime monitor: `/health/chain`, `/health/sources`, `/health/webhooks`, `/health/config`
- Deployment preflight, D1 migration check in CI, after-restore script, runbooks and a signet rehearsal

Not implemented by design (`501`): refunds, payouts, pull payments and wallet transactions, because they need a hot wallet. Send refunds from your own wallet.

</details>

More screens, including every shopper state, are in [`docs/ui/`](docs/ui/).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screens-dark.png">
    <img alt="Collage: creating an invoice in the dashboard, a store-branded checkout and the settled receipt" src="docs/assets/screens-light.png" width="900">
  </picture>
</p>

## How it works

```mermaid
flowchart LR
    shop["Shop or plugin"] -- "create invoice" --> worker
    shopper(["Shopper"]) -- "opens /i/:invoiceId" --> checkout["Hosted checkout"]
    checkout -- "status, reveal address" --> worker

    subgraph cf["Cloudflare Worker"]
        worker["API (Hono)"] --> inv["Invoice Durable Object"]
        worker --> alloc["Address allocator"]
        inv --> store[("D1 · KV · Queues · Cron")]
    end

    inv -- "watch" --> a["Chain source 1"]
    inv -- "cross-check" --> b["Chain source 2"]
    worker -- "signed webhooks" --> shop
    shopper == "pays bitcoin" ==> wallet[("Your wallet<br/>keys stay here")]
```

1. A shop (through the API) or the merchant (in the dashboard) creates an invoice.
   No address is allocated yet.
2. The shopper opens the checkout. When they choose to pay, a bot check runs and
   the store's allocator issues **one fresh address** from the merchant's
   descriptor, for this invoice only.
3. The shopper's wallet pays that address, directly to the merchant.
4. The invoice follows the payment on two independent chain sources (both must
   agree by default), verifies it
   locally and settles it at the required depth.
5. Each state change is delivered to the shop as a signed webhook, tried up to 11
   times with growing waits; after that you can redeliver it.

Design principles and layout: [docs/architecture.md](docs/architecture.md).

## Security features

**Money and keys**
- **Watch-only, no private keys.** Only a descriptor or xpub is accepted and private key material is refused. Only the receive-branch xpub is stored. No API key can change the wallet. ([ADR 0001](docs/adr/0001-watch-only-no-spending-keys.md))
- **No address reuse.** One address per invoice, ever, assigned lazily, checked for prior history and kept within the gap limit. A released address is never reissued, so a late payment cannot be credited to someone else. ([ADR 0005](docs/adr/0005-no-address-reuse.md), [0008](docs/adr/0008-lazy-address-assignment.md))
- **Protected wallet change.** A new wallet needs approval (a signature from the old wallet or a fresh passkey check), then a cooldown during which owners are alerted and can cancel. ([ADR 0011](docs/adr/0011-merchant-authentication-and-wallet-change.md))

**Chain verification**
- **Two sources must agree.** Two independent Esplora-compatible sources must report the payment in the same block at the required depth. If they disagree or one is down, the invoice holds. A store can opt in to carry on with one source while the other is down, with one extra confirmation. ([ADR 0002](docs/adr/0002-chain-data-two-sources.md))
- **Anchored header chain.** The raw transaction and merkle proof are verified locally against a proof-of-work header chain from a hard-coded mainnet checkpoint. Settled invoices are watched for reorgs to 6 confirmations. ([ADR 0010](docs/adr/0010-anchored-header-chain.md))

**Merchant accounts**
- **Passkeys** with an email-link fallback, no passwords, server-side sessions, owner and viewer roles.
- **Step-up checks** for sensitive settings (such as the wallet and automatic reveal), CSRF tokens and an Origin check on every dashboard write.
- **New passkeys and recovery codes are held** for a period before they can authorise wallet actions.
- **Recovery codes**, an **audit log** of security events and "this was not me" links in alert emails.
- **Secrets handling.** API keys and recovery codes are shown once, hidden until asked and removed from the page afterwards.

**Abuse and availability**
- Rate limits per API key, user, store and client IP. ([ADR 0007](docs/adr/0007-rate-limits-and-turnstile.md))
- **Turnstile** on address reveal, plus per-store and per-shopper reveal budgets.
- Kill switch, invoice caps, amount-tiered confirmations, alerts and metrics. ([launch controls](docs/launch-controls.md))

**Web hardening and delivery**
- Strict CSP with no inline script; the only third-party code on the checkout is Cloudflare Turnstile; the optional logo is served from the same origin as a checked PNG, JPEG or WebP (SVG refused).
- The public status route returns an allow-listed set of fields only.
- Webhooks are signed and delivered through a per-invoice outbox with retries. ([ADR 0009](docs/adr/0009-outbox-and-webhooks.md))

**Transparency**
- AGPL-3.0-only: anyone using a hosted instance can get its source, and the dashboard links to it.
- Seven AI-assisted audits and reviews so far, all published in this repository. None is a substitute for an independent human audit.

Audits and reviews: [design](docs/security-audit.md), code audits
[1](docs/security-audit-code-1.md), [2](docs/security-audit-code-2.md),
[3](docs/security-audit-code-3.md) and [4](docs/security-audit-code-4.md),
[merchant login](docs/security-review-login.md) and the
[final audit](docs/security-audit-final.md).

## Quick start

Node 22.12 or later is required.

```sh
git clone https://github.com/opentill-dev/opentill.git
cd opentill
npm install

npm run typecheck      # all workspaces
npm test               # every workspace's tests, then the script tests
npm test -w @opentill/worker   # or one workspace (core, worker, checkout)
npm run build          # checkout assets, then a worker dry-run deploy
npm run dev            # wrangler dev for apps/worker
```

For local `npm run dev`, put Cloudflare's always-pass Turnstile test secret and a
localhost `PUBLIC_BASE_URL` in `apps/worker/.dev.vars`
([details](docs/architecture.md#development-and-operations-notes)).

```
packages/core     descriptors, invoice state machine, allocator, chain agreement
apps/worker       Cloudflare Worker (Hono): API, Durable Objects, D1 migrations, cron, queues
apps/checkout     hosted checkout (/i/:id) and merchant dashboard (/dashboard)
docs              runbooks, integrator guide, ADRs, audits, UI screenshots
```

### Deploy

Start on testnet. Apply the D1 migrations **before** deploying new code
(`npx wrangler d1 migrations apply DB --remote`; the latest, 0020 to 0025, add the
automatic-reveal, branding, payment-email, shop-page and payment-request settings), then follow the
[deployment runbook](docs/deployment.md) and the
[production checklist](docs/production-deploy.md). Merchant sign-in needs the
`SESSION_PEPPER` secret, and email sign-in links and wallet-change alerts need the
Cloudflare Email binding. Run `npm run preflight` to catch placeholders and
missing bindings. Keep the
[operations runbook](docs/operations.md) and
[launch controls](docs/launch-controls.md) at hand.

## BTCPay Greenfield compatibility

Opentill implements the parts of the Greenfield API that a payment plugin needs:
create, get, list and manage invoices, payment methods, and the same permission
names (`btcpay.store.cancreateinvoice`, `canviewinvoices`, and so on). Webhooks
use BTCPay's event names and body, with an added `Opentill-Sig`. Routes that
would need a hot wallet (payouts, pull payments, wallet transactions) answer
`501` by design.

Keys, behaviour differences from BTCPay, webhook verification samples and error
codes are in the [integrator guide](docs/integrator-guide.md).

## Limits today

- A new store accepts invoices up to **0.01 BTC**. An owner can raise it, never
  above the operator's ceiling (`MAX_INVOICE_SATS_CEILING`, 1 BTC by default).
- Payment emails need the Cloudflare Email binding. Owners get paid and needs-attention
  mails; shopper receipts and expired mails are opt-in per store.
- No refunds or Lightning yet. The shop page is a simple price list (no cart or stock).

## Roadmap

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/roadmap-dark.svg">
  <img alt="Opentill roadmap. Done: watch-only core, chain verification, Greenfield API, passkey login, launch controls, dashboard, shop page, payment links, emails. Now: mainnet payments on the operator's own store; the first real customer payment has been received, and settling one automatically is the gate for 1.0.0. Next: one merchant with a hard invoice cap. Later: raised limits and public onboarding, remaining audit findings, Lightning, Silent Payments, MCP server." src="docs/assets/roadmap-light.svg" width="900">
</picture>

<details>
<summary><b>The same roadmap as a checklist</b></summary>

**Done**
- [x] Non-custodial core: watch-only wallets, address allocation, two-source chain agreement, anchored header chain, reorg watch
- [x] Greenfield-compatible API, signed webhooks, delivery log and redelivery
- [x] Merchant login (passkeys, roles, recovery codes, step-up), API keys, activity log, protected wallet change
- [x] Launch controls, health routes, preflight, runbooks, [final audit](docs/security-audit-final.md) (blocker fixed)
- [x] Dashboard invoice creation, order search, CSV export, progress timeline, return address
- [x] Checkout and dashboard redesign: branding, receipt, overpayment notice, automatic reveal option, pinned sidebar, light, dark and auto theme
- [x] Point of sale keypad in the dashboard
- [x] Email notifications: owner mails and opt-in shopper receipts (needs the Cloudflare Email binding)
- [x] Shareable shop page with a price list
- [x] Payment links (payment requests)

**Now**
- [ ] Stage 2: small mainnet payments on the operator's own store (live with manual invoice approval)
  - [x] First real customer payment received, straight into the store's own wallet (December 2026)
  - [ ] One real payment through to settled, with no manual step (the gate for tagging 1.0.0)
  - [ ] Chain and price sources that keep working when a public server limits requests

**Done, with a note**
- [x] Signet rehearsal (stage 1): settlement, underpayment, expiry, late payment, kill switch, webhook retry and restore were done; the 48-hour quiet period was skipped by the operator's decision ([production-deploy.md](docs/production-deploy.md))

**Next**
- [ ] Stage 3: one merchant with a hard invoice cap

**Later**
- [ ] Stage 4: raise limits one step at a time, then public onboarding
- [ ] Remaining audit findings, key rotation and loss tooling, a contracted or self-hosted chain source
- [ ] Lightning through Nostr Wallet Connect ([ADR 0006](docs/adr/0006-onchain-first.md))
- [ ] Silent Payments (BIP352) as a receive option
- [ ] MCP server and agent payments, more languages

</details>

The detailed design plan is in [docs/redesign-plan.md](docs/redesign-plan.md).

## Contributing

Bug reports, reviews, tests, docs and code are welcome. Read
[CONTRIBUTING.md](CONTRIBUTING.md) (setup, conventions, the draft
[Contributor License Agreement](CLA.md)) and the [Code of Conduct](CODE_OF_CONDUCT.md).

## Security

Report vulnerabilities privately through GitHub's private vulnerability
reporting, not public issues. Scope and safe harbour: [SECURITY.md](SECURITY.md).

## License

Opentill is free software under the [GNU Affero General Public License](LICENSE),
version 3 only. If you run a modified version as a network service, you must offer
its source to its users. It comes without any warranty. Third-party notices,
including fonts under the SIL OFL 1.1, are in [NOTICE](NOTICE).

SPDX-License-Identifier: AGPL-3.0-only

## Trademarks

"Opentill" and the Opentill logo are trademarks of MrCryptHODL. The licence grants
no right to use them. See [TRADEMARKS.md](TRADEMARKS.md) (draft).

## Acknowledgements

[BTCPay Server](https://btcpayserver.org/) (the Greenfield API is the
compatibility target), [mempool.space](https://mempool.space/) and
[Blockstream Esplora](https://github.com/Blockstream/esplora) for chain data,
[Paul Miller's scure and noble libraries](https://github.com/paulmillr),
[Hono](https://hono.dev/), [Cloudflare Workers](https://workers.cloudflare.com/),
and the fonts [Inter](https://github.com/rsms/inter),
[Space Grotesk](https://github.com/floriankarsten/space-grotesk) and
[JetBrains Mono](https://github.com/JetBrains/JetBrainsMono).
