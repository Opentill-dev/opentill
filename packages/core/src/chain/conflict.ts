import type { EsploraClient, Outspend } from './esplora';
import type { LedgerEntry } from './ledger';

/** Outspend lookups (each on both sources) one check may make for CHAIN-06. */
export const MAX_CONFLICT_LOOKUPS = 12;

/**
 * Whether every transaction behind `entries` has been invalidated by a CONFIRMED conflicting transaction
 * (audit CHAIN-06). A payment that only left the mempools (eviction, a source restart, a low fee) may still
 * confirm, so absence alone is never a drop.
 *
 * A transaction counts as conflicted when, for one of its tracked inputs, BOTH sources report that the input is
 * spent by another transaction, the same one, confirmed. Anything else (a source error, the input unspent or
 * spent by the payment itself, a mempool-only spender, the sources disagreeing, an entry without tracked inputs,
 * or the lookup budget running out) is "not proven" and the answer is false: the invoice holds.
 */
export async function conflictConfirmed(
  primary: EsploraClient,
  secondary: EsploraClient,
  entries: readonly LedgerEntry[],
  maxLookups: number = MAX_CONFLICT_LOOKUPS,
): Promise<boolean> {
  const txs = new Map<string, string[]>();
  for (const e of entries) {
    if (e.state === 'conflicted' || e.state === 'replaced') continue;
    if (!txs.has(e.txid)) txs.set(e.txid, e.inputs ?? []);
  }
  if (txs.size === 0) return false;
  let lookups = 0;
  for (const [txid, inputs] of txs) {
    let conflicted = false;
    for (const input of inputs) {
      if (lookups >= maxLookups) return false;
      lookups++;
      const [prevTxid, vout] = input.split(':');
      const at = (c: EsploraClient): Promise<Outspend | undefined> => c.outspend(prevTxid!, Number(vout)).catch(() => undefined);
      const [a, b] = await Promise.all([at(primary), at(secondary)]);
      if (
        a?.spent && b?.spent &&
        a.txid === b.txid && a.txid !== txid &&
        a.status.confirmed && b.status.confirmed
      ) {
        conflicted = true;
        break;
      }
    }
    if (!conflicted) return false;
  }
  return true;
}
