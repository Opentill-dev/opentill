import { DurableObject } from 'cloudflare:workers';
import {
  agree,
  conflictConfirmed,
  DEFAULT_FEATURES,
  type EsploraClient,
  mayReleaseAddress,
  lateWindowEnds,
  minAcceptable,
  nextCheckAt,
  observeAddress,
  outpointKey,
  releasePending,
  transition,
  verifyTxEntries,
  type AgreementResult,
  type AnchoredChain,
  type InvoiceEvent,
  type InvoiceState,
  type LedgerEntry,
  type Network,
  type VerifyResult,
  approvalStatus,
  satsToBtc,
} from '@opentill/core';
import type { IssueErrorCode, RevealContext } from './address-allocator-object';
import { chainSources } from './chain-sources';
import { networkOf, type Env } from './env';
import { logEvent, redactAddresses } from './log';
import { commitTransition, d1Snapshot, FINALITY_DEPTH, type InvoiceRecord, type OutboxEntry } from './invoice-outbox';

export type { InvoiceRecord } from './invoice-outbox';

export type DecideResult = { ok: true; record: InvoiceRecord } | { ok: false; code: 'NOT_FOUND' | 'NOT_PENDING' | 'HOLD_OVER' };

export type AssignResult =
  | { ok: true; record: InvoiceRecord }
  | { ok: false; code: 'NOT_FOUND' | 'NOT_PAYABLE' | 'ADDRESS_CONFLICT' | IssueErrorCode; message: string; retryAfterSeconds?: number };

/** Agreed "unseen" checks in a row before a Settled invoice counts as reversed, or a Confirming payment as gone. */
const REVERSAL_STRIKES = 2;
/**
 * Most ledger entries (outputs paying the address) one invoice examines (REV-38). Above it the invoice does not
 * settle automatically and waits for merchant review with a reason: a ledger of thousands of entries would not
 * fit a Durable Object value, and each entry is an output somebody chose to create.
 */
export const MAX_LEDGER_ENTRIES = 100;
/** Default transactions proven per check, each about 3 requests per source and one header-chain call (REV-38). */
export const DEFAULT_PROOF_TX_BUDGET = 10;
export const MAX_PROOF_TX_BUDGET = 50;
/** D1 `last_checked_at` is refreshed at most this often (cron reconciler input). */
const CHECKED_AT_THROTTLE_MS = 5 * 60_000;

/**
 * Map a two-source agreement result to a state-machine event (or none: hold).
 * `conflictProven`: both sources show a confirmed transaction conflicting with every earlier payment
 * (CHAIN-06). Only then does "unseen" drop a payment; absence from the mempools alone holds.
 */
export function chainEvent(r: AgreementResult, state: InvoiceState, at: number, conflictProven = false): InvoiceEvent | undefined {
  switch (r.status) {
    case 'unavailable':
    case 'degraded-hold':
    case 'disagree':
      return undefined;
    case 'unseen':
      return conflictProven && state.paidSats > 0 && state.method === 'onchain' ? { type: 'onchain_dropped', at } : undefined;
    default: {
      const paymentSeenAt = Math.max(...r.entries.map((e) => e.firstSeen));
      return {
        type: 'onchain_observed',
        totalSats: r.totalSats,
        confirmations: r.confirmations,
        final: r.status === 'final',
        at,
        paymentSeenAt,
      };
    }
  }
}

/**
 * One Durable Object per invoice: owns its state, polls chain data with
 * alarms, and delivers every committed change through an outbox (ADR 0009).
 *
 * - Lazy addresses (ADR 0008): created without an address; `assignAddress`
 *   allocates one idempotently. Until then only expiry is scheduled.
 * - The alarm always re-arms from stored state in `finally`, with backoff
 *   after failures (CODE-03). Writes made before an `await` are re-read
 *   afterwards and a concurrent change wins (CODE-16).
 */
export class InvoiceObject extends DurableObject<Env> {
  async init(record: Omit<InvoiceRecord, 'ledger' | 'version'>): Promise<void> {
    const existing = await this.get();
    if (existing) return;
    const rec: InvoiceRecord = { ...record, ledger: [], version: 1 };
    await this.ctx.storage.put('record', rec);
    await this.rearm(0);
  }

  /**
   * Rebuild this invoice's D1 row if it is gone (final audit O-05: a D1 restore to a point before the invoice was
   * created). Only for the store the record belongs to. 'restored' when a row was written, 'present' when one was
   * already there, 'none' when this object holds no invoice of that store. The row then gets the current state.
   */
  async restoreRow(storeId: string): Promise<'restored' | 'present' | 'none'> {
    const rec = await this.get();
    if (!rec || rec.storeId !== storeId) return 'none';
    const now = Date.now();
    const c = rec.creation;
    const amount = c?.amount ?? rec.approval?.approvedAmount ?? rec.approval?.requestedAmount ?? satsToBtc(rec.state.amountSats);
    const currency = c?.currency ?? rec.approval?.currency ?? 'BTC';
    const snap = d1Snapshot(rec);
    const row: Record<string, string | number | null> = {
      id: rec.invoiceId,
      store_id: rec.storeId,
      amount,
      currency,
      amount_sats: rec.state.amountSats,
      metadata: c?.metadata ?? '{}',
      created_at: c?.createdAt ?? now,
      expires_at: rec.state.expiresAt,
      updated_at: now,
      state_version: rec.version,
      redirect_url: c?.redirectUrl ?? null,
      redirect_automatically: c?.redirectAutomatically ? 1 : 0,
      approval: rec.approval ? (approvalStatus(rec.state) ?? null) : null,
      wallet_id: rec.walletId ?? null,
      derivation_index: rec.derivationIndex ?? null,
      address: rec.address ?? null,
      address_assigned_at: rec.address ? now : null,
      address_released_at: rec.released ? now : null,
      watching: rec.watching === false ? 0 : 1,
      ...snap,
    };
    const cols = Object.keys(row);
    const r = await this.env.DB.prepare(`INSERT OR IGNORE INTO invoices (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
      .bind(...cols.map((k) => row[k] ?? null))
      .run();
    if (r.meta.changes !== 1) return 'present';
    logEvent('warn', 'invoice.row_restored', { invoiceId: rec.invoiceId, storeId: rec.storeId, version: rec.version, fromCreation: c !== undefined });
    return 'restored';
  }

  /**
   * The stored record, with fields added after it was written filled in
   * (REV-03). Records created before the lifecycle work have no `version`,
   * `network`, `watching` or `ledger`; without them the first transition made
   * `version` NaN and the invoice stopped progressing. The defaults are kept in
   * memory and persisted by the next commit.
   */
  async get(): Promise<InvoiceRecord | undefined> {
    const rec = await this.ctx.storage.get<InvoiceRecord>('record');
    return rec && normalizeRecord(rec, this.env);
  }

  /**
   * Assign the invoice's on-chain address, once (ADR 0008): one address per
   * invoice, never a second. Allowed while the invoice is New and not expired;
   * an already assigned address is returned while the invoice can still be paid
   * (New or Underpaid, not expired) and is not charged to the reveal budget.
   * `reveal` is set by the public checkout route (REV-30).
   */
  async assignAddress(reveal?: RevealContext): Promise<AssignResult> {
    const rec = await this.get();
    if (!rec) return { ok: false, code: 'NOT_FOUND', message: 'Invoice not found' };
    // A held invoice (manual approval, ADR 0013) has no address and takes no payment until an owner approves it.
    if (rec.state.approval === 'pending') return { ok: false, code: 'NOT_PAYABLE', message: "This invoice is waiting for the shop's approval." };
    const payable = (r: InvoiceRecord) =>
      Date.now() < r.state.expiresAt && (r.state.status === 'New' || (r.address !== undefined && r.state.status === 'Underpaid'));
    if (!payable(rec)) return { ok: false, code: 'NOT_PAYABLE', message: 'This invoice can no longer be paid.' };
    if (rec.address) return { ok: true, record: rec };

    // Idempotent per invoice: concurrent or retried calls get the same address.
    const issued = await this.env.ALLOCATOR.get(this.env.ALLOCATOR.idFromName(rec.storeId)).issue(rec.storeId, rec.invoiceId, reveal);
    if (!issued.ok) {
      return { ok: false, code: issued.code, message: issued.message, ...(issued.retryAfterSeconds !== undefined ? { retryAfterSeconds: issued.retryAfterSeconds } : {}) };
    }

    // UNIQUE(wallet_id, derivation_index) and UNIQUE(address) fail closed.
    try {
      const res = await this.env.DB.prepare(
        `UPDATE invoices SET wallet_id = ?, derivation_index = ?, address = ?, address_assigned_at = COALESCE(address_assigned_at, ?)
          WHERE id = ? AND (address IS NULL OR address = ?)`,
      )
        .bind(issued.walletId, issued.index, issued.address, Date.now(), rec.invoiceId, issued.address)
        .run();
      if (res.meta.changes !== 1) throw new Error('invoice row missing or holds another address');
    } catch (err) {
      console.error('address assignment write failed', rec.invoiceId, (err as Error).message);
      return { ok: false, code: 'ADDRESS_CONFLICT', message: 'Could not assign a unique address; try again.' };
    }

    // The index is spent now, so the assignment is always stored. But the
    // invoice may have expired while the allocator call was in flight (REV-06):
    // then the payer must not be shown the address (a payment to it would be
    // late and go to review). The stored address is watched and released like
    // any other, so its slot comes back.
    const fresh = (await this.get()) ?? rec;
    let stored = fresh;
    if (!fresh.address) {
      stored = {
        ...fresh,
        walletId: issued.walletId,
        derivationIndex: issued.index,
        address: issued.address,
        network: issued.network,
        version: fresh.version + 1,
      };
      if (fresh.watching === false) {
        // It expired without an address and was marked as not watched: watch it
        // again, so a payment is seen and the address is released afterwards.
        stored.watching = true;
        const queue = [...(await this.outbox()), { id: `${stored.invoiceId}:assign:${stored.version}`, kind: 'd1' as const, version: stored.version, set: { watching: 1 } }];
        await this.ctx.storage.put({ record: stored, outbox: queue });
      } else {
        await this.ctx.storage.put('record', stored);
      }
      await this.ctx.storage.setAlarm(Date.now() + 5_000);
    }
    if (!payable(stored)) return { ok: false, code: 'NOT_PAYABLE', message: 'This invoice can no longer be paid.' };
    return { ok: true, record: stored };
  }

  /** Merchant review decision (Greenfield POST .../status). Only Expired invoices. */
  async mark(status: 'Settled' | 'Invalid'): Promise<InvoiceRecord | undefined> {
    const rec = await this.get();
    // Not a hold nobody decided: it never had an address, so nothing can have been paid (ADR 0013).
    if (!rec || rec.state.status !== 'Expired' || rec.state.approval === 'pending') return undefined;
    const next = await this.commit(rec, [{ type: 'mark', status, at: Date.now() }]);
    await this.drainSafely();
    return next;
  }

  /**
   * The owner's decision on a held invoice (ADR 0013). Approve: the amount was priced by the caller at the current
   * rate and checked against the store's limits; the time to pay starts now. Decline: the invoice becomes Invalid.
   * Decided in the object so two owners clicking at once, or a decision racing the end of the hold, cannot both win.
   */
  async decide(d: { kind: 'approve'; amountSats: number; amount: string; requiredConfirmations: number; by: string } | { kind: 'decline'; by: string }): Promise<DecideResult> {
    const rec = await this.get();
    if (!rec) return { ok: false, code: 'NOT_FOUND' };
    const now = Date.now();
    if (rec.state.approval !== 'pending' || rec.state.status !== 'New' || !rec.approval) return { ok: false, code: 'NOT_PENDING' };
    if (now >= rec.state.expiresAt) return { ok: false, code: 'HOLD_OVER' };
    const decided = { ...rec.approval, decidedAt: now, decidedBy: d.by };
    const event: InvoiceEvent =
      d.kind === 'approve'
        ? { type: 'approve', amountSats: d.amountSats, expiresAt: now + rec.approval.expirationMinutes * 60_000, at: now }
        : { type: 'decline', at: now };
    // A decision the state machine would ignore (a bad amount) is refused before anything is written.
    const after = transition(rec.state, event, DEFAULT_FEATURES);
    if (after.approval === 'pending' && after.status === 'New') return { ok: false, code: 'NOT_PENDING' };
    const next = await this.commit(
      rec,
      [event],
      d.kind === 'approve' ? { requiredConfirmations: d.requiredConfirmations, approval: { ...decided, approvedAmount: d.amount } } : { approval: decided },
    );
    await this.drainSafely();
    return { ok: true, record: next };
  }

  /** Cron reconciler: make sure a watched invoice has an alarm (CODE-03). */
  async ensureAlarm(): Promise<boolean> {
    if (!(await this.get())) return false;
    if ((await this.ctx.storage.getAlarm()) === null) await this.rearm((await this.ctx.storage.get<number>('failures')) ?? 0);
    return true;
  }

  override async alarm(): Promise<void> {
    let failed = false;
    try {
      await this.drain();
      await this.check();
      await this.drain();
    } catch (err) {
      failed = true;
      console.error('invoice alarm failed', (err as Error).message);
    } finally {
      const failures = failed ? ((await this.ctx.storage.get<number>('failures')) ?? 0) + 1 : 0;
      await this.ctx.storage.put('failures', failures);
      await this.rearm(failures);
    }
  }

  // --- internals -------------------------------------------------------------

  private async outbox(): Promise<OutboxEntry[]> {
    return (await this.ctx.storage.get<OutboxEntry[]>('outbox')) ?? [];
  }

  private async rearm(failures: number): Promise<void> {
    const rec = await this.get();
    if (!rec) return;
    const at = nextCheckAt({
      now: Date.now(),
      state: rec.state,
      hasAddress: rec.address !== undefined,
      outboxPending: (await this.outbox()).length > 0,
      failures,
      ...(rec.settledAt !== undefined ? { settledAt: rec.settledAt } : {}),
      finalized: rec.finalized === true,
      releasePending: pendingRelease(rec),
    });
    if (at === undefined) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(at);
  }

  /** Apply events to the current record and persist state + outbox atomically. */
  private async commit(rec: InvoiceRecord, events: InvoiceEvent[], patch: Partial<InvoiceRecord> = {}): Promise<InvoiceRecord> {
    const now = Date.now();
    // Lightning is off in v0 (DEFAULT_FEATURES.lightning === false).
    const after = events.reduce((s, e) => transition(s, e, DEFAULT_FEATURES), rec.state);
    const { next, outbox } = commitTransition({ ...rec, ...patch }, after, now);
    const extra: OutboxEntry[] = [];
    if (
      next.address &&
      next.derivationIndex !== undefined &&
      next.walletId &&
      !next.released &&
      mayReleaseAddress(next.state, { confirmedPayment: next.confirmedPayment === true, ...(next.lastCheck ? { lastCheck: next.lastCheck } : {}) }, now)
    ) {
      // D1 first, so an allocator re-seeded from D1 also sees the release.
      next.released = true;
      // Bookkeeping only (ADR 0005): the address is never reissued, whatever was or was not seen on it.
      extra.push({ id: `${next.invoiceId}:release`, kind: 'd1', version: next.version, set: { address_released_at: now } });
      extra.push({ id: `${next.invoiceId}:release:alloc`, kind: 'release', walletId: next.walletId, index: next.derivationIndex });
    }
    const watching = nextCheckAt({
      now,
      state: next.state,
      hasAddress: next.address !== undefined,
      outboxPending: false,
      failures: 0,
      ...(next.settledAt !== undefined ? { settledAt: next.settledAt } : {}),
      finalized: next.finalized === true,
      releasePending: pendingRelease(next),
    }) !== undefined;
    if (!watching && next.watching !== false) {
      next.watching = false;
      extra.push({ id: `${next.invoiceId}:unwatch:${next.version}`, kind: 'd1', version: next.version, set: { watching: 0 } });
    }
    const queue = [...(await this.outbox()), ...outbox, ...extra];
    await this.ctx.storage.put({ record: next, outbox: queue });
    return next;
  }

  /** Deliver outbox entries in order; each is idempotent. Throws on the first failure. */
  private async drain(): Promise<void> {
    for (;;) {
      const [head] = await this.outbox();
      if (!head) return;
      await this.deliver(head);
      await this.ctx.storage.put('outbox', (await this.outbox()).filter((e) => e.id !== head.id));
    }
  }

  private async drainSafely(): Promise<void> {
    try {
      await this.drain();
    } catch (err) {
      console.error('outbox drain failed; the alarm retries', (err as Error).message);
    }
    await this.rearm((await this.ctx.storage.get<number>('failures')) ?? 0);
  }

  private async deliver(e: OutboxEntry): Promise<void> {
    const rec = await this.get();
    if (!rec) return;
    switch (e.kind) {
      case 'd1': {
        // `address_reusable` (migration 0008) is gone (0011): entries queued by an older build still name it.
        const cols = Object.keys(e.set).filter((k) => k !== 'address_reusable');
        await this.env.DB.prepare(
          `UPDATE invoices SET ${cols.map((k) => `${k} = ?`).join(', ')}, state_version = ?, updated_at = ?
            WHERE id = ? AND state_version <= ?`,
        )
          .bind(...cols.map((k) => e.set[k] ?? null), e.version, Date.now(), rec.invoiceId, e.version)
          .run();
        return;
      }
      case 'webhook':
        await this.env.WEBHOOKS.send(e.job);
        return;
      case 'markUsed':
        await this.env.ALLOCATOR.get(this.env.ALLOCATOR.idFromName(rec.storeId)).markUsed(e.walletId, e.index);
        return;
      case 'release':
        await this.env.ALLOCATOR.get(this.env.ALLOCATOR.idFromName(rec.storeId)).release(e.walletId, e.index);
        return;
    }
  }

  /** Chain sources. Overridable in tests. */
  protected sources(): EsploraClient[] {
    return chainSources(this.env);
  }

  /** The shared verified header chain (ADR 0010). Overridable in tests. */
  protected chainView(network: Network): AnchoredChain {
    const chain = this.env.HEADER_CHAIN.get(this.env.HEADER_CHAIN.idFromName(network));
    return { lookup: (height) => chain.lookup(height) };
  }

  /**
   * Did a block that settled this invoice leave the best verified chain
   * (REV-04)? Judged against `settledBlocks` (what was verified at settlement),
   * never the rolling ledger (REV-20). The answer has three values (REV-21):
   * a reorg, "no reorg", or unknown. Unknown is a chain on hold, a block the
   * chain has not reached, or a chain that cannot be read: it must not be read
   * as "no reorg", and a read error must never stop the invoice's check (REV-17).
   * A header that differs from the settled block is a reorg even during a hold
   * (the chain only holds verified headers); a matching header during a hold
   * proves nothing. An unanchored network has no chain: no evidence, not unknown.
   */
  private async reorgVerdict(rec: InvoiceRecord): Promise<{ reorged: boolean; unknown?: string }> {
    const network = rec.network ?? networkOf(this.env);
    if (network !== 'mainnet') return { reorged: false };
    const blocks = Object.values(settledBlocksOf(rec));
    if (blocks.length === 0) return { reorged: false };
    let unknown: string | undefined;
    try {
      const chain = this.chainView(network);
      for (const b of blocks) {
        const r = await chain.lookup(b.height);
        if (r.header && r.header.hash !== b.hash) return { reorged: true };
        if (r.holding) unknown ??= `header chain on hold: ${r.holding}`;
        // Below the checkpoint (`unverifiable`) is final by the checkpoint's own trust: no evidence either way.
        else if (!r.header && r.unverifiable === undefined) unknown ??= 'block is not in the verified header chain yet';
      }
    } catch (err) {
      console.error('reorg check could not read the header chain', { invoiceId: rec.invoiceId, error: (err as Error).message });
      unknown = `header chain unreadable: ${(err as Error).message}`;
    }
    return unknown === undefined ? { reorged: false } : { reorged: false, unknown };
  }

  /** Transactions proven per check: `PROOF_TX_BUDGET`, clamped (REV-38). 3 or less suits the free plan's 50 subrequests. */
  protected proofTxBudget(): number {
    const n = Number(this.env.PROOF_TX_BUDGET);
    return Number.isFinite(n) && n >= 1 ? Math.min(MAX_PROOF_TX_BUDGET, Math.floor(n)) : DEFAULT_PROOF_TX_BUDGET;
  }

  /** Header-chain answers already fetched in this check, by height: one call per height, not per transaction (REV-38). */
  private lookups = new Map<number, ReturnType<AnchoredChain['lookup']>>();

  /**
   * Local proof of the confirmed entries of ONE transaction (CODE-12): raw tx, merkle proof, and the
   * block's place and depth in the shared verified header chain (REV-04). The
   * tx data is self-verifying, so any source may serve it: a proof from either
   * source that checks out is enough. If none does, the invoice holds
   * (Confirming) and the next check tries again. All outputs of the transaction
   * are checked from one fetch of it (REV-38).
   */
  protected async verify(entries: LedgerEntry[], depth: number, network: Network): Promise<VerifyResult> {
    let failure: VerifyResult = { ok: false, reason: 'proof unavailable' };
    const base = this.chainView(network);
    const chain: AnchoredChain = {
      lookup: (height) => {
        let p = this.lookups.get(height);
        if (!p) {
          p = base.lookup(height);
          this.lookups.set(height, p);
          p.catch(() => this.lookups.delete(height));
        }
        return p;
      },
    };
    for (const src of this.sources()) {
      try {
        const r = await verifyTxEntries(src, entries, { network, depth, chain });
        if (r.ok) return r;
        failure = r;
      } catch (err) {
        failure = { ok: false, reason: `proof unavailable: ${(err as Error).message}` };
      }
    }
    return failure;
  }

  private async check(): Promise<void> {
    const rec = await this.get();
    if (!rec || (rec.state.status === 'Invalid' && !pendingRelease(rec))) return;
    const now = Date.now();
    if (!rec.address) {
      await this.commit(rec, [{ type: 'expire', at: now }]);
      return;
    }
    if (rec.watching === false) return;

    const [primary, secondary] = this.sources();
    const [a, b] = await Promise.all([
      observeAddress(primary!, rec.address, now, rec.ledger),
      observeAddress(secondary!, rec.address, now, rec.ledger),
    ]);
    const singleSource = rec.singleSource ?? 'deny';
    // Before settlement, enough confirmed money settles whatever else pays the address (M-03). A settled
    // invoice is judged on everything the sources list, so reversals and reorgs are seen as before.
    const settleAt = rec.state.status === 'Settled' || rec.state.status === 'Invalid' ? {} : { settleAtSats: minAcceptable(rec.state) };
    let result = agree(a, b, { requiredConfirmations: rec.requiredConfirmations, singleSource, ...settleAt });
    const patch: Partial<InvoiceRecord> = { lastCheck: { at: now, status: result.status, degraded: result.degraded, confirmations: result.confirmations } };
    this.lookups = new Map();
    // REV-38: bound what one payment can cost. More outputs than MAX_LEDGER_ENTRIES to this address is not
    // examined: nothing settles automatically, the ledger is not rewritten, the invoice runs out its clock into
    // merchant review, and the reason is on the record (`verificationNote` in the API).
    const tooMany = result.entries.length > MAX_LEDGER_ENTRIES;
    if (tooMany) {
      patch.verification = {
        at: now,
        reason: `too many outputs pay this address (${result.entries.length}, the limit is ${MAX_LEDGER_ENTRIES}); it cannot be settled automatically and needs merchant review`,
      };
      // Reported as unconfirmed ("seen") whatever the depth: a Seen invoice has a deadline (expiry + 2 h) after
      // which it becomes Expired with review reason `unconfirmed-at-deadline`, whereas Confirming would wait for ever.
      if (result.status === 'final' || result.status === 'confirming') result = { ...result, status: 'seen', confirmations: 0 };
      logEvent('warn', 'invoice.too_many_outputs', { invoiceId: rec.invoiceId, outputs: result.entries.length, limit: MAX_LEDGER_ENTRIES });
    }
    // REV-01: only an agreed observation counts as "seen"; one source's claim is not enough.
    if (result.entries.length > 0) patch.everSeen = true;
    if (result.degraded && result.status !== 'unavailable') {
      const applied = result.status !== 'degraded-hold' && result.status !== 'disagree';
      const prev = rec.degradedChecks;
      patch.degradedChecks = {
        count: (prev?.count ?? 0) + 1,
        firstAt: prev?.firstAt ?? now,
        lastAt: now,
        appliedSingleSource: (prev?.appliedSingleSource ?? false) || applied,
      };
      console.warn('single-source chain check', { invoiceId: rec.invoiceId, policy: singleSource, status: result.status, primaryOk: a.ok, secondaryOk: b.ok,
        ...(a.ok ? {} : { primaryError: redactAddresses(a.error) }), ...(b.ok ? {} : { secondaryError: redactAddresses(b.error) }) });
    }

    // An Invalid invoice is only checked to decide the release of its address
    // (REV-01): record the observation, never move its state.
    if (rec.state.status === 'Invalid') {
      const latest = await this.get();
      if (!latest || latest.version !== rec.version) return;
      await this.commit(latest, [], { lastCheck: patch.lastCheck!, ...(patch.everSeen ? { everSeen: true } : {}) });
      return;
    }

    // Settle only on locally verified entries (CODE-12). One proof per transaction (REV-38), at most
    // proofTxBudget() transactions per check; progress is kept in `verified`, so a payment spread over many
    // transactions is proven over several checks instead of exhausting one alarm's subrequests.
    if (result.status === 'final') {
      const depth = rec.requiredConfirmations + (result.degraded ? 1 : 0);
      const verified = { ...(rec.verified ?? {}) };
      const verifiedValues = { ...(rec.verifiedValues ?? {}) };
      const byTx = new Map<string, LedgerEntry[]>();
      for (const e of result.entries) {
        // A proof covers this block AND this amount: a source that later reports another value is re-checked (M-02).
        if (isProven(rec, e)) continue;
        const key = `${e.txid}:${e.blockHash}`;
        byTx.set(key, [...(byTx.get(key) ?? []), e]);
      }
      const budget = this.proofTxBudget();
      let proven = 0;
      for (const group of byTx.values()) {
        if (proven >= budget) {
          patch.verification = { at: now, reason: `proof budget for one check used (${budget} transactions); the rest is proven at the next checks` };
          result = { ...result, status: 'confirming' };
          break;
        }
        proven++;
        const v = await this.verify(group, depth, rec.network ?? networkOf(this.env));
        if (!v.ok) {
          console.warn('payment proof not verified; holding', { invoiceId: rec.invoiceId, outpoint: outpointKey(group[0]!), reason: v.reason });
          patch.verification = { at: now, reason: v.reason };
          result = { ...result, status: 'confirming' };
          break;
        }
        for (const e of group) {
          verified[outpointKey(e)] = e.blockHash!;
          verifiedValues[outpointKey(e)] = e.value;
        }
      }
      patch.verified = verified;
      patch.verifiedValues = verifiedValues;
      if (result.status === 'final') patch.verification = undefined; // everything proven: no stale reason
    }

    // A settled payment whose block left the best chain goes to review (REV-04). The verdict comes from
    // the blocks recorded at settlement, so it does not depend on whether the shared chain or this check
    // saw the reorg first; the sources' own view (an agreed payment now in another block, or unconfirmed)
    // counts too (REV-20). A re-mined payment is still reviewed: the merchant was told it settled.
    let reorged = false;
    let reorgUnknown: string | undefined;
    if (rec.state.status === 'Settled') {
      const verdict = await this.reorgVerdict(rec);
      reorged = verdict.reorged || sourcesMovedSettledBlock(rec, result);
      reorgUnknown = verdict.unknown;
    }

    // CHAIN-06: a payment that left both sources is dropped only once a conflicting transaction confirms. Until
    // then the invoice holds; a Seen payment that never comes back reaches its deadline and goes to review.
    let conflictProven = false;
    if (result.status === 'unseen' && !result.degraded && rec.state.status !== 'Settled' && rec.state.paidSats > 0 && rec.state.method === 'onchain') {
      conflictProven = await conflictConfirmed(primary!, secondary!, rec.ledger);
      if (conflictProven) patch.ledger = rec.ledger.map((e) => ({ ...e, state: 'conflicted' as const }));
    }

    // CODE-16: drop this observation if anything committed during the I/O.
    const fresh = await this.get();
    if (!fresh || fresh.version !== rec.version) return;

    if (result.entries.length > 0 && !tooMany) patch.ledger = result.entries;
    if (rec.state.status === 'Settled') {
      patch.reorgWatch = reorgUnknown === undefined ? undefined : { at: now, reason: reorgUnknown };
    }
    const events: InvoiceEvent[] = [];
    if (reorged && fresh.state.status === 'Settled') {
      events.push({ type: 'reorged', at: now });
      patch.unseenStrikes = 0;
    } else if (fresh.state.status === 'Settled') {
      const strikes = result.status === 'unseen' ? (fresh.unseenStrikes ?? 0) + 1 : 0;
      patch.unseenStrikes = strikes;
      if (strikes >= REVERSAL_STRIKES) events.push({ type: 'onchain_dropped', at: now });
      else if (result.status === 'seen' || result.status === 'confirming' || result.status === 'final') {
        events.push(chainEvent(result, fresh.state, now)!);
      }
      // Not while the reorg watch is undecided (chain on hold or unreadable): watching continues (REV-21).
      if (reorgUnknown === undefined && (result.status === 'final' || result.status === 'confirming') && result.confirmations >= Math.max(FINALITY_DEPTH, fresh.requiredConfirmations)) {
        patch.finalized = true;
      }
    } else {
      const ev = chainEvent(result, fresh.state, now, conflictProven);
      if (ev) events.push(ev);
      // Do not expire on no evidence: with a source down or the two disagreeing, nobody knows whether the
      // address was paid, so the invoice holds (final audit M-04). The hold ends with the late window: then it
      // expires into review (`chain-unreadable`) and stays watched, so it is never stuck.
      const unread = result.status === 'unavailable' || result.status === 'degraded-hold' || result.status === 'disagree';
      // A Confirming payment that both sources stop listing (a reorg, then dropped) ends in review at its deadline.
      const gone = fresh.state.status === 'Confirming' && result.status === 'unseen' && !result.degraded;
      const strikes = gone ? (fresh.unseenStrikes ?? 0) + 1 : 0;
      patch.unseenStrikes = strikes;
      if (!unread) events.push({ type: 'expire', at: now, ...(strikes >= REVERSAL_STRIKES ? { paymentGone: true } : {}) });
      else if (now >= lateWindowEnds(fresh.state)) {
        events.push({ type: 'expire', at: now, unread: true });
        // Shown as `verificationNote`, so a merchant can tell this from an ordinary expiry.
        if (fresh.state.status === 'New' || fresh.state.status === 'Underpaid') {
          patch.verification = { at: now, reason: 'the chain sources could not be read or did not agree for 24 hours after expiry; check the address before cancelling the order' };
        }
      }
    }
    // CODE-07, REV-26: only a payment that both sources agree is confirmed AND
    // that passed local proof at the required depth moves the wallet gap limit
    // (and marks the address as paid). One source's, or an unverified, claim of
    // one confirmation does not: `lastUsedIndex` never moves back, so a bound
    // advanced on a claim that is later reorged out or replaced would stay too
    // high for good.
    const proofs = { verified: patch.verified ?? rec.verified, verifiedValues: patch.verifiedValues ?? rec.verifiedValues };
    if (result.status === 'final' && result.entries.length > 0 && result.entries.every((e) => isProven(proofs, e))) {
      patch.confirmedPayment = true;
    }
    // Remember the blocks this settlement rests on (REV-20), from the entries verified above.
    const settlesNow = events.reduce((st, e) => transition(st, e, DEFAULT_FEATURES), fresh.state).status === 'Settled';
    if (settlesNow && !reorged) {
      const verified = patch.verified ?? fresh.verified ?? {};
      const known = fresh.state.status === 'Settled' ? { ...(fresh.settledBlocks ?? {}) } : {};
      for (const e of result.entries) {
        const key = outpointKey(e);
        if (e.blockHash && e.height !== undefined && verified[key] === e.blockHash && known[key] === undefined) known[key] = { hash: e.blockHash, height: e.height };
      }
      patch.settledBlocks = known;
    }
    await this.commit(fresh, events, patch);

    if (!fresh.lastCheckedWrite || now - fresh.lastCheckedWrite > CHECKED_AT_THROTTLE_MS) {
      try {
        await this.env.DB.prepare('UPDATE invoices SET last_checked_at = ? WHERE id = ?').bind(now, fresh.invoiceId).run();
        const latest = await this.get();
        if (latest) await this.ctx.storage.put('record', { ...latest, lastCheckedWrite: now });
      } catch (err) {
        console.error('last_checked_at update failed', (err as Error).message);
      }
    }
  }
}

/** The local proof on record covers this entry: same block and same amount. */
function isProven(rec: Pick<InvoiceRecord, 'verified' | 'verifiedValues'>, e: LedgerEntry): boolean {
  const key = outpointKey(e);
  return e.blockHash !== undefined && rec.verified?.[key] === e.blockHash && rec.verifiedValues?.[key] === e.value;
}

/**
 * Fill in what records written before PR #5 lack (REV-03): `version` 1 (what
 * `init` writes today, so D1's `state_version` stays monotonic), the
 * deployment's `network`, `watching` true and an empty ledger. `singleSource`
 * stays undefined, which every reader treats as 'deny'.
 */
export function normalizeRecord(rec: InvoiceRecord, env: Pick<Env, 'NETWORK'>): InvoiceRecord {
  return {
    ...rec,
    version: Number.isInteger(rec.version) ? rec.version : 1,
    network: rec.network ?? networkOf(env),
    watching: rec.watching ?? true,
    ledger: rec.ledger ?? [],
  };
}

/**
 * The blocks an invoice settled in. Records from before `settledBlocks` fall
 * back to the blocks in their ledger (the old behaviour).
 */
function settledBlocksOf(rec: InvoiceRecord): Record<string, { hash: string; height: number }> {
  if (rec.settledBlocks) return rec.settledBlocks;
  const out: Record<string, { hash: string; height: number }> = {};
  for (const e of rec.ledger) if (e.blockHash && e.height !== undefined) out[outpointKey(e)] = { hash: e.blockHash, height: e.height };
  return out;
}

/**
 * Both sources agree that a payment which settled this invoice is now in a
 * different block, or no longer in one (REV-20). That is a reorg seen by the
 * sources before the shared chain adopted it; the invoice goes to review now
 * instead of staying Settled with an unconfirmed payment.
 */
function sourcesMovedSettledBlock(rec: InvoiceRecord, result: AgreementResult): boolean {
  if (result.status !== 'seen' && result.status !== 'confirming' && result.status !== 'final') return false;
  const settled = settledBlocksOf(rec);
  return result.entries.some((e) => {
    const was = settled[outpointKey(e)];
    return was !== undefined && e.blockHash !== was.hash;
  });
}

/** The address is past its useful life but not yet released: keep checking (REV-01). */
function pendingRelease(rec: InvoiceRecord): boolean {
  return releasePending(rec.state, {
    hasAddress: rec.address !== undefined,
    confirmedPayment: rec.confirmedPayment === true,
    released: rec.released === true,
  });
}
