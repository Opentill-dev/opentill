# ADR 0012: Returning the shopper to the shop (`checkout.redirectURL`)

Status: accepted (addresses the open redirect part of ADDR-04).

## Context

BTCPay-style shop software creates an invoice with `checkout.redirectURL`, the page the shopper should see after
paying, and sometimes `redirectAutomatically`. The hosted checkout ignored both. Honouring them means a
merchant-chosen address decides where a payer's browser goes, which is the scenario ADDR-04 names: a leaked API key
creates invoices whose return address is a phishing page ("payment failed, pay again here"). The audit's remedy is to
allow only https addresses on a per-store list of sites that the merchant set.

## Decision

- **A per-store list of allowed sites** (`stores.redirect_origins`, JSON, at most 10 entries, each `https://host`
  or `https://host:port`). It starts empty: nothing is accepted until an owner adds a site. Matching is by exact
  origin, never by suffix or parent domain.
- **Only a signed-in owner changes the list**, with a strong step-up (passkey or recovery code), like webhooks and the
  wallet. API keys can read it but get `403 dashboard-required` on a change, so a leaked key cannot widen it.
  Every change is audit-logged (`checkout_redirects_changed`) and emailed to every owner with what was added and
  removed. The update only applies over the list that was read (`409 conflict` otherwise), so two owners editing at
  once cannot overwrite each other and the audit row and email describe exactly the change that was made.
- **Creation refuses what the list does not allow**: `422 validation-error` for a malformed address (https, no
  credentials, public host name, at most 2000 characters, no spaces or control characters) and
  `422 redirect-url-not-allowed` for a well-formed one whose site is not listed. The refusal is loud on purpose: a
  silent drop would hide a misconfigured shop until the shopper is stranded on the checkout page.
- **The invoice keeps the URL it was created with; the shopper status checks it again against the store's current list
  and re-validates it** on every read. Removing a site stops the return for invoices already created, and a row
  whose URL today's rules refuse (written by hand, or under an older rule) is never returned.
- **What the page does with it**: a "Return to <host>" link, shown only when nothing is left to pay, with
  `rel="noopener noreferrer"` (the page already sends `no-referrer`, so the shop does not learn the invoice link).
  An automatic return happens only when the invoice asked for it and only after the payment *settled*, five seconds
  after, with a "Stay on this page" button. The late, partial, reorged, expired and invalid notices never move the
  shopper. The page validates the address again before linking or navigating, so a bad answer from the API cannot
  become a link.
- **No script, form or request is added**: the CSP is unchanged (a link and a top-level navigation need nothing from
  it) and nothing is sent from the checkout page to the shop.

## Consequences

- A shop that sends `checkout.redirectURL` on every invoice (BTCPay-style plugins do) is refused until an owner adds
  its site. The error names the site and where to add it; deployment.md says so for the upgrade.
- The return address is as visible as the invoice link: the status route carries it to whoever holds the link.
  Shops must not put a secret in it (the guide says so).
- A compromised owner session with a strong step-up can still add a site. That is the same trust boundary as the
  wallet, and the email to every owner is the detection.
- Migration 0017 is additive (three columns with defaults); the code before it never reads them.

## Not done

- Wildcard or suffix matching (`*.example.com`): every entry is one exact origin.
- Redirecting for any state other than the links above, and an unlisted `http` development site: use a test shop on
  https.
