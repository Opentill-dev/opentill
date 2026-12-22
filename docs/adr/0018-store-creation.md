# ADR 0018: Adding a store from the dashboard

Status: accepted (owner decision, December 2026)

## Context

One deployment can hold several stores, each with its own wallet, API keys and webhooks, and the dashboard can switch
between them. Until now only the operator could create one (`scripts/provision.mjs` and SQL against the live
database). A merchant with two shops needs two stores: sharing one mixes the money, the checkout name and the webhooks.

## Decision

- `POST /account/stores` `{ name, currency }`. Session only (an API key cannot reach it), CSRF-checked, with a strong
  step-up: a passkey or recovery code, never an email link.
- Only someone who **already owns a store** on the deployment may add one. A viewer, or a user without a store, may not:
  the operator still decides who is a merchant here.
- An owner with a store **paused by the operator** may not, or a new store would be a way round the pause.
- At most 10 owned stores per account, checked again inside the INSERT so that parallel requests cannot pass it. There is
  no delete route, so repeated calls cannot fill the database.
- The name is one line of 1 to 60 characters without control, bidi, zero-width or blank characters, and differs from the names of
  the owner's other stores. The currency is BTC or one the deployment prices (`RATE_CURRENCIES`).
- The store starts with no wallet, key or webhook, so it cannot take a payment. Connecting a wallet keeps its own checks,
  including the refusal of an account that another store uses.
- Settings start at the schema defaults, except the confirmations: the dashboard cannot change them, so the new store takes
  the highest value among the owner's stores, and never less than 2.
- Audit-logged (`store_created`) and emailed to the owner.
- `STORE_CREATION_ENABLED = "false"` turns it off. It is on by default, because most deployments serve their own operator.

## Consequences

- No migration: the tables already hold several stores per user.
- A stolen session cannot create a store unless a passkey or recovery code confirmed it in the last 5 minutes, and a store
  it made would touch no existing store, wallet or key.
- A pause (`stores.disabled`) covers one store. To pause a merchant, pause every store they own.
- An operator who hosts other merchants should decide on the switch before deploying this version.
- Renaming, deleting or changing the currency of a store, and inviting members, still need the operator.
