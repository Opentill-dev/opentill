import type { GreenfieldAdditionalStatus } from '@opentill/core';
import { describe, expect, it } from 'vitest';
import { invoiceQueryString } from '../src/dashboard/api';
import {
  addressParts, describeError, eventsSummary, formatAmount, gapLimitView, invoicePill, isRedeliverable, markingView, matchesSearch, needsReview,
  orderIdOf, paidLine, parseGapLimitInput, parseIntInput, provisionCommand, rangeStart, scriptTypeName, shellQuote, statusQuery,
} from '../src/dashboard/view';

const run = {
  wallet: true as const, walletGapLimit: 20, run: 5, nextIndex: 10, lastUsedIndex: 4, outstanding: 2, abandoned: 3, headroom: 15,
  canIssue: true, overLimit: false, usedPercent: 25, level: 'ok' as const, suggestedLimit: 40,
};

describe('gapLimitView', () => {
  it('ok: can issue, no advice, the new fields as stats', () => {
    const v = gapLimitView(run);
    expect(v.level).toBe('ok');
    expect(v.tone).toBe('success');
    expect(v.percent).toBe(25);
    expect(v.stats.map((s) => s.label)).toEqual(['Gap limit', 'In use', 'Abandoned', 'Headroom', 'Suggested limit']);
    expect(v.stats.find((s) => s.label === 'Abandoned')!.value).toBe('3');
    expect(v.advice).toBeUndefined();
    expect(JSON.stringify(v)).not.toMatch(/free slot|quarantin/i);
  });
  it.each([
    ['notice', 'neutral', /Half/],
    ['warning', 'warning', /Raise it soon/],
    ['exhausted', 'danger', /cannot get a new address/],
  ] as const)('%s', (level, tone, headline) => {
    const v = gapLimitView({ ...run, level, usedPercent: 90, advice: 'raise it in the wallet first' });
    expect(v.tone).toBe(tone);
    expect(v.headline).toMatch(headline);
    expect(v.advice).toBe('raise it in the wallet first');
  });
  it('clamps the meter over the limit and passes the warning through', () => {
    const v = gapLimitView({ ...run, level: 'exhausted', usedPercent: 130, overLimit: true, canIssue: false, warning: 'over' });
    expect(v.percent).toBe(100);
    expect(v.warning).toBe('over');
  });
  it('no wallet run yet', () => {
    expect(gapLimitView({ wallet: false, walletGapLimit: 20 }).headline).toMatch(/No address has been issued yet/);
  });
});

describe('number inputs', () => {
  it('gap limit 1..1000 integers only', () => {
    expect(parseGapLimitInput('20')).toBe(20);
    for (const bad of ['0', '1001', '2.5', '-1', '', 'abc', '1e3']) expect(parseGapLimitInput(bad), bad).toBeUndefined();
  });
  it('sats accepts separators and bounds', () => {
    expect(parseIntInput('5,000,000', 546, 100_000_000)).toBe(5_000_000);
    expect(parseIntInput('545', 546, 100)).toBeUndefined();
    expect(parseIntInput('99999999999999999', 1, Number.MAX_SAFE_INTEGER)).toBeUndefined();
  });
});

describe('invoice pills', () => {
  it.each<[string, GreenfieldAdditionalStatus, string, string]>([
    ['New', 'None', 'New', 'neutral'],
    ['New', 'PaidPartial', 'Underpaid', 'warning'],
    ['Processing', 'None', 'Processing', 'progress'],
    ['Processing', 'PaidLate', 'Processing · late', 'progress'],
    ['Settled', 'None', 'Settled', 'success'],
    ['Settled', 'PaidOver', 'Settled · overpaid', 'success'],
    ['Settled', 'PaidLate', 'Settled · paid late', 'success'],
    ['Settled', 'Marked', 'Settled · marked', 'success'],
    ['Expired', 'None', 'Expired', 'outline'],
    ['Expired', 'PaidLate', 'Paid late · review', 'warning'],
    ['Expired', 'PaidPartial', 'Partial · review', 'warning'],
    ['Expired', 'PaymentReorged', 'Reorged · review', 'warning'],
    ['Invalid', 'None', 'Invalid', 'danger'],
    ['Invalid', 'Marked', 'Invalid · marked', 'danger'],
  ])('%s + %s -> %s', (status, additionalStatus, label, tone) => {
    expect(invoicePill({ status, additionalStatus })).toEqual({ label, tone });
  });
  it('review means expired with money or a verification note', () => {
    const exp = { status: 'Expired', availableStatusesForManualMarking: ['Settled', 'Invalid'] as Array<'Settled' | 'Invalid'>, verificationNote: null };
    expect(needsReview({ ...exp, additionalStatus: 'None' })).toBe(false);
    expect(needsReview({ ...exp, additionalStatus: 'PaidLate' })).toBe(true);
    expect(needsReview({ ...exp, additionalStatus: 'None', verificationNote: 'too many outputs' })).toBe(true);
    expect(needsReview({ ...exp, status: 'Settled', additionalStatus: 'PaidLate', availableStatusesForManualMarking: [] })).toBe(false);
  });
});

describe('markingView', () => {
  it('explains each review reason', () => {
    const base = { status: 'Expired', availableStatusesForManualMarking: ['Settled', 'Invalid'] as Array<'Settled' | 'Invalid'> };
    expect(markingView({ ...base, additionalStatus: 'PaymentReorged' }).reason).toMatch(/no longer in the best chain/);
    expect(markingView({ ...base, additionalStatus: 'PaidLate' }).reason).toMatch(/after the invoice expired/);
    expect(markingView({ ...base, additionalStatus: 'PaidPartial' }).reason).toMatch(/partial/);
    expect(markingView({ status: 'Settled', additionalStatus: 'None', availableStatusesForManualMarking: [] }).needsReview).toBe(false);
  });
});

describe('filters, search and formatting', () => {
  it('status filters map to Greenfield names', () => {
    expect(statusQuery('')).toEqual([]);
    expect(statusQuery('Processing')).toEqual(['Processing']);
    expect(statusQuery('review')).toEqual(['Expired']);
  });
  it('query string repeats status and omits defaults', () => {
    expect(invoiceQueryString({ status: ['New', 'Settled'], take: 50, skip: 0 })).toBe('?status=New&status=Settled&take=50');
    expect(invoiceQueryString({ take: 50, skip: 100, startDate: 5 })).toBe('?take=50&skip=100&startDate=5');
    expect(invoiceQueryString({})).toBe('');
  });
  it('date ranges start at local midnight', () => {
    const now = new Date(2026, 11, 3, 15, 30).getTime();
    expect(rangeStart('all', now)).toBeUndefined();
    expect(rangeStart('today', now)).toBe(new Date(2026, 11, 3).getTime() / 1000);
    expect(rangeStart('7d', now)).toBe(new Date(2026, 10, 27).getTime() / 1000);
    expect(rangeStart('30d', now)).toBe(new Date(2026, 10, 4).getTime() / 1000);
  });
  it('search matches id, order id and amount', () => {
    const inv = { id: 'abcdef12-0000-4000-8000-000000000000', amount: '42.50', currency: 'EUR', metadata: { orderId: 'ORD-77' } };
    expect(matchesSearch(inv, 'ABCDEF')).toBe(true);
    expect(matchesSearch(inv, 'ord-7')).toBe(true);
    expect(matchesSearch(inv, '42.5')).toBe(true);
    expect(matchesSearch(inv, 'nope')).toBe(false);
    expect(matchesSearch(inv, '  ')).toBe(true);
  });
  it('order ids are short strings or integers only', () => {
    expect(orderIdOf({ metadata: { orderId: 'A1' } })).toBe('A1');
    expect(orderIdOf({ metadata: { orderId: 1042 } })).toBe('1042');
    expect(orderIdOf({ metadata: { orderId: { x: 1 } } })).toBeUndefined();
    expect(orderIdOf({ metadata: { orderId: 'x'.repeat(65) } })).toBeUndefined();
  });
  it('amounts', () => {
    expect(formatAmount('42.5', 'EUR', 'en-GB')).toBe('€42.50');
    expect(formatAmount('0.0015', 'BTC')).toBe('0.0015 BTC');
    expect(formatAmount('1500', 'SATS', 'en-US')).toBe('1,500 sats');
    expect(formatAmount('1', 'XYZ1')).toBe('1 XYZ1');
    expect(paidLine({ paidAmount: '0.00000000' })).toBeUndefined();
    expect(paidLine({ paidAmount: '0.001' })).toBe('0.001 BTC paid');
  });
});

describe('wallet helpers', () => {
  it('names script types and splits addresses for comparison', () => {
    expect(scriptTypeName('p2wpkh')).toMatch(/BIP84/);
    expect(scriptTypeName('p2tr')).toMatch(/Taproot/);
    expect(addressParts('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu')).toEqual({ head: 'bc1q', middle: 'cr8te4kr609gcawutmrza0j4xv80jy8z30', tail: '6fyu' });
  });
  it('the provisioning command quotes what the merchant pasted', () => {
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
    const cmd = provisionCommand({ storeId: 's1', descriptor: "wpkh([ab/84'/0'/0']xpub)", scriptType: 'p2tr' });
    expect(cmd).toContain("--store-id 's1' --no-api-key");
    expect(cmd).toContain(`--wallet 'wpkh([ab/84'\\''/0'\\''/0'\\'']xpub)'`);
    expect(cmd).toContain('--script-type p2tr > wallet.sql');
    expect(cmd).toContain('npx wrangler d1 execute opentill --remote --file wallet.sql');
    expect(provisionCommand({ storeId: '' })).toContain("<store id>");
  });
});

describe('errors and webhooks', () => {
  it('describes failures for the merchant', () => {
    expect(describeError({ ok: false, status: 0, code: 'network', message: '' })).toMatch(/Could not reach/);
    expect(describeError({ ok: false, status: 403, code: 'unauthorized', message: '' })).toMatch(/not valid for this store ID/);
    expect(describeError({ ok: false, status: 403, code: 'missing-permission', message: 'x' })).toMatch(/does not have the permission/);
    expect(describeError({ ok: false, status: 429, code: 'rate-limited', message: '', retryAfterSeconds: 30 })).toMatch(/30 s/);
    expect(describeError({ ok: false, status: 422, code: 'validation-error', message: 'bad' })).toBe('bad');
  });
  it('event summary and redelivery', () => {
    expect(eventsSummary(['*'])).toBe('All events');
    expect(eventsSummary(['InvoiceSettled', 'InvoiceInvalid'])).toBe('InvoiceSettled, InvoiceInvalid');
    expect(isRedeliverable({ status: 'failed' })).toBe(true);
    expect(isRedeliverable({ status: 'delivered' })).toBe(false);
  });
});

import { buildInvoiceRequest, explorerUrl, invoiceTimeline } from '../src/dashboard/view';
describe('new invoice request and timeline', () => {
  const f = { amount: '10', currency: 'usd', orderId: '', itemDesc: '', buyerEmail: '', expirationMinutes: '' };
  it('builds the minimal request and rejects bad input', () => {
    expect(buildInvoiceRequest(f)).toEqual({ ok: true, body: { amount: '10', currency: 'USD' } });
    expect(buildInvoiceRequest({ ...f, amount: '0' }).ok).toBe(false);
    expect(buildInvoiceRequest({ ...f, amount: '1e3' }).ok).toBe(false);
    expect(buildInvoiceRequest({ ...f, currency: 'US' }).ok).toBe(false);
    expect(buildInvoiceRequest({ ...f, expirationMinutes: '2000' }).ok).toBe(false);
    expect(buildInvoiceRequest({ ...f, buyerEmail: 'nope' }).ok).toBe(false);
  });
  it('explorer links follow the network of the address', () => {
    expect(explorerUrl('tx', 'ab', 'bc1qxyz')).toBe('https://mempool.space/tx/ab');
    expect(explorerUrl('address', 'tb1qxyz')).toBe('https://mempool.space/signet/address/tb1qxyz');
  });
  it('timeline: created, then address, payment, settled; expired is a dead end', () => {
    const base = { id: 'i', status: 'New', additionalStatus: 'None', amount: '1', paidAmount: '0', currency: 'USD', checkoutLink: '', createdTime: 100, expirationTime: 200, metadata: {}, availableStatusesForManualMarking: [], derivationIndex: null } as never;
    expect(invoiceTimeline(base).map((s) => s.state)).toEqual(['done', 'current', 'todo', 'todo']);
    const paid = { ...(base as object), status: 'Settled', derivationIndex: 3 } as never;
    expect(invoiceTimeline(paid, [{ receivedDate: 150, status: 'Settled' }]).map((s) => s.state)).toEqual(['done', 'done', 'done', 'done']);
    const expired = { ...(base as object), status: 'Expired' } as never;
    expect(invoiceTimeline(expired).at(-1)).toMatchObject({ label: 'Expired', state: 'bad' });
  });
});

import { invoicesToCsv } from '../src/dashboard/view';
describe('CSV and return address', () => {
  it('quotes cells and defuses formulas', () => {
    const inv = { id: 'i1', status: 'Settled', additionalStatus: 'None', amount: '10', paidAmount: '0.0001', currency: 'USD', checkoutLink: 'https://x/i/i1', createdTime: 0, expirationTime: 1, metadata: { orderId: '=HYPERLINK("x")', itemDesc: 'a, "b"' }, availableStatusesForManualMarking: [], derivationIndex: null } as never;
    const [head, row] = invoicesToCsv([inv]).trim().split('\r\n');
    expect(head).toContain('"Order ID"');
    expect(row).toContain(`"'=HYPERLINK(""x"")"`);
    expect(row).toContain(`"a, ""b"""`);
    expect(row).toContain('1970-01-01T00:00:00.000Z');
  });
  it('puts a return address in the checkout object, https only', () => {
    const f = { amount: '5', currency: 'USD', orderId: '', itemDesc: '', buyerEmail: '', expirationMinutes: '' };
    expect(buildInvoiceRequest({ ...f, redirectUrl: 'https://shop.example.com/thanks', redirectAutomatically: true })).toEqual({ ok: true, body: { amount: '5', currency: 'USD', checkout: { redirectURL: 'https://shop.example.com/thanks', redirectAutomatically: true } } });
    expect(buildInvoiceRequest({ ...f, redirectUrl: 'http://shop.example.com' }).ok).toBe(false);
    expect(buildInvoiceRequest({ ...f, redirectUrl: 'javascript:alert(1)' }).ok).toBe(false);
  });
});
