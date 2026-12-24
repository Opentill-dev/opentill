// Payment emails: who is mailed, when, once, and never by an API key's say-so.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHarness, createInvoice, STORE, type Harness } from './harness';
import { ownerWithPasskey } from './auth-helpers';
import { EMAIL_DAILY_CAP_PER_STORE, mailKindsFor, notifyByEmail, validBuyerEmail } from '../src/payment-email';
import type { WebhookJob } from '../src/env';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const job = (invoiceId: string, type: WebhookJob['type'], data: Record<string, boolean> = {}, n = 1): WebhookJob =>
  ({ eventId: `${invoiceId}:${n}:${type}`, storeId: STORE, invoiceId, type, data, version: n, timestamp: Date.now() }) as WebhookJob;
const invoice = (extra: Record<string, unknown> = {}) =>
  createInvoice(h, { amount: '0.0015', metadata: { orderId: 'A-1', buyerEmail: 'shopper@example.org' }, ...extra });

describe('which events cause which mail', () => {
  it('maps events, and stays silent for the merchant’s own actions', () => {
    const k = (type: string, data: Record<string, boolean> = {}) => mailKindsFor({ type, data } as WebhookJob);
    expect(k('InvoiceSettled')).toEqual(['paid', 'receipt']);
    expect(k('InvoiceSettled', { manuallyMarked: true })).toEqual([]);
    expect(k('InvoicePaymentReorged')).toEqual(['attention']);
    expect(k('InvoiceExpired', { partiallyPaid: true })).toEqual(['attention']);
    expect(k('InvoiceExpired', { partiallyPaid: false })).toEqual(['expired']);
    expect(k('InvoiceReceivedPayment', { afterExpiration: true })).toEqual(['attention']);
    expect(k('InvoiceReceivedPayment', { afterExpiration: false })).toEqual([]);
    expect(k('InvoiceInvalid', { declined: true })).toEqual([]);
    expect(k('InvoiceProcessing')).toEqual([]);
    expect(mailKindsFor({ type: 'InvoiceSettled', kind: 'store', data: {} } as WebhookJob)).toEqual([]);
  });

  it('accepts only plain buyer addresses', () => {
    expect(validBuyerEmail('a@b.co')).toBe('a@b.co');
    for (const bad of ['a@b', 'a b@c.de', 'a@b.co\nBcc: x@y.zz', 'x@y.zz, q@r.ss', 5, undefined]) expect(validBuyerEmail(bad)).toBeUndefined();
  });
});

describe('sending', () => {
  it('mails the owner once when an invoice settles, and not the shopper by default', async () => {
    const id = await invoice();
    await notifyByEmail(h.env, job(id, 'InvoiceSettled', { overPaid: true }));
    await notifyByEmail(h.env, job(id, 'InvoiceSettled', { overPaid: true })); // a queue retry
    expect(h.emails).toHaveLength(1);
    expect(h.emails[0]).toMatchObject({ to: 'a@example.com' });
    expect(h.emails[0]!.subject).toContain('Payment received: order A-1');
    expect(h.emails[0]!.text).toContain('more than the invoice asked for');
    expect(h.emails[0]!.text).not.toMatch(/bc1|tb1|txid/i);
  });

  it('sends the shopper a receipt only when the store opted in', async () => {
    const id = await invoice();
    h.db.prepare('UPDATE stores SET notify_receipt = 1 WHERE id = ?').run(STORE);
    await notifyByEmail(h.env, job(id, 'InvoiceSettled'));
    const to = h.emails.map((m) => m.to).sort();
    expect(to).toEqual(['a@example.com', 'shopper@example.org']);
    const receipt = h.emails.find((m) => m.to === 'shopper@example.org')!;
    expect(receipt.text).toContain(`/i/${id}`);
    expect(receipt.text).not.toMatch(/bc1|tb1|txid/i);
  });

  it('skips a receipt when the invoice has no valid buyer address', async () => {
    const id = await createInvoice(h, { amount: '0.0015', metadata: { buyerEmail: 'nope' } });
    h.db.prepare('UPDATE stores SET notify_receipt = 1 WHERE id = ?').run(STORE);
    await notifyByEmail(h.env, job(id, 'InvoiceSettled'));
    expect(h.emails.map((m) => m.to)).toEqual(['a@example.com']);
  });

  it('respects the store switches and the expired mail default', async () => {
    const id = await invoice();
    await notifyByEmail(h.env, job(id, 'InvoiceExpired', { partiallyPaid: false }));
    expect(h.emails).toHaveLength(0);
    h.db.prepare('UPDATE stores SET notify_expired = 1, notify_paid = 0 WHERE id = ?').run(STORE);
    await notifyByEmail(h.env, job(id, 'InvoiceExpired', { partiallyPaid: false }));
    await notifyByEmail(h.env, job(id, 'InvoiceSettled'));
    expect(h.emails).toHaveLength(1);
    expect(h.emails[0]!.subject).toContain('expired unpaid');
  });

  it('mails each attention event once', async () => {
    const id = await invoice();
    await notifyByEmail(h.env, job(id, 'InvoiceReceivedPayment', { afterExpiration: true }));
    await notifyByEmail(h.env, job(id, 'InvoiceExpired', { partiallyPaid: true }, 2));
    await notifyByEmail(h.env, job(id, 'InvoiceExpired', { partiallyPaid: true }, 2));
    expect(h.emails.map((m) => m.subject.split(':')[0])).toEqual(['Needs your attention', 'Needs your attention']);
  });

  it('a failing sender releases the claim so a retry can send, and never throws', async () => {
    const id = await invoice();
    const send = h.env.EMAIL!.send;
    h.env.EMAIL!.send = async () => { throw new Error('boom'); };
    await expect(notifyByEmail(h.env, job(id, 'InvoiceSettled'))).resolves.toBeUndefined();
    expect(h.db.prepare('SELECT COUNT(*) n FROM email_sent').get()).toEqual({ n: 0 });
    h.env.EMAIL!.send = send;
    await notifyByEmail(h.env, job(id, 'InvoiceSettled'));
    expect(h.emails).toHaveLength(1);
  });

  it('stops at the daily cap per store', async () => {
    const id = await invoice();
    const ins = h.db.prepare('INSERT INTO email_sent (key, store_id, created_at) VALUES (?, ?, ?)');
    for (let i = 0; i < EMAIL_DAILY_CAP_PER_STORE; i++) ins.run(`x${i}`, STORE, Date.now());
    await notifyByEmail(h.env, job(id, 'InvoiceSettled'));
    expect(h.emails).toHaveLength(0);
  });

  it('a used-up cap of paid or expired mails does not silence the warnings, and the other way round', async () => {
    const id = await invoice();
    h.db.prepare('UPDATE stores SET notify_expired = 1 WHERE id = ?').run(STORE);
    const ins = h.db.prepare('INSERT INTO email_sent (key, store_id, created_at) VALUES (?, ?, ?)');
    for (let i = 0; i < EMAIL_DAILY_CAP_PER_STORE; i++) ins.run(`x${i}:expired:InvoiceExpired`, STORE, Date.now());
    await notifyByEmail(h.env, job(id, 'InvoiceExpired', { partiallyPaid: false }));
    expect(h.emails).toHaveLength(0);
    await notifyByEmail(h.env, job(id, 'InvoiceSettled', {}, 2));
    expect(h.emails).toHaveLength(1);
    for (let i = 0; i < EMAIL_DAILY_CAP_PER_STORE; i++) ins.run(`x${i}:paid`, STORE, Date.now());
    await notifyByEmail(h.env, job(id, 'InvoicePaymentReorged', {}, 3));
    expect(h.emails).toHaveLength(2);
    expect(h.emails[1]!.subject).toContain('Needs your attention');
    for (let i = 0; i < EMAIL_DAILY_CAP_PER_STORE; i++) ins.run(`x${i}:attention:InvoiceInvalid`, STORE, Date.now());
    await notifyByEmail(h.env, job(await invoice(), 'InvoicePaymentReorged', {}, 3));
    expect(h.emails).toHaveLength(2); // still capped
  });

  it('does nothing without an email sender', async () => {
    const id = await invoice();
    const env = { ...h.env, EMAIL: undefined };
    await notifyByEmail(env, job(id, 'InvoiceSettled'));
    expect(h.emails).toHaveLength(0);
    expect(h.db.prepare('SELECT COUNT(*) n FROM email_sent').get()).toEqual({ n: 0 });
  });
});

describe('settings', () => {
  const path = `/session/v1/stores/${STORE}/notifications`;
  it('an owner reads and changes them, audited; bad bodies and API keys are refused', async () => {
    const { b } = await ownerWithPasskey(h);
    expect(await (await b.fetch(path)).json()).toEqual({ paid: true, attention: true, expired: false, receipt: false });
    expect((await b.fetch(path, { method: 'PUT', json: { paid: true } })).status).toBe(422);
    const res = await b.fetch(path, { method: 'PUT', json: { paid: true, attention: true, expired: true, receipt: true } });
    expect(await res.json()).toEqual({ paid: true, attention: true, expired: true, receipt: true });
    expect(h.db.prepare("SELECT outcome FROM audit_log WHERE action = 'notifications_changed'").all()).toHaveLength(1);
    const key = await h.api(`/api/v1/stores/${STORE}/notifications`, { method: 'PUT', body: JSON.stringify({ paid: false, attention: false, expired: false, receipt: false }) });
    expect(key.status).toBe(403);
  });
});
