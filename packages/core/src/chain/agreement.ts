import type { EsploraClient } from './esplora';
import {
  entryConfirmations,
  ledgerFromEsplora,
  outpointKey,
  sumForInvoice,
  type LedgerEntry,
} from './ledger';

export type SourceObservation =
  | { ok: true; tipHeight: number; entries: LedgerEntry[] }
  | { ok: false; error: string };

export type AgreementStatus =
  | 'unavailable' // both sources down: change nothing
  | 'degraded-hold' // one source down and single-source mode not allowed: change nothing
  | 'disagree' // sources disagree: hold state
  | 'unseen' // no payment to the address
  | 'seen' // payment(s) in mempool
  | 'confirming' // confirmed, below required depth
  | 'final'; // agreed block hashes at required depth

export interface AgreementResult {
  status: AgreementStatus;
  /** Minimum confirmations across ledger entries (0 if any is unconfirmed). */
  confirmations: number;
  /** Sum of agreed ledger entries, in satoshis. */
  totalSats: number;
  /**
   * True when fewer than two sources answered. Under `singleSource: 'allow'`
   * the one source is used with one extra confirmation; under 'deny' the
   * status is `degraded-hold`.
   */
  degraded: boolean;
  /** The agreed per-outpoint ledger (empty unless status is seen/confirming/final). */
  entries: LedgerEntry[];
}

/**
 * Whether one source alone may move an invoice forward (audit CHAIN-01).
 * - 'deny' (default): with one source up, return `degraded-hold` and change
 *   nothing. One lying, compromised or MITM'd API must not settle an invoice.
 * - 'allow': merchant opt-in. Use the one source but require
 *   `requiredConfirmations + 1`, and mark the result `degraded`.
 */
export type SingleSourcePolicy = 'deny' | 'allow';

export interface AgreeOptions {
  requiredConfirmations: number;
  /** Default 'deny'. */
  singleSource?: SingleSourcePolicy;
  /**
   * The sats that settle the invoice. When the whole set of entries is not final
   * but the entries that ARE agreed at depth already sum to this, the result is
   * `final` on those entries alone: anyone who saw the address can send it dust,
   * and that must not hold a paid invoice (final audit M-03). Omit once settled.
   */
  settleAtSats?: number;
}

/** Query one source for an address. Never throws; failures become `ok: false`. */
export async function observeAddress(
  client: EsploraClient,
  address: string,
  now: number = Date.now(),
  previous: readonly LedgerEntry[] = [],
): Promise<SourceObservation> {
  try {
    const [txs, tipHeight] = await Promise.all([
      client.addressTxs(address, { requireComplete: true }),
      client.tipHeight(),
    ]);
    return { ok: true, tipHeight, entries: ledgerFromEsplora(address, txs, now, previous) };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/**
 * Index entries by outpoint. Returns undefined when one source lists the same
 * outpoint twice: that is a malformed (or lying) answer, never a sum (CODE-04).
 */
export function indexByOutpoint(entries: readonly LedgerEntry[]): Map<string, LedgerEntry> | undefined {
  const m = new Map<string, LedgerEntry>();
  for (const e of entries) {
    const k = outpointKey(e);
    if (m.has(k)) return undefined;
    m.set(k, e);
  }
  return m;
}

/** Same outpoint, same value, address, confirmation state, height, block hash and tracked inputs (CHAIN-06). */
function sameEntry(a: LedgerEntry, b: LedgerEntry): boolean {
  return (
    a.value === b.value &&
    a.address === b.address &&
    (a.state === 'confirmed') === (b.state === 'confirmed') &&
    (a.blockHash ?? null) === (b.blockHash ?? null) &&
    (a.height ?? null) === (b.height ?? null) &&
    (a.inputs ?? []).join(',') === (b.inputs ?? []).join(',')
  );
}

function summarize(
  entries: LedgerEntry[],
  confirmationsOf: (e: LedgerEntry) => number,
  required: number,
  degraded: boolean,
): AgreementResult {
  if (entries.length === 0) return { status: 'unseen', confirmations: 0, totalSats: 0, degraded, entries };
  const totalSats = sumForInvoice(entries, [...new Set(entries.map((e) => e.address))]);
  const confirmations = Math.min(...entries.map(confirmationsOf));
  const status: AgreementStatus =
    confirmations >= required ? 'final' : confirmations > 0 ? 'confirming' : 'seen';
  return { status, confirmations, totalSats, degraded, entries };
}

/**
 * Combine two sources, per ledger entry (outpoint).
 * - Both up: both must report the SAME SET of outpoints (no duplicates in
 *   either), each with the same value, address, confirmation state, height
 *   and block hash; otherwise `disagree` (CODE-04). Final when every entry has
 *   `requiredConfirmations` on both (using the lower tip).
 * - One up, `singleSource: 'deny'` (default): `degraded-hold`. The invoice
 *   holds its state. This includes 0-conf `seen`: a single lying API must not
 *   pin an invoice open or fire webhooks. `totalSats`/`confirmations` carry
 *   what the one source reported, for logging only; `entries` is empty so the
 *   caller's ledger is not overwritten by unverified data.
 * - One up, `singleSource: 'allow'` (merchant opt-in): use it, but require
 *   `requiredConfirmations + 1`; `degraded: true`. A duplicate outpoint from
 *   the one source is still `disagree`.
 * - None up: `unavailable`.
 *
 * `final` here means "agreed at depth". Callers must still verify each entry
 * locally (chain/verify.ts: raw tx, merkle proof, header PoW) before settling.
 */
export function agree(
  primary: SourceObservation,
  secondary: SourceObservation,
  options: AgreeOptions,
): AgreementResult {
  const { requiredConfirmations, singleSource = 'deny' } = options;
  if (!Number.isInteger(requiredConfirmations) || requiredConfirmations < 1) {
    throw new Error('requiredConfirmations must be a positive integer');
  }
  if (singleSource !== 'deny' && singleSource !== 'allow') {
    throw new Error("singleSource must be 'deny' or 'allow'");
  }
  if (!primary.ok && !secondary.ok) {
    return { status: 'unavailable', confirmations: 0, totalSats: 0, degraded: true, entries: [] };
  }
  const disagree = (degraded: boolean): AgreementResult => ({
    status: 'disagree',
    confirmations: 0,
    totalSats: 0,
    degraded,
    entries: [],
  });

  if (!primary.ok || !secondary.ok) {
    const only = (primary.ok ? primary : secondary) as Extract<SourceObservation, { ok: true }>;
    if (!indexByOutpoint(only.entries)) return disagree(true);
    const confs = (e: LedgerEntry) => entryConfirmations(e, only.tipHeight);
    const r = summarize(only.entries, confs, requiredConfirmations + 1, true);
    if (singleSource === 'allow') {
      return (r.status !== 'final' && settledSubset(only.entries, confs, requiredConfirmations + 1, true, options.settleAtSats)) || r;
    }
    return { status: 'degraded-hold', confirmations: r.confirmations, totalSats: r.totalSats, degraded: true, entries: [] };
  }

  const a = indexByOutpoint(primary.entries);
  const b = indexByOutpoint(secondary.entries);
  if (!a || !b) return disagree(false);

  const depth = new Map<string, number>();
  const agreed: LedgerEntry[] = [];
  let differ = a.size !== b.size;
  // An outpoint the sources do not agree on. Unconfirmed everywhere it is listed, it cannot take anything
  // away from a confirmed payment (mempools differ, e.g. on very low fees); confirmed anywhere, it holds.
  let confirmedDifference = false;
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const ea = a.get(key);
    const eb = b.get(key);
    if (ea && eb && sameEntry(ea, eb)) {
      agreed.push(ea);
      depth.set(key, Math.min(entryConfirmations(ea, primary.tipHeight), entryConfirmations(eb, secondary.tipHeight)));
    } else {
      differ = true;
      if (ea?.state === 'confirmed' || eb?.state === 'confirmed') confirmedDifference = true;
    }
  }
  const confs = (e: LedgerEntry) => depth.get(outpointKey(e)) ?? 0;
  const all = differ ? disagree(false) : summarize(agreed, confs, requiredConfirmations, false);
  if (all.status === 'final' || confirmedDifference) return all;
  return settledSubset(agreed, confs, requiredConfirmations, false, options.settleAtSats) ?? all;
}

/** `final` on the entries at depth alone, if they cover `settleAtSats`. */
function settledSubset(
  entries: LedgerEntry[],
  confirmationsOf: (e: LedgerEntry) => number,
  required: number,
  degraded: boolean,
  settleAtSats: number | undefined,
): AgreementResult | undefined {
  if (settleAtSats === undefined || settleAtSats <= 0) return undefined;
  const deep = entries.filter((e) => confirmationsOf(e) >= required);
  const r = summarize(deep, confirmationsOf, required, degraded);
  return r.status === 'final' && r.totalSats >= settleAtSats ? r : undefined;
}
