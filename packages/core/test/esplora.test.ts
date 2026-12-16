import { describe, expect, it } from 'vitest';
import {
  EsploraClient,
  EsploraError,
  parseAddressTxs,
  parseEsploraTx,
  parseBlockTxCount,
  parseMerkleProof,
  parseTipHeight,
  type FetchLike,
} from '../src/chain/esplora';

const TXID = 'a'.repeat(64);
const HASH = 'b'.repeat(64);
const ok = (over: Record<string, unknown> = {}) => ({
  txid: TXID,
  status: { confirmed: true, block_height: 100, block_hash: HASH },
  vout: [{ scriptpubkey_address: 'bc1qx', value: 1000 }],
  ...over,
});

describe('strict Esplora validation (CODE-12)', () => {
  it('accepts a well-formed tx and drops unknown fields', () => {
    expect(parseEsploraTx({ ...ok(), fee: 5 })).toEqual(ok());
    // Inputs keep only their outpoint (CHAIN-06).
    expect(parseEsploraTx({ ...ok(), vin: [{ txid: HASH, vout: 1, junk: true }] })).toEqual({ ...ok(), vin: [{ txid: HASH, vout: 1 }] });
  });

  it.each([
    ['txid not hex', ok({ txid: 'zz' })],
    ['uppercase txid', ok({ txid: 'A'.repeat(64) })],
    ['vout missing', ok({ vout: undefined })],
    ['empty vout', ok({ vout: [] })],
    ['negative value', ok({ vout: [{ value: -1 }] })],
    ['fractional value', ok({ vout: [{ value: 1.5 }] })],
    ['value above 21e14', ok({ vout: [{ value: 2_100_000_000_000_001 }] })],
    ['value as string', ok({ vout: [{ value: '1000' }] })],
    ['address not a string', ok({ vout: [{ value: 1, scriptpubkey_address: 5 }] })],
    ['confirmed without hash', ok({ status: { confirmed: true, block_height: 1 } })],
    ['confirmed with bad height', ok({ status: { confirmed: true, block_height: -1, block_hash: HASH } })],
    ['unconfirmed with a block hash', ok({ status: { confirmed: false, block_hash: HASH } })],
    ['status not boolean', ok({ status: { confirmed: 'yes' } })],
  ])('CODE-12: rejects %s', (_name, tx) => {
    expect(() => parseEsploraTx(tx)).toThrow(EsploraError);
  });

  it('CODE-10: a 200 response that is not an array fails closed', () => {
    expect(() => parseAddressTxs({})).toThrow(EsploraError);
    expect(() => parseAddressTxs({ error: 'rate limited' })).toThrow(EsploraError);
    expect(() => parseAddressTxs('[]')).toThrow(EsploraError);
    expect(parseAddressTxs([])).toEqual([]);
  });

  it('CODE-12: caps the number of transactions', () => {
    expect(() => parseAddressTxs(Array.from({ length: 76 }, () => ok({ status: { confirmed: false } })))).toThrow(/too many/);
  });

  it('CODE-21: a full page of confirmed txs is refused when the history must be complete', () => {
    const page = Array.from({ length: 25 }, () => ok());
    expect(parseAddressTxs(page)).toHaveLength(25);
    expect(() => parseAddressTxs(page, { requireComplete: true })).toThrow(/paginated/);
  });

  it('CODE-22: tip height is strict', () => {
    expect(parseTipHeight('870000\n')).toBe(870000);
    expect(() => parseTipHeight('123abc')).toThrow(EsploraError);
    expect(() => parseTipHeight('')).toThrow(EsploraError);
    expect(() => parseTipHeight('99999999999')).toThrow(EsploraError);
  });

  it('CODE-12: merkle proof shape and position bounds', () => {
    expect(parseMerkleProof({ block_height: 5, merkle: [HASH], pos: 1 })).toEqual({ block_height: 5, merkle: [HASH], pos: 1 });
    expect(() => parseMerkleProof({ block_height: 5, merkle: [HASH], pos: 2 })).toThrow(/out of range/);
    expect(() => parseMerkleProof({ block_height: 5, merkle: ['x'], pos: 0 })).toThrow(EsploraError);
    expect(() => parseMerkleProof({ block_height: 5, merkle: Array(33).fill(HASH), pos: 0 })).toThrow(EsploraError);
  });

  it('CODE-10: the client throws on a malformed body instead of returning it', async () => {
    const fetch: FetchLike = async () => Response.json({ error: 'oops' });
    await expect(new EsploraClient({ baseUrl: 'https://e.test', fetch }).addressTxs('bc1qx')).rejects.toThrow(EsploraError);
    const notJson: FetchLike = async () => new Response('<html>');
    await expect(new EsploraClient({ baseUrl: 'https://e.test', fetch: notJson }).addressTxs('bc1qx')).rejects.toThrow(/not JSON/);
  });
});

describe('REV-05: block tx_count', () => {
  const H = 'a'.repeat(64);
  it('reads tx_count from /block/:hash and checks the id', () => {
    expect(parseBlockTxCount({ id: H, height: 5, tx_count: 2500 }, H)).toBe(2500);
    expect(() => parseBlockTxCount({ id: 'b'.repeat(64), tx_count: 3 }, H)).toThrow(/block id/);
    for (const bad of [0, -1, 1.5, '3', null, 1_000_001]) expect(() => parseBlockTxCount({ id: H, tx_count: bad }, H)).toThrow(/tx_count/);
    expect(() => parseBlockTxCount([], H)).toThrow(/block/);
  });
});
