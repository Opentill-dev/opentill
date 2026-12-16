import { describe, expect, it } from 'vitest';
import { checkRateLimits, invoiceCreationRules, type RateLimiter } from '../src/rate-limit';

/** Fake binding: allows `limit` calls per key, records keys, optionally throws. */
function fakeBinding(limit: number, opts: { throws?: boolean } = {}) {
  const counts = new Map<string, number>();
  const calls: string[] = [];
  const binding: RateLimiter = {
    async limit({ key }) {
      calls.push(key);
      if (opts.throws) throw new Error('binding exploded');
      const n = counts.get(key) ?? 0;
      if (n >= limit) return { success: false };
      counts.set(key, n + 1);
      return { success: true };
    },
  };
  return { binding, calls };
}

const ids = { apiKeyId: 'k1', storeId: 's1' };

describe('checkRateLimits', () => {
  it('allows when every rule allows and uses key:/store: keys', async () => {
    const perKey = fakeBinding(30);
    const perStore = fakeBinding(60);
    const d = await checkRateLimits(invoiceCreationRules({ perKey: perKey.binding, perStore: perStore.binding }, ids), {
      onError: 'open',
    });
    expect(d).toEqual({ ok: true, degraded: [] });
    expect(perKey.calls).toEqual(['key:k1']);
    expect(perStore.calls).toEqual(['store:s1']);
  });

  it('refuses with Retry-After = period when the per-key limit is hit', async () => {
    const perKey = fakeBinding(2);
    const perStore = fakeBinding(60);
    const rules = invoiceCreationRules({ perKey: perKey.binding, perStore: perStore.binding }, ids);
    await checkRateLimits(rules, { onError: 'open' });
    await checkRateLimits(rules, { onError: 'open' });
    const d = await checkRateLimits(rules, { onError: 'open' });
    expect(d).toEqual({ ok: false, reason: 'limited', scope: 'api-key', retryAfterSeconds: 60 });
    // Stops at the first refusal: the store counter is not touched.
    expect(perStore.calls).toHaveLength(2);
  });

  it('refuses on the per-store limit across different API keys', async () => {
    const perKey = fakeBinding(30);
    const perStore = fakeBinding(1);
    const b = { perKey: perKey.binding, perStore: perStore.binding };
    expect((await checkRateLimits(invoiceCreationRules(b, { apiKeyId: 'a', storeId: 's1' }), { onError: 'open' })).ok).toBe(true);
    const d = await checkRateLimits(invoiceCreationRules(b, { apiKeyId: 'b', storeId: 's1' }), { onError: 'open' });
    expect(d).toMatchObject({ ok: false, reason: 'limited', scope: 'store' });
    // Another store is unaffected.
    expect((await checkRateLimits(invoiceCreationRules(b, { apiKeyId: 'b', storeId: 's2' }), { onError: 'open' })).ok).toBe(true);
  });

  it('fails open when the binding throws, logs, and still applies the other rule', async () => {
    const logs: string[] = [];
    const perKey = fakeBinding(30, { throws: true });
    const perStore = fakeBinding(0);
    const rules = invoiceCreationRules({ perKey: perKey.binding, perStore: perStore.binding }, ids);
    const d = await checkRateLimits(rules, { onError: 'open', log: (m) => logs.push(m) });
    expect(d).toMatchObject({ ok: false, reason: 'limited', scope: 'store' });
    expect(logs[0]).toContain('binding exploded');

    const ok = await checkRateLimits(invoiceCreationRules({ perKey: perKey.binding, perStore: fakeBinding(5).binding }, ids), {
      onError: 'open',
    });
    expect(ok).toEqual({ ok: true, degraded: ['api-key'] });
  });

  it('treats a missing binding like a failure', async () => {
    const d = await checkRateLimits(invoiceCreationRules({ perKey: undefined, perStore: undefined }, ids), { onError: 'open' });
    expect(d).toEqual({ ok: true, degraded: ['api-key', 'store'] });
  });

  it('fails closed when asked to', async () => {
    const perKey = fakeBinding(30, { throws: true });
    const d = await checkRateLimits(invoiceCreationRules({ perKey: perKey.binding, perStore: fakeBinding(5).binding }, ids), {
      onError: 'closed',
    });
    expect(d).toEqual({ ok: false, reason: 'unavailable', scope: 'api-key', retryAfterSeconds: 60 });
  });
});
