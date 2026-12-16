/**
 * Advance the verified header chain from two chain sources (audit REV-04,
 * REV-19, REV-27; ADR 0010).
 *
 * The chain only follows blocks that BOTH sources report. Headers hash-link
 * (each commits to its parent's hash), so two sources that name the same block
 * at height H agree on every ancestor too: agreement is checked once, at the
 * top of the range, and the headers below it are then fetched by walking
 * `prevHash` back from that block until they meet the chain we already have.
 * That costs one request per header (instead of three) and makes the fork
 * point fall out of the walk. Whatever the sources claim, every header still
 * has to pass the header rules in `header-chain.ts` (link, own target,
 * difficulty schedule from the checkpoint), and a competing branch is adopted
 * only with strictly more total work.
 *
 * Why a run ends the way it does (the distinction matters, REV-19/21):
 * - A source that is merely BEHIND (`stale`) never holds anything: the chain
 *   follows the agreed prefix, or stays where it is.
 * - Sources that name different blocks (`disagree`), serve data that fails the
 *   rules (`rejected`) or agree on a branch that forks deeper than we may
 *   follow (`deep-reorg`) are holds: see `isHold`.
 * - `unavailable` (a source erred) is neither: it changes nothing, and in
 *   particular never clears a hold.
 */
import { HeaderChain, type HeaderEntry } from './header-chain';
import { parseHeader } from './verify';

/** What the sync needs from a chain source. `EsploraClient` implements it. */
export interface HeaderSource {
  tipHeight(): Promise<number>;
  blockHashAtHeight(height: number): Promise<string>;
  blockHeader(hash: string): Promise<string>;
}

/**
 * Headers fetched per run, by default. A run costs about 4 + headers requests
 * (two tips, two hashes at the top of the range, one header each), plus up to
 * 2 x log2(range) while sources disagree: 20 keeps a normal run at 24, inside
 * the 50-subrequest limit of the Workers free plan (REV-27). Configurable
 * (`HEADER_SYNC_BATCH`, worker); paid plans (1000) can use more.
 */
export const DEFAULT_HEADERS_PER_SYNC = 20;
/** Upper bound for the configurable batch. */
export const MAX_HEADERS_PER_SYNC = 200;
/** A fork deeper than this is not followed automatically: it never happens on mainnet and needs a human (ADR 0010). */
export const MAX_REORG_DEPTH = 20;

export type SyncResult =
  /** Both sources are at (or past) our tip and agree with the chain; nothing to add. */
  | { status: 'unchanged'; tipHeight: number }
  /**
   * New agreed headers were appended. `behind`: more are available, sync again soon.
   * `disagreedAt`: the sources still differ above the agreed prefix (not a clean run).
   */
  | { status: 'advanced'; added: number; tipHeight: number; behind: boolean; disagreedAt?: number }
  /** A branch with more work replaced the end of the chain. */
  | { status: 'reorg'; added: number; dropped: HeaderEntry[]; tipHeight: number; behind: boolean; disagreedAt?: number }
  /** A source is unreachable or answered nonsense: nothing changes (not a hold, and never clears one). */
  | { status: 'unavailable'; reason: string }
  /**
   * One or both sources are BEHIND our chain (or agree on a lighter branch):
   * nothing to follow yet. Not a hold.
   */
  | { status: 'stale'; reason: string; tipHeight: number; sourceTip: number }
  /** The sources name different blocks at `height`: hold. */
  | { status: 'disagree'; height: number; reason: string }
  /** Agreed data that fails the header rules: hold, chain unchanged. */
  | { status: 'rejected'; reason: string }
  /**
   * The sources agree on a branch that forks more than MAX_REORG_DEPTH below
   * our tip (or below the checkpoint): hold until a human re-anchors (ADR 0010).
   */
  | { status: 'deep-reorg'; reason: string };

/** Results that mean the sources and the chain are in conflict: the chain must not be relied on until they agree again. */
export function isHold(r: SyncResult): r is Extract<SyncResult, { status: 'disagree' | 'rejected' | 'deep-reorg' }> {
  return r.status === 'disagree' || r.status === 'rejected' || r.status === 'deep-reorg';
}

/** Results that show both sources at our tip agreeing with the chain: the only way a hold ends. */
export function resumesAgreement(r: SyncResult): boolean {
  if (r.status === 'unchanged') return true;
  return (r.status === 'advanced' || r.status === 'reorg') && r.disagreedAt === undefined;
}

export interface SyncOptions {
  /** Headers fetched per run (default DEFAULT_HEADERS_PER_SYNC, clamped to 1..MAX_HEADERS_PER_SYNC). */
  maxHeaders?: number;
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Run one sync step. Mutates `chain` only through `extend` / `offerBranch`. Never throws. */
export async function syncHeaderChain(chain: HeaderChain, a: HeaderSource, b: HeaderSource, opts: SyncOptions = {}): Promise<SyncResult> {
  const batch = Math.min(MAX_HEADERS_PER_SYNC, Math.max(1, Math.floor(opts.maxHeaders ?? DEFAULT_HEADERS_PER_SYNC)));
  const tip = chain.tipHeight;
  const cp = chain.checkpoint.height;
  try {
    const [tipA, tipB] = await Promise.all([a.tipHeight(), b.tipHeight()]);
    const agreedTop = Math.min(tipA, tipB);
    if (agreedTop < cp) {
      return { status: 'stale', reason: 'a source is behind the checkpoint', tipHeight: tip, sourceTip: agreedTop };
    }
    const hashes = async (h: number): Promise<[string, string]> => Promise.all([a.blockHashAtHeight(h), b.blockHashAtHeight(h)]);

    // 1. The block both sources name at the top of the range (never more than `batch` above us).
    let top = Math.min(agreedTop, tip + batch);
    let [ha, hb] = await hashes(top);
    let disagreedAt: number | undefined;
    if (ha !== hb) {
      // They differ somewhere at or below `top`. Agreement is monotone for hash-linked chains, so
      // bisect for the highest block they still share, within the window we could use anyway.
      const floor = Math.max(cp, tip - MAX_REORG_DEPTH);
      let lo = floor - 1; // virtual: not asked
      let hi = top; // known to differ
      let loHash: string | undefined;
      while (hi - lo > 1) {
        const mid = lo + Math.floor((hi - lo) / 2);
        const [x, y] = await hashes(mid);
        if (x === y) {
          lo = mid;
          loHash = x;
        } else {
          hi = mid;
        }
      }
      if (loHash === undefined) {
        return { status: 'disagree', height: hi, reason: `sources report different blocks at ${hi}` };
      }
      disagreedAt = hi;
      top = lo;
      ha = loHash;
    }

    // 2. Sources behind us: nothing to follow (REV-19). Not a hold, whatever branch they are on.
    if (top < tip && !chain.contains(top, ha) && top <= tip - MAX_REORG_DEPTH) {
      return { status: 'stale', reason: `sources are ${tip - top} blocks behind and on another branch at their tip`, tipHeight: tip, sourceTip: top };
    }

    // 3. Walk back from the agreed block until we reach a block of our own chain: that is the fork point.
    const newestFirst: string[] = [];
    let h = top;
    let hash = ha;
    while (!chain.contains(h, hash)) {
      let hex: string;
      try {
        hex = await a.blockHeader(hash);
      } catch {
        hex = await b.blockHeader(hash);
      }
      const parsed = parseHeader(hex); // malformed data throws: reported as `unavailable`
      if (parsed.hash !== hash) return { status: 'rejected', reason: `header served for ${h} does not hash to the agreed block hash` };
      newestFirst.push(hex);
      hash = parsed.prevHash;
      h--;
      if (!chain.contains(h, hash) && h <= tip - MAX_REORG_DEPTH) {
        return {
          status: 'deep-reorg',
          reason: `sources agree on a branch that forks more than ${MAX_REORG_DEPTH} blocks below our tip ${tip}; it is not followed automatically (ADR 0010 recovery)`,
        };
      }
      if (h < cp) return { status: 'deep-reorg', reason: 'sources agree on a branch that does not contain the checkpoint' };
    }
    const fork = h;
    const headers = newestFirst.reverse();

    if (headers.length === 0) {
      if (disagreedAt !== undefined) {
        return { status: 'disagree', height: disagreedAt, reason: `sources report different blocks at ${disagreedAt}` };
      }
      if (top < tip) return { status: 'stale', reason: `sources are ${tip - top} blocks behind`, tipHeight: tip, sourceTip: top };
      return { status: 'unchanged', tipHeight: tip };
    }
    const behind = disagreedAt === undefined && fork + headers.length < agreedTop;
    const extra = disagreedAt === undefined ? {} : { disagreedAt };

    // 4. Extend, or adopt a branch with strictly more work.
    if (fork === tip) {
      const r = chain.extend(headers);
      if (!r.ok) return { status: 'rejected', reason: r.reason };
      return { status: 'advanced', added: r.added, tipHeight: chain.tipHeight, behind, ...extra };
    }
    const r = chain.offerBranch(fork, headers);
    if (!r.adopted) {
      // Rule failures are bad data; "not enough work" is a source on a lighter branch (behind us): not a hold.
      if (/total work/.test(r.reason)) return { status: 'stale', reason: `sources agree on a branch with less work: ${r.reason}`, tipHeight: tip, sourceTip: top };
      return { status: 'rejected', reason: r.reason };
    }
    return { status: 'reorg', added: r.added, dropped: r.dropped, tipHeight: chain.tipHeight, behind, ...extra };
  } catch (err) {
    return { status: 'unavailable', reason: errMsg(err) };
  }
}
