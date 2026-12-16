// Metric log lines for the cron tick (REV-35). Read-only: everything is computed from D1, and from the
// allocator's read-only `status` for the few stores whose D1 data shows released (abandoned, never reissued)
// addresses. Addresses are never reused (ADR 0005), so every released address keeps counting toward the wallet
// gap limit. Nothing here changes allocator or release behaviour.
//
// One summary line per tick, `event: "metrics.tick"`, and one `metrics.store_gap` line per store that needs
// attention. Alert on the fields in docs/launch-controls.md.
import type { Env } from './env';
import { logEvent } from './log';

/** Stores asked for their exact gap-limit summary per tick (each is one Durable Object call). */
export const MAX_GAP_STORES_PER_TICK = 20;
/** Same constants as the cron reconciler: an invoice not checked for this long while watched is stale. */
const STALE_CHECK_MS = 15 * 60_000;

export interface TickMetrics {
  /** `webhook_deliveries` rows that exhausted their retries (the queue's DLQ set; capped 500 per webhook in D1). */
  webhooksFailed: number;
  /** Age in seconds of the oldest of them, or 0. */
  webhooksFailedOldestSeconds: number;
  /** Deliveries still retrying. */
  webhooksPending: number;
  /** Watched invoices whose last check is older than 15 minutes. */
  staleWatchedInvoices: number;
  /** Expired invoices waiting for a merchant decision (paid-late, unconfirmed-at-deadline, block-reorged). */
  invoicesAwaitingReview: number;
  /** Invoices currently watched (New with an address, Seen, Confirming, Settled not yet final). */
  watchedInvoices: number;
  /** Stores with at least one released (abandoned) address, per D1. */
  storesWithAbandoned: number;
  /** Of the stores asked (up to MAX_GAP_STORES_PER_TICK, worst first), the exact figures. */
  gapStoresChecked: number;
  /** Abandoned slots (issued, never paid) summed over the stores asked. */
  abandonedSlots: number;
  /** Stores asked whose wallet gap limit usage is at 80% or more. */
  storesAtWarning: number;
  storesOverLimit: number;
  storesCannotIssue: number;
}

/** Collect the figures. Never throws for one failing store; a failing D1 read throws to the caller. */
export async function collectTickMetrics(env: Env, now: number): Promise<{ tick: TickMetrics; storeLines: Array<Record<string, unknown>> }> {
  const stale = now - STALE_CHECK_MS;
  const failed = await env.DB.prepare("SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM webhook_deliveries WHERE status = 'failed'").first<{ n: number; oldest: number | null }>();
  const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM webhook_deliveries WHERE status = 'pending'").first<{ n: number }>();
  const staleRow = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM invoices
      WHERE watching = 1 AND created_at < ? AND (last_checked_at IS NULL OR last_checked_at < ?) AND (address IS NOT NULL OR expires_at < ?)`,
  )
    .bind(stale, stale, stale)
    .first<{ n: number }>();
  const review = await env.DB.prepare("SELECT COUNT(*) AS n FROM invoices WHERE status = 'Expired' AND review_reason IS NOT NULL").first<{ n: number }>();
  const watched = await env.DB.prepare('SELECT COUNT(*) AS n FROM invoices WHERE watching = 1').first<{ n: number }>();
  const abandonedStores = await env.DB.prepare(
    `SELECT w.store_id AS store_id, COUNT(*) AS n
       FROM invoices i JOIN wallets w ON w.id = i.wallet_id
      WHERE i.address_released_at IS NOT NULL AND w.retired_at IS NULL
      GROUP BY w.store_id ORDER BY n DESC, w.store_id`,
  ).all<{ store_id: string; n: number }>();
  const candidates = abandonedStores.results ?? [];

  const storeLines: Array<Record<string, unknown>> = [];
  let abandonedSlots = 0;
  let storesAtWarning = 0;
  let storesOverLimit = 0;
  let storesCannotIssue = 0;
  let checked = 0;
  for (const { store_id: storeId, n } of candidates.slice(0, MAX_GAP_STORES_PER_TICK)) {
    try {
      const run = await env.ALLOCATOR.get(env.ALLOCATOR.idFromName(storeId)).status(storeId);
      if (!run) continue;
      checked++;
      abandonedSlots += run.abandoned;
      if (run.level === 'warning' || run.level === 'exhausted') storesAtWarning++;
      if (run.overLimit) storesOverLimit++;
      if (!run.canIssue) storesCannotIssue++;
      if (run.level !== 'ok' || run.overLimit || !run.canIssue) {
        storeLines.push({
          storeId,
          abandoned: run.abandoned,
          level: run.level,
          usedPercent: run.usedPercent,
          overLimit: run.overLimit,
          canIssue: run.canIssue,
          run: run.run,
          walletGapLimit: run.walletGapLimit,
          headroom: run.headroom,
          suggestedLimit: run.suggestedLimit,
          releasedRowsInD1: n,
        });
      }
    } catch (err) {
      logEvent('warn', 'metrics.store_gap_unavailable', { storeId, error: (err as Error).message });
    }
  }
  return {
    tick: {
      webhooksFailed: failed?.n ?? 0,
      webhooksFailedOldestSeconds: failed?.oldest ? Math.max(0, Math.floor((now - failed.oldest) / 1000)) : 0,
      webhooksPending: pending?.n ?? 0,
      staleWatchedInvoices: staleRow?.n ?? 0,
      invoicesAwaitingReview: review?.n ?? 0,
      watchedInvoices: watched?.n ?? 0,
      storesWithAbandoned: candidates.length,
      gapStoresChecked: checked,
      abandonedSlots,
      storesAtWarning,
      storesOverLimit,
      storesCannotIssue,
    },
    storeLines,
  };
}

/** Emit the tick's metric lines. A store that cannot issue is a `warn` (page the merchant); the rest is `info`. */
export async function emitTickMetrics(env: Env, now: number): Promise<TickMetrics> {
  const { tick, storeLines } = await collectTickMetrics(env, now);
  logEvent(tick.webhooksFailed > 0 || tick.storesCannotIssue > 0 ? 'warn' : 'info', 'metrics.tick', { ...tick });
  for (const line of storeLines) logEvent(line.canIssue === false ? 'warn' : 'info', 'metrics.store_gap', line);
  return tick;
}
