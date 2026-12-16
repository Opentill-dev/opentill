// CHAIN-06: a payment is dropped only when a conflicting transaction confirms.
import { describe, expect, it } from 'vitest';
import {
  agree,
  conflictConfirmed,
  EsploraClient,
  ledgerFromEsplora,
  MAX_TRACKED_INPUTS,
  parseAddressTxs,
  parseEsploraTx,
  parseOutspend,
  type LedgerEntry,
  type Outspend,
} from '../src/index';

const PAY = 'a'.repeat(64);
const PREV = 'f'.repeat(64);
const OTHER = 'c'.repeat(64);
const HASH = 'b'.repeat(64);
const confirmed = { confirmed: true, block_height: 101, block_hash: HASH };

/** A client whose outspend answers come from `answers` (`txid:vout` -> answer or Error). */
function client(answers: Record<string, Outspend | Error>): EsploraClient {
  const c = new EsploraClient({ baseUrl: 'https://x.test', fetch: async () => new Response('unused', { status: 500 }) });
  c.outspend = async (txid, vout) => {
    const a = answers[`${txid}:${vout}`] ?? { spent: false };
    if (a instanceof Error) throw a;
    return a;
  };
  return c;
}

const entry = (over: Partial<LedgerEntry> = {}): LedgerEntry => ({
  txid: PAY, vout: 0, value: 1000, address: 'bc1qaddr', firstSeen: 0, state: 'mempool', inputs: [`${PREV}:0`], ...over,
});
const spentBy = (txid: string, conf = true): Outspend => ({ spent: true, txid, status: conf ? confirmed : { confirmed: false } });

describe('parsing inputs and outspends', () => {
  it('keeps non-coinbase inputs and rejects malformed ones', () => {
    const base = { txid: PAY, status: { confirmed: false }, vout: [{ value: 1 }] };
    expect(parseEsploraTx({ ...base, vin: [{ txid: PREV, vout: 3 }, { is_coinbase: true, txid: '0'.repeat(64), vout: 4294967295 }] }).vin)
      .toEqual([{ txid: PREV, vout: 3 }]);
    expect(parseEsploraTx(base).vin).toBeUndefined();
    // A malformed input list is dropped for that tx only; the tx itself still parses.
    expect(parseEsploraTx({ ...base, vin: [{ txid: PREV, vout: 0 }, { txid: 'zz', vout: 0 }] }).vin).toBeUndefined();
    expect(parseEsploraTx({ ...base, vin: [null] }).vin).toBeUndefined();
    expect(parseEsploraTx({ ...base, vin: 'x' }).vin).toBeUndefined();
  });

  it('keeps an address readable when one of its txs has a malformed input', () => {
    const tx = (txid: string, vin: unknown) => ({ txid, status: { confirmed: false }, vout: [{ value: 1 }], vin });
    const good = tx(PAY, [{ txid: PREV, vout: 1 }]);
    const bad = tx(OTHER, [{ txid: PREV, vout: -1 }]);
    const txs = parseAddressTxs([bad, good]);
    expect(txs.map((t) => t.txid)).toEqual([OTHER, PAY]);
    expect(txs[0]!.vin).toBeUndefined();
    expect(txs[1]!.vin).toEqual([{ txid: PREV, vout: 1 }]);
  });

  it('parses spent and unspent answers', () => {
    expect(parseOutspend({ spent: false })).toEqual({ spent: false });
    expect(parseOutspend({ spent: true, txid: OTHER, vin: 0, status: confirmed })).toEqual(spentBy(OTHER));
    expect(() => parseOutspend({ spent: true, txid: 'nope', status: confirmed })).toThrow(/outspend txid/);
  });

  it('ledger entries track at most MAX_TRACKED_INPUTS inputs', () => {
    const vin = Array.from({ length: 6 }, (_, i) => ({ txid: PREV, vout: i }));
    const [e] = ledgerFromEsplora('bc1qaddr', [{ txid: PAY, status: { confirmed: false }, vout: [{ scriptpubkey_address: 'bc1qaddr', value: 5 }], vin }], 0);
    expect(e!.inputs).toHaveLength(MAX_TRACKED_INPUTS);
    expect(e!.inputs![0]).toBe(`${PREV}:0`);
  });

  it('sources that list different inputs for one outpoint disagree', () => {
    const obs = (inputs: string[]) => ({ ok: true as const, tipHeight: 100, entries: [entry({ inputs })] });
    expect(agree(obs([`${PREV}:0`]), obs([`${PREV}:1`]), { requiredConfirmations: 1 }).status).toBe('disagree');
    expect(agree(obs([`${PREV}:0`]), obs([`${PREV}:0`]), { requiredConfirmations: 1 }).status).toBe('seen');
  });
});

describe('conflictConfirmed', () => {
  const key = `${PREV}:0`;

  it('true when both sources show the same confirmed conflicting spend', async () => {
    expect(await conflictConfirmed(client({ [key]: spentBy(OTHER) }), client({ [key]: spentBy(OTHER) }), [entry()])).toBe(true);
  });

  it('false when the input is unspent, spent by the payment itself, or the spend is unconfirmed', async () => {
    expect(await conflictConfirmed(client({}), client({}), [entry()])).toBe(false);
    expect(await conflictConfirmed(client({ [key]: spentBy(PAY) }), client({ [key]: spentBy(PAY) }), [entry()])).toBe(false);
    expect(await conflictConfirmed(client({ [key]: spentBy(OTHER, false) }), client({ [key]: spentBy(OTHER, false) }), [entry()])).toBe(false);
  });

  it('false when only one source sees it, the sources name different spenders, or a source fails', async () => {
    expect(await conflictConfirmed(client({ [key]: spentBy(OTHER) }), client({}), [entry()])).toBe(false);
    expect(await conflictConfirmed(client({ [key]: spentBy(OTHER) }), client({ [key]: spentBy('d'.repeat(64)) }), [entry()])).toBe(false);
    expect(await conflictConfirmed(client({ [key]: spentBy(OTHER) }), client({ [key]: new Error('down') }), [entry()])).toBe(false);
  });

  it('false without tracked inputs or entries', async () => {
    const c = client({ [key]: spentBy(OTHER) });
    expect(await conflictConfirmed(c, c, [entry({ inputs: undefined })])).toBe(false);
    expect(await conflictConfirmed(c, c, [])).toBe(false);
  });

  it('every payment transaction must be conflicted', async () => {
    const second = entry({ txid: 'e'.repeat(64), inputs: [`${PREV}:1`] });
    const one = { [key]: spentBy(OTHER) };
    expect(await conflictConfirmed(client(one), client(one), [entry(), second])).toBe(false);
    const both = { ...one, [`${PREV}:1`]: spentBy(OTHER) };
    expect(await conflictConfirmed(client(both), client(both), [entry(), second])).toBe(true);
  });

  it('a conflict on a later input counts; the lookup budget bounds the work', async () => {
    const e = entry({ inputs: [`${PREV}:0`, `${PREV}:1`] });
    const later = { [`${PREV}:1`]: spentBy(OTHER) };
    expect(await conflictConfirmed(client(later), client(later), [e])).toBe(true);
    expect(await conflictConfirmed(client(later), client(later), [e], 1)).toBe(false);
  });
});
