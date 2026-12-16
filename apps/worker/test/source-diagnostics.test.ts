// Found in the first signet run: failures that named no reason, and a rate source labelled by a fixed name.
import { describe, expect, it } from 'vitest';
import { refreshRates } from '../src/cron';
import type { Env } from '../src/env';
import { redactAddresses } from '../src/log';

describe('redactAddresses', () => {
  it('keeps the reason and the host, not the address looked up', () => {
    const message = 'GET /address/tb1qdwef4ml5p2n7eat6vywj87q674m4clcuwss3dp/txs failed: The operation was aborted (mempool.space)';
    expect(redactAddresses(message)).toBe('GET /address/<redacted>/txs failed: The operation was aborted (mempool.space)');
    expect(redactAddresses('GET /blocks/tip/height: 502 (blockstream.info)')).toBe('GET /blocks/tip/height: 502 (blockstream.info)');
  });
});

describe('refreshRates source label', () => {
  it('records the configured host, not a fixed name', async () => {
    const stored = new Map<string, string>();
    const env = {
      MEMPOOL_URL: 'https://mempool.example.org/',
      RATE_CURRENCIES: 'USD',
      RATES: { put: async (k: string, v: string) => void stored.set(k, v) },
    } as unknown as Env;
    const fetchImpl = (async (url: string) =>
      Response.json(url.includes('/api/v1/prices') ? { USD: 100_000 } : { data: { currency: 'BTC', rates: { USD: '100000' } } })) as unknown as typeof fetch;
    expect(await refreshRates(env, 1, fetchImpl)).toEqual(['USD']);
    expect(JSON.parse(stored.get('rate:BTC_USD')!).sources).toEqual(['mempool.example.org', 'coinbase']);
  });
});
