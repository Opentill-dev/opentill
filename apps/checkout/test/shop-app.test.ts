// The public shop page against the real markup in jsdom.
import { describe, expect, it } from 'vitest';
import { ShopApp, slugFromPath } from '../src/shop/app';
import { page, settle } from './helpers';
import type { TurnstileApi } from '../src/shared/turnstile';

const ID = 'f1d2d2f9-24e3-4c00-9a6e-9e5fd3a1a001';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function setup(responses: { items?: Response; buy?: Response } = {}, slug = 'corner-shop') {
  const dom = page('shop.html', { turnstileSiteKey: 'k' }, `https://pay.example.com/shop/${slug}`);
  const doc = dom.window.document;
  const calls: Array<{ url: string; body?: unknown }> = [];
  const navigated: string[] = [];
  let solve: ((t: string) => void) | undefined;
  const turnstile: TurnstileApi = {
    render: (_c, o) => ((solve = o.callback as (t: string) => void), 'w'),
    reset: () => {},
    remove: () => {},
  };
  const fetchFake = (async (input: string, init?: RequestInit) => {
    calls.push({ url: String(input), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    return String(input).endsWith('/items')
      ? responses.items ?? json(200, { name: 'Corner Shop', currency: 'USD', color: '#aa5500', items: [{ id: ID, name: 'Coffee', amount: '4.50' }, { id: 'b', name: 'Tea <b>', amount: '3' }] })
      : responses.buy ?? json(200, { checkoutLink: `https://pay.example.com/i/${ID}` });
  }) as unknown as typeof fetch;
  const app = new ShopApp({ doc, fetch: fetchFake, loadTurnstile: async () => turnstile, navigate: (u) => navigated.push(u) }, slugFromPath(`/shop/${slug}`), 'k');
  return { doc, calls, navigated, app, solve: (t = 'tok') => solve!(t) };
}

describe('shop page', () => {
  it('reads the slug from the path', () => {
    expect(slugFromPath('/shop/corner-shop')).toBe('corner-shop');
    expect(slugFromPath('/shop/corner-shop/')).toBe('corner-shop');
    expect(slugFromPath('/shop/Bad_Slug')).toBe('');
  });

  it('lists items (names as text, never markup), applies the colour, and buys: only the item id goes up', async () => {
    const s = setup();
    await s.app.start();
    expect(s.doc.getElementById('shop-title')!.textContent).toBe('Corner Shop');
    const rows = [...s.doc.querySelectorAll('.shop-item')];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('Coffee');
    expect(rows[0]!.textContent).toMatch(/4\.50/);
    expect(rows[1]!.querySelector('b')).toBeNull(); // "Tea <b>" is shown literally
    expect(s.doc.documentElement.style.getPropertyValue('--accent')).not.toBe('');
    (rows[0]!.querySelector('.shop-buy') as HTMLButtonElement).click();
    await settle();
    expect(s.doc.getElementById('shop-check')!.hidden).toBe(false);
    s.solve('tok-123');
    await settle();
    const buy = s.calls.find((c) => c.url.endsWith('/buy'))!;
    expect(buy.body).toEqual({ itemId: ID, 'cf-turnstile-response': 'tok-123' });
    expect(s.navigated).toEqual([`/i/${ID}`]);
  });

  it('never follows a link to another site', async () => {
    const s = setup({ buy: json(200, { checkoutLink: 'https://evil.example/i/x' }) });
    await s.app.start();
    (s.doc.querySelector('.shop-buy') as HTMLButtonElement).click();
    await settle();
    s.solve();
    await settle();
    expect(s.navigated).toEqual([]);
    expect(s.doc.getElementById('shop-state')!.textContent).toMatch(/could not be bought/);
    expect((s.doc.querySelector('.shop-buy') as HTMLButtonElement).disabled).toBe(false);
  });

  it('says plainly when the shop is missing, empty, or the item was removed', async () => {
    const missing = setup({ items: json(404, { code: 'shop-not-found' }) });
    await missing.app.start();
    expect(missing.doc.getElementById('shop-state')!.textContent).toMatch(/not found/);
    const empty = setup({ items: json(200, { name: 'Shop', currency: 'USD', items: [] }) });
    await empty.app.start();
    expect(empty.doc.getElementById('shop-state')!.textContent).toMatch(/Nothing is for sale/);
    const gone = setup({ buy: json(404, { code: 'item-not-found' }) });
    await gone.app.start();
    (gone.doc.querySelector('.shop-buy') as HTMLButtonElement).click();
    await settle();
    gone.solve();
    await settle();
    expect(gone.doc.getElementById('shop-state')!.textContent).toMatch(/no longer for sale/);
  });
});
