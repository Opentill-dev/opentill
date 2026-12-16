import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { SITEVERIFY_URL, isTurnstileTestSecret, requireTurnstile, verifyTurnstile } from '../src/turnstile';

type Call = { url: string; body: Record<string, string> };

function fakeFetch(response: Record<string, unknown> | (() => Response | Promise<Response>)) {
  const calls: Call[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, string> });
    if (typeof response === 'function') return response();
    return new Response(JSON.stringify(response), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { impl, calls };
}

const ok = { success: true, action: 'checkout', hostname: 'pay.example.com', challenge_ts: '2026-12-03T00:00:00Z', 'error-codes': [] };
const base = { token: 'tok', secret: 'sec', remoteIp: '203.0.113.7', expectedAction: 'checkout', expectedHostname: 'pay.example.com' };

describe('verifyTurnstile', () => {
  it('accepts a valid token and sends secret, response, remoteip and idempotency_key', async () => {
    const f = fakeFetch(ok);
    const r = await verifyTurnstile({ ...base, fetchImpl: f.impl });
    expect(r).toMatchObject({ success: true, action: 'checkout', hostname: 'pay.example.com', errorCodes: [] });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.url).toBe(SITEVERIFY_URL);
    expect(f.calls[0]!.body).toMatchObject({ secret: 'sec', response: 'tok', remoteip: '203.0.113.7' });
    expect(f.calls[0]!.body.idempotency_key).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('rejects a token solved for another action', async () => {
    const r = await verifyTurnstile({ ...base, fetchImpl: fakeFetch({ ...ok, action: 'login' }).impl });
    expect(r).toMatchObject({ success: false, errorCodes: ['action-mismatch'] });
  });

  it('rejects a token solved on another hostname', async () => {
    const r = await verifyTurnstile({ ...base, fetchImpl: fakeFetch({ ...ok, hostname: 'evil.example' }).impl });
    expect(r).toMatchObject({ success: false, errorCodes: ['hostname-mismatch'] });
  });

  it('passes through siteverify failures', async () => {
    const r = await verifyTurnstile({ ...base, fetchImpl: fakeFetch({ success: false, 'error-codes': ['timeout-or-duplicate'] }).impl });
    expect(r).toEqual({ success: false, errorCodes: ['timeout-or-duplicate'] });
  });

  it('fails closed on network failure after one retry with the same idempotency key', async () => {
    const f = fakeFetch(() => {
      throw new TypeError('fetch failed');
    });
    const r = await verifyTurnstile({ ...base, fetchImpl: f.impl });
    expect(r).toEqual({ success: false, errorCodes: ['network-error'] });
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0]!.body.idempotency_key).toBe(f.calls[1]!.body.idempotency_key);
  });

  it('fails closed on a 5xx or non-JSON response', async () => {
    const r1 = await verifyTurnstile({ ...base, fetchImpl: fakeFetch(() => new Response('oops', { status: 502 })).impl });
    expect(r1.success).toBe(false);
    const r2 = await verifyTurnstile({ ...base, fetchImpl: fakeFetch(() => new Response('<html>')).impl });
    expect(r2).toEqual({ success: false, errorCodes: ['network-error'] });
  });

  it('rejects a missing token or secret without calling siteverify', async () => {
    const f = fakeFetch(ok);
    expect(await verifyTurnstile({ ...base, token: '', fetchImpl: f.impl })).toEqual({ success: false, errorCodes: ['missing-input-response'] });
    expect(await verifyTurnstile({ ...base, token: undefined, fetchImpl: f.impl })).toMatchObject({ success: false });
    expect(await verifyTurnstile({ ...base, secret: undefined, fetchImpl: f.impl })).toEqual({ success: false, errorCodes: ['missing-input-secret'] });
    expect(await verifyTurnstile({ ...base, token: 'x'.repeat(2049), fetchImpl: f.impl })).toMatchObject({ success: false });
    expect(f.calls).toHaveLength(0);
  });

  it('recognises Cloudflare test secrets', () => {
    expect(isTurnstileTestSecret('1x0000000000000000000000000000000AA')).toBe(true);
    expect(isTurnstileTestSecret('2x0000000000000000000000000000000AA')).toBe(true);
    expect(isTurnstileTestSecret('0x4AAAAAAAreal-secret')).toBe(false);
  });
});

describe('requireTurnstile middleware', () => {
  const env = { TURNSTILE_SECRET: 'sec', PUBLIC_BASE_URL: 'https://pay.example.com' };
  const appWith = (f: typeof fetch) => {
    const app = new Hono<{ Bindings: typeof env }>();
    app.post('/x', requireTurnstile('checkout', f), async (c) => {
      const body = await c.req.json<{ amount: number }>();
      return c.json({ amount: body.amount });
    });
    return app;
  };

  it('accepts a token from the JSON body and leaves the body readable', async () => {
    const f = fakeFetch(ok);
    const res = await appWith(f.impl).request(
      '/x',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ amount: 5, 'cf-turnstile-response': 'tok' }) },
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ amount: 5 });
    expect(f.calls[0]!.body.response).toBe('tok');
  });

  it('accepts a token from the header', async () => {
    const f = fakeFetch(ok);
    const res = await appWith(f.impl).request(
      '/x',
      { method: 'POST', headers: { 'content-type': 'application/json', 'cf-turnstile-response': 'hdr' }, body: '{"amount":1}' },
      env,
    );
    expect(res.status).toBe(200);
    expect(f.calls[0]!.body.response).toBe('hdr');
  });

  it('refuses a missing token with 403', async () => {
    const res = await appWith(fakeFetch(ok).impl).request('/x', { method: 'POST', body: '{}' }, env);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'turnstile-required' });
  });

  it('refuses a wrong action with 403 and a network failure with 503', async () => {
    const opts = { method: 'POST', headers: { 'cf-turnstile-response': 'tok' } };
    expect((await appWith(fakeFetch({ ...ok, action: 'other' }).impl).request('/x', opts, env)).status).toBe(403);
    const down = fakeFetch(() => {
      throw new Error('down');
    });
    expect((await appWith(down.impl).request('/x', opts, env)).status).toBe(503);
  });

  it('fails closed with 503 when TURNSTILE_SECRET is unset', async () => {
    const res = await appWith(fakeFetch(ok).impl).request(
      '/x',
      { method: 'POST', headers: { 'cf-turnstile-response': 'tok' } },
      { PUBLIC_BASE_URL: 'https://pay.example.com' },
    );
    expect(res.status).toBe(503);
  });

  it('CODE-18: a Cloudflare test secret is refused unless PUBLIC_BASE_URL is local', async () => {
    const f = fakeFetch(ok);
    const opts = { method: 'POST', headers: { 'cf-turnstile-response': 'tok' } };
    const test = '1x0000000000000000000000000000000AA';
    const prod = await appWith(f.impl).request('/x', opts, { TURNSTILE_SECRET: test, PUBLIC_BASE_URL: 'https://pay.example.com' });
    expect(prod.status).toBe(503);
    expect(f.calls).toHaveLength(0);
    const res = await appWith(f.impl).request('/x', { ...opts, body: '{"amount":1}' }, { TURNSTILE_SECRET: test, PUBLIC_BASE_URL: 'http://localhost:8787' });
    expect(res.status).toBe(200);
  });
});
