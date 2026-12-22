// @vitest-environment node
// Drives the real dashboard (src/dashboard/*) against the real page (public/dashboard.html) in jsdom, with a
// fake same-origin API, signed in as the owner of store s1 (the session answer is a default route). Sign-in,
// step-up, the wallet change and the security screens are in dashboard-auth.test.ts.
import { beforeEach, describe, expect, it } from 'vitest';
import { Dashboard } from '../src/dashboard/app';
import { settle, page } from './helpers';

interface Call { url: string; method: string; headers: Record<string, string>; body: unknown }
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

let calls: Call[];
let routes: Array<(c: Call) => Response | undefined>;
/** Answers used when no test route matched (the signed-in session, an empty wallet state). */
let defaults: Array<(c: Call) => Response | undefined>;
export const SESSION = {
  authenticated: true, user: { id: 'u1', email: 'owner@shop.example' }, method: 'passkey', csrfToken: 'csrf-1', stepUpUntil: null, expiresAt: Date.UTC(2026, 11, 3, 23),
  passkeys: 1, recoveryCodesLeft: 10, stores: [{ id: 's1', name: 'Corner Shop', role: 'owner' }], features: { email: true, walletConnect: true, walletChange: true },
};
let dom: ReturnType<typeof page>;
let doc: Document;
let copied: string[];
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const call: Call = { url: String(input), method: init?.method ?? 'GET', headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)), body: init?.body ? JSON.parse(String(init.body)) : undefined };
  calls.push(call);
  for (const r of [...routes, ...defaults]) {
    const res = r(call);
    if (res) return res;
  }
  return json(404, { code: 'not-found', message: 'Not found' });
}) as typeof fetch;

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const $ = <T extends HTMLElement = HTMLElement>(id: string) => doc.getElementById(id) as T;
const visible = (id: string) => !$(id).hidden;
const text = (id: string) => $(id).textContent ?? '';
/** Start the page signed in (the session answer is a default route). */
const connect = async () => {
  await dash.start();
  await settle();
};
const goTo = async (view: string) => {
  dom.window.location.hash = view;
  dom.window.dispatchEvent(new dom.window.HashChangeEvent('hashchange'));
  await settle();
};
const submit = async (id: string) => {
  $(id).dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await settle();
};
const route = (method: string, pattern: RegExp, res: (c: Call) => Response) => routes.push((c) => (c.method === method && pattern.test(c.url) ? res(c) : undefined));

const UUID = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const invoice = (n: number, o: Record<string, unknown> = {}) => ({
  id: UUID(n), storeId: 's1', status: 'New', additionalStatus: 'None', amount: '12.50', paidAmount: '0.00000000', currency: 'USD',
  checkoutLink: `https://pay.example.com/i/${UUID(n)}`, createdTime: NOW / 1000 - n * 60, expirationTime: NOW / 1000 + 900, metadata: { orderId: `A-${n}` },
  availableStatusesForManualMarking: [], derivationIndex: null, verificationNote: null, ...o,
});

let dash: Dashboard;
function boot(storage?: Storage) {
  dom = page('dashboard.html', { network: 'mainnet', turnstileSiteKey: 'k' }, 'https://pay.example.com/dashboard');
  doc = dom.window.document;
  copied = [];
  dash = new Dashboard({ doc, fetch: fakeFetch, storage: storage ?? dom.window.sessionStorage, now: () => NOW, copy: async (t) => (copied.push(t), true), posWait: () => new Promise<void>((r) => posTicks.push(r)) });
}
let posTicks: Array<() => void> = [];
const tick = async () => {
  posTicks.splice(0).forEach((f) => f());
  await settle();
};
beforeEach(() => {
  posTicks = [];
  calls = [];
  routes = [];
  defaults = [
    (c) => (c.method === 'GET' && c.url === '/auth/session' ? json(200, SESSION) : undefined),
    (c) => (c.method === 'GET' && /\/wallet$/.test(c.url) ? json(200, { features: { connect: true, change: true, email: true }, cooldownHours: 72, network: 'mainnet', wallet: null, change: null }) : undefined),
  ];
  boot();
});

describe('navigation', () => {
  it('routes by hash, marks the current nav link and sets the one h1', async () => {
    await connect();
    await goTo('webhooks');
    expect(visible('webhooks-view')).toBe(true);
    expect(visible('invoices-view')).toBe(false);
    expect(text('view-title')).toBe('Webhooks');
    expect(doc.querySelector('.nav-link[aria-current="page"]')!.getAttribute('href')).toBe('#webhooks');
    expect(doc.querySelectorAll('h1')).toHaveLength(1);
    await goTo('nonsense');
    expect(visible('invoices-view')).toBe(true);
  });

  it('has no Payment links, Agent payments, chat panel or API-key sign-in', async () => {
    await connect();
    const nav = [...doc.querySelectorAll('.nav-link')].map((a) => a.textContent!.trim());
    expect(nav).toEqual(['Invoices', 'Point of sale', 'Wallet', 'Webhooks', 'Activity', 'Settings', 'Security', 'API keys']);
    expect(doc.body.textContent).not.toMatch(/Payment links|Agent payments|Ask your store|Lightning \(optional\)/);
    expect(doc.getElementById('api-key')).toBeNull();
    expect(calls.every((c) => c.headers.Authorization === undefined)).toBe(true);
  });
});

describe('invoices', () => {
  const all = [
    invoice(1),
    invoice(2, { additionalStatus: 'PaidPartial', paidAmount: '0.00010000' }),
    invoice(3, { status: 'Processing', paidAmount: '0.00150000' }),
    invoice(4, { status: 'Settled', paidAmount: '0.00150000' }),
    invoice(5, { status: 'Expired', availableStatusesForManualMarking: ['Settled', 'Invalid'] }),
    invoice(6, { status: 'Expired', additionalStatus: 'PaidLate', paidAmount: '0.00150000', availableStatusesForManualMarking: ['Settled', 'Invalid'] }),
    invoice(7, { status: 'Expired', additionalStatus: 'PaymentReorged', availableStatusesForManualMarking: ['Settled', 'Invalid'] }),
    invoice(8, { status: 'Invalid' }),
    invoice(9, { status: 'Settled', additionalStatus: 'Marked' }),
  ];
  const rows = () => [...$('inv-rows').querySelectorAll('tr.row-link')];
  const pills = () => rows().map((r) => r.querySelector('.pill')!.textContent);

  it('lists invoices newest first with a status pill for every state', async () => {
    route('GET', /\/invoices\?/, () => json(200, all));
    await connect();
    expect(pills()).toEqual(['New', 'Underpaid', 'Processing', 'Settled', 'Expired', 'Paid late · review', 'Reorged · review', 'Invalid', 'Settled · marked']);
    const first = rows()[0]!;
    expect(first.textContent).toContain('00000001');
    expect(first.textContent).toContain('Order A-1');
    expect(first.textContent).toMatch(/\$12\.50/);
    expect(rows()[2]!.textContent).toContain('0.00150000 BTC paid');
    expect(text('inv-count')).toBe('Showing 1–9');
    expect($<HTMLButtonElement>('inv-prev').disabled).toBe(true);
    expect($<HTMLButtonElement>('inv-next').disabled).toBe(true);
  });

  it('filters by status and date on the server, and "Needs review" on the page', async () => {
    route('GET', /\/invoices\?/, () => json(200, all));
    await connect();
    const select = $<HTMLSelectElement>('inv-status');
    select.value = 'Settled';
    select.dispatchEvent(new dom.window.Event('change'));
    await settle();
    expect(calls.at(-1)!.url).toBe('/session/v1/stores/s1/invoices?status=Settled&take=50');
    select.value = 'review';
    select.dispatchEvent(new dom.window.Event('change'));
    await settle();
    expect(calls.at(-1)!.url).toBe('/session/v1/stores/s1/invoices?status=Expired&take=50');
    expect(pills()).toEqual(['Paid late · review', 'Reorged · review']);
    select.value = '';
    select.dispatchEvent(new dom.window.Event('change'));
    await settle();
    doc.querySelector<HTMLButtonElement>('.seg[data-range="today"]')!.click();
    await settle();
    const start = Math.floor(new Date(new Date(NOW).setHours(0, 0, 0, 0)).getTime() / 1000);
    expect(calls.at(-1)!.url).toBe(`/session/v1/stores/s1/invoices?take=50&startDate=${start}`);
    expect(doc.querySelector('.seg[data-range="today"]')!.getAttribute('aria-pressed')).toBe('true');
    expect(doc.querySelector('.seg[data-range="all"]')!.getAttribute('aria-pressed')).toBe('false');
  });

  it('searches the loaded page by id, order or amount, and opens a full id from the server', async () => {
    route('GET', /\/invoices\?/, () => json(200, all.slice(0, 3)));
    route('GET', /\/invoices\/[^/?]+$/, (c) => json(200, invoice(42, { id: c.url.split('/').pop() })));
    route('GET', /payment-methods$/, () => json(200, []));
    await connect();
    const search = $<HTMLInputElement>('inv-search');
    search.value = 'a-2';
    search.dispatchEvent(new dom.window.Event('input'));
    expect(rows()).toHaveLength(1);
    expect(text('inv-count')).toMatch(/1 match on this page/);
    search.value = 'zzz';
    search.dispatchEvent(new dom.window.Event('input'));
    expect(text('inv-rows')).toMatch(/No invoices match/);
    search.value = UUID(42).toUpperCase();
    await submit('inv-filters');
    expect(calls.some((c) => c.url === `/session/v1/stores/s1/invoices/${UUID(42)}`)).toBe(true);
    expect(visible('drawer')).toBe(true);
  });

  it('Enter on a non-id search asks the server for that order id, and clearing the box goes back to all', async () => {
    route('GET', /\/invoices\?/, (c) => json(200, c.url.includes('orderId=A-1') ? [all[0]] : all));
    await connect();
    $<HTMLInputElement>('inv-search').value = 'A-1';
    await submit('inv-filters');
    expect(calls.at(-1)!.url).toContain('orderId=A-1');
    expect(rows()).toHaveLength(1);
    $<HTMLInputElement>('inv-search').value = '';
    $('inv-search').dispatchEvent(new dom.window.Event('input'));
    await settle();
    expect(calls.at(-1)!.url).not.toContain('orderId');
    expect(rows()).toHaveLength(9);
  });
  it('pages with skip when a full page came back', async () => {
    route('GET', /\/invoices\?/, (c) => json(200, c.url.includes('skip=50') ? [invoice(99)] : Array.from({ length: 50 }, (_, i) => invoice(i + 1))));
    await connect();
    expect($<HTMLButtonElement>('inv-next').disabled).toBe(false);
    $('inv-next').click();
    await settle();
    expect(calls.at(-1)!.url).toBe('/session/v1/stores/s1/invoices?take=50&skip=50');
    expect(text('inv-count')).toBe('Showing 51–51');
    expect($<HTMLButtonElement>('inv-prev').disabled).toBe(false);
    $('inv-prev').click();
    await settle();
    expect(calls.at(-1)!.url).toBe('/session/v1/stores/s1/invoices?take=50');
  });

  it('shows an empty state and API errors', async () => {
    route('GET', /\/invoices\?/, () => json(200, []));
    await connect();
    expect(text('inv-rows')).toMatch(/No invoices yet/);
    routes = [];
    route('GET', /\/invoices\?/, () => json(403, { code: 'missing-permission', message: 'btcpay.store.canviewinvoices' }));
    $('inv-refresh').click();
    await settle();
    expect(text('inv-message')).toMatch(/does not have the permission/);
  });

  it('opens the detail drawer with the on-chain payment, and closes it with Escape, returning focus', async () => {
    route('GET', /\/invoices\?/, () => json(200, all));
    route('GET', /payment-methods$/, () => json(200, [{ paymentMethodId: 'BTC-CHAIN', destination: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', paymentLink: null, amount: '0.00150000', due: '0', totalPaid: '0.0015', activated: true, payments: [{ id: `${'ab'.repeat(32)}-0`, receivedDate: 1, value: '0.00150000', status: 'Settled', destination: 'x' }] }]));
    await connect();
    const opener = rows()[3]!.querySelector<HTMLButtonElement>('.link-button')!;
    opener.click();
    await settle();
    expect(visible('drawer')).toBe(true);
    expect(text('drawer-sub')).toBe(UUID(4));
    expect(text('drawer-body')).toMatch(/Settled/);
    expect(text('drawer-body')).toContain('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu');
    expect(text('drawer-body')).toMatch(/Confirmed/);
    expect(doc.activeElement?.id).toBe('drawer-close');
    expect(text('drawer-body')).not.toMatch(/Decision needed/);
    doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
    expect(visible('drawer')).toBe(false);
    expect(doc.activeElement).toBe(opener);
  });

  it('decides an invoice in review with two clicks, then updates the row', async () => {
    route('GET', /\/invoices\?/, () => json(200, all));
    route('GET', /payment-methods$/, () => json(200, []));
    route('POST', /\/status$/, () => json(200, { ...all[5], status: 'Settled', additionalStatus: 'Marked', availableStatusesForManualMarking: [] }));
    await connect();
    rows()[5]!.querySelector<HTMLButtonElement>('.link-button')!.click();
    await settle();
    expect(text('drawer-body')).toMatch(/Decision needed/);
    expect(text('drawer-body')).toMatch(/after the invoice expired/);
    const buttons = [...$('drawer-body').querySelectorAll<HTMLButtonElement>('.review button')];
    expect(buttons.map((b) => b.textContent)).toEqual(['Mark Settled', 'Mark Invalid']);
    buttons[0]!.click();
    await settle();
    expect(calls.some((c) => c.method === 'POST')).toBe(false); // armed only
    expect(buttons[0]!.textContent).toBe('Confirm: mark Settled');
    expect(text('drawer-body')).toMatch(/cannot be undone/);
    buttons[0]!.click();
    await settle();
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url).toBe(`/session/v1/stores/s1/invoices/${UUID(6)}/status`);
    expect(post.body).toEqual({ status: 'Settled' });
    expect(text('drawer-body')).toMatch(/Marked Settled/);
    expect(pills()[5]).toBe('Settled · marked');
    expect(text('live')).toBe('Invoice marked Settled.');
  });

  it('a refused decision re-arms the buttons and says why', async () => {
    route('GET', /\/invoices\?/, () => json(200, all));
    route('GET', /payment-methods$/, () => json(200, []));
    route('POST', /\/status$/, () => json(422, { code: 'invoice-not-markable', message: 'Only expired invoices can be marked.' }));
    await connect();
    rows()[4]!.querySelector<HTMLButtonElement>('.link-button')!.click();
    await settle();
    const invalid = [...$('drawer-body').querySelectorAll<HTMLButtonElement>('.review button')][1]!;
    invalid.click();
    invalid.click();
    await settle();
    expect(text('drawer-body')).toMatch(/Only expired invoices can be marked/);
    expect(invalid.disabled).toBe(false);
    expect(invalid.textContent).toBe('Mark Invalid');
  });

  it('renders metadata and amounts as text, never HTML', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    route('GET', /\/invoices\?/, () => json(200, [invoice(1, { metadata: { orderId: evil, x: evil }, amount: evil })]));
    route('GET', /payment-methods$/, () => json(200, []));
    await connect();
    rows()[0]!.querySelector<HTMLButtonElement>('.link-button')!.click();
    await settle();
    expect(doc.querySelector('img')).toBeNull();
    expect(text('drawer-body')).toContain('<img');
  });
});

describe('invoices waiting for approval (ADR 0013)', () => {
  const rows = () => [...$('inv-rows').querySelectorAll('tr.row-link')];
  const pills = () => rows().map((r) => r.querySelector('.pill')!.textContent);
  const held = (n: number, o: Record<string, unknown> = {}) =>
    invoice(n, { amount: '49.90', expirationTime: NOW / 1000 + 72 * 3600, approval: { status: 'pending', requestedAmount: '49.90', decidedTime: null }, ...o });
  const list = [
    held(1),
    invoice(2, { status: 'Invalid', additionalStatus: 'Marked', approval: { status: 'declined', requestedAmount: '10.00', decidedTime: NOW / 1000 } }),
    invoice(3, { status: 'Expired', approval: { status: 'expired', requestedAmount: '10.00', decidedTime: null } }),
    invoice(4, { approval: { status: 'approved', requestedAmount: '10.00', decidedTime: NOW / 1000 } }),
  ];
  const openFirst = async () => {
    route('GET', /\/invoices\?/, () => json(200, list));
    route('GET', /payment-methods$/, () => json(200, []));
    await connect();
    rows()[0]!.querySelector<HTMLButtonElement>('.link-button')!.click();
    await settle();
  };
  const box = () => [...$('drawer-body').querySelectorAll<HTMLButtonElement>('.review button')];

  it('reads as Awaiting approval, Declined, Expired · not decided; an approved invoice is an ordinary New one', async () => {
    route('GET', /\/invoices\?/, () => json(200, list));
    await connect();
    expect(pills()).toEqual(['Awaiting approval', 'Declined', 'Expired · not decided', 'New']);
  });

  it('has a filter that asks the server for what waits for a decision', async () => {
    route('GET', /\/invoices\?/, () => json(200, list));
    await connect();
    const select = $<HTMLSelectElement>('inv-status');
    expect([...select.options].map((o) => o.textContent)).toContain('Awaiting approval');
    select.value = 'approval';
    select.dispatchEvent(new dom.window.Event('change'));
    await settle();
    const url = calls.filter((c) => /\/invoices\?/.test(c.url)).at(-1)!.url;
    expect(new URL(url, 'https://x').searchParams.get('approval')).toBe('pending');
    expect(new URL(url, 'https://x').searchParams.getAll('status')).toEqual([]);
  });

  it('an owner approves with two clicks at the amount the shop asked for: the call carries no amount, the row and the drawer update', async () => {
    route('POST', /\/approve$/, () => json(200, { ...list[0], approval: { status: 'approved', requestedAmount: '49.90', decidedTime: NOW / 1000 } }));
    await openFirst();
    expect(text('drawer-body')).toMatch(/Waiting for your decision/);
    expect(text('drawer-body')).toMatch(/cannot pay until you approve/);
    expect(($('approve-amount') as HTMLInputElement).value).toBe('49.90');
    expect(box().map((b) => b.textContent)).toEqual(['Approve', 'Decline']);
    box()[0]!.click();
    await settle();
    expect(calls.some((c) => c.method === 'POST')).toBe(false); // armed only
    expect(box()[0]!.textContent).toBe('Confirm: approve');
    box()[0]!.click();
    await settle();
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url).toBe(`/session/v1/stores/s1/invoices/${UUID(1)}/approve`);
    expect(post.body).toEqual({});
    expect(text('drawer-body')).toMatch(/Approved at/);
    expect(pills()[0]).toBe('New');
    expect(text('live')).toMatch(/^Approved at/);
    expect(text('drawer-body')).not.toMatch(/Waiting for your decision/);
  });

  it('a changed amount is sent to the server', async () => {
    route('POST', /\/approve$/, (c) => json(200, { ...list[0], amount: (c.body as { amount: string }).amount, approval: { status: 'approved', requestedAmount: '49.90', decidedTime: NOW / 1000 } }));
    await openFirst();
    ($('approve-amount') as HTMLInputElement).value = ' 54.90 ';
    box()[0]!.click();
    box()[0]!.click();
    await settle();
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ amount: '54.90' });
    expect(text('drawer-body')).toMatch(/Approved at/);
    expect(text('drawer-body')).toContain('54.90');
  });

  it('an owner declines with two clicks, and the invoice reads Declined', async () => {
    route('POST', /\/decline$/, () => json(200, { ...list[0], status: 'Invalid', additionalStatus: 'Marked', approval: { status: 'declined', requestedAmount: '49.90', decidedTime: NOW / 1000 } }));
    await openFirst();
    box()[1]!.click();
    await settle();
    expect(text('drawer-body')).toMatch(/cannot be undone/);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    box()[1]!.click();
    await settle();
    expect(calls.find((c) => c.method === 'POST')!.url).toBe(`/session/v1/stores/s1/invoices/${UUID(1)}/decline`);
    expect(pills()[0]).toBe('Declined');
    expect(text('drawer-body')).toMatch(/Declined\. The shopper is told/);
  });

  it('a refusal (no rate, above the limit, already decided) re-arms the buttons and says why', async () => {
    route('POST', /\/approve$/, () => json(422, { code: 'rate-unavailable', message: 'Cannot price in USD: the exchange rate is too old.' }));
    await openFirst();
    box()[0]!.click();
    box()[0]!.click();
    await settle();
    expect(text('drawer-body')).toMatch(/exchange rate is too old/);
    expect(box()[0]!.disabled).toBe(false);
    expect(box()[0]!.textContent).toBe('Approve');
    expect(pills()[0]).toBe('Awaiting approval');
  });

  it('a viewer sees that an owner decides, and no way to decide', async () => {
    defaults.unshift((c) => (/\/auth\/session$/.test(c.url) ? json(200, { ...SESSION, stores: [{ id: 's1', name: 'Corner Shop', role: 'viewer' }] }) : undefined));
    await openFirst();
    expect(text('drawer-body')).toMatch(/An owner of this store decides it/);
    expect(box()).toEqual([]);
    expect(doc.getElementById('approve-amount')).toBeNull();
  });

  it('an invoice that is not waiting shows no approval box', async () => {
    route('GET', /\/invoices\?/, () => json(200, list));
    route('GET', /payment-methods$/, () => json(200, []));
    await connect();
    for (const i of [1, 2, 3]) {
      rows()[i]!.querySelector<HTMLButtonElement>('.link-button')!.click();
      await settle();
      expect(text('drawer-body'), String(i)).not.toMatch(/Waiting for your decision/);
    }
  });
});

describe('creating an invoice (plan item 1)', () => {
  const fill = (v: Record<string, string>) => {
    for (const [id, value] of Object.entries(v)) $<HTMLInputElement>(id).value = value;
  };
  const openForm = async () => {
    await connect();
    $('inv-new').click();
    await settle();
  };
  it('an owner creates an invoice: the request carries order id and notes as metadata, the result shows link and QR, the row is added', async () => {
    route('GET', /\/invoices\?/, () => json(200, []));
    route('GET', /\/stores\/s1$/, () => json(200, { id: 's1', name: 'Corner Shop', defaultCurrency: 'eur' }));
    route('POST', /\/invoices$/, () => json(200, invoice(7, { amount: '25.00', currency: 'EUR' })));
    await openForm();
    expect(visible('new-invoice')).toBe(true);
    expect($<HTMLInputElement>('ni-currency').value).toBe('EUR');
    fill({ 'ni-amount': '25.00', 'ni-order': 'A-77', 'ni-item': 'T-shirt', 'ni-email': 'b@example.com', 'ni-expiry': '30' });
    await submit('new-invoice-form');
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url).toBe('/session/v1/stores/s1/invoices');
    expect(post.body).toEqual({ amount: '25.00', currency: 'EUR', metadata: { orderId: 'A-77', itemDesc: 'T-shirt', buyerEmail: 'b@example.com' }, checkout: { expirationMinutes: 30 } });
    expect(text('ni-result')).toContain(UUID(7));
    expect($('ni-result').querySelector('svg')).not.toBeNull();
    expect($('inv-rows').querySelectorAll('tr.row-link')).toHaveLength(1);
    expect(text('live')).toBe('Invoice created.');
  });
  it('says what to fix before sending anything', async () => {
    route('GET', /\/invoices\?/, () => json(200, []));
    await openForm();
    fill({ 'ni-amount': 'abc', 'ni-currency': 'USD' });
    await submit('new-invoice-form');
    expect(text('ni-state')).toMatch(/amount above zero/i);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });
  it('shows the server refusal (for example no rate)', async () => {
    route('GET', /\/invoices\?/, () => json(200, []));
    route('POST', /\/invoices$/, () => json(422, { code: 'rate-unavailable', message: 'Cannot price in XYZ: no rate.' }));
    await openForm();
    fill({ 'ni-amount': '5', 'ni-currency': 'XYZ' });
    await submit('new-invoice-form');
    expect(text('ni-state')).toMatch(/no rate/i);
  });
  it('a viewer gets no New invoice button', async () => {
    defaults.unshift((c) => (/\/auth\/session$/.test(c.url) ? json(200, { ...SESSION, stores: [{ id: 's1', name: 'Corner Shop', role: 'viewer' }] }) : undefined));
    route('GET', /\/invoices\?/, () => json(200, []));
    await connect();
    expect(visible('inv-new')).toBe(false);
  });
});

describe('checkout branding', () => {
  it('an owner turns the brand colour on and saves it; a viewer sees no form', async () => {
    route('GET', /\/branding$/, () => json(200, { name: 'Corner Shop', color: null, hasLogo: false, maxLogoBytes: 32768 }));
    route('PUT', /\/branding$/, () => json(200, { ok: true }));
    await connect();
    await goTo('#settings');
    expect(text('branding-result')).toContain('Corner Shop');
    expect(visible('branding-form')).toBe(true);
    $<HTMLInputElement>('branding-color-on').checked = true;
    $<HTMLInputElement>('branding-color').value = '#aa5500';
    await submit('branding-form');
    const put = calls.find((c) => c.method === 'PUT' && /\/branding$/.test(c.url))!;
    expect(put.body).toEqual({ color: '#aa5500' });
    expect(text('branding-state')).toMatch(/Saved/);
  });
  it('a viewer sees no form', async () => {
    defaults.unshift((c) => (/\/auth\/session$/.test(c.url) ? json(200, { ...SESSION, stores: [{ id: 's1', name: 'Corner Shop', role: 'viewer' }] }) : undefined));
    route('GET', /\/branding$/, () => json(200, { name: 'Corner Shop', color: null, hasLogo: false, maxLogoBytes: 32768 }));
    await connect();
    await goTo('#settings');
    expect(visible('branding-form')).toBe(false);
  });
});

describe('email notifications', () => {
  it('an owner changes the switches and saves; a viewer sees no form', async () => {
    route('GET', /\/notifications$/, () => json(200, { paid: true, attention: true, expired: false, receipt: false }));
    route('PUT', /\/notifications$/, () => json(200, { paid: true, attention: true, expired: false, receipt: true }));
    await connect();
    await goTo('#settings');
    expect(text('notify-result')).toContain('Shopper receipt');
    expect(visible('notify-form')).toBe(true);
    expect($<HTMLInputElement>('notify-paid').checked).toBe(true);
    $<HTMLInputElement>('notify-receipt').checked = true;
    await submit('notify-form');
    const put = calls.find((c) => c.method === 'PUT' && /\/notifications$/.test(c.url))!;
    expect(put.body).toEqual({ paid: true, attention: true, expired: false, receipt: true });
    expect(text('notify-state')).toMatch(/Saved/);
  });
  it('a viewer sees no form', async () => {
    defaults.unshift((c) => (/\/auth\/session$/.test(c.url) ? json(200, { ...SESSION, stores: [{ id: 's1', name: 'Corner Shop', role: 'viewer' }] }) : undefined));
    route('GET', /\/notifications$/, () => json(200, { paid: true, attention: true, expired: false, receipt: false }));
    await connect();
    await goTo('#settings');
    expect(visible('notify-form')).toBe(false);
  });
});

describe('shop page settings', () => {
  const read = { slug: null, currency: 'USD', maxItems: 24, items: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Coffee', amount: '4.50' }] };
  it('an owner sets the address, edits the list and saves; ids of kept items are sent back', async () => {
    route('GET', /\/shop$/, () => json(200, read));
    route('PUT', /\/shop$/, () => json(200, { slug: 'corner-shop', items: 2 }));
    await connect();
    await goTo('#settings');
    expect(visible('shop-form')).toBe(true);
    expect(doc.querySelectorAll('.shop-row')).toHaveLength(1);
    $<HTMLInputElement>('shop-slug').value = 'Corner-Shop';
    $('shop-add').click();
    const rows = doc.querySelectorAll('.shop-row');
    const [n, a] = [...rows[1]!.querySelectorAll('input')];
    n!.value = 'Tea';
    a!.value = '3';
    await submit('shop-form');
    const put = calls.find((c) => c.method === 'PUT' && /\/shop$/.test(c.url))!;
    expect(put.body).toEqual({ slug: 'corner-shop', items: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Coffee', amount: '4.50' }, { name: 'Tea', amount: '3' }] });
    expect(text('shop-state')).toMatch(/page is on/);
  });
  it('a viewer sees the page state but no form', async () => {
    defaults.unshift((c) => (/\/auth\/session$/.test(c.url) ? json(200, { ...SESSION, stores: [{ id: 's1', name: 'Corner Shop', role: 'viewer' }] }) : undefined));
    route('GET', /\/shop$/, () => json(200, read));
    await connect();
    await goTo('#settings');
    expect(visible('shop-form')).toBe(false);
  });
});

describe('payment requests settings', () => {
  const row = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', title: 'Deposit <b>', description: '', amount: null, currency: 'USD', createdAt: 1, expiresAt: null, invoices: 2, status: 'open' };
  it('lists requests as text, creates one (empty amount = open, days = expiry) and closes one', async () => {
    route('GET', /\/payment-requests$/, () => json(200, { requests: [row], max: 200 }));
    route('POST', /\/payment-requests$/, () => json(201, { id: 'x', link: 'https://pay.example.com/pay/x' }));
    route('POST', /\/payment-requests\/[0-9a-f-]+\/close$/, () => json(200, { id: row.id, status: 'closed' }));
    await connect();
    await goTo('#settings');
    expect(visible('payreq-form')).toBe(true);
    const item = doc.querySelector('.payreq-row')!;
    expect(item.textContent).toContain('Deposit <b>');
    expect(item.querySelector('b')).toBeNull();
    expect(item.textContent).toMatch(/Payer chooses/);
    $<HTMLInputElement>('payreq-title').value = 'Tip jar';
    $<HTMLInputElement>('payreq-days').value = '7';
    await submit('payreq-form');
    const post = calls.find((c) => c.method === 'POST' && /\/payment-requests$/.test(c.url))!;
    expect(post.body).toMatchObject({ title: 'Tip jar', description: '', amount: null });
    expect((post.body as { expiresAt: number }).expiresAt).toBeGreaterThan(Date.now());
    expect(text('payreq-state')).toMatch(/Share this link/);
    (item.querySelector('button') as HTMLButtonElement).click();
    await settle();
    expect(calls.some((c) => /\/close$/.test(c.url))).toBe(true);
  });
  it('a viewer sees the list but no form', async () => {
    defaults.unshift((c) => (/\/auth\/session$/.test(c.url) ? json(200, { ...SESSION, stores: [{ id: 's1', name: 'Corner Shop', role: 'viewer' }] }) : undefined));
    route('GET', /\/payment-requests$/, () => json(200, { requests: [row], max: 200 }));
    await connect();
    await goTo('#settings');
    expect(visible('payreq-form')).toBe(false);
    expect(doc.querySelector('.payreq-row button')).toBeNull();
  });
});

describe('wallet', () => {
  const run = {
    wallet: true, walletGapLimit: 20, run: 17, nextIndex: 45, lastUsedIndex: 27, outstanding: 4, abandoned: 13, headroom: 3, canIssue: true, overLimit: false,
    usedPercent: 85, level: 'warning', suggestedLimit: 40, advice: '85% of the wallet gap limit is in use. Raise the gap limit in your wallet to 40 first, then here.',
  };
  const open = async () => {
    await connect();
    await goTo('wallet');
  };

  const state = (wallet: unknown, extra: object = {}) =>
    json(200, { features: { connect: true, change: true, email: true }, cooldownHours: 72, network: 'mainnet', wallet, change: null, ...extra });

  it('says "No wallet connected" and shows the connect form when there is none', async () => {
    route('GET', /wallet-gap-limit$/, () => json(200, run));
    await open();
    expect(text('wallet-state')).toMatch(/No wallet connected/);
    expect($('wallet-entry').hidden).toBe(false);
  });

  it('says "Wallet connected" with type, address, date and gap limit, and hides the paste form', async () => {
    route('GET', /wallet-gap-limit$/, () => json(200, run));
    route('GET', /\/wallet$/, () => state({ id: 'w1', scriptType: 'p2wpkh', firstAddress: 'bc1qfirstaddress0000', fingerprint: 'abcd1234', origin: null, createdAt: Date.UTC(2026, 11, 3, 12) }));
    await open();
    expect(text('wallet-state')).toMatch(/Wallet connected/);
    expect(text('wallet-current')).toMatch(/bc1qfirstaddress0000/);
    expect(text('wallet-current')).toMatch(/2026/);
    expect(text('wallet-gap-line')).toBe('Gap limit 20');
    expect($('wallet-entry').hidden).toBe(true);
  });

  it('warns when the stored wallet cannot be read instead of offering to connect', async () => {
    route('GET', /wallet-gap-limit$/, () => json(200, run));
    route('GET', /\/wallet$/, () => state(null, { problem: 'unreadable' }));
    await open();
    expect(text('wallet-status')).toMatch(/WALLET_ENC_KEY/);
    expect($('wallet-entry').hidden).toBe(true);
  });

  it('shows the gap-limit level, usage, abandoned count, suggestion and advice, without free slots or quarantine', async () => {
    route('GET', /wallet-gap-limit$/, () => json(200, run));
    await open();
    const t = text('gap-result');
    expect(t).toMatch(/Most of the gap limit is in use/);
    expect(t).toMatch(/In use17 \(85%\)/);
    expect(t).toMatch(/Abandoned13/);
    expect(t).toMatch(/Suggested limit40/);
    expect(t).toMatch(/Raise the gap limit in your wallet to 40 first/);
    expect(doc.body.textContent).not.toMatch(/free slot|quarantin|reus(ed|e) first|reissued first/i);
    const meter = $('gap-result').querySelector('[role="meter"]')!;
    expect(meter.getAttribute('aria-valuenow')).toBe('85');
    expect((meter.firstElementChild as HTMLElement).style.width).toBe('85%');
    expect($<HTMLInputElement>('gap-input').value).toBe('40'); // prefilled with the suggestion
  });

  it('saves a new limit with PUT, refuses an out-of-range value before calling', async () => {
    route('GET', /wallet-gap-limit$/, () => json(200, run));
    route('PUT', /wallet-gap-limit$/, () => json(200, { walletGapLimit: 40 }));
    await open();
    $<HTMLInputElement>('gap-input').value = '5000';
    await submit('gap-form');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    expect(text('gap-save-state')).toMatch(/1 to 1000/);
    $<HTMLInputElement>('gap-input').value = '40';
    await submit('gap-form');
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ walletGapLimit: 40 });
    expect(text('gap-save-state')).toMatch(/now 40/);
  });

  it('an exhausted run says shoppers cannot get an address', async () => {
    route('GET', /wallet-gap-limit$/, () => json(200, { ...run, run: 20, headroom: 0, canIssue: false, usedPercent: 100, level: 'exhausted', warning: 'No new address is issued until a payment confirms.' }));
    await open();
    expect(text('gap-result')).toMatch(/cannot get a new address/);
    expect(text('gap-result')).toMatch(/New addresses are paused/);
  });

  it('a store without an issued address yet', async () => {
    route('GET', /wallet-gap-limit$/, () => json(200, { wallet: false, walletGapLimit: 20 }));
    await open();
    expect(text('gap-result')).toMatch(/No address has been issued yet/);
  });

  const pick = (value: string) => {
    $<HTMLSelectElement>('gap-wallet').value = value;
    $('gap-wallet').dispatchEvent(new dom.window.Event('change'));
  };
  const gapValue = () => $<HTMLInputElement>('gap-input').value;

  it('choosing a wallet pre-fills the gap limit and explains, without saving', async () => {
    route('GET', /wallet-gap-limit$/, () => json(200, run)); // suggests 40
    await open();
    const cases: Array<[string, string, RegExp]> = [
      ['sparrow', '100', /First set the gap limit to 100 in Sparrow, under Settings > Advanced/],
      ['electrum', '20', /only if you have already raised the gap limit in Electrum/],
      ['nunchuk', '20', /only if you have already raised the gap limit in Nunchuk/],
      ['bluewallet', '20', /third-party guides/],
      ['exodus', '20', /may not show every payment.*not recommend it for shops/],
    ];
    for (const [wallet, limit, hint] of cases) {
      pick(wallet);
      expect(gapValue(), wallet).toBe(limit);
      expect(text('gap-wallet-hint'), wallet).toMatch(hint);
    }
    await settle();
    expect(calls.some((c) => c.method !== 'GET')).toBe(false);
  });

  it('"Other" keeps the value, but not a number filled in for another wallet', async () => {
    route('GET', /wallet-gap-limit$/, () => json(200, run));
    await open();
    pick('other');
    expect(gapValue()).toBe('40');
    expect(text('gap-wallet-hint')).toMatch(/your wallet actually uses/);
    pick('sparrow');
    pick('other');
    expect(gapValue()).toBe('20'); // the saved limit, not Sparrow's 100
    pick('sparrow');
    $<HTMLInputElement>('gap-input').value = '60'; // typed by hand
    pick('other');
    expect(gapValue()).toBe('60');
    pick('');
    expect(text('gap-wallet-hint')).toBe('');
  });

  it('offers the wallet choice before a wallet is connected; a reload clears it', async () => {
    route('GET', /wallet-gap-limit$/, () => json(200, { wallet: false, walletGapLimit: 20 }));
    await open();
    expect(visible('wallet-entry')).toBe(true);
    expect(visible('gap-form')).toBe(true);
    pick('sparrow');
    expect(gapValue()).toBe('100');
    $('gap-load').click();
    await settle();
    expect(gapValue()).toBe('20');
    expect($<HTMLSelectElement>('gap-wallet').value).toBe('');
    expect(text('gap-wallet-hint')).toBe('');
  });

  it('keeps the design reassurance, on-chain only', async () => {
    await open();
    expect(text('wallet-view')).toMatch(/We never see your private keys\./);
    expect(text('wallet-view')).toMatch(/Payments go straight to your wallet\./);
    expect(text('wallet-view')).not.toMatch(/Nostr|NWC|Lightning/);
  });
});

describe('webhooks', () => {
  const hooks = [
    { id: 'wh1', url: 'https://shop.example.com/hooks', enabled: true, events: ['*'], createdAt: NOW },
    { id: 'wh2', url: 'https://erp.example.net/settled', enabled: false, events: ['InvoiceSettled'], createdAt: NOW },
  ];
  const open = async () => {
    route('GET', /\/webhooks$/, () => json(200, hooks));
    await connect();
    await goTo('webhooks');
  };
  const list = { counts: { failed: 1, delivered: 4 }, deliveries: [{ id: 'd1', invoiceId: 'inv1', type: 'InvoiceSettled', eventId: 'e', sequence: 3, status: 'failed', attempts: 10, httpStatus: 500, lastError: 'HTTP 500', createdAt: NOW, deliveredAt: null }, { id: 'd2', invoiceId: 'inv2', type: 'InvoiceExpired', eventId: 'e2', sequence: 2, status: 'delivered', attempts: 1, httpStatus: 200, lastError: null, createdAt: NOW, deliveredAt: NOW }] };

  it('lists endpoints with events and status', async () => {
    await open();
    const t = text('wh-list');
    expect(t).toContain('https://shop.example.com/hooks');
    expect(t).toMatch(/All events/);
    expect(t).toMatch(/InvoiceSettled/);
    expect([...$('wh-list').querySelectorAll('.pill')].map((p) => p.textContent)).toEqual(['Enabled', 'Disabled']);
  });

  it('adds a webhook (all events) and shows the signing secret once', async () => {
    route('POST', /\/webhooks$/, () => json(200, { id: 'wh3', url: 'https://new.example.com/h', enabled: true, events: ['*'], createdAt: NOW, secret: 'whsec_abc' }));
    await open();
    $('wh-add').click();
    expect(visible('wh-editor')).toBe(true);
    $<HTMLInputElement>('wh-url').value = 'https://new.example.com/h';
    await submit('wh-form');
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url).toBe('/session/v1/stores/s1/webhooks');
    expect(post.body).toEqual({ url: 'https://new.example.com/h', events: ['*'], enabled: true });
    expect(visible('wh-secret')).toBe(true);
    expect(text('wh-secret')).toContain('whsec_abc');
    expect(text('wh-secret')).toMatch(/shown only this once/);
    $('wh-secret').querySelectorAll<HTMLButtonElement>('button')[1]!.click();
    expect(visible('wh-secret')).toBe(false);
    expect(text('wh-secret')).not.toContain('whsec_abc');
  });

  it('checks the form before sending: https only, at least one event', async () => {
    await open();
    $('wh-add').click();
    $<HTMLInputElement>('wh-url').value = 'http://insecure.example.com';
    await submit('wh-form');
    expect(text('wh-form-state')).toMatch(/https/);
    $<HTMLInputElement>('wh-url').value = 'https://ok.example.com';
    $<HTMLInputElement>('wh-events-some').checked = true;
    await submit('wh-form');
    expect(text('wh-form-state')).toMatch(/at least one event/);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('edits a webhook with PUT (selected events) and shows a server refusal', async () => {
    let refuse = true;
    route('PUT', /\/webhooks\/wh1$/, () => (refuse ? json(422, { code: 'validation-error', message: 'url must not be an IP address' }) : json(200, { ...hooks[0], events: ['InvoiceSettled'] })));
    await open();
    [...$('wh-list').querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Edit')!.click();
    expect(text('wh-editor-title')).toBe('Edit shop.example.com');
    expect($<HTMLInputElement>('wh-url').value).toBe('https://shop.example.com/hooks');
    $<HTMLInputElement>('wh-ev-InvoiceSettled').checked = true;
    $('wh-event-list').dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    expect($<HTMLInputElement>('wh-events-some').checked).toBe(true);
    await submit('wh-form');
    expect(text('wh-form-state')).toMatch(/must not be an IP address/);
    refuse = false;
    await submit('wh-form');
    expect(calls.filter((c) => c.method === 'PUT').at(-1)!.body).toEqual({ url: 'https://shop.example.com/hooks', events: ['InvoiceSettled'], enabled: true });
    expect(visible('wh-editor')).toBe(false);
  });

  it('disables with two clicks and shows the server warning; enables with one', async () => {
    route('PUT', /\/webhooks\/wh1$/, () => json(200, { ...hooks[0], enabled: false, warning: 'While a webhook is disabled its events are not queued.' }));
    route('PUT', /\/webhooks\/wh2$/, () => json(200, { ...hooks[1], enabled: true }));
    await open();
    const disable = [...$('wh-list').querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Disable')!;
    disable.click();
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    expect(disable.textContent).toBe('Confirm: disable');
    disable.click();
    await settle();
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ enabled: false });
    expect(text('wh-list')).toMatch(/events are not queued/);
    [...$('wh-list').querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent === 'Enable')[1]!.click();
    await settle();
    expect(calls.filter((c) => c.method === 'PUT').at(-1)).toMatchObject({ url: '/session/v1/stores/s1/webhooks/wh2', body: { enabled: true } });
  });

  it('lists deliveries with counts and a status filter, and redelivers a failed one', async () => {
    route('GET', /deliveries/, () => json(200, list));
    route('POST', /redeliver$/, () => json(200, { delivered: true, httpStatus: 200, error: null, deliveryId: 'd1' }));
    await open();
    [...$('wh-list').querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Deliveries')!.click();
    await settle();
    expect(visible('wh-deliveries')).toBe(true);
    expect(text('wh-del-title')).toBe('Deliveries · shop.example.com');
    expect(calls.at(-1)!.url).toBe('/session/v1/stores/s1/webhooks/wh1/deliveries');
    $<HTMLSelectElement>('wh-status').value = 'failed';
    $('wh-status').dispatchEvent(new dom.window.Event('change'));
    await settle();
    expect(calls.at(-1)!.url).toBe('/session/v1/stores/s1/webhooks/wh1/deliveries?status=failed');
    expect(text('wh-result')).toMatch(/failed: 1/);
    const buttons = [...$('wh-result').querySelectorAll('button')];
    expect(buttons).toHaveLength(1); // not for the delivered one
    buttons[0]!.click();
    await settle();
    expect(calls.at(-1)).toMatchObject({ method: 'POST', url: '/session/v1/stores/s1/webhooks/wh1/deliveries/d1/redeliver' });
    expect(buttons[0]!.textContent).toBe('Delivered');
  });

  it('shows a rate limit on redelivery', async () => {
    route('GET', /deliveries/, () => json(200, list));
    route('POST', /redeliver$/, () => json(429, { code: 'rate-limited', message: 'x' }, { 'Retry-After': '60' }));
    await open();
    [...$('wh-list').querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Deliveries')!.click();
    await settle();
    const b = $('wh-result').querySelector('button')!;
    b.click();
    await settle();
    expect(b.textContent).toMatch(/60 s/);
  });

  it('an empty store', async () => {
    route('GET', /\/webhooks$/, () => json(200, []));
    await connect();
    await goTo('webhooks');
    expect(text('wh-list')).toMatch(/No webhooks yet/);
  });
});

describe('settings', () => {
  const limits = { maxInvoiceSats: 1_000_000, maxInvoiceSatsCeiling: 100_000_000, defaultMaxInvoiceSats: 1_000_000, requiredConfirmations: 2, confirmationTiers: [{ minSats: 0, confirmations: 2 }, { minSats: 1_000_000, confirmations: 3 }], disabled: false };
  const open = async (l = limits) => {
    route('GET', /\/limits$/, () => json(200, l));
    await connect();
    await goTo('settings');
  };

  it('shows the cap, ceiling, confirmations and tiers', async () => {
    await open();
    const t = text('limits-result');
    expect(t).toMatch(/1,000,000 sats \(0\.01000000 BTC\)/);
    expect(t).toMatch(/100,000,000 sats/);
    expect(t).toMatch(/from 1,000,000 sats/);
    expect(t).toMatch(/3 confirmations/);
    expect(visible('store-paused')).toBe(false);
    expect(text('conn-detail')).toMatch(/Signed in asowner@shop.example/);
    expect(text('conn-detail')).toMatch(/Owner: can change everything/);
  });

  it('saves a new cap with PUT and refuses values out of bounds before calling', async () => {
    route('PUT', /\/limits$/, () => json(200, { maxInvoiceSats: 5_000_000 }));
    await open();
    $<HTMLInputElement>('limits-input').value = '200000000';
    await submit('limits-form');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    expect(text('limits-state')).toMatch(/from 546 to 100000000/);
    $<HTMLInputElement>('limits-input').value = '5,000,000';
    await submit('limits-form');
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ maxInvoiceSats: 5_000_000 });
    expect(text('limits-state')).toMatch(/5,000,000 sats/);
  });

  it('lists the sites a shopper may return to, and an owner saves a new list one site per line', async () => {
    route('GET', /\/checkout-redirects$/, () => json(200, { origins: ['https://shop.example.com'], max: 10 }));
    route('PUT', /\/checkout-redirects$/, (c) => json(200, { origins: (c.body as { origins: string[] }).origins, max: 10 }));
    await open();
    expect(text('redirects-result')).toBe('https://shop.example.com');
    expect(visible('redirects-form')).toBe(true);
    expect($<HTMLTextAreaElement>('redirects-input').value).toBe('https://shop.example.com');
    $<HTMLTextAreaElement>('redirects-input').value = ' https://shop.example.com \n\n https://pay.example.com:8443\n';
    await submit('redirects-form');
    expect(calls.find((c) => c.method === 'PUT' && /checkout-redirects/.test(c.url))!.body).toEqual({ origins: ['https://shop.example.com', 'https://pay.example.com:8443'] });
    expect(text('redirects-state')).toBe('Saved: 2 sites.');
    expect(text('redirects-result')).toContain('https://pay.example.com:8443');
  });

  it('says plainly that there are no sites yet, can clear the list, and shows the server\'s reason for a refusal', async () => {
    route('GET', /\/checkout-redirects$/, () => json(200, { origins: [], max: 10 }));
    route('PUT', /\/checkout-redirects$/, (c) =>
      (c.body as { origins: string[] }).origins.some((o) => o.startsWith('http:'))
        ? json(422, { code: 'validation-error', message: 'a return address must use https' })
        : json(200, { origins: [], max: 10 }),
    );
    await open();
    expect(text('redirects-result')).toMatch(/None\. Shoppers are not offered a link back/);
    $<HTMLTextAreaElement>('redirects-input').value = 'http://shop.example.com';
    await submit('redirects-form');
    expect(text('redirects-state')).toMatch(/must use https/);
    $<HTMLTextAreaElement>('redirects-input').value = '';
    await submit('redirects-form');
    expect(text('redirects-state')).toBe('Saved: shoppers are not offered a link back.');
  });

  it('a viewer sees the list but not the form', async () => {
    defaults.unshift((c) => (/\/auth\/session$/.test(c.url) ? json(200, { ...SESSION, stores: [{ id: 's1', name: 'Corner Shop', role: 'viewer' }] }) : undefined));
    route('GET', /\/checkout-redirects$/, () => json(200, { origins: ['https://shop.example.com'], max: 10 }));
    await open();
    expect(text('redirects-result')).toBe('https://shop.example.com');
    expect(visible('redirects-form')).toBe(false);
  });

  it('shows how new invoices are handled and an owner changes it with the hold: the call carries the mode and the hours', async () => {
    const setting = { mode: 'off', holdHours: 72, minHoldHours: 1, maxHoldHours: 720, defaultHoldHours: 72, pending: 0 };
    route('GET', /\/invoice-approval$/, () => json(200, setting));
    route('PUT', /\/invoice-approval$/, (c) => json(200, { ...(c.body as object), changed: true }));
    await open();
    expect(text('approval-result')).toMatch(/Open straight away/);
    expect(visible('approval-form')).toBe(true);
    expect($<HTMLInputElement>('approval-off').checked).toBe(true);
    $<HTMLInputElement>('approval-manual').checked = true;
    $<HTMLInputElement>('approval-hours').value = '48';
    await submit('approval-form');
    expect(calls.find((c) => c.method === 'PUT' && /invoice-approval/.test(c.url))!.body).toEqual({ mode: 'manual', holdHours: 48 });
    expect(text('approval-state')).toBe('Saved: new invoices wait for an owner, for up to 48 hours.');
  });

  it('refuses a hold outside the allowed hours before asking the server', async () => {
    route('GET', /\/invoice-approval$/, () => json(200, { mode: 'manual', holdHours: 72, minHoldHours: 1, maxHoldHours: 720, defaultHoldHours: 72, pending: 3 }));
    await open();
    expect(text('approval-result')).toMatch(/Wait for an owner/);
    expect(text('approval-result')).toMatch(/Now waiting: 3/);
    for (const v of ['0', '721', '1.5', 'abc', '']) {
      $<HTMLInputElement>('approval-hours').value = v;
      await submit('approval-form');
      expect(text('approval-state'), v).toMatch(/whole number of hours from 1 to 720/);
    }
    expect(calls.some((c) => c.method === 'PUT' && /invoice-approval/.test(c.url))).toBe(false);
  });

  it('shows the server\'s reason when it refuses, and a viewer sees the setting but not the form', async () => {
    route('GET', /\/invoice-approval$/, () => json(200, { mode: 'off', holdHours: 72, minHoldHours: 1, maxHoldHours: 720, defaultHoldHours: 72, pending: 0 }));
    route('PUT', /\/invoice-approval$/, () => json(409, { code: 'conflict', message: 'The setting was changed by someone else while you were editing it. Reload it and try again.' }));
    await open();
    await submit('approval-form');
    expect(text('approval-state')).toMatch(/changed by someone else/);
    defaults.unshift((c) => (/\/auth\/session$/.test(c.url) ? json(200, { ...SESSION, stores: [{ id: 's1', name: 'Corner Shop', role: 'viewer' }] }) : undefined));
    boot();
    await open();
    expect(text('approval-result')).toMatch(/Open straight away/);
    expect(visible('approval-form')).toBe(false);
  });

  it('a store paused by the operator shows the banner', async () => {
    await open({ ...limits, disabled: true });
    expect(visible('store-paused')).toBe(true);
    expect(text('store-paused')).toMatch(/paused/);
  });
});

describe('adding a store (ADR 0018)', () => {
  const offer = { newStore: { currencies: ['BTC', 'EUR'] } };
  const session = (o: Record<string, unknown>) => defaults.unshift((c) => (/\/auth\/session$/.test(c.url) ? json(200, { ...SESSION, ...o }) : undefined));

  it('is not offered to someone who may not add one', async () => {
    await connect();
    await goTo('settings');
    expect(visible('store-add')).toBe(false);
    expect(visible('newstore')).toBe(false);
  });

  it('adds the store, switches to it and opens its wallet', async () => {
    session(offer);
    route('POST', /\/account\/stores$/, () => {
      session({ ...offer, stores: [{ id: 's2', name: 'Second', role: 'owner' }, ...SESSION.stores] });
      return json(201, { id: 's2', name: 'Second', currency: 'EUR' });
    });
    await connect();
    $('store-add').click();
    await settle();
    expect(visible('settings-view')).toBe(true);
    await submit('newstore-form');
    expect(calls.some((c) => c.method === 'POST')).toBe(false); // no name yet
    $<HTMLInputElement>('payreq-amount').value = '50';
    $<HTMLInputElement>('newstore-name').value = ' Second ';
    $<HTMLSelectElement>('newstore-currency').value = 'EUR';
    await submit('newstore-form');
    expect(calls.find((c) => c.method === 'POST')).toMatchObject({ url: '/account/stores', body: { name: 'Second', currency: 'EUR' } });
    expect(text('store-card-title')).toBe('Second');
    expect(visible('store-switch-wrap')).toBe(true);
    expect(visible('wallet-view')).toBe(true);
    expect(calls.at(-1)!.url).toContain('/stores/s2/');
    expect($<HTMLInputElement>('newstore-name').value).toBe('');
    expect($<HTMLInputElement>('payreq-amount').value).toBe(''); // typed for the other store
  });

  it('shows why the server refused and stays on the form', async () => {
    session(offer);
    route('POST', /\/account\/stores$/, () => json(409, { code: 'name-in-use', message: 'You already have a store with this name.' }));
    await connect();
    await goTo('settings');
    $<HTMLInputElement>('newstore-name').value = 'Corner Shop';
    await submit('newstore-form');
    expect(text('newstore-state')).toMatch(/already have a store/);
    expect(visible('settings-view')).toBe(true);
    expect($<HTMLButtonElement>('newstore-save').disabled).toBe(false);
  });
});

describe('point of sale', () => {
  const INV = { id: 'f1d2d2f9-24e3-4c00-9a6e-9e5fd3a1a001', status: 'New', additionalStatus: 'None', amount: '4.50', paidAmount: '0', currency: 'USD', checkoutLink: 'https://pay.example/i/f1d2', createdTime: NOW / 1000, expirationTime: NOW / 1000 + 900, metadata: {}, availableStatusesForManualMarking: [], derivationIndex: null };
  it('keys an amount, charges, shows the QR and the live status', async () => {
    route('GET', /\/stores\/s1$/, () => json(200, { id: 's1', name: 'Corner Shop', defaultCurrency: 'USD' }));
    route('POST', /\/invoices$/, () => json(200, INV));
    await connect();
    await goTo('#pos');
    expect(visible('pos-view')).toBe(true);
    expect($<HTMLButtonElement>('pos-charge').disabled).toBe(true);
    for (const k of ['4', '.', '5', '0', '7']) (doc.querySelector(`[data-pos-key="${k}"]`) as HTMLButtonElement).click(); // the third decimal is refused
    expect(text('pos-display')).toBe('4.50 USD');
    $<HTMLInputElement>('pos-note').value = 'Coffee x2';
    $<HTMLButtonElement>('pos-charge').click();
    await settle();
    const post = calls.find((c) => c.method === 'POST' && /\/invoices$/.test(c.url))!;
    expect(post.body).toMatchObject({ amount: '4.50', currency: 'USD', metadata: { itemDesc: 'Coffee x2' }, checkout: { expirationMinutes: 15 } });
    expect(visible('pos-sale')).toBe(true);
    expect(visible('pos-entry')).toBe(false);
    expect(text('pos-sale-status')).toBe('Waiting for payment');
    expect(doc.querySelector('#pos-sale-qr svg')).not.toBeNull();
    $('pos-new').click();
    expect(visible('pos-entry')).toBe(true);
    expect(text('pos-display')).toBe('0 USD');
  });
  const sale = async (invStatus: () => { status: string; additionalStatus?: string } | 'fail') => {
    route('GET', /\/stores\/s1$/, () => json(200, { id: 's1', name: 'Corner Shop', defaultCurrency: 'USD' }));
    route('POST', /\/invoices$/, () => json(200, INV));
    route('GET', new RegExp(`/invoices/${INV.id}$`), () => {
      const v = invStatus();
      return v === 'fail' ? json(500, { code: 'x', message: 'down' }) : json(200, { ...INV, ...v });
    });
    await connect();
    await goTo('#pos');
    for (const k of ['4', '.', '5']) (doc.querySelector(`[data-pos-key="${k}"]`) as HTMLButtonElement).click();
    $<HTMLButtonElement>('pos-charge').click();
    await settle();
  };
  it('follows the invoice to Paid and then stops asking', async () => {
    let now: { status: string; additionalStatus?: string } = { status: 'New' };
    await sale(() => now);
    const polls = () => calls.filter((c) => c.method === 'GET' && c.url.endsWith(`/invoices/${INV.id}`)).length;
    expect(text('pos-sale-status')).toBe('Waiting for payment');
    now = { status: 'New', additionalStatus: 'PaidPartially' };
    await tick();
    expect(text('pos-sale-status')).toMatch(/Partial payment/);
    now = { status: 'Processing' };
    await tick();
    expect(text('pos-sale-status')).toMatch(/waiting for confirmations/);
    now = { status: 'Settled' };
    await tick();
    expect(text('pos-sale-status')).toBe('Paid');
    const n = polls();
    await tick();
    expect(polls()).toBe(n);
  });
  it('picks the sale up again when the cashier comes back to the page', async () => {
    let now: { status: string } = { status: 'New' };
    await sale(() => now);
    await goTo('#invoices');
    await tick(); // the loop sees the page is hidden and ends
    now = { status: 'Settled' };
    await goTo('#pos');
    expect(text('pos-sale-status')).toBe('Paid');
  });
  it('says so when the status cannot be checked, and recovers', async () => {
    let now: { status: string } | 'fail' = { status: 'New' };
    await sale(() => now);
    now = 'fail';
    await tick();
    await tick();
    await tick();
    expect(text('pos-sale-status')).toMatch(/Can't check the payment/);
    now = { status: 'Settled' };
    await tick();
    expect(text('pos-sale-status')).toBe('Paid');
  });
});
