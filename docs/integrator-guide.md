# Integrator guide

For merchants and developers connecting a shop, POS or plugin to an Opentill
deployment. The API is a **subset of BTCPay Server's Greenfield API**, so
BTCPay-style plugins mostly work, with the differences listed below. Operators
see [deployment.md](deployment.md) and [operations.md](operations.md).

Opentill is **watch-only and on-chain only** (v0): it never holds funds or
spending keys, so refunds and payouts are done from your own wallet, and
Lightning is not available. Everything below is derived from the code at
`574de6e`.

Conventions: `$BASE` is the deployment's public URL, `$STORE` your store id,
`$KEY` an API key. Errors are JSON `{ "code": "...", "message": "..." }`.
A request body may be up to 64 KB (`413 payload-too-large`).

**Code samples licence.** Opentill is AGPL-3.0-only. You may also use the code
samples in this guide under the Zero-Clause BSD licence, so you can copy them
into your own software without conditions:

> Permission to use, copy, modify, and/or distribute this software for any
> purpose with or without fee is hereby granted.
>
> THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
> REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
> AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
> INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
> LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
> OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
> PERFORMANCE OF THIS SOFTWARE.

## 1. API keys and permissions

An operator issues API keys (there is no self-service route yet). A key belongs
to **one store**; send it as `Authorization: token <key>`. A missing or
malformed header is `401 unauthenticated`; an unknown, revoked or other-store
key is `403 unauthorized`; a valid key without the needed permission is
`403 missing-permission`.

Permissions use BTCPay's names. A permission includes the ones under it:

```
unrestricted
 └─ btcpay.store.canmodifystoresettings
     ├─ btcpay.store.canviewstoresettings ── btcpay.store.canviewinvoices
     └─ btcpay.store.canmodifyinvoices
         ├─ btcpay.store.cancreateinvoice
         ├─ btcpay.store.canmanageinvoicestatus ── btcpay.store.canviewinvoices
         └─ btcpay.store.canviewinvoices
```

A permission may be scoped to a store (`btcpay.store.canviewinvoices:<storeId>`);
a scope for another store grants nothing. Malformed permissions grant nothing.
Give each key the least it needs:

| Route | Needs |
|---|---|
| `GET /api/v1/api-keys/current` | any valid key (see "Checking the connection" below) |
| `GET /api/v1/stores/:storeId` | `canviewinvoices` (id, name and default currency only) |
| `POST /api/v1/stores/:storeId/invoices` | `cancreateinvoice` |
| `GET /api/v1/stores/:storeId/invoices` (list, see below) | `canviewinvoices` |
| `GET .../invoices/:invoiceId` | `canviewinvoices` |
| `GET .../invoices/:invoiceId/payment-methods` | `canviewinvoices` (never assigns an address) |
| `POST .../invoices/:invoiceId/payment-methods/BTC-CHAIN/activate` | **`canmodifyinvoices`** (see section 4) |
| `POST .../invoices/:invoiceId/status` | `canmanageinvoicestatus` |
| `POST .../invoices/:invoiceId/approve`, `.../decline` | **not available to API keys** (`403 dashboard-required`): deciding a held invoice is a dashboard action that needs a passkey or recovery code (see "Held invoices") |
| `GET .../invoice-approval` | `canviewstoresettings` (whether the store holds new invoices, the hold hours, how many are waiting) |
| `PUT .../invoice-approval` | **not available to API keys** (`403 dashboard-required`) |
| `GET .../checkout-redirects` | `canviewstoresettings` (the sites an invoice's `checkout.redirectURL` may use) |
| `PUT .../checkout-redirects` | **not available to API keys** (`403 dashboard-required`): the list is a dashboard action that needs a passkey or recovery code |
| `GET .../wallet-gap-limit` | `canviewstoresettings` |
| `PUT .../wallet-gap-limit` | `canmodifystoresettings` |
| `GET .../webhooks`, `GET .../webhooks/:webhookId` | `canviewstoresettings` |
| `POST .../webhooks` | `canmodifystoresettings` (every owner is emailed) |
| `PUT .../webhooks/:webhookId` | **not available to API keys** (`403 dashboard-required`): changing, redirecting or disabling a webhook is a dashboard action that needs a passkey or recovery code |
| `GET .../webhooks/:webhookId/deliveries` | `canviewstoresettings` |
| `POST .../webhooks/:webhookId/deliveries/:deliveryId/redeliver` | `canmodifystoresettings` |

### Checking the connection

A shop that connects to a BTCPay-style server usually tests the connection with
two reads, and both exist here:

```sh
curl -s "$BASE/api/v1/api-keys/current" -H "Authorization: token $KEY"
# -> { "label": "Shop", "permissions": ["btcpay.store.cancreateinvoice:<storeId>", ...] }

curl -s "$BASE/api/v1/stores/$STORE" -H "Authorization: token $KEY"
# -> { "id": "<storeId>", "name": "Example Shop", "defaultCurrency": "USD" }
```

`api-keys/current` is not under a store: it finds the key by its hash and answers
with the key's label and the permissions that apply to the key's own store (a
permission scoped to another store grants nothing and is not listed). The key
itself is never echoed. A missing header is `401 unauthenticated`; a wrong or
revoked key is `403 unauthorized`. The store read carries the store's identity
and nothing else, no setting, limit, wallet or webhook, so `canviewinvoices` is
enough (BTCPay's own store object carries settings and asks for more).

Keys made in the dashboard look like `otk_` followed by base64url characters, so
they can contain `_` and `-`. A shop that checks a key's format must allow them.

A typical shop plugin key: `cancreateinvoice` + `canviewinvoices` (+
`canmodifyinvoices` only if it calls `activate`). A back-office tool that
settles reviewed invoices adds `canmanageinvoicestatus`.

What no key can do, by design: change the wallet (descriptor or xpub); any
`PUT/POST/PATCH/DELETE .../payment-methods/*` is `403 forbidden`, and the wallet
routes exist only for a signed-in owner in the dashboard (`/session/v1`, ADR
0011), never for a key. Owners create and revoke keys in the dashboard
(Settings, API keys: shown once, store-scoped, choose the permissions above); an
operator can still make one with `scripts/provision.mjs`. No API key can
create a store (a signed-in owner does that in the dashboard, or the operator); webhooks are
managed with `.../webhooks` (section 5 and `docs/launch-controls.md`). Keep your
own record of invoice ids against your orders even though invoices can be listed. Not implemented, `501 not-implemented`: refunds,
payouts, pull payments, wallet transactions, Lightning.

## 2. Creating an invoice

```sh
curl -s -X POST "$BASE/api/v1/stores/$STORE/invoices" \
  -H "Authorization: token $KEY" -H "Content-Type: application/json" \
  -d '{"amount":"25.00","currency":"USD","metadata":{"orderId":"1234"},"checkout":{"expirationMinutes":30}}'
```

| Field | Rules |
|---|---|
| `amount` | required; a decimal string (or finite number) with at most 8 decimals and at most 16 integer digits; positive |
| `currency` | 3 to 5 letters, upper-cased; default is the store's currency. `BTC`, `SATS`, or a fiat code the operator prices (`RATE_CURRENCIES`) |
| `checkout.expirationMinutes` | integer 1 to 1440; default is the store's setting (15 when unset) |
| `checkout.redirectURL` | optional https address of your shop's page for after payment (at most 2000 characters, no credentials, a public host name). **Refused unless its site is on the store's list of return addresses** (see below); `422 redirect-url-not-allowed` otherwise |
| `checkout.redirectAutomatically` | optional `true` to send the shopper there by itself after the payment settles; default `false` (a link only) |
| `metadata` | JSON object, at most 4096 bytes serialized; returned unchanged in webhooks, so put your order id here |

**Return address.** With `checkout.redirectURL` the hosted checkout shows a
"Return to <host>" link once there is nothing left to pay (payment seen,
confirming, paid, expired or invalid), never while the shopper may still pay.
With `checkout.redirectAutomatically: true` a *paid* invoice also leads there by
itself after 5 seconds, which the shopper can stop; no other state moves the
shopper, so a "payment late" or "expired" notice is always read first. A
payer must not be sent to a page the merchant never meant (ADDR-04), so an
invoice may carry a return address only on a site an **owner** added in the
dashboard (Settings, Return addresses; `https://host` or `https://host:port`, up
to 10; changing the list needs a passkey or recovery code, is audit-logged and
emails every owner). The match is exact: `https://shop.example.com` does not allow
`https://www.shop.example.com`, another port or `http`. The list starts empty, so a
shop that always sends `checkout.redirectURL` is refused until its site is added.
`GET .../checkout-redirects` shows the list (`{ "origins": [...], "max": 10 }`).
Removing a site stops the return at once, also for invoices already created
(the checkout checks the current list each time). The address is visible to
whoever holds the invoice link, so do not put anything in it that they must not
see. The invoice response does not repeat it.

### Held invoices (manual approval)

A store can hold new invoices until an **owner** approves or declines each one in the dashboard (Settings, Invoice
approval; the hold is 72 hours by default, 1 to 720). It is for shops that cannot quote a final price when the order
is placed, for instance because shipping is added later. It is off by default and an owner turns it on; every owner is
emailed when it changes.

- **Creating** works as always and returns an invoice with `status: "New"` and an extra field
  `approval: { "status": "pending", "requestedAmount": "49.90", "decidedTime": null }`. `expirationTime` is the end of the
  hold. The invoice has **no address** and cannot be paid: the shopper's checkout shows "Waiting for the shop to confirm
  your order", and `activate` returns the payment method with `activated: false`. Do not fulfil it: wait for an event.
- **Approving** (owner, dashboard) may change the amount, in the invoice's currency. The amount is re-priced at that
  moment's rate and checked against the store's limit, the time to pay (the `checkout.expirationMinutes` you asked for)
  starts then, and you get **`InvoiceApproved`** with `amountChanged`. Read the invoice back: `amount` and
  `expirationTime` are the approved ones. From then on it is an ordinary invoice.
- **Declining** makes it `Invalid` (`additionalStatus: "Marked"`, `approval.status: "declined"`) and sends
  `InvoiceInvalid` with `manuallyMarked: true` and `declined: true`. Cancel the order.
- **Nobody decides**: at the end of the hold it becomes `Expired` (`approval.status: "expired"`, `InvoiceExpired`).
- `GET .../invoices?approval=pending` lists what is still waiting (newest first); it combines with the other filters.
- An API key cannot approve or decline, whatever its permissions: a key that could would make the gate pointless.
  A shop that wants automatic approval should leave the setting off and decide before it creates the invoice.
- Invoices already held stay held if the setting is turned off afterwards; invoices created before it was turned on are
  never held.
- Software that knows only BTCPay's Greenfield API sees an ordinary `New` invoice that is not paid, and the usual
  `InvoiceInvalid` or `InvoiceExpired` at the end. `InvoiceApproved` is new: subscribe to it, or to `*`.

The amount is converted to sats at creation (fiat uses a rate no older than 10
minutes, taken from two sources that agree within 2%; rounding is up) and must
be **between 546 sats and 21 million BTC**, and no more than the store's cap
(default **0.01 BTC**, `GET`/`PUT .../limits`); above it the answer is
`422 amount-too-large`. The cap is per invoice: enforce your own order limits too.

The response is a Greenfield invoice: `id`, `storeId`, `amount`, `currency`,
`status`, `additionalStatus`, `checkoutLink`, `createdTime`, `expirationTime`,
`monitoringExpiration`, `paidAmount`, `availableStatusesForManualMarking`,
`derivationIndex`, `metadata`. **A new invoice has no address yet**
(`derivationIndex: null`): creating an invoice reserves nothing (ADR 0008). The
address is assigned when the shopper reveals it on the hosted checkout, or when
your integration calls `activate`.

Errors: `422 validation-error` (the message says what), `422 rate-unavailable`
(no fresh rate for that fiat currency; BTC and SATS still work),
`404 store-not-found`, `429 rate-limited` with `Retry-After` (default 30 per
minute per key and 60 per minute per store; operators tune it).

### Listing invoices

`GET /api/v1/stores/:storeId/invoices` (Greenfield-compatible, `canviewinvoices`)
returns an array of the same invoice objects as `GET .../invoices/:invoiceId`,
newest first. Query parameters:

| Parameter | Meaning |
|---|---|
| `status` | repeatable: `New` (includes underpaid, `additionalStatus: PaidPartial`), `Processing`, `Settled`, `Expired`, `Invalid`; anything else is `422` |
| `orderId` | repeatable, up to 10 values of 1 to 256 characters: only invoices whose `metadata.orderId` is exactly that text (case matters). The order id is a string, or a whole number up to 9007199254740991 (2^53 - 1, it matches its decimal text); a decimal, a boolean or a larger number has no order id and never matches, so **send order ids as strings**. More values are alternatives; it combines with the other filters (all must hold) |
| `take` | page size, 1 to 100, default 50 |
| `skip` | offset, 0 to 10000 (narrow the dates to go further back) |
| `startDate`, `endDate` | unix seconds, inclusive, on the creation time |

```sh
curl -s "$BASE/api/v1/stores/$STORE/invoices?status=Expired&take=20" -H "Authorization: token $KEY"
curl -s "$BASE/api/v1/stores/$STORE/invoices?orderId=1234" -H "Authorization: token $KEY"   # the invoices of one order
```

The status filter uses the copy of the status in the database, which the
invoice's outbox keeps in step; it can trail the invoice object by a moment,
while every returned object is read from the invoice itself. The route is
limited per API key (`429 rate-limited` with `Retry-After`). Listing never
assigns an address.

## 3. Getting the payment address

Either send the shopper to `checkoutLink` (the hosted checkout reveals the
address behind a bot check), or, server to server:

```sh
curl -s "$BASE/api/v1/stores/$STORE/invoices/$ID/payment-methods" -H "Authorization: token $KEY"
# -> [{ "paymentMethodId":"BTC-CHAIN", "destination": null, "activated": false, ... }]

curl -s -X POST "$BASE/api/v1/stores/$STORE/invoices/$ID/payment-methods/BTC-CHAIN/activate" \
  -H "Authorization: token $KEY"
# -> [{ "destination":"bc1q...", "paymentLink":"bitcoin:bc1q...?amount=0.0005", "activated": true,
#        "additionalData": { "keyPath": "0/17" }, ... }]
```

Reading payment methods never assigns an address (REV-07), so a reporting key
cannot spend an index. `activate` is idempotent per invoice (the same address
comes back on repeat calls) and, if the invoice is no longer payable (expired, settled),
returns the payment method as it is (no new address, `200`). `derivationIndex` and `keyPath` let you verify the address
against your wallet.

## 4. Behaviour changes to know about

- **Dashboard-only settings, never API keys:** the automatic reveal (`PUT .../auto-reveal`) and the checkout look
  (`PUT .../branding`) are refused for an API key with `403 dashboard-required`. The public shopper status
  (`GET /checkout/:invoiceId/status`) now also carries `branding.name` (the store's name) and, when set, a colour and a
  logo flag, plus `autoReveal: true` when the store allows the click-free reveal. A merchant dashboard can also create
  invoices (`POST /session/v1/stores/:id/invoices`, an owner), with the same handler as the API route.

- **`activate` now needs `canmodifyinvoices`** (it spends a derivation index).
  Before, `canviewinvoices` was enough, as in BTCPay's swagger. A key with only
  view or create permissions now gets `403 missing-permission` there. Either add
  `canmodifyinvoices` to that key (it also includes view, create and status
  marking, so prefer a dedicated key) or let the shopper use the hosted checkout.
- **`GET payment-methods` no longer assigns an address.** An integration that
  reads `destination` right after creating an invoice sees `null` and
  `activated: false` until checkout or `activate` runs.
- **The public checkout's refusals are generic** (REV-24), see section 7.
- **`InvoicePaymentReorged`** is a new webhook event, and an `Expired` invoice
  with `additionalStatus: "PaymentReorged"` may already have been paid, see
  sections 5 and 8.

Invoices created from a store's public shop page (`/shop/<slug>`) carry `metadata.source = "shop"` and `metadata.itemDesc` (the item name). Invoices paid through a payment request (`/pay/<id>`) carry `metadata.source = "payment-request"`, `metadata.paymentRequestId` and `metadata.itemDesc` (the title). They appear in the API and webhooks like any other invoice; filter on `metadata.source` if you want to treat them separately.

## 5. Webhooks

An operator registers webhooks (URL, secret, event filter; default all events).
Each committed invoice event is delivered to every enabled webhook of the store
that subscribes to it. URLs must be `https` with a public hostname (no IP
literals, localhost or credentials); redirects are **not** followed; timeout
10 s; any `2xx` is success.

### Events

| `type` | When | Extra fields |
|---|---|---|
| `InvoiceReceivedPayment` | more payment arrived | `afterExpiration`, `paymentMethodId: "BTC-CHAIN"` |
| `InvoiceProcessing` | payment seen and confirming | `overPaid` |
| `InvoiceSettled` | settled, or the merchant marked it Settled | `manuallyMarked`, `overPaid` |
| `InvoiceExpired` | expired, up to about 90 s after `expirationTime`: a payment first seen in the minute after it still counts as on time, so until then the invoice reads `New` (no address is revealed after `expirationTime`) | `partiallyPaid` |
| **`InvoicePaymentReorged`** | a **Settled** invoice's payment block left the best chain and the invoice is waiting for your review | `reviewRequired: true`, `partiallyPaid` |
| `InvoiceInvalid` | invalid, or the merchant marked it Invalid or declined it | `manuallyMarked`, and `declined: true` when the merchant declined a held invoice |
| `InvoiceApproved` | the merchant approved a held invoice (see "Held invoices"); it can be paid now | `amountChanged` |

`InvoicePaymentReorged` is sent **instead of** `InvoiceExpired` in that case: the
invoice was paid, you may already have shipped, and the order must not look
cancelled. BTCPay has no Settled-to-Expired edge, so plugins that only know
BTCPay events ignore it (they see no change); subscribe to it, or to `*`, and
treat it as "hold this order for review". Your decision then arrives as
`InvoiceSettled` (`manuallyMarked: true`) or `InvoiceInvalid`.

**Store events** (ADR 0011). Security alerts about the store's wallet, with no
invoice. They go to every enabled webhook subscribed to them or to `*`;
BTCPay-compatible plugins ignore unknown types, but a back office should alert a
human on them:

| `type` | When | Fields |
|---|---|---|
| `StoreWalletConnected` | an owner connected the store's first wallet | `walletId`, `firstAddress`, `scriptType` |
| `StoreWalletChangeRequested` | an owner asked to change the wallet; not yet approved | `requestId`, `oldFirstAddress`, `newFirstAddress`, `approveBy` (unix s) |
| `StoreWalletChangeApproved` | approved (old wallet's signature, or email); the cooldown runs | `requestId`, `newFirstAddress`, `approvalMethod` (`signature`/`email`), `effectiveAt` (unix s) |
| `StoreWalletChangeCancelled` | an owner (or the operator) cancelled it | `requestId` |
| `StoreWalletChangeApplied` | the new wallet is now active; new invoices use it | `requestId`, `newFirstAddress`, `walletId` |

Their body has the same envelope (`deliveryId`, `webhookId`, `originalDeliveryId`,
`isRedelivery`, `type`, `timestamp`, `storeId`) and the fields above, no
`invoiceId`, `metadata` or `sequence` (the `Opentill-Sequence` header is `0`).
Signatures are the same. If your plugin checks addresses against the merchant's
descriptor (ADDR-02), `StoreWalletChangeApplied` is the moment to ask the
merchant for the new one; until then the old wallet's addresses keep coming.
While a change is open, existing webhooks cannot be edited or disabled.

Body (JSON, field names as BTCPay's `WebhookInvoice*Event`):

```json
{
  "deliveryId": "5f1c...32 hex",
  "webhookId": "…",
  "originalDeliveryId": "5f1c...",
  "isRedelivery": false,
  "type": "InvoiceSettled",
  "timestamp": 1796173473,
  "storeId": "…",
  "invoiceId": "…",
  "metadata": { "orderId": "1234" },
  "manuallyMarked": false,
  "overPaid": false,
  "sequence": 7
}
```

`timestamp` is unix **seconds** of when the transition was committed, **not**
when this request was sent. `sequence` is the invoice's state version, which
only grows.

### After an operator restores the database

If the operator restores the service's database to an earlier point, invoices created after that point disappear
from lists until your software reads each one by id (`GET /api/v1/stores/{storeId}/invoices/{invoiceId}`) or one of
its webhooks is sent; that read brings the invoice back. Invoices created by older versions come back with the
amount in BTC and empty `metadata`, and the creation time of the rebuild, so match them by invoice id, not by
`metadata.orderId` (ADR 0014).

### Headers and signatures

| Header | Value |
|---|---|
| `BTCPay-Sig` | `sha256=<hex HMAC-SHA256(secret, body)>`, BTCPay's format, over the raw body |
| `Opentill-Sig` | `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<deliveryId>.<body>")>` |
| `Opentill-Sequence` | the same number as `sequence` in the body |
| `Content-Type` | `application/json`; `User-Agent: Opentill-Webhooks` |

The key is the secret's UTF-8 bytes (not hex-decoded). The body is the **raw
request body, byte for byte**: do not parse and re-serialize before checking. In
`Opentill-Sig`, `t` equals the body's `timestamp`, and `deliveryId` is the one in
the body. Compare in constant time. Prefer `Opentill-Sig` (it binds the
timestamp and delivery id); `BTCPay-Sig` exists for plugin compatibility.

**Replay window.** Because `t` is the event's commit time, a delivery retried
for up to about 2.5 hours, and every **redelivery** (`isRedelivery: true`, any
age), carries an old `t`. A 5 minute tolerance would reject legitimate retries.
Use a window of several hours (the samples use 6 h), skip it when
`isRedelivery` is true (that field is covered by the signature once verified),
and rely on `deliveryId` de-duplication and `sequence` for replay protection.

#### TypeScript (Node 20+)

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

const MAX_AGE_SECONDS = 6 * 3600;

const hmacHex = (secret: string, data: string | Buffer): string =>
  createHmac('sha256', Buffer.from(secret, 'utf8')).update(data).digest('hex');

const safeEqual = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** `rawBody` must be the exact bytes received (use express.raw(), not express.json()). */
export function verifyOpentill(secret: string, rawBody: Buffer, headers: Record<string, string | undefined>) {
  const sig = headers['opentill-sig'];
  const m = sig && /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sig);
  if (!m) return { ok: false as const, reason: 'missing or malformed Opentill-Sig' };
  const [, t, v1] = m;
  const body = JSON.parse(rawBody.toString('utf8')); // parse only for the delivery id; the MAC covers the raw bytes
  const expected = hmacHex(secret, `${t}.${body.deliveryId}.${rawBody.toString('utf8')}`);
  if (!safeEqual(expected, v1!)) return { ok: false as const, reason: 'bad signature' };
  const age = Math.abs(Date.now() / 1000 - Number(t));
  if (!body.isRedelivery && age > MAX_AGE_SECONDS) return { ok: false as const, reason: 'timestamp outside window' };
  return { ok: true as const, body };
}

/** BTCPay-compatible check, if you only have a BTCPay-style receiver. */
export function verifyBtcpaySig(secret: string, rawBody: Buffer, header: string | undefined): boolean {
  return !!header && safeEqual(`sha256=${hmacHex(secret, rawBody)}`, header);
}

// Express: app.post('/hook', express.raw({ type: 'application/json' }), (req, res) => {
//   const r = verifyOpentill(SECRET, req.body, req.headers as Record<string, string>);
//   if (!r.ok) return res.status(400).send(r.reason);
//   handle(r.body);            // see "Ordering and de-duplication"
//   res.sendStatus(200);       // 2xx only after you have durably recorded the event
// });
```

#### Python 3

```python
import hashlib, hmac, json, re, time

MAX_AGE_SECONDS = 6 * 3600

def _mac(secret: str, data: bytes) -> str:
    return hmac.new(secret.encode("utf-8"), data, hashlib.sha256).hexdigest()

def verify_opentill(secret: str, raw_body: bytes, headers: dict):
    """raw_body: the exact bytes received (Flask: request.get_data(); not request.json)."""
    sig = headers.get("Opentill-Sig", "")
    m = re.fullmatch(r"t=(\d+),v1=([0-9a-f]{64})", sig)
    if not m:
        return None, "missing or malformed Opentill-Sig"
    t, v1 = m.group(1), m.group(2)
    body = json.loads(raw_body)
    signed = f"{t}.{body['deliveryId']}.".encode("utf-8") + raw_body
    if not hmac.compare_digest(_mac(secret, signed), v1):
        return None, "bad signature"
    if not body.get("isRedelivery") and abs(time.time() - int(t)) > MAX_AGE_SECONDS:
        return None, "timestamp outside window"
    return body, None

def verify_btcpay_sig(secret: str, raw_body: bytes, header: str) -> bool:
    return hmac.compare_digest("sha256=" + _mac(secret, raw_body), header or "")

# Flask:
# @app.post("/hook")
# def hook():
#     body, err = verify_opentill(SECRET, request.get_data(), request.headers)
#     if err: return err, 400
#     record_and_enqueue(body)   # then return 2xx
#     return "", 200
```

Both samples implement the formats exactly as the sender computes them
(`packages/core/src/webhooks.ts`); test them against a captured delivery from
staging before trusting them.

### Ordering and de-duplication

Delivery is **at-least-once** and not strictly ordered across retries.

- De-duplicate on `deliveryId` (stable for one event and one webhook, so a retry reuses it; a merchant redelivery uses a new id and sets `originalDeliveryId`).
- Per invoice, **apply only the event with the highest `sequence` you have seen** (or the `Opentill-Sequence` header) and ignore lower ones. Opentill already skips an older event once a newer one was delivered, but deliveries in flight can still cross.
- When in doubt, **re-fetch the invoice** (`GET .../invoices/:id`): its state is current even while webhooks lag. Do your fulfilment off the fetched state, not off the payload alone.
- Acknowledge with 2xx only after you have recorded the event; any other status, a timeout or a connection error is retried.

### Retries and redelivery

A failed delivery is retried by the queue with growing delays (10 s doubling up
to 1 hour), 11 attempts in total, about 2.5 hours. After that the delivery stays
**`failed`**; list and re-send it:

```sh
curl -s "$BASE/api/v1/stores/$STORE/webhooks/$WH/deliveries?status=failed&limit=100" -H "Authorization: token $KEY"
# -> { "counts": { "delivered": 120, "failed": 2 }, "deliveries": [ { "id": "...", "invoiceId": "...",
#      "type": "InvoiceSettled", "sequence": 7, "status": "failed", "attempts": 11, "httpStatus": 503, ... } ] }

curl -s -X POST "$BASE/api/v1/stores/$STORE/webhooks/$WH/deliveries/$DELIVERY/redeliver" -H "Authorization: token $KEY"
# -> { "delivered": true, "httpStatus": 200, "error": null, "deliveryId": "<new id>" }
```

A redelivery sends once, immediately, with a new `deliveryId`,
`originalDeliveryId` set to the original and `isRedelivery: true`; it ignores
ordering, so apply the `sequence` rule. Limits: 10 redeliveries per minute per
store (`429 rate-limited`, honour `Retry-After`; `503 rate-limit-unavailable`
means redelivery is switched off), `404 delivery-not-found`, `409
webhook-disabled`, and `409 delivery-not-redeliverable` for deliveries from before
the payload was stored. The newest 500 failed deliveries per webhook are kept.
**Reconcile by `GET`ing any open invoice** after an outage of your receiver.

## 6. Invoice states

`status` and `additionalStatus` are the Greenfield values; `internal` is the
state machine's name.

| Internal | `status` | `additionalStatus` | What it means | Event on entry |
|---|---|---|---|---|
| New | `New` | `None` | waiting for payment | none |
| Underpaid | `New` | `PaidPartial` | some payment, below the amount minus the store's tolerance | `InvoiceReceivedPayment` |
| Seen / Confirming | `Processing` | `None` (`PaidLate` if it arrived after expiry) | payment seen on both sources; waiting for confirmations and the local proof | `InvoiceProcessing` |
| Settled | `Settled` | `None`; `PaidOver` if overpaid; `PaidLate`; `Marked` if you marked it | confirmed to the store's `required_confirmations` and verified | `InvoiceSettled` |
| Expired, nothing paid | `Expired` | `None` | not paid in time | `InvoiceExpired` |
| Expired, partly paid | `Expired` | `PaidPartial` | expired with a partial payment | `InvoiceExpired` (`partiallyPaid: true`) |
| Expired, paid late | `Expired` | `PaidLate` | payment arrived after expiry (watched for 24 h), or was still unconfirmed, or gone again after a reorg, 2 h after expiry; **your decision** | `InvoiceReceivedPayment` (`afterExpiration`) |
| Expired, reorged | `Expired` | `PaymentReorged` | was **Settled**, its block left the best chain; **your decision** | `InvoicePaymentReorged` |
| Held for approval | `New` | `None` (plus the `approval` field) | the store holds new invoices for an owner; no address, no payment | none at creation; `InvoiceApproved`, `InvoiceInvalid` (`declined`) or `InvoiceExpired` later |
| Invalid | `Invalid` | `None`; `Marked` if you marked it | settlement reversed (the payment disappeared or dropped below the minimum), or you marked it Invalid | `InvoiceInvalid` |

- `availableStatusesForManualMarking` is `["Settled","Invalid"]` for any `Expired` invoice and empty otherwise. `POST .../status` with `{"status":"Settled"|"Invalid"}` (permission `canmanageinvoicestatus`) works **only** on those; anything else is `422 invoice-not-markable`. You cannot force-settle a `Processing` invoice.
- **Do not treat `Expired` as final** when `paidAmount > 0`, when `additionalStatus` is `PaidLate`, `PaidPartial` or `PaymentReorged`: the order may have been paid.
- A **Settled** invoice is still watched to 6 confirmations (at most 14 days). If its payment disappears or falls below the minimum it becomes `Invalid`; if its block leaves the best chain it becomes `Expired/PaymentReorged` for review. Releasing goods only after a longer wait or for lower-value orders is your risk call; both sources and a local proof of work back every settlement.
- An invoice is **not** expired while the chain sources are down or disagree: it stays `New` past its expiry until they agree. If they still cannot 24 hours after expiry it becomes `Expired` anyway (`InvoiceExpired`, with a `verificationNote` on the invoice): check the address yourself before cancelling the order; a payment proven later is still recorded, for review. A payment first seen unconfirmed never settles on its own once 2 hours have passed since expiry.
- Marking an invoice in the dashboard needs a passkey or recovery-code confirmation and emails the owners; API keys are unaffected.
- Replay protection: apply your time window to `Opentill-Delivery-Sig` ([launch-controls.md](launch-controls.md#signatures-and-the-replay-window)), not to `Opentill-Sig`.
- Timings: a late payment is watched for 24 hours after expiry; a seen-but-unconfirmed payment gets 2 hours after expiry, then goes to review.

## 7. Errors, the generic public 429 and rate limits

Merchant API (needs a key) errors are specific. The **public** checkout route
`POST /checkout/:invoiceId/onchain` (used by the hosted checkout, behind a bot
check) is deliberately **vague**, so shoppers learn nothing about your store's
wallet or order flow (REV-24):

| Situation | Public checkout answer | Merchant API answer (`activate`) |
|---|---|---|
| Wallet gap limit reached | `429 onchain-unavailable`, "temporarily unavailable ... try again later or use another payment method" | `429 gap-limit-reached` with the run, limit and advice |
| No wallet connected, or wallet for the wrong network | `409 no-payment-method` or `409 wallet-network-mismatch`, both with the message "On-chain payment is not available for this store." | the same codes with detail |
| Chain sources unavailable for the history check | `503 address-unavailable`, "try again shortly" | `503 address-unavailable` with detail |
| Too many requests from one IP | `429 rate-limited`, `Retry-After` set | n/a |
| Invoice no longer payable | `409 invoice-not-payable` | `200` with the current payment method (no new address) |
| Kill switch (`MAINTENANCE`) or the store disabled by the operator | `503 service-unavailable`, `Retry-After: 120`, the same words for both | the same (`docs/launch-controls.md`) |

If you build your own checkout UI, show the message as given and offer a retry
or another payment method; do not parse or re-word it, and do not expect a
reason. The public `429` for the gap limit carries no `Retry-After`: the cause is
on the merchant's side (a full address run), so see **Gap limit** below. Other
public bot-check errors: `403 turnstile-required`, `403 turnstile-failed`,
`503 turnstile-unavailable`.

Invoice creation is limited per key and per store (`429 rate-limited`,
`Retry-After` in seconds, per 60 s window). Back off using the header; limits are
approximate (per Cloudflare location). **Creation is not idempotent**: there is
no idempotency key, and a retried `POST` after a timeout creates a second
invoice. Store the invoice id against your order before showing the checkout,
put your own order id in `metadata`, and look up an existing invoice before
creating another (`GET .../invoices?orderId=<your order id>`, see "Listing invoices"; it
lists every invoice of the order). If one is `New` with no payment, show that one again.
If one has been paid, in whole or in part, or is `Processing` or `Settled`, do not create
another: an `Expired` or `Invalid` invoice can still carry a payment or an exception status
(`PaidPartial`, `PaidLate`, `PaidOver`, `PaymentReorged`, see section 6), and the buyer must
not be charged twice, so hold that order for review. Create a new invoice only when none of
them has any payment. An invoice is listed once its create call has finished (the list reads D1, which the create
request writes before it answers), so after a timeout wait a few seconds before the lookup
in case the first request is still running. Reveal and `activate` are idempotent per invoice.

### Gap limit

An on-chain address is never issued more than the wallet's **gap limit** indexes
past the last confirmed payment, so your wallet always finds every payment. The
default is 20, which many abandoned checkouts can exhaust. Look at the run:

```sh
curl -s "$BASE/api/v1/stores/$STORE/wallet-gap-limit" -H "Authorization: token $KEY"
# { "walletGapLimit":20, "run":17, "abandoned":13, "outstanding":4, "headroom":3, "canIssue":true,
#   "overLimit":false, "usedPercent":85, "level":"warning", "suggestedLimit":40, "nextIndex":17,
#   "lastUsedIndex":-1, "wallet":true, "advice":"85% of the wallet gap limit is in use ..." }
```

To raise it: **first** raise the gap limit in your wallet (Sparrow, Electrum,
Ledger Live and others default to 20; use 100 or more) and confirm the wallet
scans that far, **then** `PUT .../wallet-gap-limit` with
`{"walletGapLimit": 100}` (1 to 1000, needs `canmodifystoresettings`). The
two numbers must match: raising only the store setting makes payments invisible
in your wallet (not lost). Every change is logged by the operator. `overLimit:
true` means the store was already past its limit; nothing is issued until a
payment confirms past the run or you raise the limit. Addresses are never reused
(ADR 0005), so abandoned ones keep counting. The merchant dashboard
(`/dashboard`, Wallet) shows the same numbers and lets you raise the limit.

## 8. Checklist for a plugin integration

1. Key with the least permissions (section 1); store the key and webhook secret as secrets.
2. Create the invoice with your order id in `metadata`; save `invoice.id` with the order.
3. Send the shopper to `checkoutLink`, or call `activate` (needs `canmodifyinvoices`) and show `paymentLink`.
4. Receive webhooks: verify signature on the raw body, de-duplicate on `deliveryId`, apply the highest `sequence`, return 2xx after recording.
5. Fulfil on `InvoiceSettled`. Hold the order on `InvoicePaymentReorged`, on `Expired` with `paidAmount > 0`, and on `PaidLate`/`PaidPartial`.
6. After any outage of your receiver, list `?status=failed`, redeliver, and `GET` open invoices.
7. Compare the first address and a test payment with your wallet before real orders.
