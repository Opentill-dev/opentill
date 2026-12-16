// The shopper API client maps the worker's answers to error kinds the page understands.
import { describe, expect, it } from 'vitest';
import { createApi } from '../src/shared/api';
import { buildBip21 } from '../src/shared/bip21';
import { MAIN_ADDR } from './helpers';

const respond = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })) as unknown as typeof fetch;

describe('reveal error mapping', () => {
  it.each([
    [503, { code: 'service-unavailable' }, 'service-unavailable'],
    [503, { code: 'turnstile-unavailable' }, 'turnstile-unavailable'],
    [503, { code: 'address-unavailable' }, 'address-unavailable'],
    [503, { code: 'rate-limit-unavailable' }, 'address-unavailable'],
    [429, { code: 'onchain-unavailable' }, 'onchain-unavailable'],
    [429, { code: 'rate-limited' }, 'rate-limited'],
    [409, { code: 'invoice-not-payable' }, 'not-payable'],
    [409, { code: 'no-payment-method' }, 'no-payment-method'],
    [403, { code: 'turnstile-required' }, 'turnstile-required'],
    [403, { code: 'turnstile-failed' }, 'turnstile-failed'],
    [404, { code: 'invoice-not-found' }, 'not-found'],
    [500, {}, 'unexpected'],
  ])('%i %o -> %s', async (status, body, kind) => {
    const r = await createApi(respond(status, body)).reveal('id', 'tok');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe(kind);
  });

  it('accepts a well-formed reveal and refuses a malformed one', async () => {
    const good = { address: MAIN_ADDR, amountSats: 1000, dueSats: 1000, bip21: buildBip21(MAIN_ADDR, 1000), expiresAt: 1 };
    expect((await createApi(respond(200, good)).reveal('id', 'tok')).ok).toBe(true);
    expect((await createApi(respond(200, { ...good, dueSats: '1000' })).reveal('id', 'tok')).ok).toBe(false);
  });

  it('sends the token in the Turnstile header, no credentials, and nothing else', async () => {
    let seen: RequestInit | undefined;
    const f = (async (_url: string, init: RequestInit) => ((seen = init), new Response('{}', { status: 500 }))) as unknown as typeof fetch;
    await createApi(f).reveal('id', 'tok-9');
    expect(seen?.method).toBe('POST');
    expect((seen?.headers as Record<string, string>)['cf-turnstile-response']).toBe('tok-9');
    expect(seen?.credentials).toBe('omit');
  });

  it('a 429 status poll carries the Retry-After (capped at 10 minutes)', async () => {
    const r = await createApi(respond(429, { code: 'rate-limited' }, { 'Retry-After': '9999' })).status('id');
    expect(r).toEqual({ ok: false, error: { kind: 'rate-limited', retryAfterMs: 600_000 } });
  });
});
