// The public shop page (docs/adr/0016-shop-page.md): a price list; tapping Buy runs the bot check, asks the server for an
// invoice for THAT ITEM (only the item id is sent, the price is the owner's) and goes to the checkout page.
import { byId, el } from '../shared/dom';
import { accentVars, isHexColor } from '../shared/brandcolor';
import { formatPrice } from '../shared/format';
import { isSiteKeyConfigured, loadTurnstile, renderTurnstile, type TurnstileApi } from '../shared/turnstile';

export interface ShopDeps {
  doc: Document;
  fetch: typeof fetch;
  loadTurnstile: () => Promise<TurnstileApi>;
  navigate: (url: string) => void;
}

interface Items {
  name: string;
  currency: string;
  color?: string;
  items: Array<{ id: string; name: string; amount: string }>;
}

export const slugFromPath = (path: string): string => /^\/shop\/([a-z0-9-]{3,40})\/?$/.exec(path)?.[1] ?? '';

export function readSiteKey(doc: Document): string {
  try {
    const c = JSON.parse(doc.querySelector('meta[name="opentill-config"]')?.getAttribute('content') ?? '') as { turnstileSiteKey?: unknown };
    return isSiteKeyConfigured(c.turnstileSiteKey) ? c.turnstileSiteKey : '';
  } catch {
    return '';
  }
}

export class ShopApp {
  private busy = false;
  private widget: { reset(): void; remove(): void } | undefined;

  constructor(private readonly deps: ShopDeps, private readonly slug: string, private readonly siteKey: string) {}

  private $<T extends HTMLElement = HTMLElement>(id: string): T {
    return byId<T>(this.deps.doc, id);
  }

  async start(): Promise<void> {
    const state = this.$('shop-state');
    if (!this.slug) return void (state.textContent = 'This shop was not found.');
    let data: Items;
    try {
      const res = await this.deps.fetch(`/shop/${this.slug}/items`, { headers: { accept: 'application/json' } });
      if (res.status === 404) return void (state.textContent = 'This shop was not found.');
      if (!res.ok) return void (state.textContent = 'The shop could not be loaded. Please try again in a moment.');
      data = (await res.json()) as Items;
    } catch {
      return void (state.textContent = 'The shop could not be loaded. Check your connection and try again.');
    }
    this.render(data);
  }

  private render(data: Items): void {
    const { doc } = this.deps;
    this.$('shop-title').textContent = data.name;
    doc.title = `${data.name} · Shop`;
    if (data.color && isHexColor(data.color)) {
      const dark = doc.defaultView?.matchMedia?.('(prefers-color-scheme: dark)').matches === true;
      for (const [k, v] of Object.entries(accentVars(data.color, dark))) doc.documentElement.style.setProperty(k, v);
    }
    const list = this.$('shop-items');
    list.replaceChildren();
    if (data.items.length === 0) return void (this.$('shop-state').textContent = 'Nothing is for sale here right now.');
    this.$('shop-state').hidden = true;
    for (const it of data.items) {
      const buy = el(doc, 'button', { class: 'shop-buy', text: 'Buy', attrs: { type: 'button', 'aria-label': `Buy ${it.name}` } });
      buy.addEventListener('click', () => void this.buy(it.id));
      list.append(el(doc, 'li', { class: 'shop-item' }, el(doc, 'span', {}, el(doc, 'span', { class: 'shop-item-name', text: it.name }), el(doc, 'br'), el(doc, 'span', { class: 'shop-item-price', text: formatPrice(it.amount, data.currency) })), buy));
    }
    list.hidden = false;
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    for (const b of this.deps.doc.querySelectorAll<HTMLButtonElement>('.shop-buy')) b.disabled = busy;
  }

  private say(text: string): void {
    const s = this.$('shop-state');
    s.hidden = text === '';
    s.textContent = text;
  }

  private async buy(itemId: string): Promise<void> {
    if (this.busy) return;
    if (!this.siteKey) return this.say('Payments are not available right now.');
    this.setBusy(true);
    this.say('');
    let token: string;
    try {
      token = await this.checkHuman();
    } catch {
      this.setBusy(false);
      return this.say('The check could not run. Reload the page and try again.');
    }
    this.say('Creating your payment page…');
    try {
      const res = await this.deps.fetch(`/shop/${this.slug}/buy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ itemId, 'cf-turnstile-response': token }),
      });
      if (res.ok) {
        const { checkoutLink } = (await res.json()) as { checkoutLink?: string };
        const url = new URL(checkoutLink ?? '', this.deps.doc.location.href);
        if (url.origin === this.deps.doc.location.origin && /^\/i\/[0-9a-f-]{36}$/.test(url.pathname)) return this.deps.navigate(url.pathname);
      }
      this.say(res.status === 404 ? 'That item is no longer for sale. Reload the page.' : res.status === 429 ? 'Too many tries. Wait a moment and try again.' : 'This could not be bought right now. Please try again in a moment.');
    } catch {
      this.say('Could not reach the shop. Check your connection and try again.');
    }
    this.setBusy(false);
  }

  /** Show the bot check and resolve with its token. */
  private checkHuman(): Promise<string> {
    const box = this.$('turnstile-box');
    this.$('shop-check').hidden = false;
    return new Promise((resolve, reject) => {
      this.deps
        .loadTurnstile()
        .then((api) => {
          this.widget?.remove();
          this.widget = renderTurnstile(api, box, this.siteKey, 'shop-buy', {
            onToken: (t) => {
              this.$('shop-check').hidden = true;
              this.widget?.remove();
              this.widget = undefined;
              resolve(t);
            },
            onError: () => reject(new Error('turnstile')),
            onExpired: () => this.widget?.reset(),
          });
        })
        .catch(reject);
    });
  }
}
