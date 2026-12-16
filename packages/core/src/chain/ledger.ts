import type { EsploraTx } from './esplora';

/**
 * Per-output payment ledger (audit CHAIN-06). One entry per outpoint
 * (txid, vout) paying an invoice address. An invoice may be paid by several
 * outputs across several transactions (split payments); the amount paid is the
 * sum of its non-conflicted entries.
 */
export interface LedgerEntry {
  txid: string;
  vout: number;
  /** Integer satoshis. */
  value: number;
  address: string;
  /** Unix ms when this outpoint was first observed. */
  firstSeen: number;
  /** Set once confirmed. */
  blockHash?: string;
  height?: number;
  /**
   * Lifecycle of the entry. `conflicted` only when a conflicting transaction
   * confirms, never on mempool absence alone.
   */
  state?: 'mempool' | 'confirmed' | 'replaced' | 'conflicted';
  /**
   * Up to MAX_TRACKED_INPUTS outpoints (`txid:vout`) the paying transaction spends. If one of them is later spent
   * by another transaction that confirms, this payment can never confirm (CHAIN-06). Only the first few are kept to
   * bound the stored ledger: a conflict on an untracked input is not detected, and the invoice then waits out its
   * deadline into merchant review instead of being dropped (fail safe).
   */
  inputs?: string[];
}

/** Inputs kept per ledger entry (see `LedgerEntry.inputs`). */
export const MAX_TRACKED_INPUTS = 4;

export const outpointKey = (e: Pick<LedgerEntry, 'txid' | 'vout'>): string => `${e.txid}:${e.vout}`;

/**
 * Build ledger entries for `addresses` from an Esplora tx list.
 * `previous` keeps the original `firstSeen` of known outpoints.
 */
export function ledgerFromEsplora(
  addresses: string | readonly string[],
  txs: readonly EsploraTx[],
  now: number,
  previous: readonly LedgerEntry[] = [],
): LedgerEntry[] {
  const wanted = new Set(typeof addresses === 'string' ? [addresses] : addresses);
  const seen = new Map(previous.map((e) => [outpointKey(e), e.firstSeen]));
  const out: LedgerEntry[] = [];
  for (const tx of txs) {
    tx.vout.forEach((o, vout) => {
      if (!o.scriptpubkey_address || !wanted.has(o.scriptpubkey_address)) return;
      if (!Number.isSafeInteger(o.value) || o.value <= 0) return;
      const e: LedgerEntry = {
        txid: tx.txid,
        vout,
        value: o.value,
        address: o.scriptpubkey_address,
        firstSeen: seen.get(`${tx.txid}:${vout}`) ?? now,
        state: tx.status.confirmed ? 'confirmed' : 'mempool',
      };
      if (tx.status.block_hash) e.blockHash = tx.status.block_hash;
      if (tx.status.block_height !== undefined) e.height = tx.status.block_height;
      if (tx.vin && tx.vin.length > 0) e.inputs = tx.vin.slice(0, MAX_TRACKED_INPUTS).map(outpointKey);
      out.push(e);
    });
  }
  return out;
}

const counts = (e: LedgerEntry): boolean => e.state !== 'conflicted' && e.state !== 'replaced';

/** Sum of counted entries paying the invoice's address(es), in satoshis. */
export function sumForInvoice(entries: readonly LedgerEntry[], addresses: string | readonly string[]): number {
  const wanted = new Set(typeof addresses === 'string' ? [addresses] : addresses);
  return entries.filter((e) => counts(e) && wanted.has(e.address)).reduce((s, e) => s + e.value, 0);
}

/** Confirmations of one entry at `tipHeight` (0 if unconfirmed). */
export function entryConfirmations(e: LedgerEntry, tipHeight: number): number {
  if (e.height === undefined || !e.blockHash) return 0;
  return Math.max(0, tipHeight - e.height + 1);
}

/** Depth of an invoice = minimum depth across its contributing entries. */
export function minConfirmations(entries: readonly LedgerEntry[], tipHeight: number): number {
  const c = entries.filter(counts);
  return c.length === 0 ? 0 : Math.min(...c.map((e) => entryConfirmations(e, tipHeight)));
}
