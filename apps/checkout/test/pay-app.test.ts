// The public payment request page against the real markup in jsdom.
import { describe, expect, it } from 'vitest';
import { idFromPath, PayApp } from '../src/pay/app';
import { page, settle } from './helpers';
import type { TurnstileApi } from '../src/shared/turnstile';

const ID = 'f1d2d2f9-24e3-4c00-9a6e-9e5fd3a1a001';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const INFO = { title: 'Deposit <b>', description: 'Thanks', amount: '25.00', currency: 'USD', status: 'open', storeName: 'Corner Shop', color: '#aa5500' };

function setup(responses: { info?: Response; pay?: Response } = {}, id = ID) {
  const dom = page('pay.html', { turnstileSiteKey: 'k' }, `https://pay.example.com/pay/${id}`);
  const doc = dom.window.document;
  const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];
  const navigated: string[] = [];
  let solve: ((t: string) => void) | undefined;
  const turnstile: TurnstileApi = { render: (_c, o) => ((solve = o.callback as (t: string) => void), 'w'), reset: () => {}, remove: () => {} };
  const fetchFake = (async (input: string, init?: RequestInit) => {
    calls.push({ url: String(input), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    return String(input).endsWith('/info') ? responses.info ?? json(200, INFO) : responses.pay ?? json(200, { checkoutLink: `https://pay.example.com/i/${ID}` });
  }) as unknown as typeof fetch;
  const app = new PayApp({ doc, fetch: fetchFake, loadTurnstile: async () => turnstile, navigate: (u) => navigated.push(u) }, idFromPath(`/pay/${id}`), 'k');
  return { doc, calls, navigated, app, solve: (t = 'tok') => solve!(t) };
}
const submit = async (doc: Document) => {
  doc.getElementById('pay-form')!.dispatchEvent(new doc.defaultView!.Event('submit', { cancelable: true, bubbles: true }));
  await settle();
};

describe('payment request page', () => {
  it('reads the id from the path', () => {
    expect(idFromPath(`/pay/${ID}`)).toBe(ID);
    expect(idFromPath('/pay/nope')).toBe('');
  });

  it('shows a fixed request as text and pays: no amount is sent', async () => {
    const s = setup();
    await s.app.start();
    expect(s.doc.getElementById('pay-title')!.textContent).toBe('Deposit <b>');
    expect(s.doc.getElementById('pay-card')!.querySelector('b')).toBeNull();
    expect(s.doc.getElementById('pay-amount')!.textContent).toMatch(/25/);
    expect(s.doc.getElementById('pay-open')!.hidden).toBe(true);
    await submit(s.doc);
    s.solve('tok-1');
    await settle();
    expect(s.calls.find((c) => c.url.endsWith('/pay'))!.body).toEqual({ 'cf-turnstile-response': 'tok-1' });
    expect(s.navigated).toEqual([`/i/${ID}`]);
  });

  it('an open amount is checked here first, then sent', async () => {
    const s = setup({ info: json(200, { ...INFO, amount: null }) });
    await s.app.start();
    expect(s.doc.getElementById('pay-open')!.hidden).toBe(false);
    await submit(s.doc);
    expect(s.doc.getElementById('pay-state')!.textContent).toMatch(/Enter an amount/);
    expect(s.calls.some((c) => c.url.endsWith('/pay'))).toBe(false);
    (s.doc.getElementById('pay-input') as HTMLInputElement).value = '12,5';
    await submit(s.doc);
    s.solve();
    await settle();
    expect(s.calls.find((c) => c.url.endsWith('/pay'))!.body).toMatchObject({ amount: '12.5' });
  });

  it('never follows a link to another site, and says plainly when closed, expired or missing', async () => {
    const evil = setup({ pay: json(200, { checkoutLink: 'https://evil.example/i/x' }) });
    await evil.app.start();
    await submit(evil.doc);
    evil.solve();
    await settle();
    expect(evil.navigated).toEqual([]);
    expect((evil.doc.getElementById('pay-go') as HTMLButtonElement).disabled).toBe(false);
    const closed = setup({ info: json(200, { ...INFO, status: 'closed' }) });
    await closed.app.start();
    expect(closed.doc.getElementById('pay-state')!.textContent).toMatch(/closed/);
    expect(closed.doc.getElementById('pay-form')!.hidden).toBe(true);
    const expired = setup({ info: json(200, { ...INFO, status: 'expired' }) });
    await expired.app.start();
    expect(expired.doc.getElementById('pay-state')!.textContent).toMatch(/expired/);
    const missing = setup({ info: json(404, {}) });
    await missing.app.start();
    expect(missing.doc.getElementById('pay-state')!.textContent).toMatch(/not found/);
  });
});
