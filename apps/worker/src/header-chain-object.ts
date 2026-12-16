import { DurableObject } from 'cloudflare:workers';
import {
  checkpointFor,
  DEFAULT_HEADERS_PER_SYNC,
  HeaderChain,
  isHold,
  MAX_HEADERS_PER_SYNC,
  parseHeader,
  resumesAgreement,
  rulesFor,
  syncHeaderChain,
  type ChainRules,
  type Checkpoint,
  type HeaderSource,
  type Network,
  type RestoreReport,
  type SyncResult,
} from '@opentill/core';
import { networkOf, type Env } from './env';
import { chainSources } from './chain-sources';
import { logAlert } from './log';

/** Headers per storage value: 500 x 160 hex chars = 80 KB, under the 128 KiB value limit. */
const CHUNK = 500;
/** Sync cadence when caught up, and when more blocks are waiting. */
const SYNC_INTERVAL_MS = 60_000;
const CATCH_UP_MS = 5_000;
/** A hold older than this is an alert (console.error, and `/health/chain` answers 503), then every ALERT_EVERY_MS. */
export const HOLD_ALERT_AFTER_MS = 15 * 60_000;
const ALERT_EVERY_MS = 10 * 60_000;
/**
 * No agreed sync for this long is an alert (final audit O-06). A run is tried every minute and the cron re-arms a
 * dead alarm every 5 minutes, so 30 minutes is some 30 failed runs or 6 cron ticks: past a source hiccup, and well
 * inside the 2 hours after expiry that a seen payment has to be proven.
 */
export const SYNC_STALE_AFTER_MS = 30 * 60_000;
/** Blocks below the checkpoint that can be fetched on demand for old payments (REV-28): about a week. */
export const MAX_BACKFILL = 1008;

export interface ChainLookup {
  tipHeight: number;
  header?: { hash: string; merkleRoot: string };
  /** Set while the chain must not be relied on: the sources disagree, sent data that fails the rules, or fork deeper than we follow. */
  holding?: string;
  /** Why `header` is missing for a block that is not simply ahead of the chain (below the checkpoint, REV-28). */
  unverifiable?: string;
}

interface SyncStatus {
  at: number;
  status: SyncResult['status'];
  reason?: string;
}

/**
 * A hold (REV-19, REV-21): the sources and the chain are in conflict. It is
 * set by `disagree`, `rejected` and `deep-reorg` runs and ends only when a run
 * finds both sources at our tip agreeing with the chain (`resumesAgreement`).
 * `unavailable` and `stale` runs neither set nor clear it.
 */
export interface Hold {
  kind: 'disagree' | 'rejected' | 'deep-reorg';
  reason: string;
  since: number;
  lastAlertAt?: number;
}

interface LoadReport extends RestoreReport {
  at: number;
}

/** What the operator sees (`GET /health/chain`). */
export interface ChainStatus {
  network: Network;
  anchored: boolean;
  checkpointHeight?: number;
  tipHeight?: number;
  headerCount?: number;
  lastSync?: SyncStatus;
  hold?: Hold & { ageMs: number };
  /** When a run last found both sources in agreement (a new block is not needed). */
  lastAgreedAt?: number;
  /** True when someone has to look: a hold older than HOLD_ALERT_AFTER_MS, a deep reorg, or no agreed sync for SYNC_STALE_AFTER_MS. */
  alert: boolean;
  /** The last time the stored chain had to be repaired, re-anchored or reset (REV-17). */
  lastLoad?: LoadReport;
  backfill?: { want?: number; low?: number };
}

/**
 * The one shared verified header chain (ADR 0010). A singleton per network
 * (`idFromName(network)`): it starts at the hard-coded checkpoint, advances by
 * alarm only over blocks both chain sources agree on, re-validates every
 * header (link, own target, difficulty schedule) and switches to a competing
 * branch only if it has strictly more total work. Invoices ask it whether
 * their block is in the best chain and how deep the tip is (`lookup`); they no
 * longer check headers themselves (REV-04).
 *
 * Storage: headers after the checkpoint in chunks (`chunk:<n>`), the last sync
 * status, the hold, and headers below the checkpoint fetched on demand
 * (`b:<height>`, REV-28). The stored chain is a cache of public data: on load
 * every header is re-validated and anything that does not validate on the
 * current checkpoint (a refreshed checkpoint, a damaged chunk) is dropped and
 * re-synced instead of making the object fail (REV-17, ADR 0010).
 */
const bytesToHexLocal = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

export class HeaderChainObject extends DurableObject<Env> {
  private chain: HeaderChain | undefined;
  /** Last header of each stored chunk. Headers hash-link, so the last one identifies the whole chunk. */
  private persisted: string[] = [];
  private syncing: Promise<SyncResult> | undefined;

  /** Chain sources. Overridable in tests. */
  protected sources(): HeaderSource[] {
    return chainSources(this.env, { cache: false }); // the sync must see each source's current answer
  }

  private get storage() {
    return this.ctx.storage as DurableObjectStorage;
  }

  private network(): Network {
    return networkOf(this.env);
  }

  /** Headers per sync run: `HEADER_SYNC_BATCH`, clamped (REV-27). */
  protected batchSize(): number {
    const n = Number(this.env.HEADER_SYNC_BATCH);
    return Number.isFinite(n) && n >= 1 ? Math.min(MAX_HEADERS_PER_SYNC, Math.floor(n)) : DEFAULT_HEADERS_PER_SYNC;
  }

  /** Consensus rules and checkpoint for this network; undefined where no anchored chain exists. Overridable in tests. */
  protected anchor(): { rules: ChainRules; checkpoint: Checkpoint } | undefined {
    const rules = rulesFor(this.network());
    const checkpoint = checkpointFor(this.network());
    return rules && checkpoint ? { rules, checkpoint } : undefined;
  }

  private async load(): Promise<HeaderChain | undefined> {
    if (this.chain) return this.chain;
    const anchor = this.anchor();
    if (!anchor) return undefined; // no anchored chain on this network
    const hexes: string[] = [];
    const fingerprints: string[] = [];
    for (let i = 0; ; i++) {
      const c = await this.storage.get<string[]>(`chunk:${i}`);
      if (!c) break;
      fingerprints.push(c[c.length - 1] ?? '');
      for (const hex of c) hexes.push(hex); // a loop, never push(...c) on big arrays (REV-18)
    }
    let { chain, report } = HeaderChain.restore(anchor.rules, anchor.checkpoint, hexes);

    // Operator reset: a changed HEADER_CHAIN_RESET value (set by a deploy, never by a request) starts over from the checkpoint.
    const token = this.env.HEADER_CHAIN_RESET?.trim();
    if (token && token !== (await this.storage.get<string>('resetToken'))) {
      chain = new HeaderChain(anchor.rules, anchor.checkpoint);
      report = { kind: 'reset', kept: 0, discarded: hexes.length, reason: `operator reset (HEADER_CHAIN_RESET=${token})` };
      await this.storage.put('resetToken', token);
    }

    this.persisted = fingerprints;
    if (report.kind !== 'ok') {
      console.error('stored header chain was repaired', { ...report, checkpointHeight: anchor.checkpoint.height, tipHeight: chain.tipHeight });
      // Rewrite what is kept (or nothing), forget the old hold and below-checkpoint headers: they belonged to the old chain.
      this.persisted = fingerprints.map(() => '');
      await this.persist(chain);
      await this.storage.delete('hold');
      await this.storage.delete('status');
      await this.clearBackfill(anchor.checkpoint);
      await this.storage.put('loadReport', { ...report, at: Date.now() } satisfies LoadReport);
    }
    this.chain = chain;
    return chain;
  }

  private async persist(chain: HeaderChain): Promise<void> {
    const n = chain.headerCount;
    const chunks = Math.ceil(n / CHUNK);
    const puts: Record<string, string[]> = {};
    const fingerprints: string[] = [];
    for (let i = 0; i < chunks; i++) {
      const end = Math.min(n, (i + 1) * CHUNK);
      const last = chain.headerHexRange(end - 1, end)[0]!;
      fingerprints.push(last);
      if (this.persisted[i] !== last) puts[`chunk:${i}`] = chain.headerHexRange(i * CHUNK, end);
    }
    if (Object.keys(puts).length > 0) await this.storage.put(puts);
    for (let i = chunks; i < this.persisted.length; i++) await this.storage.delete(`chunk:${i}`);
    this.persisted = fingerprints;
  }

  private async clearBackfill(checkpoint: Checkpoint): Promise<void> {
    const low = await this.storage.get<number>('backLow');
    if (low !== undefined) for (let h = low; h < checkpoint.height; h++) await this.storage.delete(`b:${h}`);
    await this.storage.delete('backLow');
    await this.storage.delete('backWant');
  }

  private async readHold(): Promise<Hold | undefined> {
    const hold = await this.storage.get<Hold>('hold');
    if (hold) return hold;
    // A store written before holds were sticky: its last status was the hold.
    const status = await this.storage.get<SyncStatus>('status');
    if (status && (status.status === 'disagree' || status.status === 'rejected')) {
      return { kind: status.status, reason: status.reason ?? status.status, since: status.at };
    }
    return undefined;
  }

  /** The best chain's header at `height` and the tip; see `ChainLookup`. Also keeps the sync alarm running. */
  async lookup(height: number): Promise<ChainLookup> {
    await this.ensureAlarm();
    const chain = await this.load();
    if (!chain) return { tipHeight: 0, holding: 'no verified header chain for this network' };
    const out: ChainLookup = { tipHeight: chain.tipHeight };
    const hold = await this.readHold();
    if (hold) out.holding = hold.reason;
    if (!Number.isSafeInteger(height)) return out;
    const e = chain.entryAt(height);
    if (e) {
      out.header = { hash: e.hash, merkleRoot: e.merkleRoot };
      return out;
    }
    if (height >= 0 && height < chain.checkpoint.height) await this.belowCheckpoint(chain, height, out);
    return out;
  }

  /**
   * A block below the checkpoint (REV-28): its header is an ancestor of the
   * checkpoint, so it is proven by hash-linking back from it (no proof of work
   * needed: a header whose hash equals the committed `prevHash` IS that
   * block). Headers are fetched on demand by the alarm, at most MAX_BACKFILL
   * below the checkpoint; older payments say why they cannot be checked.
   */
  private async belowCheckpoint(chain: HeaderChain, height: number, out: ChainLookup): Promise<void> {
    const hex = await this.storage.get<string>(`b:${height}`);
    if (hex) {
      const h = parseHeader(hex);
      out.header = { hash: h.hash, merkleRoot: bytesToHexLocal(h.merkleRoot) };
      return;
    }
    const depth = chain.checkpoint.height - height;
    if (depth > MAX_BACKFILL) {
      out.unverifiable = `block is ${depth} blocks below the checkpoint (limit ${MAX_BACKFILL}); it cannot be verified automatically, the merchant must review this payment`;
      return;
    }
    const want = await this.storage.get<number>('backWant');
    if (want === undefined || height < want) await this.storage.put('backWant', height);
    out.unverifiable = 'block is below the checkpoint; its headers are being fetched';
  }

  /** Fetch headers below the checkpoint towards `backWant`, `budget` at most (one request each). Returns true if more remain. */
  private async backfillStep(chain: HeaderChain, budget: number): Promise<boolean> {
    const want = await this.storage.get<number>('backWant');
    if (want === undefined) return false;
    const cpH = chain.checkpoint.height;
    const low = (await this.storage.get<number>('backLow')) ?? cpH;
    if (low <= want) return false;
    const lowHex = low === cpH ? chain.checkpoint.headerHex : await this.storage.get<string>(`b:${low}`);
    if (!lowHex) {
      await this.storage.delete('backLow'); // inconsistent: start over
      return true;
    }
    const [a, b] = this.sources();
    let expected = parseHeader(lowHex).prevHash;
    let h = low - 1;
    const puts: Record<string, string | number> = {};
    for (let n = 0; n < budget && h >= want; n++, h--) {
      let hex: string;
      try {
        hex = await a!.blockHeader(expected);
      } catch {
        hex = await b!.blockHeader(expected);
      }
      const parsed = parseHeader(hex);
      if (parsed.hash !== expected) throw new Error(`header served for ${h} does not hash to the committed block hash`);
      puts[`b:${h}`] = hex;
      expected = parsed.prevHash;
    }
    puts.backLow = h + 1;
    await this.storage.put(puts);
    return h >= want;
  }

  /**
   * How long since the sources last agreed. Before the first agreement it counts from the first time anyone looked
   * (stored once), so a new deployment has SYNC_STALE_AFTER_MS to sync before it alerts.
   */
  private async syncAge(now: number): Promise<{ lastAgreedAt?: number; ageMs: number }> {
    const lastAgreedAt = await this.storage.get<number>('agreedAt');
    if (lastAgreedAt !== undefined) return { lastAgreedAt, ageMs: now - lastAgreedAt };
    let since = await this.storage.get<number>('watchSince');
    if (since === undefined) await this.storage.put('watchSince', (since = now));
    return { ageMs: now - since };
  }

  /** The log counterpart of the stale-sync alert on `/health/chain`, every ALERT_EVERY_MS. */
  private async alertIfStale(): Promise<void> {
    const now = Date.now();
    const { lastAgreedAt, ageMs } = await this.syncAge(now);
    if (ageMs < SYNC_STALE_AFTER_MS || now - ((await this.storage.get<number>('staleAlertAt')) ?? 0) < ALERT_EVERY_MS) return;
    const last = await this.storage.get<SyncStatus>('status');
    logAlert('header_chain.sync_stale', 'the chain sources have not completed an agreed sync for a long time', {
      network: this.network(),
      minutes: Math.round(ageMs / 60_000),
      ...(lastAgreedAt !== undefined ? { lastAgreedAt } : {}),
      ...(last ? { lastRun: last.status, reason: last.reason } : {}),
    });
    await this.storage.put('staleAlertAt', now);
  }

  /** The operator view: sync state, hold (with age), last repair. */
  async status(): Promise<ChainStatus> {
    const chain = await this.load();
    const now = Date.now();
    const { lastAgreedAt, ageMs } = await this.syncAge(now);
    const stale = ageMs >= SYNC_STALE_AFTER_MS;
    const agreed = lastAgreedAt !== undefined ? { lastAgreedAt } : {};
    if (!chain) {
      const lastSync = await this.storage.get<SyncStatus>('status');
      return { network: this.network(), anchored: false, alert: stale, ...agreed, ...(lastSync ? { lastSync } : {}) };
    }
    const hold = await this.readHold();
    const out: ChainStatus = {
      network: this.network(),
      anchored: true,
      checkpointHeight: chain.checkpoint.height,
      tipHeight: chain.tipHeight,
      headerCount: chain.headerCount,
      ...agreed,
      alert: stale || (hold !== undefined && (hold.kind === 'deep-reorg' || now - hold.since >= HOLD_ALERT_AFTER_MS)),
    };
    const last = await this.storage.get<SyncStatus>('status');
    if (last) out.lastSync = last;
    if (hold) out.hold = { ...hold, ageMs: now - hold.since };
    const lastLoad = await this.storage.get<LoadReport>('loadReport');
    if (lastLoad) out.lastLoad = lastLoad;
    const want = await this.storage.get<number>('backWant');
    const low = await this.storage.get<number>('backLow');
    if (want !== undefined || low !== undefined) out.backfill = { ...(want !== undefined ? { want } : {}), ...(low !== undefined ? { low } : {}) };
    return out;
  }

  /** Run one sync step now (the alarm calls this). Single flight. */
  sync(): Promise<SyncResult> {
    this.syncing ??= this.runSync().finally(() => {
      this.syncing = undefined;
    });
    return this.syncing;
  }

  private async runSync(): Promise<SyncResult> {
    const chain = await this.load();
    if (!chain) {
      await this.probeSources();
      return { status: 'unavailable', reason: 'no verified header chain for this network' };
    }
    const [a, b] = this.sources();
    const result = await syncHeaderChain(chain, a!, b!, { maxHeaders: this.batchSize() });
    if (result.status === 'advanced' || result.status === 'reorg') await this.persist(chain);
    if (result.status === 'reorg') {
      console.warn('header chain reorg', { dropped: result.dropped.length, added: result.added, tipHeight: result.tipHeight });
    }
    await this.updateHold(result);
    const reason = 'reason' in result ? result.reason : undefined;
    await this.record(result.status, reason);
    return result;
  }

  private async record(status: SyncResult['status'], reason?: string): Promise<void> {
    const at = Date.now();
    await this.storage.put('status', { at, status, ...(reason ? { reason } : {}) } satisfies SyncStatus);
    // 'unchanged' counts: no new block is not a fault.
    if (status === 'unchanged' || status === 'advanced' || status === 'reorg') await this.storage.put('agreedAt', at);
  }

  /**
   * Without an anchored chain (testnet, signet) there is nothing to sync, but settlement still needs both sources:
   * agreement here is both naming the same block at the lower of their tips. Recorded for `status` only.
   */
  private async probeSources(): Promise<void> {
    try {
      const [a, b] = this.sources();
      const top = Math.min(...(await Promise.all([a!.tipHeight(), b!.tipHeight()])));
      const [ha, hb] = await Promise.all([a!.blockHashAtHeight(top), b!.blockHashAtHeight(top)]);
      if (ha === hb) await this.record('unchanged');
      else await this.record('disagree', `sources report different blocks at ${top}`);
    } catch (err) {
      await this.record('unavailable', (err as Error).message);
    }
  }

  /** Holds are sticky (REV-21): set by conflicts, ended only by a run that positively agrees with the chain at our tip. */
  private async updateHold(result: SyncResult): Promise<void> {
    const now = Date.now();
    const hold = await this.readHold();
    if (isHold(result)) {
      const next: Hold = { kind: result.status, reason: result.reason, since: hold?.since ?? now, ...(hold?.lastAlertAt !== undefined ? { lastAlertAt: hold.lastAlertAt } : {}) };
      const entering = !hold || hold.kind !== next.kind;
      const overdue = now - next.since >= HOLD_ALERT_AFTER_MS && now - (next.lastAlertAt ?? 0) >= ALERT_EVERY_MS;
      if (entering) console.warn('header chain on hold', { kind: next.kind, reason: next.reason });
      if (result.status === 'deep-reorg' && entering) {
        logAlert('header_chain.deep_reorg', 'header chain: deep reorg, operator action needed (ADR 0010, "Recovery")', { reason: next.reason });
        next.lastAlertAt = now;
      } else if (overdue) {
        logAlert('header_chain.hold_long', 'header chain has been on hold for a long time', { kind: next.kind, reason: next.reason, minutes: Math.round((now - next.since) / 60_000) });
        next.lastAlertAt = now;
      }
      await this.storage.put('hold', next);
    } else if (resumesAgreement(result)) {
      if (hold) {
        console.warn('header chain hold cleared', { kind: hold.kind, minutes: Math.round((now - hold.since) / 60_000) });
        await this.storage.delete('hold');
      }
    } else if (hold && now - hold.since >= HOLD_ALERT_AFTER_MS && now - (hold.lastAlertAt ?? 0) >= ALERT_EVERY_MS) {
      logAlert('header_chain.hold_ongoing', 'header chain still on hold', { kind: hold.kind, reason: hold.reason, lastRun: result.status });
      await this.storage.put('hold', { ...hold, lastAlertAt: now });
    }
  }

/** Make sure the sync alarm is armed (invoice lookups and the cron call this). */
  async ensureAlarm(): Promise<void> {
    if ((await this.storage.getAlarm()) === null) await this.storage.setAlarm(Date.now() + 1_000);
  }

  override async alarm(): Promise<void> {
    let delay = SYNC_INTERVAL_MS;
    try {
      const r = await this.sync();
      const behind = (r.status === 'advanced' || r.status === 'reorg') && r.behind;
      if (behind) delay = CATCH_UP_MS;
      // Headers below the checkpoint that an old payment needs (REV-28); only when the sync itself is idle,
      // so one run stays inside the subrequest budget.
      const chain = !behind ? await this.load() : undefined;
      if (chain && (await this.backfillStep(chain, this.batchSize()))) delay = CATCH_UP_MS;
    } catch (err) {
      console.error('header chain sync failed', (err as Error).message);
    } finally {
      await this.alertIfStale().catch((err: Error) => console.error('header chain stale check failed', err.message));
      await this.storage.setAlarm(Date.now() + delay);
    }
  }
}
