import { chainSources } from './chain-sources';
import { redactAddresses } from './log';
import { DurableObject } from 'cloudflare:workers';
import {
  agree,
  checkRevealBudget,
  defaultStoreRevealBudget,
  DEFAULT_REVEAL_BUDGET_PER_SHOPPER,
  deriveAddress,
  EsploraClient,
  headroomCrossings,
  issueAddress,
  loadWallet,
  markUsed,
  normalizeWalletGapLimit,
  observeAddress,
  parseBudget,
  recordReveal,
  release,
  summarizeRun,
  unusedRun,
  verifyEntry,
  type AddressHistory,
  type AddressUse,
  type AllocatorState,
  type AnchoredChain,
  type LedgerEntry,
  type Network,
  type RevealRecord,
  type RunSummary,
  type VerifyResult,
} from '@opentill/core';
import { decryptConfig } from './crypto';
import { networkOf, walletAad, type Env } from './env';

export type IssueErrorCode = 'GAP_LIMIT_REACHED' | 'HISTORY_CHECK_FAILED' | 'NO_WALLET' | 'WRONG_NETWORK' | 'REVEAL_BUDGET' | 'WALLET_ROLLED_BACK';

export type IssueResponse =
  | { ok: true; walletId: string; index: number; address: string; network: Network }
  | { ok: false; code: IssueErrorCode; message: string; retryAfterSeconds?: number };

/** Who is asking for the address on the public checkout route (REV-30 reveal budgets). Absent for merchant calls. */
export interface RevealContext {
  /** Opaque key of the shopper (a hash of the client IP). */
  shopper: string;
}

interface Stored {
  walletId: string;
  state: AllocatorState;
  /** The wallet's first receive address: what the wallet IS, whatever id its D1 row has. */
  identity?: string;
}

/**
 * Memory that a D1 restore cannot rewind (final audit O-02, O-03). Kept per wallet identity and never lowered:
 * a restored database brings back old wallet rows, old counters and old wallet-change requests.
 */
interface WalletMemory {
  nextIndex: number;
  lastUsedIndex: number;
  /** Set once another wallet replaced this one: it never comes back. */
  supersededAt?: number;
}
const memoryKey = (identity: string) => `wallet:${identity}`;
const ACTIVE_KEY = 'active-identity';
const voidKey = (requestId: string) => `void:${requestId}`;

interface Assignment {
  walletId: string;
  index: number;
  address: string;
  network: Network;
}

/** Address-history lookups run inside blockConcurrencyWhile: keep them short (CODE-14). */
const HISTORY_TIMEOUT_MS = 3_000;
const assignmentKey = (invoiceId: string) => `assign:${invoiceId}`;
const REVEALS_KEY = 'reveals';

/** One structured log line: `level` and `event` are what an alert rule matches on. */
function logEvent(level: 'warn' | 'error', event: string, fields: Record<string, unknown>): void {
  console[level](JSON.stringify({ ...fields, level, event }));
}

/**
 * One per store (idFromName(storeId)): the single writer for derivation
 * indexes (audit IDX-02). An index is NEVER reused (IDX-01, ADR 0005): every
 * invoice gets a fresh one, every address is checked for prior history before
 * it is issued (IDX-04), and each invoice is assigned at most one address
 * (ADR 0008: `issue` is idempotent per invoice).
 */
export class AddressAllocatorObject extends DurableObject<Env> {
  /** Chain sources. */
  protected sources(): EsploraClient[] {
    return chainSources(this.env, { cache: false, timeoutMs: HISTORY_TIMEOUT_MS });
  }

  /** The shared verified header chain (ADR 0010). Overridable in tests. */
  protected chainView(network: Network): AnchoredChain {
    const chain = this.env.HEADER_CHAIN.get(this.env.HEADER_CHAIN.idFromName(network));
    return { lookup: (height) => chain.lookup(height) };
  }

  /** Local proof of a confirmed entry, as the invoice object does (CODE-12). Overridable in tests. */
  protected async verify(entry: LedgerEntry, depth: number, network: Network): Promise<VerifyResult> {
    let failure: VerifyResult = { ok: false, reason: 'proof unavailable' };
    for (const src of this.sources()) {
      try {
        const r = await verifyEntry(src, entry, { network, depth, chain: this.chainView(network) });
        if (r.ok) return r;
        failure = r;
      } catch (err) {
        failure = { ok: false, reason: `proof unavailable: ${(err as Error).message}` };
      }
    }
    return failure;
  }

  /**
   * History check (CODE-10, CODE-15, REV-32): an address already on an invoice
   * row, or with history on either chain source, is used and is never issued.
   * Both sources must answer; with one down this fails closed unless the store
   * opted in to single-source mode, in which case the one answer decides.
   * It is `confirmed` (and so moves the wallet-gap bound) only when both
   * sources agree on a confirmed payment at the store's depth and the local
   * proof checks out; mempool-only history, a single source's claim or a failed
   * proof are `unconfirmed`: the index is burned but the bound stays put.
   */
  private history(opts: { allowSingleSource: boolean; requiredConfirmations: number; network: Network }): AddressHistory {
    // One retry for the whole issue() call, not per address or source: a public source often answers slowly once and
    // at once the next time, while everything else on this store's allocator waits for us (CODE-14).
    let retried = false;
    const addressTxs = async (sources: EsploraClient[], address: string) => {
      const results = await Promise.allSettled(sources.map((s) => s.addressTxs(address)));
      if (retried || !results.some((r) => r.status === 'rejected')) return results;
      retried = true;
      return Promise.all(results.map(async (r, i) => (r.status === 'fulfilled' ? r : (await Promise.allSettled([sources[i]!.addressTxs(address)]))[0]!)));
    };
    return {
      addressUse: async (address): Promise<AddressUse> => {
        const known = await this.env.DB.prepare('SELECT 1 AS x FROM invoices WHERE address = ?').bind(address).first();
        if (known) return 'unconfirmed';
        const sources = this.sources();
        const results = await addressTxs(sources, address);
        const answers = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
        const anyHistory = answers.some((txs) => txs.length > 0);
        if (!anyHistory) {
          if (answers.length === sources.length) return 'unused';
          if (answers.length === 1 && opts.allowSingleSource) return 'unused';
          const errors = results.flatMap((r) => (r.status === 'rejected' ? [redactAddresses((r.reason as Error).message)] : []));
          logEvent('warn', 'wallet.address_history_unreadable', { errors });
          throw new Error('address history check needs both chain sources');
        }
        if (!answers.some((txs) => txs.some((t) => t.status.confirmed))) return 'unconfirmed';
        try {
          const now = Date.now();
          const [a, b] = await Promise.all(sources.map((s) => observeAddress(s, address, now)));
          const agreed = agree(a!, b!, { requiredConfirmations: opts.requiredConfirmations, singleSource: 'deny' });
          if (agreed.status !== 'final' || agreed.entries.length === 0) return 'unconfirmed';
          for (const e of agreed.entries) {
            if (!e.blockHash || !(await this.verify(e, opts.requiredConfirmations, opts.network)).ok) return 'unconfirmed';
          }
          return 'confirmed';
        } catch {
          return 'unconfirmed';
        }
      },
    };
  }

  private async load(storeId: string): Promise<
    { stored: Stored; encryptedConfig: string; walletGapLimit: number; allowSingleSource: boolean; requiredConfirmations: number } | undefined
  > {
    const wallet = await this.env.DB.prepare(
      `SELECT w.id, w.encrypted_config, w.next_index, s.wallet_gap_limit, s.allow_single_source, s.required_confirmations
         FROM wallets w JOIN stores s ON s.id = w.store_id
        WHERE w.store_id = ? AND w.kind = 'onchain' AND w.retired_at IS NULL`,
    )
      .bind(storeId)
      .first<{
        id: string;
        encrypted_config: string;
        next_index: number;
        wallet_gap_limit: number;
        allow_single_source: number;
        required_confirmations: number;
      }>();
    if (!wallet) return undefined;

    let stored = await this.ctx.storage.get<Stored>('allocator');
    if (!stored || stored.walletId !== wallet.id) stored = { walletId: wallet.id, state: await this.seed(wallet.id, wallet.next_index) };
    else if ('free' in stored.state) {
      // State written under the short-lived reuse rule (migration 0008): nothing is reissued any more, drop the free list.
      const { free: _free, ...state } = stored.state as AllocatorState & { free?: number[] };
      stored = { walletId: wallet.id, state };
    }
    return {
      stored,
      encryptedConfig: wallet.encrypted_config,
      walletGapLimit: normalizeWalletGapLimit(wallet.wallet_gap_limit),
      allowSingleSource: wallet.allow_single_source === 1,
      requiredConfirmations: Number.isInteger(wallet.required_confirmations) && wallet.required_confirmations >= 1 ? wallet.required_confirmations : 2,
    };
  }

  /**
   * First use, or the store switched to a new wallet: rebuild the state from
   * D1. Indexes are per wallet (migration 0002). `seen_on_chain` marks
   * confirmed payments only (CODE-07); never restart below an index already on
   * an invoice (CODE-15).
   */
  private async seed(walletId: string, nextIndex: number): Promise<AllocatorState> {
    const row = await this.env.DB.prepare(
      `SELECT COALESCE(MAX(CASE WHEN seen_on_chain = 1 THEN derivation_index END), -1) AS used,
              COALESCE(MAX(derivation_index), -1) AS issued
         FROM invoices WHERE wallet_id = ?`,
    )
      .bind(walletId)
      .first<{ used: number; issued: number }>();
    const lastUsedIndex = row?.used ?? -1;
    return {
      // Every index on an invoice row stays in the run, released or not (never reused).
      nextIndex: Math.max(nextIndex, (row?.issued ?? -1) + 1),
      lastUsedIndex,
      released: await this.releasedFromD1(walletId, lastUsedIndex),
    };
  }

  /** Indexes above `lastUsedIndex` whose every invoice row is released (bookkeeping only). */
  private async releasedFromD1(walletId: string, lastUsedIndex: number): Promise<number[]> {
    const rows = await this.env.DB.prepare(
      `SELECT derivation_index AS i
         FROM invoices WHERE wallet_id = ? AND derivation_index > ?
        GROUP BY derivation_index
       HAVING SUM(CASE WHEN address_released_at IS NULL THEN 1 ELSE 0 END) = 0
        ORDER BY derivation_index LIMIT 1000`,
    )
      .bind(walletId, lastUsedIndex)
      .all<{ i: number }>();
    return (rows.results ?? []).map((r) => r.i);
  }

  /** `identity` is the wallet now in use for this store; the one before it is superseded for good. */
  private async activate(identity: string, previous?: string): Promise<void> {
    const active = previous ?? (await this.ctx.storage.get<string>(ACTIVE_KEY));
    if (active !== undefined && active !== identity) {
      const old = (await this.ctx.storage.get<WalletMemory>(memoryKey(active))) ?? { nextIndex: 0, lastUsedIndex: -1 };
      await this.ctx.storage.put(memoryKey(active), { ...old, supersededAt: old.supersededAt ?? Date.now() } satisfies WalletMemory);
    }
    await this.ctx.storage.put(ACTIVE_KEY, identity);
  }

  /** A wallet was connected or a change applied: remember it outside D1. */
  async walletActivated(identity: string, previous?: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      if ((await this.ctx.storage.get<WalletMemory>(memoryKey(identity)))?.supersededAt !== undefined) return;
      await this.activate(identity, previous);
    });
  }

  /** A wallet change was cancelled (or refused): it never applies, even if a restore shows it as approved again. */
  async voidWalletChange(requestId: string): Promise<void> {
    await this.ctx.storage.put(voidKey(requestId), Date.now());
  }

  /** Why an approved change must not apply, whatever D1 says: it was cancelled, or its wallet was since replaced. */
  async walletChangeBlocked(requestId: string, identity: string): Promise<'cancelled' | 'superseded' | null> {
    if ((await this.ctx.storage.get(voidKey(requestId))) !== undefined) return 'cancelled';
    return (await this.ctx.storage.get<WalletMemory>(memoryKey(identity)))?.supersededAt !== undefined ? 'superseded' : null;
  }

  private async persist(walletId: string, identity: string, state: AllocatorState, extra: Record<string, unknown> = {}): Promise<void> {
    await this.ctx.storage.put({
      allocator: { walletId, identity, state } satisfies Stored,
      [memoryKey(identity)]: { nextIndex: state.nextIndex, lastUsedIndex: state.lastUsedIndex } satisfies WalletMemory,
      ...extra,
    });
    await this.env.DB.prepare('UPDATE wallets SET next_index = MAX(next_index, ?) WHERE id = ?').bind(state.nextIndex, walletId).run();
  }

  /**
   * Assign an address to `invoiceId`, or return the one it already has (one
   * address per invoice, never a second). `reveal` is set on the public
   * checkout route: the store's and the shopper's hourly reveal budgets apply
   * (REV-30), fail closed. A repeat call for an invoice that has its address is
   * not charged.
   */
  async issue(storeId: string, invoiceId: string, reveal?: RevealContext): Promise<IssueResponse> {
    // Block other events for the whole check-then-write sequence (single writer, DO-01).
    return this.ctx.blockConcurrencyWhile(async (): Promise<IssueResponse> => {
      const prior = await this.ctx.storage.get<Assignment>(assignmentKey(invoiceId));
      if (prior) return { ok: true, ...prior };

      const loaded = await this.load(storeId);
      if (!loaded) return { ok: false, code: 'NO_WALLET', message: 'Connect an on-chain wallet (descriptor or xpub) first.' };
      const { encryptedConfig } = loaded;
      let { stored } = loaded;

      const config = loadWallet(
        await decryptConfig(this.env.WALLET_ENC_KEY, encryptedConfig, walletAad(storeId, stored.walletId)),
      );
      const network = networkOf(this.env);
      if (config.network !== network) {
        return { ok: false, code: 'WRONG_NETWORK', message: `The store's wallet is for ${config.network}; this service runs on ${network}.` };
      }
      // The database may be older than this object (a restore). A wallet that was replaced is never issued
      // from again, and a wallet seen before continues where it stopped (never restarts).
      const identity = deriveAddress(config, 0);
      const memory = await this.ctx.storage.get<WalletMemory>(memoryKey(identity));
      if (memory?.supersededAt !== undefined) {
        logEvent('error', 'wallet_rolled_back', { storeId, walletId: stored.walletId });
        return { ok: false, code: 'WALLET_ROLLED_BACK', message: 'The active wallet was replaced before (was the database restored?). Change to a new wallet account.' };
      }
      await this.activate(identity);
      stored = {
        ...stored,
        identity,
        state: memory
          ? {
              ...stored.state,
              nextIndex: Math.max(stored.state.nextIndex, memory.nextIndex),
              lastUsedIndex: Math.max(stored.state.lastUsedIndex, memory.lastUsedIndex),
            }
          : stored.state,
      };
      const state: AllocatorState = { ...stored.state, walletGapLimit: loaded.walletGapLimit };

      // Reveal budgets (REV-30). Read before anything is issued; an error here propagates (fail closed).
      let reveals: RevealRecord[] = [];
      if (reveal) {
        reveals = (await this.ctx.storage.get<RevealRecord[]>(REVEALS_KEY)) ?? [];
        const decision = checkRevealBudget(reveals, Date.now(), reveal.shopper, {
          perStore: parseBudget(this.env.REVEAL_BUDGET_PER_STORE_HOUR, defaultStoreRevealBudget(loaded.walletGapLimit)),
          perShopper: parseBudget(this.env.REVEAL_BUDGET_PER_SHOPPER_HOUR, DEFAULT_REVEAL_BUDGET_PER_SHOPPER),
        });
        if (!decision.ok) {
          logEvent('warn', 'wallet_reveal_budget_exceeded', { storeId, scope: decision.scope, retryAfterSeconds: decision.retryAfterSeconds });
          return {
            ok: false,
            code: 'REVEAL_BUDGET',
            message: 'Too many addresses requested; try again later.',
            retryAfterSeconds: decision.retryAfterSeconds,
          };
        }
      }

      const r = await issueAddress(
        state,
        (i) => deriveAddress(config, i),
        this.history({ allowSingleSource: loaded.allowSingleSource, requiredConfirmations: loaded.requiredConfirmations, network }),
        (next) => this.persist(stored.walletId, identity, next), // progress survives a reset (CODE-14)
      );

      // Persist the new state in every case (skipped indexes are never handed out).
      if (!r.ok) {
        await this.persist(stored.walletId, identity, r.next);
        this.alertHeadroom(storeId, state, r.next, loaded.walletGapLimit);
        if (r.error.code === 'GAP_LIMIT_REACHED') {
          // The shopper gets a generic answer (REV-24); the merchant sees this on the settings route.
          const run = summarizeRun(state);
          logEvent('error', 'wallet_gap_limit_reached', {
            storeId,
            run: run.run,
            limit: run.walletGapLimit,
            headroom: run.headroom,
            abandoned: run.abandoned,
            nextIndex: run.nextIndex,
            lastUsedIndex: run.lastUsedIndex,
          });
        }
        return { ok: false, code: r.error.code, message: r.error.message };
      }
      const assignment: Assignment = { walletId: stored.walletId, index: r.index, address: r.address, network };
      await this.persist(stored.walletId, identity, r.next, {
        [assignmentKey(invoiceId)]: assignment,
        ...(reveal ? { [REVEALS_KEY]: recordReveal(reveals, Date.now(), reveal.shopper) } : {}),
      });
      this.alertHeadroom(storeId, state, r.next, loaded.walletGapLimit);
      return { ok: true, ...assignment };
    });
  }

  /** Headroom alerts (REV-30): one structured line when the run first reaches 50%, 80% and 100% of the limit. */
  private alertHeadroom(storeId: string, before: AllocatorState, after: AllocatorState, limit: number): void {
    const run = unusedRun(after);
    for (const percent of headroomCrossings(unusedRun(before), run, limit)) {
      logEvent(percent >= 100 ? 'error' : 'warn', 'wallet_gap_headroom', {
        storeId,
        percent,
        run,
        limit,
        headroom: Math.max(0, limit - run),
        nextIndex: after.nextIndex,
        lastUsedIndex: after.lastUsedIndex,
      });
    }
  }

  /** An invoice address has a confirmed payment; moves the wallet gap limit (CODE-07). */
  async markUsed(walletId: string, index: number): Promise<void> {
    await this.update(walletId, (s) => markUsed(s, index));
  }

  /**
   * An unpaid address was released (REV-01). Bookkeeping only: the address is
   * never reissued and still counts toward the wallet gap limit (REV-02).
   * Idempotent and monotonic (REV-33), safe against re-delivery by the outbox:
   * it is ignored if a live invoice holds the index (an address has one
   * invoice, so that means this release is not about the current holder's
   * released row), or if the index is paid or not issued.
   */
  async release(walletId: string, index: number): Promise<void> {
    const live = await this.env.DB.prepare(
      'SELECT 1 AS x FROM invoices WHERE wallet_id = ? AND derivation_index = ? AND address_released_at IS NULL',
    )
      .bind(walletId, index)
      .first();
    if (live) return;
    await this.update(walletId, (s) => release(s, index));
  }

  /** The store's current run, for the merchant (REV-16, REV-30). Read-only. */
  async status(storeId: string): Promise<RunSummary | undefined> {
    const loaded = await this.load(storeId);
    if (!loaded) return undefined;
    return summarizeRun({ ...loaded.stored.state, walletGapLimit: loaded.walletGapLimit });
  }

  private async update(walletId: string, f: (s: AllocatorState) => AllocatorState): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const stored = await this.ctx.storage.get<Stored>('allocator');
      // Another wallet is active now: its state is seeded from D1, which the
      // invoice outbox has already updated (seen_on_chain, address_released_at).
      if (!stored || stored.walletId !== walletId) return;
      const state = f(stored.state);
      await this.ctx.storage.put('allocator', { ...stored, state } satisfies Stored);
      if (stored.identity) {
        const memory = await this.ctx.storage.get<WalletMemory>(memoryKey(stored.identity));
        if (memory) await this.ctx.storage.put(memoryKey(stored.identity), { ...memory, lastUsedIndex: Math.max(memory.lastUsedIndex, state.lastUsedIndex) });
      }
    });
  }
}
