// The dashboard creates invoices through /session/v1 (same handler as the Greenfield route).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHarness, STORE, type Harness } from './harness';
import { addUser, ownerWithPasskey } from './auth-helpers';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('POST /session/v1/stores/:id/invoices', () => {
  it('a signed-in owner creates an invoice with metadata and sees it in the list', async () => {
    const { b } = await ownerWithPasskey(h);
    const res = await b.fetch(`/session/v1/stores/${STORE}/invoices`, { method: 'POST', json: { amount: '0.0015', currency: 'BTC', metadata: { orderId: 'A-1', itemDesc: 'Shirt' } } });
    expect(res.status).toBe(200);
    const inv = (await res.json()) as { id: string; metadata: Record<string, string>; checkoutLink: string };
    expect(inv.metadata).toEqual({ orderId: 'A-1', itemDesc: 'Shirt' });
    expect(inv.checkoutLink).toContain(inv.id);
    const list = (await (await b.fetch(`/session/v1/stores/${STORE}/invoices`)).json()) as Array<{ id: string }>;
    expect(list.map((i) => i.id)).toContain(inv.id);
  });

  it('refuses a bad amount, and a signed-out caller', async () => {
    const { b } = await ownerWithPasskey(h);
    expect((await b.fetch(`/session/v1/stores/${STORE}/invoices`, { method: 'POST', json: { amount: '-1' } })).status).toBe(422);
    expect((await h.request(`/session/v1/stores/${STORE}/invoices`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"amount":"1"}' })).status).toBeGreaterThanOrEqual(401);
  });

  it('a viewer cannot create one', async () => {
    addUser(h, { id: 'u2', email: 'viewer@example.com', store: STORE, role: 'viewer' });
    const v = (await ownerWithPasskey(h, 'viewer@example.com')).b;
    expect((await v.fetch(`/session/v1/stores/${STORE}/invoices`, { method: 'POST', json: { amount: '1' } })).status).toBe(403);
  });
});
