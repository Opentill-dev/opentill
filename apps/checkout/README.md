# checkout

The hosted shopper checkout and the merchant dashboard. Plain TypeScript built
with esbuild (no framework); the output in `dist/` is served by the worker as
static assets (`[assets]` in `apps/worker/wrangler.toml`).

```
npm run build -w @opentill/checkout    # dist/: pages, /static scripts, styles, fonts, _headers
npm test -w @opentill/checkout         # unit tests + jsdom page tests
npm run typecheck -w @opentill/checkout
node apps/checkout/scripts/screenshots.mjs   # real-browser run, writes docs/ui/*.png (needs Chrome)
SHOTS=checkout-pay,dashboard-invoices node apps/checkout/scripts/screenshots.mjs   # only some
```

The root `npm run build` builds this workspace before the worker (the worker's
dry-run deploy reads `dist/`).

## Design

Tokens are in `public/base.css`:
background `#F4F6F5`, surfaces white with a 20 px radius and a subtle shadow,
text `#14201D`, muted `#5A6763`, one accent (deep teal `#0B6B5C`, hover
`#074D42`), chips `#E3ECE9`; Inter for the interface, Space Grotesk for amounts
and headings, JetBrains Mono for addresses, sats and ids. Status colours are
used only in pills and notices. The dark palette is derived from the same hues
(`prefers-color-scheme: dark`).

Two choices are deliberate: the checkout is **on-chain only** (ADR 0006), and the
**address is not shown on load** (ADR 0008). The shopper chooses to pay, and the
address is revealed after Turnstile.

## Fonts

Inter, Space Grotesk and JetBrains Mono are self-hosted (Latin subset, WOFF2),
copied at build from the `@fontsource` packages into `dist/static/fonts/`,
declared in `public/fonts.css`. All three are under the SIL Open Font License
1.1; the license texts are in [`fonts/`](fonts/) and are shipped next to the
font files. No font is requested from a third party; the page CSP has
`font-src 'self'`.

## Shopper checkout: `/i/:invoiceId`

The `checkoutLink` of every Greenfield invoice is `${PUBLIC_BASE_URL}/i/<id>`.
The worker serves the page there (`apps/worker/src/pages.ts`) with a strict CSP
(no inline script or style; fonts from `'self'`; Turnstile is the only third
party), `no-referrer` (the link is a capability), `no-store` and
`X-Frame-Options: DENY`, and puts the network and the public Turnstile site key
in `<meta name="opentill-config">`.

- Header, big amount (fiat, or BTC for a BTC/SATS invoice) with the sats and BTC
  line, and a countdown on the server's clock with the "price is locked" note.
- Lazy address (ADR 0008): nothing is revealed until the shopper chooses
  "Show payment address"; then Turnstile (`checkout-onchain`) runs and
  `POST /checkout/:id/onchain` returns the address. The QR card shows the BIP21
  URI as a QR code (`src/shared/qr.ts`, own encoder, tested against a reference
  encoder and a decoder), copy rows for the address and the amount, "Open in
  wallet" and "Copy payment link". A reload in the same tab keeps the address
  (sessionStorage) so the check is not repeated.
- Wrong-network guard: an address that does not look like the deployment's
  network, or a BIP21 link that does not match its own address and amount, is
  never rendered, copied or encoded; the shopper is told not to pay.
- Live status by polling `GET /checkout/:id/status` with backoff (5 s while
  waiting, slower later, exponential with jitter on errors, honours
  `Retry-After`, slower in a hidden tab). The status line (an `aria-live`
  region) and the step track read Waiting, In mempool, Confirming n/m, Paid;
  the paid card follows CheckoutPaid. Underpaid shows the remaining amount and
  the same address (after the check again on a reload). Expired, a payment
  after expiry, an expired partial payment, a reorged payment under review
  (neutral wording: do not pay again) and Invalid are tinted notices; none ever
  says "paid".
- **Payments unavailable**: `503 service-unavailable` (the `MAINTENANCE` kill
  switch or a store the operator disabled, REV-36), `429 onchain-unavailable`
  (no address can be issued) and `409 no-payment-method` all show the same calm
  card: nothing was charged, try again later or choose another way to pay. The
  shopper never learns which (REV-24). An amount above the store's cap is
  refused when the shop creates the invoice, so a shopper never sees it.
  Other errors (rate limit, bot check, network) are inline with a retry.
- Accessible and responsive: mobile first (a 440 px column centred on wider
  screens), light and dark, `aria-live` status, labelled copy buttons, keyboard
  operable, skip link, focus moved to the unavailable card, reduced motion. All
  text is in `src/shared/i18n.ts` (English; add a catalogue with the same keys
  for another language).

### Public status route

`GET /checkout/:invoiceId/status` returns an allow-list (`checkout-status.ts`):
status, quoted amount and currency, sats/BTC amount, paid and due, confirmations
and required, expiry and the server clock, and flags `addressAssigned`,
`paidLate`, `paidPartial`, `paymentReorged`. Never the address, store (name or
id), wallet, index, ledger, metadata, review reason, launch-control state or
gap-limit state; this UI work did not change it. Protection: the invoice id is
a random UUIDv4 (the capability; 122 bits); the same 404 for malformed and
unknown ids; rate limited per IP with its own counter
(`CHECKOUT_STATUS_RATE_LIMIT_PER_IP`, 120/min, fails open); it never assigns an
address; `Cache-Control: no-store`. Rate limiting is per IP, so many shoppers
behind one NAT share it: raise the limit if that matters.

## Merchant dashboard: `/dashboard`

Signed in with a session (ADR 0011). The page never holds a credential: the
session is an HttpOnly, `SameSite=Strict`, `__Host-` cookie; the page keeps
only the CSRF token from the last session answer, in memory, and sends it as
`X-CSRF-Token` on every write. All calls go to this origin, `/auth/*`,
`/account/*` and `/session/v1/stores/:id/*` (the same handlers as the
Greenfield `/api/v1` routes, plus the session-only wallet, API key and activity
routes). API keys are for plugins and scripts only; the page has no API-key
mode any more.

- **Sign-in**: "Sign in with a passkey" (`@simplewebauthn/browser`, bundled, no
  CDN) or "Email me a link"; both run Turnstile first (actions `sign-in`,
  `email-link`). The answer to an email request is the same for any address.
  An email link arrives as `/dashboard#link=<token>`: the page removes it from
  the address bar before POSTing it to `/auth/magic-link/consume` (the server
  also checks the browser nonce cookie). A user without a passkey is asked to
  add one ("Add a passkey" / "Not now").
- **Step-up**: when the server answers `403 step-up-required`, the "Confirm it
  is you" dialog opens (passkey, or a recovery code) and the request is retried
  once. When the server says `strong: true` (wallet, webhooks, API keys,
  recovery codes) an email link is never offered: a user without a passkey is
  told to add one first. The email link is offered only to enrol the first
  passkey. `403 new-factor-hold` (the passkey or recovery codes used are
  younger than `NEW_FACTOR_HOLD_HOURS`) opens the same dialog with the server's
  reason and the time, and asks for an older one; if the hold remains after one
  retry the message is shown and nothing loops. Security and Wallet show a
  banner while the current session's factor is held. `401` returns to sign-in;
  a stale CSRF token (another tab rotated the session) is refreshed once.
- **"This was not me"**: the link in the passkey-added and new-recovery-codes
  mails is `/dashboard#notme=<token>`. The page takes the token out of the
  address bar, sends nothing, and shows what will happen; only the button sends
  one `POST /auth/not-me`. It works without a session and only removes access.
- **Store switcher** when the user belongs to several stores; the role (owner
  or viewer) is shown under the store name. Viewers get no write controls
  (the server refuses them anyway) and no Activity or API keys.
- **Wallet**: no wallet yet: paste an xpub, zpub or descriptor (a private key
  is refused in the page), compare the first address ("Does this match the
  first receive address in your wallet?"; a bare xpub lists one address per
  type to pick from), then connect. A wallet: its first address, type and
  fingerprint, and "Change wallet", which files a change request. A pending
  request shows the exact one-line text to sign with the **current** wallet's
  first address, a copy button, instructions for Sparrow, Electrum, Bitcoin
  Core and hardware wallets, the signature field, "approve by email instead",
  and Cancel. An approved request shows the cooldown banner (time left, when,
  how it was approved, the old and new first address) and Cancel (two clicks).
  Below: the wallet gap limit. "Which wallet do you use?" pre-fills the field
  and says what to do in that wallet; only "Save gap limit" saves.
- **Activity** (owners): the store's audit log in words, newest first, 50 at a
  time.
- **Settings**: invoice limits; the account (email, store, role, session
  expiry, sign out). **Security**: passkeys (add, rename, remove; device-bound
  or synced), recovery codes (count; a new set is shown once with a copy
  button), sessions (browser, method, last active; sign one out) and "Sign out
  everywhere". **API keys** (owners): list with prefix, permissions, creator
  and last use; create (name and permissions; shown once with a copy button);
  revoke (two clicks).

- **Invoices** (`GET .../invoices`, `canviewinvoices`): table
  with short id and order id, creation time, amount and BTC paid, and a status
  pill for every Greenfield status and additional status (Underpaid, Paid late
  / Partial / Reorged with "review", Marked, Overpaid). Filters: status
  (server side), "Needs review" (expired with money, on the page), creation
  date (Today, 7 days, 30 days), and a search over the loaded page by id, order
  id or amount; a full invoice id typed in opens it from the server. Pages of
  50. The detail drawer shows the details, the on-chain payment
  (`GET .../payment-methods`, which never assigns an address), metadata as
  text, and for an invoice in review the reason and Mark Settled / Mark Invalid
  (`canmanageinvoicestatus`), each needing a second click.
- **Webhooks** (`GET/POST .../webhooks`, `PUT .../webhooks/:id`): list with
  events and status; add or edit (URL, all events or a selection, enabled);
  the signing secret is shown once after creation; disable needs a second click
  and shows the server's warning (events are not queued while disabled).
  Creating or changing a webhook needs a passkey or recovery code and emails
  every owner.
  Deliveries per webhook with counts and a status filter, and Redeliver for
  anything not delivered.
- **Settings** (`GET/PUT .../limits`): the largest invoice (sats and BTC), the
  operator's ceiling, the store's confirmations and the amount tiers, the edit
  form for the cap (owners); what is not available yet.

## Screenshots

`docs/ui/` (shopper: every state, mobile light and dark, desktop; dashboard:
sign-in, email sent, first-run passkey, invoices light/dark/mobile, a review in
the drawer, wallet connect, choices, connected, change pending (the challenge),
cooldown, the viewer's cooldown, step-up dialog, the new-factor hold (Security banner and dialog), "this was not me" (ask and done), webhooks, settings, security,
API keys, activity), made by `scripts/screenshots.mjs` against
`scripts/preview-server.ts`, a stand-in worker that sends the real page headers
and serves sample data. The script fails on any console error or CSP violation.
