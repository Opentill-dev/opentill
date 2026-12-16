# ADR 0005: No address reuse across invoices

Status: accepted. Supersedes the index-reuse rule in ADR 0003. Amended by code
audit #1 (per-store gap window, safe release, lazy assignment in ADR 0008),
audit #2 (release rule REV-01, wallet gap limit REV-02) and audit #4. The
short-lived "reuse of released, never-paid addresses" of audit #3 (REV-16, PR
#11, migration 0008) is **withdrawn**; this text is the final rule and replaces
every earlier statement about reuse (it also resolves the self-contradiction of
REV-29, where the Decision section and the Consequences section disagreed).

## Context

The first design reused the derivation index of an invoice that expired and
was never seen on chain, to stay inside the wallet's gap limit. The security
audit (IDX-01) showed this credits one customer's late payment (for example a
delayed exchange withdrawal) to another customer's invoice, and "never seen"
judged from two public mempools is not reliable. Parallel invoice creation
could also hand two invoices the same index (IDX-02), and a merchant using the
same account elsewhere can have an index already paid by someone else (IDX-04).

Code audit #1 (CODE-01) showed that 20 unpaid invoices blocked a store's
on-chain checkout for good. Audit #3 (REV-16) brought reuse back, restricted to
released addresses that were empty on both sources. Audit #4 then showed what
that cost: a late payment to a released address was credited to the next holder
as an on-time payment with no review (REV-31), a replaced 0-conf payment could
pin slots for good ("quarantine", REV-30), and the allocator's bookkeeping could
be corrupted by 0-conf dust and by a re-delivered `release` (REV-32, REV-33).
The project decided to stop reusing addresses altogether and to bound the
availability problem in other ways.

## Decision

**An address, and the derivation index it comes from, is issued to exactly one
invoice, once, and never again.** Nothing is ever reissued, whatever happened to
the first invoice: expired, abandoned, released, replaced 0-conf payment, empty
on both sources for a year.

- **What is never reused:** every address and index that was ever put on an
  invoice row, live or released, paid or not; every address that had history on
  either chain source when the allocator looked at it (it is skipped for good,
  IDX-04); every index of a retired wallet is a different (wallet, index) key
  and a different address, so a wallet change never collides either.
- A single `AddressAllocator` Durable Object per store is the only path to an
  index (single writer, IDX-02). D1 enforces it as well: `UNIQUE(wallet_id,
  derivation_index)` and a global `UNIQUE(address)` over **all** invoice rows,
  released or not (migration 0002, restored by migration 0011 after 0008 had
  narrowed them), plus triggers that refuse to put an address or index that is
  on any other invoice row onto another invoice. A violation fails closed. An
  invoice with a derivation index but no wallet is refused by trigger.
  `wallets.next_index` never decreases (trigger, migration 0005).
- Addresses are assigned lazily, **once per invoice**, when a payer or the
  merchant's integration asks for one (ADR 0008). A repeat request for the same
  invoice returns the same address; there is never a second reveal for one
  invoice. Creating an invoice spends nothing.
- **Release is bookkeeping (REV-01, REV-33).** An address is "released" when
  the invoice is final (Expired or Invalid), past its 24 h late-payment watch,
  has no confirmed payment, and the latest check made after the watch had BOTH
  chain sources answer and agree the address is empty. Releasing stops the
  invoice from being polled; it frees nothing. A released address still counts
  toward the gap limit below and is never reissued. `release` at the allocator
  is idempotent and strictly monotonic: it only ever adds an issued index above
  the last used one to the `released` list; a duplicate, late or re-delivered
  call (the outbox is at-least-once) changes nothing, and a release naming an
  index a live invoice holds is ignored. There is no `free` list and no
  "quarantine" concept: an address is either held by its invoice or released,
  and in both cases it is never given to anyone else.
- **Wallet gap limit, per store (REV-02): the hard ceiling.** The store setting
  `stores.wallet_gap_limit` (default 20, 1..1000; migration 0007) is the gap
  limit configured in the merchant's wallet. A new index may never sit further
  than that limit past the last index with a **confirmed** payment, counting
  released, abandoned and skipped addresses too:
  `nextIndex <= lastUsedIndex + limit`. Every payment therefore lands where the
  wallet scans. At the limit the API refuses with HTTP 429 `gap-limit-reached`
  (merchant routes) or a generic `onchain-unavailable` (public checkout,
  REV-24).
- **What moves `lastUsedIndex` (REV-26, REV-32).** Only a payment that both
  sources agree is confirmed at the store's required depth **and** that passed
  local proof (raw transaction, merkle proof, header chain), the same
  verification as settlement. On the invoice path that is `confirmedPayment`;
  on the allocator's skip path (an address with history, before it is issued)
  it is the same test. Unconfirmed history (mempool only, one source's claim,
  a disagreement, a failed proof) burns the index, so it is skipped and counted
  in the run, but does **not** move the bound: dust sent to a free address can
  never push the allocator past what the wallet scans. `lastUsedIndex` never
  moves back.
- Before issuing, the allocator checks that the address is not already on an
  invoice row (CODE-15) and has no history on either chain source; an address
  with history is skipped. Both sources must answer, unless the store opted in
  to single-source mode (CODE-10). If the check cannot be made, issuing fails
  closed. At most 5 skips per call, with progress persisted after each
  (CODE-14).
- Logic: `packages/core/src/address-allocator.ts`, budgets in
  `packages/core/src/reveal-budget.ts` (`gap-limit.ts` is a deprecated shim
  that delegates).

## Residual risk: abandoned reveals can exhaust the gap limit (REV-16, REV-30)

This is the price of the rule. Because nothing is reused, an address that was
revealed and never paid keeps its slot until a payment confirms *past* it or
the merchant raises the limit. A burst of unpaid reveals can therefore use up
the limit and stop on-chain checkout for the store ("lock-out"). There is no
quarantine to expire and no reuse to recover slots; that was the point.

**Cost to an attacker.** Each reveal needs an invoice (the merchant's shop
creates it for an anonymous shopper), a solved Turnstile challenge, and an
unpaid checkout. To burn the default limit of 20 slots the attacker needs 20
reveals. With the defences below that takes at least two hours of sustained
traffic from at least four different client addresses (`ceil(20 / 5)`), against
a store budget of 10 per hour; a store with a higher limit gets a proportionally
higher store budget (half the limit per hour), so burning the whole limit
always takes at least two hours. Nothing about a replaced 0-conf payment makes
it cheaper any more: it neither pins nor frees a slot. This is a real cost and
a real, bounded exposure, **not** a prevention: an attacker with a pool of
addresses and patience can still do it, and a store that is hit stays blocked
until the merchant acts.

**Defence in depth (all fail closed, REV-30):**

1. *Reveal budgets* on the public reveal route (`POST /checkout/:invoiceId/onchain`).
   Two layers: the Workers rate-limit bindings (per client IP, namespace 1003,
   and a per-store burst brake, namespace 1005, 10 per minute by default) and
   exact sliding one-hour budgets kept in the store's allocator object: per
   store, half the wallet gap limit (at least 10) per hour, and per shopper (a
   hash of the client IP, never the IP itself) 5 per hour. Overridable with
   `REVEAL_BUDGET_PER_STORE_HOUR` and `REVEAL_BUDGET_PER_SHOPPER_HOUR`; raising
   them weakens the defence. A refused reveal answers 429 `rate-limited` with a
   `Retry-After`, spends no index, and is not recorded. A missing or failing
   binding refuses with 503: it never means "unlimited". The shopper behind a
   shared address (an office, a mobile carrier's NAT) shares a budget: with a
   budget of 5 per hour, that is the accepted cost.
2. *Reveal only when it is worth a slot.* A reveal needs Turnstile, an invoice
   that exists and can still be paid (New, or Underpaid, and not expired), and
   gives that invoice exactly one address. Repeats for the same invoice return
   the same address and are not charged against the budgets. An expired or
   paid invoice gets 409 and nothing is spent.
3. *Headroom alerts.* Where the allocator already has the run and the limit it
   logs one structured JSON line (`level`, `event`) when the run first reaches
   50% (`level: "warn"`, `event: "wallet_gap_headroom"`, `percent: 50`), 80%
   (`warn`, `percent: 80`) and 100% (`error`, `percent: 100`) of the limit, and
   `event: "wallet_gap_limit_reached"` (`error`) on each refusal at the limit;
   budget refusals log `event: "wallet_reveal_budget_exceeded"`. The
   thresholds re-arm when a confirmed payment moves the run back. Logs only
   reach an operator if observability is on and an alert rule matches `event`;
   that is an operations task (audit REV-35), not something this code can do.
4. *The merchant view and remediation.* `GET /api/v1/stores/:storeId/wallet-gap-limit`
   reports limit, run, headroom, `abandoned` (released addresses in the run),
   `usedPercent`, a `level` (`ok`, `notice` from 50%, `warning` from 80%,
   `exhausted` at the limit), a `suggestedLimit` and, from 50% up, an `advice`
   text: **raise the gap limit in your wallet, then the `wallet_gap_limit`
   store setting to the same value.** Do the wallet first: raising only the store
   setting makes payments invisible in the wallet.
5. *The recommended setting.* The default stays 20, the gap limit every common
   wallet uses out of the box, so a fresh wallet works without configuration.
   Wallets that allow it (Sparrow, Electrum, and others that expose the BIP44
   gap limit) should be set to 100 or more, and the store setting raised to the
   same value; `suggestedLimit` is `max(100, 2 x limit)` up to the maximum of
   1000. A higher limit also raises the default store reveal budget. Wallets
   that cannot raise the limit (many hardware-wallet front ends fix it at 20)
   stay on 20 and rely on the budgets and alerts.

**Merchant remediation when locked out:** raise the gap limit in the wallet and
the store setting (above). A confirmed payment to an address past the abandoned
ones also frees the run. There is no admin override that lets the allocator
skip over addresses the wallet may not scan; that would make payments invisible.
Open follow-up: an operator-verified "advance" for the case where the merchant
has confirmed funds on a released address would need its own design.

**One-off report.** `apps/worker/reports/stores-near-gap-limit.sql` is a
read-only query that lists the stores at or past 50% of their limit, with the
run, the abandoned count, the state (`above_50`, `above_80`, `at_limit`,
`over_limit`) and the suggested limit. Run it after migration 0011 and whenever
an alert fires: `wrangler d1 execute opentill --remote --file=reports/stores-near-gap-limit.sql`
(REV-25, REV-41).

## Addendum: per-store automatic reveal (opt-in)

The checkout page can start the Turnstile check by itself and show the address with no click. This weakens the defence above: a link preview, prefetcher or crawler that runs scripts can pass the check and take a fresh address, so abandoned reveals can use up the store's hourly budget (half the gap limit) and the gap limit itself, with no shopper involved.

Decision: the behaviour is a per-store setting, `stores.auto_reveal`, **off by default** (migration 0020). An owner turns it on in the dashboard (strong step-up, audited as `auto_reveal_changed`; an API key cannot change it). The shopper status carries `autoReveal: true` only when it is on. Even then the page starts the check only while its tab is visible, and goes back to the button if the check fails. The reveal route, its Turnstile check and its budgets are unchanged. Merchants who post checkout links publicly should leave it off.

## Late payment to an expired or released invoice (REV-31)

- While an invoice is Expired and inside its 24 h watch, a payment to its
  address is `PaidLate`: it never settles on its own and goes to merchant
  review (CODE-11), credited to that invoice only.
- After release (watch over, address empty on both sources) the invoice is no
  longer polled. A payment that arrives later is **not credited to any invoice**:
  the address stays on the original invoice row for good (unique in D1), so
  reconciliation is a lookup by address, and the funds are in the merchant's
  wallet because the address is inside the gap limit. It is **never** credited
  to another invoice: no later invoice can hold that address. Nobody is alerted
  to such a payment in v0 (REV-37, open): the merchant finds it in the wallet.
- A customer who paid a stale checkout is therefore never a loss to a different
  customer, and a different customer never gets goods for someone else's money.
  The cost is operational (a payment that needs manual reconciliation), not
  attribution.

## Consequences

- The wallet's gap limit is a hard ceiling (REV-02). Abandoned addresses keep
  counting until a payment confirms past them or the limit is raised. See the
  residual risk above: that is the explicit trade for never misattributing a
  payment.
- A released address never changes hands, so the attacker model of audit #4's
  REV-31 (a delayed payment credited to the next holder) cannot occur. The
  remaining exposure is the one above (availability), not misattribution.
- A 0-conf payment that is replaced neither pins nor frees a slot (REV-01,
  REV-30): the address is released after the watch like any other and keeps
  counting toward the run.
- The allocator moves `lastUsedIndex` only for a payment both sources agree is
  confirmed and that passed local proof at the required depth (REV-26,
  REV-32); skipped, unconfirmed history burns an index without moving it.
- Migration 0011 withdraws migration 0008: it drops `address_reusable` and the
  reissue triggers and restores full uniqueness. Rows released under any rule
  keep counting toward the run (REV-41). If 0008's reuse had actually put one
  address on two invoices, the migration does not fail: it lists every earlier
  holder in `address_reuse_conflicts`, flags them `address_shared_legacy`, and
  leaves the latest holder with the unique claim; query that table after
  migrating and reconcile any payment to such an address by hand. No new
  invoice can ever take one of those addresses.
- A store upgraded with a run already above its limit (REV-25) is not silently
  broken: nothing new is issued until a payment confirms past the run or the
  limit is raised, the merchant view reports `overLimit` with a warning, and the
  report above lists it.
- Merchants should use a dedicated wallet account.
- A wallet change retires the old wallet row (`wallets.retired_at`) instead of
  deleting it; only one wallet per store and kind is active. The new wallet
  restarts at index 0, which the per-wallet key allows; addresses already on
  invoices are skipped, not failed (CODE-15).
- Amended by ADR 0011 (the protected wallet change): during the cooldown the old
  wallet stays active, so invoices revealed then get old-wallet addresses; after
  the change they keep watching them (a late payment is still flagged on its own
  invoice) and the new wallet's allocator is seeded from D1 at index 0. Because a
  new wallet row restarts at 0, connecting or changing to a wallet the store used
  before, or one whose first address is already on any invoice, is **refused**
  (it would issue an old address again and the never-reuse triggers would make
  every reveal fail).
