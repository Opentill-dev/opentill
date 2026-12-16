// The per-store opt-in for the click-free payment reveal (ADR 0005 addendum).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHarness, createInvoice, STORE, type Harness } from './harness';
import { ownerWithPasskey } from './auth-helpers';

const session = (p: string) => `/session/v1/stores/${STORE}/${p}`;
let h: Harness;

beforeEach(async () => {
  h = await createHarness();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const shopper = async (id: string) => (await (await h.request(`/checkout/${id}/status`)).json()) as Record<string, unknown>;

describe('auto reveal setting', () => {
  it('is off by default: the shopper status does not carry it', async () => {
    const id = await createInvoice(h);
    expect((await shopper(id)).autoReveal).toBeUndefined();
  });

  it('an owner turns it on with a step-up: audited, shown to the shopper page, and a repeat changes nothing', async () => {
    const { b } = await ownerWithPasskey(h);
    const put = (autoReveal: unknown) => b.fetch(session('auto-reveal'), { method: 'PUT', json: { autoReveal } });
    expect(await (await b.fetch(session('auto-reveal'))).json()).toEqual({ autoReveal: false });
    expect((await put('yes')).status).toBe(422);
    const res = await put(true);
    expect(await res.json()).toEqual({ autoReveal: true, changed: true });
    expect(await (await put(true)).json()).toEqual({ autoReveal: true, changed: false });
    expect(h.db.prepare("SELECT outcome FROM audit_log WHERE action = 'auto_reveal_changed'").all()).toHaveLength(1);
    const id = await createInvoice(h);
    expect((await shopper(id)).autoReveal).toBe(true);
    await put(false);
    expect((await shopper(id)).autoReveal).toBeUndefined();
  });

  it('an API key cannot change it', async () => {
    const res = await h.api(`/api/v1/stores/${STORE}/auto-reveal`, { method: 'PUT', body: JSON.stringify({ autoReveal: true }) });
    expect(res.status).toBe(403);
  });
});
