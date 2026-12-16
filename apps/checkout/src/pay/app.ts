// The public payment request page (docs/adr/0017-payment-requests.md): shows one request; Pay runs the bot check, asks the
// server for an invoice (a fixed amount is the owner's, an open amount is typed here and re-checked there) and goes to checkout.
import { byId } from '../shared/dom';
import { accentVars, isHexColor } from '../shared/brandcolor';
import { formatPrice } from '../shared/format';
import { renderTurnstile, type TurnstileApi } from '../shared/turnstile';

export interface PayDeps {
  doc: Document;
  fetch: typeof fetch;
  loadTurnstile: () => Promise<TurnstileApi>;
  navigate: (url: string) => void;
}

interface Info {
  title: string;
  description: string;
  amount: string | null;
  currency: string;
  status: 'open' | 'closed' | 'expired';
  storeName: string;
  color?: string;
}

export const idFromPath = (path: string): string => /^\/pay\/([0-9a-f-]{36})\/?$/.exec(path)?.[1] ?? '';
const AMOUNT = /^\d{1,9}(\.\d{1,8})?$/;

export class PayApp {
  private busy = false;
  private info: Info | undefined;
  private widget: { reset(): void; remove(): void } | undefined;

  constructor(private readonly deps: PayDeps, private readonly id: string, private readonly siteKey: string) {}

  private $<T extends HTMLElement = HTMLElement>(id: string): T {
    return byId<T>(this.deps.doc, id);
  }

  private say(text: string): void {
    const s = this.$('pay-state');
    s.hidden = text === '';
    s.textContent = text;
  }

  async start(): Promise<void> {
    if (!this.id) return this.say('This payment request was not found.');
    let data: Info;
    try {
      const res = await this.deps.fetch(`/pay/${this.id}/info`, { headers: { accept: 'application/json' } });
      if (res.status === 404) return this.say('This payment request was not found.');
      if (!res.ok) return this.say('The page could not be loaded. Please try again in a moment.');
      data = (await res.json()) as Info;
    } catch {
      return this.say('The page could not be loaded. Check your connection and try again.');
    }
    this.info = data;
    this.render(data);
  }

  private render(d: Info): void {
    const { doc } = this.deps;
    this.$('pay-store').textContent = d.storeName;
    doc.title = `${d.title} · ${d.storeName}`;
    if (d.color && isHexColor(d.color)) {
      const dark = doc.defaultView?.matchMedia?.('(prefers-color-scheme: dark)').matches === true;
      for (const [k, v] of Object.entries(accentVars(d.color, dark))) doc.documentElement.style.setProperty(k, v);
    }
    this.$('pay-title').textContent = d.title;
    this.$('pay-desc').textContent = d.description;
    this.$('pay-desc').hidden = d.description === '';
    this.$('pay-card').hidden = false;
    if (d.status !== 'open') {
      this.$('pay-form').hidden = true;
      this.$('pay-amount').hidden = true;
      return this.say(d.status === 'expired' ? 'This payment request has expired.' : 'This payment request is closed.');
    }
    this.say('');
    if (d.amount === null) {
      this.$('pay-open').hidden = false;
      this.$('pay-currency').textContent = d.currency;
      this.$('pay-amount').hidden = true;
    } else {
      this.$('pay-amount').textContent = formatPrice(d.amount, d.currency);
    }
    this.$<HTMLFormElement>('pay-form').addEventListener('submit', (e) => {
      e.preventDefault();
      void this.pay();
    });
  }

  private async pay(): Promise<void> {
    const d = this.info;
    if (this.busy || !d) return;
    let amount: string | undefined;
    if (d.amount === null) {
      amount = this.$<HTMLInputElement>('pay-input').value.trim().replace(',', '.');
      if (!AMOUNT.test(amount) || Number(amount) <= 0) return this.say('Enter an amount above zero, for example 25.00.');
    }
    if (!this.siteKey) return this.say('Payments are not available right now.');
    this.busy = true;
    this.$<HTMLButtonElement>('pay-go').disabled = true;
    this.say('');
    let token: string;
    try {
      token = await this.checkHuman();
    } catch {
      return this.done('The check could not run. Reload the page and try again.');
    }
    this.say('Creating your payment page…');
    try {
      const res = await this.deps.fetch(`/pay/${this.id}/pay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ ...(amount ? { amount } : {}), 'cf-turnstile-response': token }),
      });
      if (res.ok) {
        const { checkoutLink } = (await res.json()) as { checkoutLink?: string };
        const url = new URL(checkoutLink ?? '', this.deps.doc.location.href);
        if (url.origin === this.deps.doc.location.origin && /^\/i\/[0-9a-f-]{36}$/.test(url.pathname)) return this.deps.navigate(url.pathname);
      }
      this.done(res.status === 409 ? 'This payment request is no longer open.' : res.status === 422 ? 'That amount is not valid.' : res.status === 429 ? 'Too many tries. Wait a moment and try again.' : 'This could not be paid right now. Please try again in a moment.');
    } catch {
      this.done('Could not reach the page. Check your connection and try again.');
    }
  }

  private done(message: string): void {
    this.busy = false;
    this.$<HTMLButtonElement>('pay-go').disabled = false;
    this.say(message);
  }

  /** Show the bot check and resolve with its token. */
  private checkHuman(): Promise<string> {
    const box = this.$('turnstile-box');
    this.$('pay-check').hidden = false;
    return new Promise((resolve, reject) => {
      this.deps
        .loadTurnstile()
        .then((api) => {
          this.widget?.remove();
          this.widget = renderTurnstile(api, box, this.siteKey, 'pay-request', {
            onToken: (t) => {
              this.$('pay-check').hidden = true;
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
