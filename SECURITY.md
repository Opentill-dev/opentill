# Security policy

Opentill 1.0 (release candidate) is meant for **capped use**. It has had seven AI-assisted reviews
(all published in `docs/`) but no independent human audit, and some findings
are only partly fixed (see the [changelog](CHANGELOG.md#known-limitations)).
Use hard invoice caps and a wallet account used for nothing else. Reports are
very welcome and are taken seriously.

## Supported versions

There is no tagged release yet: only `main` is supported, and fixes land there.
From `v1.0.0`, the latest 1.x release receives security fixes.

## Reporting a vulnerability

Please report privately through **GitHub private vulnerability reporting**:
[Report a vulnerability](https://github.com/opentill-dev/opentill/security/advisories/new)
(the repository's **Security** tab). We aim to reply within 7 days.
Do not open a public issue, discussion or pull request for a security problem.

Include what you can: the affected component and commit, steps to reproduce or a
proof of concept, the impact you expect, and any suggested fix. You will get an
acknowledgement as soon as a maintainer sees it, and we will keep you updated
while we investigate and fix. We will agree a disclosure date with you and
credit you in the advisory unless you prefer not to be named.

## Scope

In scope: the code in this repository.

- `apps/worker`: the Cloudflare Worker (API, Durable Objects, migrations,
  cron and queue handlers, webhooks).
- `apps/checkout`: the hosted shopper checkout and the merchant dashboard.
- `packages/core`: descriptors and address derivation, the invoice state
  machine, the address allocator, chain-data clients, the payment ledger,
  two-source agreement and header-chain verification.
- `scripts/`: provisioning and preflight.

Examples of what matters most: anything that could credit a payment that
did not happen or credit it to the wrong invoice, reuse an address,
accept spending key material, bypass sign-in or API key permissions,
change a store's wallet without authorization, forge or replay webhooks,
or leak invoice or store data through the public routes.

Out of scope: third-party services (Cloudflare, mempool.space, Blockstream
Esplora, Turnstile) and their own vulnerabilities, deployments run by other
people, denial of service by volume, social engineering, and findings that need
a compromised operator account or machine. Known issues already listed in the
audit reports in [`docs/`](docs/) (security-audit*.md) are not new findings
unless you show a new impact.

## Safe harbour

We will not pursue or support legal action against anyone who, in good faith,
researches and reports a vulnerability under this policy: who avoids privacy
violations, destruction of data and disruption of service, tests only against
their own deployment or test networks (testnet, signet or regtest) and their own
stores and wallets, does not access or keep other people's data beyond what is
needed to show the problem, and gives us reasonable time to fix it before
disclosure. If in doubt, ask first through the private report.

## Bounty

There is no bug bounty programme, and no reward is promised. We will credit
reporters who want to be credited.
