# Contributing

Thanks for helping. The maintainer is **MrCryptHODL**. The project handles other people's
money once deployed and is not yet independently audited, so changes are reviewed with care: small, focused pull
requests with tests are the fastest way in.

- Questions and ideas: open an issue (use the templates).
- Security problems: **do not** open a public issue; see [SECURITY.md](SECURITY.md).
- Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Development setup

Use **Node 22.12 or later** (`.nvmrc`, `engines`): the worker tests run D1 on
`node:sqlite` (22.5+) and `npm run build` runs `wrangler`, which needs 22.12+.

```sh
npm install
npm run typecheck                    # all workspaces
npm test                             # all workspaces + scripts
npm test -w @opentill/core           # pure TypeScript core
npm test -w @opentill/worker         # Hono app + Durable Objects against node:sqlite
npm test -w @opentill/checkout       # checkout and dashboard (unit + jsdom)
npm run build                        # checkout assets, then a worker dry-run deploy
npm run dev                          # wrangler dev for apps/worker
```

UI screenshots in `docs/ui/` are made with
`node apps/checkout/scripts/screenshots.mjs` (needs Chrome); regenerate the ones
your change affects.

Repository layout and design principles: [docs/architecture.md](docs/architecture.md).

## What a good change looks like

- **Tests.** New behaviour comes with tests; a bug fix comes with a test that
  failed before it. Core logic goes in `packages/core` and stays pure.
- **Security-relevant changes** (anything touching keys or descriptors, address
  allocation, chain verification, invoice state, webhooks, rate limits or the
  public routes) explain the threat they address or could introduce. Decisions
  that change the design get an ADR in `docs/adr/` (next free number).
- **Docs.** Update the integrator guide, deployment or operations runbooks when
  behaviour, routes, bindings or migrations change. Migrations are append-only.
- **No new third-party runtime services** without discussion: the checkout's
  only third party is Turnstile, and the CSP is strict on purpose.
- **Watch-only stays watch-only.** Changes that would make the service hold
  spending keys or funds will not be accepted.

## Commits and pull requests

- Commit subjects are short and imperative and may start with the area, for
  example `Worker: ...`, `Checkout: ...`, `Core: ...`, `docs: ...`, or an audit
  id (`REV-37: ...`). Explain the why in the body.
- Keep pull requests to one concern; rebase on `main` before asking for review.
- CI (typecheck, tests, build) must pass. Fill in the pull request template.

## License

Opentill is licensed [AGPL-3.0-only](LICENSE). This project does not use a Developer
Certificate of Origin: a pull request needs no `Signed-off-by` line.

The code samples in the [integrator guide](docs/integrator-guide.md) are also
offered under the Zero-Clause BSD licence, so integrators can copy them.

## Contributor License Agreement

The project is licensed AGPL-3.0-only, and what you submit to it is offered under that licence. The maintainer also plans a paid hosted service built on it, and may ship the same code under a commercial license. A Contributor License Agreement is what makes that possible without taking your copyright. The CLA promises that released contributions stay available under AGPL-3.0 or another OSI-approved licence ([CLA.md](CLA.md), section 5). You keep the copyright in what you write. You grant the maintainer a copyright and patent license that includes relicensing and sublicensing, including under proprietary and commercial terms. People who receive the public project still receive it under the AGPL. The text is [CLA.md](CLA.md).

[CLA.md](CLA.md) is a draft. It is pending legal review and is not in force until the maintainer removes the draft notice. The CLA Assistant check stays skipped until the maintainer switches it on, so no pull request is blocked on it yet. A signature posted while that notice is up is not treated as binding. If review changes the text, you sign the revised agreement.

When the agreement is in force, sign on the pull request by commenting this phrase and nothing else:

```text
I have read the CLA Document and I hereby sign the CLA
```

The comment has to match exactly. The workflow stores the signature in `signatures/cla.json` on the branch `cla-signatures`. To run the check again, comment `recheck`.

These accounts are not asked to sign: `dependabot[bot]`, `github-actions[bot]`, `MrCryptHODL` and `1hodlclub`. `MrCryptHODL` and `1hodlclub` are both accounts of the maintainer. The repository belongs to the `opentill-dev` organization. If the maintainer uses another GitHub login, that login is added to the allowlist in [`.github/workflows/cla.yml`](.github/workflows/cla.yml).

If you are contributing for an employer or another organization, read the entity section of [CLA.md](CLA.md) before you post the phrase. The signature comment stays the exact phrase above. Put the entity's legal name, and that you are allowed to bind it, in the pull request description.
