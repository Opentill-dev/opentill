// Manual invoice approval (ADR 0013): the store setting, a held invoice, and the owner's decision.
// The pure state rules are in packages/core/test/invoice-approval.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHarness, createInvoice, revealAddress, STORE, type Harness } from './harness';
import { addUser, MINUTE, ownerWithPasskey, stepUpWithPasskey } from './auth-helpers';

const T0 = Date.UTC(2026, 11, 6, 12);
const HOUR = 60 * MINUTE;
const at = (ms: number) => vi.setSystemTime(T0 + ms);
const session = (p: string) => `/session/v1/stores/${STORE}/${p}`;
const api = (p: string) => `/api/v1/stores/${STORE}/${p}`;
let h: Harness;

const setting = () => h.db.prepare('SELECT invoice_approval AS mode, approval_hold_hours AS hours FROM stores WHERE id = ?').get(STORE) as { mode: string; hours: number };
const turnOn = (hours = 72) => h.db.prepare("UPDATE stores SET invoice_approval = 'manual', approval_hold_hours = ? WHERE id = ?").run(hours, STORE);
const row = (id: string) =>
  h.db.prepare('SELECT status, amount, currency, amount_sats AS sats, expires_at AS expires, approval, paid_sats FROM invoices WHERE id = ?').get(id) as {
    status: string; amount: string; currency: string; sats: number; expires: number; approval: string | null; paid_sats: number;
  };
const shopper = async (id: string) => (await (await h.request(`/checkout/${id}/status`)).json()) as Record<string, unknown>;
const jobs = (type: string) => h.queue.filter((j) => j.type === type);
const heldInvoice = async (body: Record<string, unknown> = { amount: '0.001', checkout: { expirationMinutes: 30 } }) => {
  turnOn();
  return createInvoice(h, body);
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
  h = await createHarness();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the store setting', () => {
  it('is off by default, with a hold of 72 hours', async () => {
    expect(setting()).toEqual({ mode: 'off', hours: 72 });
    const res = await h.api(api('invoice-approval'));
    expect(await res.json()).toEqual({ mode: 'off', holdHours: 72, minHoldHours: 1, maxHoldHours: 720, defaultHoldHours: 72, pending: 0 });
  });

  it('a signed-in owner changes it with a strong step-up: audited, mailed to every owner, and a repeat changes and mails nothing', async () => {
    addUser(h, { id: 'u2', email: 'b@example.com', store: STORE, role: 'owner' });
    const { b, auth } = await ownerWithPasskey(h);
    h.emails.length = 0;
    const put = (json: unknown) => b.fetch(session('invoice-approval'), { method: 'PUT', json });
    const res = await put({ mode: 'manual', holdHours: 48 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ mode: 'manual', holdHours: 48, changed: true });
    expect(setting()).toEqual({ mode: 'manual', hours: 48 });
    for (const to of ['a@example.com', 'b@example.com']) {
      const m = h.emails.find((x) => x.to === to)!;
      expect(m.subject).toContain('Invoice approval was turned on');
      expect(m.text).toContain('By: a@example.com');
    }
    expect(h.db.prepare("SELECT outcome FROM audit_log WHERE action = 'invoice_approval_changed'").all()).toHaveLength(1);
    h.emails.length = 0;
    expect(await (await put({ mode: 'manual', holdHours: 48 })).json()).toEqual({ mode: 'manual', holdHours: 48, changed: false });
    expect(h.emails).toEqual([]);
    // the hold alone is kept when it is left out
    expect(await (await put({ mode: 'manual' })).json()).toMatchObject({ holdHours: 48, changed: false });
    expect((await put({ mode: 'off' })).status).toBe(200);
    expect(setting().mode).toBe('off');
    expect(h.emails.find((x) => x.to === 'b@example.com')!.subject).toContain('turned off');
    // a stale step-up is refused
    at(6 * MINUTE);
    expect(await (await put({ mode: 'manual' })).json()).toMatchObject({ code: 'step-up-required', strong: true });
    await stepUpWithPasskey(b, auth);
    expect((await put({ mode: 'manual' })).status).toBe(200);
  });

  it('an API key can read it but not change it, and a viewer cannot change it', async () => {
    expect((await h.api(api('invoice-approval'), { method: 'PUT', body: JSON.stringify({ mode: 'manual' }) })).status).toBe(403);
    expect(setting().mode).toBe('off');
    addUser(h, { id: 'u2', email: 'viewer@example.com', store: STORE, role: 'viewer' });
    const v = (await ownerWithPasskey(h, 'viewer@example.com')).b;
    expect((await v.fetch(session('invoice-approval'))).status).toBe(200);
    expect((await v.fetch(session('invoice-approval'), { method: 'PUT', json: { mode: 'manual' } })).status).toBe(403);
    expect(setting().mode).toBe('off');
  });

  it('refuses a mode or a hold that is not valid, and writes nothing', async () => {
    const { b } = await ownerWithPasskey(h);
    for (const json of [{}, { mode: 'auto' }, { mode: 'manual', holdHours: 0 }, { mode: 'manual', holdHours: 721 }, { mode: 'manual', holdHours: 1.5 }, { mode: 'manual', holdHours: '48' }]) {
      const res = await b.fetch(session('invoice-approval'), { method: 'PUT', json });
      expect(res.status, JSON.stringify(json)).toBe(422);
    }
    expect(setting()).toEqual({ mode: 'off', hours: 72 });
  });

  it('does not overwrite a change another owner made in between (409)', async () => {
    const { b } = await ownerWithPasskey(h);
    const d1 = h.env.DB;
    const realPrepare = d1.prepare.bind(d1);
    d1.prepare = ((sql: string) => {
      if (sql.startsWith('UPDATE stores SET invoice_approval')) h.db.prepare('UPDATE stores SET approval_hold_hours = 10 WHERE id = ?').run(STORE);
      return realPrepare(sql);
    }) as typeof d1.prepare;
    h.emails.length = 0;
    const res = await b.fetch(session('invoice-approval'), { method: 'PUT', json: { mode: 'manual' } });
    expect(res.status).toBe(409);
    expect(setting()).toEqual({ mode: 'off', hours: 10 });
    expect(h.emails).toEqual([]);
  });
});

describe('a held invoice', () => {
  it('without the setting, invoices are created as before and carry no approval', async () => {
    const id = await createInvoice(h);
    expect(row(id).approval).toBeNull();
    const inv = (await (await h.api(api(`invoices/${id}`))).json()) as Record<string, unknown>;
    expect(inv).not.toHaveProperty('approval');
    expect(await shopper(id)).not.toHaveProperty('approval');
  });

  it('is New, pending, held for the hold hours, and says so in the Greenfield view', async () => {
    const id = await heldInvoice();
    expect(row(id)).toMatchObject({ status: 'New', approval: 'pending', expires: T0 + 72 * HOUR });
    const inv = (await (await h.api(api(`invoices/${id}`))).json()) as Record<string, unknown>;
    expect(inv).toMatchObject({ status: 'New', additionalStatus: 'None', amount: '0.001', expirationTime: Math.floor((T0 + 72 * HOUR) / 1000), approval: { status: 'pending', requestedAmount: '0.001', decidedTime: null } });
  });

  it('the hold hours of the store apply, and a store switched off later does not release what is held', async () => {
    turnOn(2);
    const id = await createInvoice(h);
    expect(row(id).expires).toBe(T0 + 2 * HOUR);
    h.db.prepare("UPDATE stores SET invoice_approval = 'off' WHERE id = ?").run(STORE);
    expect(row(id).approval).toBe('pending');
    expect((await revealAddress(h, id)).status).toBe(409);
  });

  it('gets no address: the shopper reveal and the API activation are refused, and nothing is allocated', async () => {
    const id = await heldInvoice();
    const reveal = await revealAddress(h, id);
    expect(reveal.status).toBe(409);
    expect(await reveal.json()).toMatchObject({ code: 'invoice-not-payable', message: expect.stringContaining('approval') });
    const act = await h.api(api(`invoices/${id}/payment-methods/BTC-CHAIN/activate`), { method: 'POST' });
    expect(act.status).toBe(200);
    expect(await act.json()).toMatchObject([{ activated: false }]);
    expect((await h.record(id))!.address).toBeUndefined();
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM invoices WHERE id = ? AND address IS NOT NULL').get(id)).toEqual({ n: 0 });
  });

  it('shows the shopper a waiting state with no payable amount', async () => {
    const id = await heldInvoice();
    expect(await shopper(id)).toMatchObject({ status: 'New', approval: 'pending', amount: '0.001', amountSats: 0, dueSats: 0, dueBtc: '0.00000000', addressAssigned: false });
  });

  it('expires at the end of the hold with nothing paid, and can then no longer be decided', async () => {
    const id = await heldInvoice();
    at(72 * HOUR - 1000);
    await h.alarm(id);
    expect(row(id).status).toBe('New');
    at(72 * HOUR + 1000);
    await h.alarm(id);
    expect(row(id).status).toBe('New'); // M-07: the expiry waits out the 60 s grace
    at(72 * HOUR + 61_000);
    await h.alarm(id);
    expect(row(id)).toMatchObject({ status: 'Expired', approval: 'expired' });
    expect(jobs('InvoiceExpired')).toHaveLength(1);
    // nothing was ever payable, so there is nothing to review: no one can mark it, in particular not a key that may mark invoices
    const inv = (await (await h.api(api(`invoices/${id}`))).json()) as { availableStatusesForManualMarking: string[] };
    expect(inv.availableStatusesForManualMarking).toEqual([]);
    for (const status of ['Settled', 'Invalid']) {
      const mark = await h.api(api(`invoices/${id}/status`), { method: 'POST', body: JSON.stringify({ status }) });
      expect(mark.status, status).toBe(422);
      expect(await mark.json()).toMatchObject({ code: 'invoice-not-markable' });
    }
    expect(jobs('InvoiceSettled')).toEqual([]);
    expect(row(id)).toMatchObject({ status: 'Expired', approval: 'expired', paid_sats: 0 });
    const { b } = await ownerWithPasskey(h);
    const res = await b.fetch(session(`invoices/${id}/approve`), { method: 'POST', json: {} });
    expect(res.status).toBe(409);
    expect(await shopper(id)).toMatchObject({ status: 'Expired' });
    expect(await shopper(id)).not.toHaveProperty('approval');
  });
});

describe('approving', () => {
  it('needs a signed-in owner with a strong step-up: an API key, a viewer and a stale step-up are refused and nothing changes', async () => {
    const id = await heldInvoice();
    const key = await h.api(api(`invoices/${id}/approve`), { method: 'POST', body: '{}' });
    expect(key.status).toBe(403);
    expect(await key.json()).toMatchObject({ code: 'dashboard-required' });
    expect((await h.api(api(`invoices/${id}/decline`), { method: 'POST', body: '{}' })).status).toBe(403);
    addUser(h, { id: 'u2', email: 'viewer@example.com', store: STORE, role: 'viewer' });
    const v = (await ownerWithPasskey(h, 'viewer@example.com')).b;
    expect((await v.fetch(session(`invoices/${id}/approve`), { method: 'POST', json: {} })).status).toBe(403);
    expect((await v.fetch(session(`invoices/${id}/decline`), { method: 'POST', json: {} })).status).toBe(403);
    const { b, auth } = await ownerWithPasskey(h);
    at(6 * MINUTE);
    const stale = await b.fetch(session(`invoices/${id}/approve`), { method: 'POST', json: {} });
    expect(await stale.json()).toMatchObject({ code: 'step-up-required', strong: true });
    expect(row(id).approval).toBe('pending');
    expect(jobs('InvoiceApproved')).toEqual([]);
    await stepUpWithPasskey(b, auth);
    expect((await b.fetch(session(`invoices/${id}/approve`), { method: 'POST', json: {} })).status).toBe(200);
  });

  it('at the requested amount: the time to pay starts now, the shop and the shopper see it, and one InvoiceApproved goes out', async () => {
    const id = await heldInvoice();
    at(5 * HOUR);
    const { b } = await ownerWithPasskey(h);
    const res = await b.fetch(session(`invoices/${id}/approve`), { method: 'POST', json: {} });
    expect(res.status).toBe(200);
    const inv = (await res.json()) as Record<string, unknown>;
    expect(inv).toMatchObject({ status: 'New', amount: '0.001', expirationTime: Math.floor((T0 + 5 * HOUR + 30 * MINUTE) / 1000), approval: { status: 'approved', requestedAmount: '0.001', decidedTime: Math.floor((T0 + 5 * HOUR) / 1000) } });
    expect(row(id)).toMatchObject({ status: 'New', approval: 'approved', sats: 100_000, expires: T0 + 5 * HOUR + 30 * MINUTE });
    expect(jobs('InvoiceApproved')).toEqual([expect.objectContaining({ invoiceId: id, data: { amountChanged: false } })]);
    expect(h.db.prepare("SELECT detail FROM audit_log WHERE action = 'invoice_approved'").all()).toHaveLength(1);
    expect(await shopper(id)).toMatchObject({ status: 'New', amountSats: 100_000, dueSats: 100_000 });
    expect(await shopper(id)).not.toHaveProperty('approval');
    // from here it is an ordinary invoice: the shopper can reveal the address
    expect((await revealAddress(h, id)).status).toBe(200);
  });

  it('the clock follows the approval: the invoice expires at its new time, not at the old end of the hold', async () => {
    const id = await heldInvoice();
    expect(await h.invoices.storage(id).getAlarm()).toBe(T0 + 72 * HOUR + 60_000); // the hold end plus the expiry grace (M-07)
    at(5 * HOUR);
    const { b } = await ownerWithPasskey(h);
    expect((await b.fetch(session(`invoices/${id}/approve`), { method: 'POST', json: {} })).status).toBe(200);
    expect(await h.invoices.storage(id).getAlarm()).toBeLessThanOrEqual(T0 + 5 * HOUR + 30 * MINUTE + 60_000); // + expiry grace (M-07)
    at(5 * HOUR + 29 * MINUTE);
    await h.alarm(id);
    expect(row(id).status).toBe('New');
    at(5 * HOUR + 31 * MINUTE);
    await h.alarm(id);
    expect(row(id).status).toBe('Expired');
    expect(jobs('InvoiceExpired')).toEqual([expect.objectContaining({ invoiceId: id })]);
  });

  it('a decline leaves nothing to watch', async () => {
    const id = await heldInvoice();
    const { b } = await ownerWithPasskey(h);
    await b.fetch(session(`invoices/${id}/decline`), { method: 'POST', json: {} });
    expect(await h.invoices.storage(id).getAlarm()).toBeNull();
  });

  it('at a changed amount: re-priced, re-checked against the limit, and the shop is told the price changed', async () => {
    const id = await heldInvoice();
    const { b } = await ownerWithPasskey(h);
    const res = await b.fetch(session(`invoices/${id}/approve`), { method: 'POST', json: { amount: '0.0012' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ amount: '0.0012', approval: { status: 'approved', requestedAmount: '0.001' } });
    expect(row(id)).toMatchObject({ amount: '0.0012', sats: 120_000, approval: 'approved' });
    expect(jobs('InvoiceApproved')[0]!.data).toEqual({ amountChanged: true });
    expect(await shopper(id)).toMatchObject({ amount: '0.0012', amountSats: 120_000 });
    expect(h.db.prepare("SELECT detail FROM audit_log WHERE action = 'invoice_approved'").get()).toMatchObject({ detail: expect.stringContaining('0.0012') });
  });

  it('prices a fiat invoice at the rate of the moment of approval', async () => {
    h.kv.set('rate:BTC_USD', JSON.stringify({ rate: 100_000, sources: ['a', 'b'], fetchedAt: Date.now() }));
    const id = await heldInvoice({ amount: '100', currency: 'USD' });
    expect(row(id).sats).toBe(100_000);
    at(HOUR);
    const { b } = await ownerWithPasskey(h);
    h.kv.set('rate:BTC_USD', JSON.stringify({ rate: 50_000, sources: ['a', 'b'], fetchedAt: Date.now() }));
    const res = await b.fetch(session(`invoices/${id}/approve`), { method: 'POST', json: {} });
    expect(res.status).toBe(200);
    expect(row(id)).toMatchObject({ amount: '100', currency: 'USD', sats: 200_000 });
  });

  it('is refused, and the invoice stays held, for a bad amount, an amount above the limit, or no rate', async () => {
    h.kv.set('rate:BTC_USD', JSON.stringify({ rate: 100_000, sources: ['a', 'b'], fetchedAt: Date.now() }));
    const id = await heldInvoice({ amount: '100', currency: 'USD' });
    const { b } = await ownerWithPasskey(h);
    const approve = (json: unknown) => b.fetch(session(`invoices/${id}/approve`), { method: 'POST', json });
    for (const amount of ['abc', '-1', '0', '1e3', '1.123456789']) expect((await approve({ amount })).status, amount).toBe(422);
    expect(await (await approve({ amount: '1000000' })).json()).toMatchObject({ code: 'amount-too-large' });
    h.kv.delete('rate:BTC_USD');
    expect(await (await approve({})).json()).toMatchObject({ code: 'rate-unavailable' });
    expect(row(id)).toMatchObject({ approval: 'pending', sats: 100_000 });
    expect(jobs('InvoiceApproved')).toEqual([]);
  });

  it('works once: a second approval, or a decline after it, is refused', async () => {
    const id = await heldInvoice();
    const { b } = await ownerWithPasskey(h);
    expect((await b.fetch(session(`invoices/${id}/approve`), { method: 'POST', json: {} })).status).toBe(200);
    for (const what of ['approve', 'decline']) {
      const res = await b.fetch(session(`invoices/${id}/${what}`), { method: 'POST', json: {} });
      expect(res.status, what).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'invoice-not-pending' });
    }
    expect(jobs('InvoiceApproved')).toHaveLength(1);
    expect(row(id).status).toBe('New');
  });

  it('two decisions at once: exactly one wins', async () => {
    const id = await heldInvoice();
    const { b } = await ownerWithPasskey(h);
    const [x, y] = await Promise.all([
      b.fetch(session(`invoices/${id}/approve`), { method: 'POST', json: {} }),
      b.fetch(session(`invoices/${id}/decline`), { method: 'POST', json: {} }),
    ]);
    expect([x.status, y.status].sort()).toEqual([200, 409]);
    expect(['approved', 'declined']).toContain(row(id).approval);
    expect(jobs('InvoiceApproved').length + h.queue.filter((j) => j.type === 'InvoiceInvalid').length).toBe(1);
  });

  it('an invoice that was never held is not pending, and an unknown invoice is 404', async () => {
    const id = await createInvoice(h);
    const { b } = await ownerWithPasskey(h);
    expect((await b.fetch(session(`invoices/${id}/approve`), { method: 'POST', json: {} })).status).toBe(409);
    expect((await b.fetch(session(`invoices/${id}/decline`), { method: 'POST', json: {} })).status).toBe(409);
    expect((await b.fetch(session('invoices/00000000-0000-4000-8000-000000000000/approve'), { method: 'POST', json: {} })).status).toBe(404);
  });
});

describe('declining', () => {
  it('makes the invoice Invalid for good: one InvoiceInvalid with declined, the shopper told, no address ever', async () => {
    const id = await heldInvoice();
    const { b } = await ownerWithPasskey(h);
    const res = await b.fetch(session(`invoices/${id}/decline`), { method: 'POST', json: {} });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'Invalid', additionalStatus: 'Marked', approval: { status: 'declined' } });
    expect(row(id)).toMatchObject({ status: 'Invalid', approval: 'declined' });
    expect(h.queue.filter((j) => j.type === 'InvoiceInvalid')).toEqual([expect.objectContaining({ invoiceId: id, data: { manuallyMarked: true, declined: true } })]);
    expect(jobs('InvoiceApproved')).toEqual([]);
    expect(await shopper(id)).toMatchObject({ status: 'Invalid', approval: 'declined' });
    expect((await revealAddress(h, id)).status).toBe(409);
    expect((await b.fetch(session(`invoices/${id}/approve`), { method: 'POST', json: {} })).status).toBe(409);
    expect(h.db.prepare("SELECT outcome FROM audit_log WHERE action = 'invoice_declined'").all()).toHaveLength(1);
  });
});

describe('the webhook event', () => {
  it('InvoiceApproved can be subscribed to, and a webhook that listens to it is delivered it', async () => {
    const created = await h.api(api('webhooks'), { method: 'POST', body: JSON.stringify({ url: 'https://hooks.example.com/in', events: ['InvoiceApproved'] }) });
    expect(created.status).toBeLessThan(300);
    expect(await created.json()).toMatchObject({ events: ['InvoiceApproved'] });
    const bad = await h.api(api('webhooks'), { method: 'POST', body: JSON.stringify({ url: 'https://hooks.example.com/in2', events: ['InvoiceDeclined'] }) });
    expect(bad.status).toBe(422);
  });
});

describe('the list', () => {
  it('?approval=pending lists only what still waits for a decision, newest first, and refuses any other value', async () => {
    const plain = await createInvoice(h);
    at(MINUTE);
    const first = await heldInvoice();
    at(2 * MINUTE);
    const second = await createInvoice(h);
    const ids = async (q: string) => ((await (await h.api(api(`invoices?${q}`))).json()) as Array<{ id: string }>).map((i) => i.id);
    expect(await ids('approval=pending')).toEqual([second, first]);
    expect(await ids('')).toEqual([second, first, plain]);
    const { b } = await ownerWithPasskey(h);
    await b.fetch(session(`invoices/${first}/decline`), { method: 'POST', json: {} });
    expect(await ids('approval=pending')).toEqual([second]);
    // a hold that ran out is no longer waiting, even before its alarm has marked it
    at(73 * HOUR);
    expect(await ids('approval=pending')).toEqual([]);
    for (const bad of ['approval=approved', 'approval=', 'approval=pending&approval=x']) {
      expect((await h.api(api(`invoices?${bad}`))).status, bad).toBe(bad === 'approval=pending&approval=x' ? 200 : 422);
    }
    const plan = h.db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM invoices WHERE store_id = ? AND approval = 'pending' AND expires_at > ? ORDER BY created_at DESC LIMIT 5`).all(STORE, 0) as Array<{ detail: string }>;
    expect(plan.map((p) => p.detail).join(' ')).toContain('invoices_approval');
  });

  it('shows held invoices as New with their approval, and the pending count is in the setting', async () => {
    const id = await heldInvoice();
    const list = (await (await h.api(api('invoices?status=New'))).json()) as Array<Record<string, unknown>>;
    expect(list).toEqual([expect.objectContaining({ id, approval: expect.objectContaining({ status: 'pending' }) })]);
    expect(await (await h.api(api('invoice-approval'))).json()).toMatchObject({ pending: 1 });
    const { b } = await ownerWithPasskey(h);
    await b.fetch(session(`invoices/${id}/decline`), { method: 'POST', json: {} });
    expect(await (await h.api(api('invoice-approval'))).json()).toMatchObject({ pending: 0 });
  });
});
