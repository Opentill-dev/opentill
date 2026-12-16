// Route-level checks: permissions (CODE-08), wallet change requests (CODE-02),
// invoice validation before side effects (CODE-05) and rate freshness (CODE-13).
import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { hasPermission, Policies } from '../src/permissions';
import { createHarness, createInvoice, STORE, type Harness } from './harness';

describe('Greenfield permissions (CODE-08)', () => {
  it('follows the BTCPay hierarchy and store scopes', () => {
    expect(hasPermission(['btcpay.store.canmodifystoresettings'], Policies.CanCreateInvoice, 's1')).toBe(true);
    expect(hasPermission(['btcpay.store.canmodifyinvoices'], Policies.CanManageInvoiceStatus, 's1')).toBe(true);
    expect(hasPermission(['btcpay.store.canviewstoresettings'], Policies.CanViewInvoices, 's1')).toBe(true);
    expect(hasPermission(['btcpay.store.canviewstoresettings'], Policies.CanCreateInvoice, 's1')).toBe(false);
    expect(hasPermission(['btcpay.store.cancreateinvoice'], Policies.CanViewInvoices, 's1')).toBe(false);
    expect(hasPermission(['btcpay.store.canviewinvoices:s1'], Policies.CanViewInvoices, 's1')).toBe(true);
    expect(hasPermission(['btcpay.store.canviewinvoices:s2'], Policies.CanViewInvoices, 's1')).toBe(false);
    expect(hasPermission(['unrestricted'], Policies.CanManageInvoiceStatus, 's1')).toBe(true);
    expect(hasPermission([], Policies.CanViewInvoices, 's1')).toBe(false);
  });

  it('CODE-08: every /api/v1 route refuses a key with no permissions', async () => {
    const h = await createHarness({ permissions: [] });
    const routes = app.routes.filter((r) => r.path.startsWith('/api/v1/stores/') && r.path !== '/api/v1/stores/:storeId/*');
    expect(routes.length).toBeGreaterThan(10);
    for (const r of routes) {
      const path = r.path.replace(':storeId', STORE).replace(/:[A-Za-z]+/g, 'x').replace(/\*/g, 'x');
      const method = r.method === 'ALL' ? 'POST' : r.method;
      const res = await h.api(path, { method, ...(method === 'GET' ? {} : { body: '{}' }) });
      const body = (await res.json()) as { code: string };
      // Either the permission guard, or a static refusal that does nothing.
      expect([403, 501], `${r.method} ${r.path}`).toContain(res.status);
      expect(['missing-permission', 'not-implemented', 'forbidden'], `${r.method} ${r.path}`).toContain(body.code);
    }
  });

  it('CODE-08: a create-only key can create but not read invoices', async () => {
    const h = await createHarness({ permissions: ['btcpay.store.cancreateinvoice'] });
    const id = await createInvoice(h);
    const res = await h.api(`/api/v1/stores/${STORE}/invoices/${id}`);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'missing-permission' });
  });

  it('CODE-08: a key scoped to another store gets nothing; last_used_at is updated', async () => {
    const h = await createHarness({ permissions: ['btcpay.store.cancreateinvoice:other'] });
    const res = await h.api(`/api/v1/stores/${STORE}/invoices`, { method: 'POST', body: JSON.stringify({ amount: '0.001' }) });
    expect(res.status).toBe(403);
    expect((h.db.prepare("SELECT last_used_at FROM api_keys WHERE id = 'k1'").get() as { last_used_at: number }).last_used_at).toBeGreaterThan(0);
  });
});

describe('wallet change requests (CODE-02, ADR 0011)', () => {
  it('CODE-02: the old unauthenticated paths are gone, and the session routes answer 401 before Turnstile or any lookup, with or without a store', async () => {
    const h = await createHarness();
    for (const store of [STORE, 'no-such-store']) {
      const old = await h.request(`/stores/${store}/wallet/change-request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-turnstile-response': 'tok' },
        body: JSON.stringify({ descriptor: 'wpkh(xpub...)' }),
      });
      expect(old.status).toBe(404);
      const res = await h.request(`/session/v1/stores/${store}/wallet/change-request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://pay.example.com' },
        body: JSON.stringify({ descriptor: 'wpkh(xpub...)' }),
      });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ code: 'unauthenticated' });
    }
    expect(h.turnstile.calls).toBe(0);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM wallet_change_requests').get()).toEqual({ n: 0 });
  });
});

describe('invoice creation validates before any side effect (CODE-05)', () => {
  const sideEffects = (h: Harness) => ({
    rows: (h.db.prepare('SELECT COUNT(*) AS n FROM invoices').get() as { n: number }).n,
    objects: h.invoices.instances.size,
    allocator: h.allocators.instances.size,
  });

  it.each([
    [{ amount: '1', checkout: { expirationMinutes: 'abc' } }],
    [{ amount: '1', checkout: { expirationMinutes: -5 } }],
    [{ amount: '1', checkout: { expirationMinutes: 1e9 } }],
    [{ amount: '1', metadata: { x: 'y'.repeat(5000) } }],
    [{ amount: '9'.repeat(400) }],
    [{ amount: '1', currency: 42 }],
    [{ amount: '100', currency: 'SATS' }],
  ])('CODE-05: refuses %j with 422 and creates nothing', async (body) => {
    const h = await createHarness();
    const res = await h.api(`/api/v1/stores/${STORE}/invoices`, { method: 'POST', body: JSON.stringify(body) });
    expect(res.status).toBe(422);
    expect(sideEffects(h)).toEqual({ rows: 0, objects: 0, allocator: 0 });
  });

  it('CODE-13: fiat pricing refuses a stale or untimestamped rate, accepts a fresh one', async () => {
    const h = await createHarness();
    const create = () => h.api(`/api/v1/stores/${STORE}/invoices`, { method: 'POST', body: JSON.stringify({ amount: '50', currency: 'USD' }) });
    h.kv.set('rate:BTC_USD', '100000');
    expect(await (await create()).json()).toMatchObject({ code: 'rate-unavailable' });
    h.kv.set('rate:BTC_USD', JSON.stringify({ rate: 100_000, sources: ['a', 'b'], fetchedAt: Date.now() - 11 * 60_000 }));
    expect(await (await create()).json()).toMatchObject({ code: 'rate-unavailable', message: expect.stringMatching(/stale/) });
    h.kv.set('rate:BTC_USD', JSON.stringify({ rate: 100_000, sources: ['a', 'b'], fetchedAt: Date.now() }));
    const res = await create();
    expect(res.status).toBe(200);
    const id = ((await res.json()) as { id: string }).id;
    expect(h.db.prepare('SELECT amount_sats FROM invoices WHERE id = ?').get(id)).toEqual({ amount_sats: 50_000 });
  });
});
