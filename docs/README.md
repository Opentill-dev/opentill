# Docs

## Architecture

- [Architecture](architecture.md): design principles, repository layout, upgrade notes, abuse protection and the hosted UI.

## Running it

- [Deployment runbook](deployment.md): resources, secrets and variables, migrations and upgrades, deploy order, verification, rollback, staging, the staged go-live plan and the checkpoint procedure. Run `npm run preflight` first.
- [Operations runbook](operations.md): monitoring and alerts, incident runbooks (including cancelling a wallet change and account recovery), backup and restore, kill switch.
- [Redesign plan](redesign-plan.md): what is built and what comes next for the checkout and dashboard (feature list, effort, API versus UI-only, open questions).
- [Integrator guide](integrator-guide.md): API keys, invoices, webhooks (signatures with TypeScript and Python samples), states, errors.

## Architecture decision records

- [0001 Watch-only, no spending keys](adr/0001-watch-only-no-spending-keys.md)
- [0002 Chain data from two sources](adr/0002-chain-data-two-sources.md)
- [0003 Wallet connection: descriptor and NWC](adr/0003-wallet-connection-descriptor-and-nwc.md)
- [0004 Post-quantum readiness](adr/0004-post-quantum-readiness.md)
- [0005 No address reuse](adr/0005-no-address-reuse.md)
- [0006 On-chain first](adr/0006-onchain-first.md)
- [0007 Rate limits and Turnstile](adr/0007-rate-limits-and-turnstile.md)
- [0008 Lazy address assignment](adr/0008-lazy-address-assignment.md)
- [0009 Outbox, alarms and webhooks](adr/0009-outbox-and-webhooks.md)
- [0010 Anchored header chain](adr/0010-anchored-header-chain.md)
- [0011 Merchant authentication and wallet change](adr/0011-merchant-authentication-and-wallet-change.md)
- [0012 Returning the shopper to the shop](adr/0012-checkout-return-address.md)
- [0013 Holding invoices for an owner's decision](adr/0013-invoice-approval.md)
- [0014 Rebuilding an invoice row](adr/0014-invoice-row-rebuild.md)
- [0015 Checkout branding](adr/0015-checkout-branding.md)
- [0016 Public shop page](adr/0016-shop-page.md)
- [0017 Payment requests](adr/0017-payment-requests.md)
- [0018 Adding a store from the dashboard](adr/0018-store-creation.md)

Security review: [security-audit.md](security-audit.md) (design),
[security-audit-code-1.md](security-audit-code-1.md) (code audit #1),
[security-audit-code-2.md](security-audit-code-2.md) (code audit #2),
[security-audit-code-3.md](security-audit-code-3.md) (code audit #3) and
[security-audit-code-4.md](security-audit-code-4.md) (code audit #4);
final audit before real money: [security-audit-final.md](security-audit-final.md);
operator runbook for launch: [launch-controls.md](launch-controls.md)

UI: [apps/checkout/README.md](../apps/checkout/README.md) describes the hosted
checkout and merchant dashboard and what differs from the design and why;
screenshots of every shopper state and each dashboard screen are in [ui/](ui/)
(regenerate with `node apps/checkout/scripts/screenshots.mjs`).
