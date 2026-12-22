// Settings screen: the per-store invoice cap and confirmation tiers (REV-36, GET/PUT .../limits; viewers read
// only), whether the operator paused the store, and the signed-in account (ADR 0011).
import { byId, el } from '../shared/dom';
import type { Ctx, Screen } from './app';
import { keyValues } from './ui';
import { describeError, formatSats, limitsRows, parseIntInput } from './view';

export class SettingsScreen implements Screen {
  private wired = false;
  private ceiling = 0;
  private floor = 546;
  /** Bumped by `reset`: limits asked for before it belong to another store. */
  private generation = 0;

  constructor(private readonly ctx: Ctx) {}

  private $<T extends HTMLElement = HTMLElement>(id: string): T {
    return byId<T>(this.ctx.doc, id);
  }

  reset(): void {
    this.generation++;
    this.$<HTMLInputElement>('limits-input').value = '';
    this.$<HTMLTextAreaElement>('redirects-input').value = '';
    this.$('redirects-result').replaceChildren();
    this.$('redirects-state').textContent = '';
    this.$('redirects-form').hidden = true;
    this.$('approval-result').replaceChildren();
    this.$('approval-state').textContent = '';
    this.$('approval-form').hidden = true;
    this.$('autoreveal-result').replaceChildren();
    this.$('autoreveal-state').textContent = '';
    this.$('autoreveal-form').hidden = true;
    this.$('shop-result').replaceChildren();
    this.$('shop-state').textContent = '';
    this.$('shop-form').hidden = true;
    this.$('shop-rows').replaceChildren();
    this.$('payreq-result').replaceChildren();
    this.$('payreq-list').replaceChildren();
    this.$('payreq-state').textContent = '';
    this.$('payreq-form').hidden = true;
    // An amount typed for a EUR store must not become a request for that many BTC in the next one.
    this.$<HTMLFormElement>('payreq-form').reset();
    this.$('limits-state').textContent = '';
    this.$('notify-result').replaceChildren();
    this.$('notify-state').textContent = '';
    this.$('notify-form').hidden = true;
    this.$('branding-result').replaceChildren();
    this.$('branding-state').textContent = '';
    this.$('branding-form').hidden = true;
    this.$<HTMLInputElement>('newstore-name').value = '';
    this.$('newstore-state').textContent = '';
  }

  show(): void {
    if (!this.wired) {
      this.wired = true;
      this.$('limits-load').addEventListener('click', () => void this.load());
      this.$('limits-form').addEventListener('submit', (e) => {
        e.preventDefault();
        void this.save();
      });
      this.$('redirects-form').addEventListener('submit', (e) => {
        e.preventDefault();
        void this.saveRedirects();
      });
      this.$('branding-form').addEventListener('submit', (e) => {
        e.preventDefault();
        void this.saveBranding();
      });
      this.$('autoreveal-form').addEventListener('submit', (e) => {
        e.preventDefault();
        void this.saveAutoReveal();
      });
      this.$('shop-form').addEventListener('submit', (e) => {
        e.preventDefault();
        void this.saveShop();
      });
      this.$('payreq-form').addEventListener('submit', (e) => {
        e.preventDefault();
        void this.createPaymentRequest();
      });
      this.$('newstore-form').addEventListener('submit', (e) => {
        e.preventDefault();
        void this.createStore();
      });
      this.$('shop-add').addEventListener('click', () => this.addShopRow());
      this.$('notify-form').addEventListener('submit', (e) => {
        e.preventDefault();
        void this.saveNotify();
      });
      this.$('approval-form').addEventListener('submit', (e) => {
        e.preventDefault();
        void this.saveApproval();
      });
    }
    this.renderAccount();
    this.renderNewStore();
    void this.loadAutoReveal();
    void this.loadNotify();
    void this.loadShop();
    void this.loadPaymentRequests();
    void this.loadBranding();
    void this.load();
    void this.loadRedirects();
    void this.loadApproval();
  }

  async load(): Promise<void> {
    const out = this.$('limits-result');
    const asked = this.generation;
    const r = await this.ctx.api.limits();
    if (asked !== this.generation) return;
    if (!r.ok) return this.ctx.fail(out, r);
    const { doc } = this.ctx;
    const l = r.value;
    this.ceiling = l.maxInvoiceSatsCeiling;
    this.ctx.setPaused(l.disabled);
    out.replaceChildren(keyValues(doc, limitsRows(l)));
    if (l.confirmationTiers.length > 0) {
      const body = el(doc, 'tbody');
      for (const t of l.confirmationTiers) {
        body.append(el(doc, 'tr', {}, el(doc, 'td', { class: 'mono', text: `from ${formatSats(t.minSats)}` }), el(doc, 'td', { text: `${Math.max(t.confirmations, l.requiredConfirmations)} confirmations` })));
      }
      out.append(
        el(doc, 'h3', { class: 'subhead', text: 'Confirmations by amount' }),
        el(doc, 'p', { class: 'muted small', text: 'Larger invoices wait for more blocks. Tiers only ever raise the store setting.' }),
        el(doc, 'div', { class: 'table-card table-card-flat' }, el(doc, 'table', { class: 'table table-compact' }, el(doc, 'caption', { class: 'sr-only', text: 'Confirmation tiers' }), el(doc, 'thead', {}, el(doc, 'tr', {}, el(doc, 'th', { text: 'Invoice amount', attrs: { scope: 'col' } }), el(doc, 'th', { text: 'Required', attrs: { scope: 'col' } }))), body)),
      );
    }
    this.$('limits-form').hidden = this.ctx.role() !== 'owner';
    this.$<HTMLInputElement>('limits-input').value = String(l.maxInvoiceSats);
  }

  private async save(): Promise<void> {
    const state = this.$('limits-state');
    const n = parseIntInput(this.$<HTMLInputElement>('limits-input').value, this.floor, this.ceiling || Number.MAX_SAFE_INTEGER);
    if (n === undefined) {
      state.textContent = `Enter a whole number of sats from ${this.floor}${this.ceiling ? ` to ${this.ceiling}` : ''}.`;
      return;
    }
    const r = await this.ctx.api.setLimits(n);
    if (!r.ok) {
      state.textContent = describeError(r);
      return;
    }
    state.textContent = `Saved: invoices above ${formatSats(r.value.maxInvoiceSats)} are refused.`;
    await this.load();
  }

  /** The sites a shopper may be sent back to: everyone reads the list, an owner edits it (a strong step-up asks for itself). */
  private async loadRedirects(): Promise<void> {
    const out = this.$('redirects-result');
    const asked = this.generation;
    const r = await this.ctx.api.checkoutRedirects();
    if (asked !== this.generation) return;
    if (!r.ok) return this.ctx.fail(out, r);
    if (!Array.isArray(r.value.origins)) return void out.replaceChildren(el(this.ctx.doc, 'p', { class: 'muted', text: 'The list of return addresses could not be read.' }));
    this.showRedirects(r.value.origins);
    this.$('redirects-form').hidden = this.ctx.role() !== 'owner';
  }

  private showRedirects(origins: string[]): void {
    const { doc } = this.ctx;
    const out = this.$('redirects-result');
    if (origins.length === 0) {
      out.replaceChildren(el(doc, 'p', { class: 'muted', text: 'None. Shoppers are not offered a link back, and an invoice that asks for one is refused.' }));
    } else {
      out.replaceChildren(el(doc, 'ul', { class: 'mono' }, ...origins.map((o) => el(doc, 'li', { text: o }))));
    }
    this.$<HTMLTextAreaElement>('redirects-input').value = origins.join('\n');
  }

  private async saveRedirects(): Promise<void> {
    const state = this.$('redirects-state');
    const origins = this.$<HTMLTextAreaElement>('redirects-input').value.split('\n').map((l) => l.trim()).filter((l) => l !== '');
    const asked = this.generation;
    const r = await this.ctx.api.setCheckoutRedirects(origins);
    if (asked !== this.generation) return;
    if (!r.ok) {
      state.textContent = describeError(r);
      return;
    }
    if (!Array.isArray(r.value.origins)) {
      state.textContent = 'The server answered in a way this page does not understand. Reload and check the list.';
      return;
    }
    this.showRedirects(r.value.origins);
    state.textContent = r.value.origins.length === 0 ? 'Saved: shoppers are not offered a link back.' : `Saved: ${r.value.origins.length} site${r.value.origins.length === 1 ? '' : 's'}.`;
  }

  /** Whether new invoices wait for an owner (ADR 0013): everyone reads it, an owner changes it (a strong step-up asks for itself). */
  private async loadApproval(): Promise<void> {
    const out = this.$('approval-result');
    const asked = this.generation;
    const r = await this.ctx.api.invoiceApproval();
    if (asked !== this.generation) return;
    if (!r.ok) return this.ctx.fail(out, r);
    const a = r.value;
    if ((a.mode !== 'off' && a.mode !== 'manual') || !Number.isInteger(a.holdHours)) {
      return void out.replaceChildren(el(this.ctx.doc, 'p', { class: 'muted', text: 'The invoice approval setting could not be read.' }));
    }
    const { doc } = this.ctx;
    out.replaceChildren(
      keyValues(doc, [
        { label: 'New invoices', value: a.mode === 'manual' ? 'Wait for an owner to approve each one' : 'Open straight away' },
        { label: 'Waiting for a decision', value: a.mode === 'manual' || a.pending > 0 ? `${a.holdHours} hours at most. Now waiting: ${a.pending}` : 'Not used' },
      ]),
    );
    this.$<HTMLInputElement>('approval-off').checked = a.mode === 'off';
    this.$<HTMLInputElement>('approval-manual').checked = a.mode === 'manual';
    const hours = this.$<HTMLInputElement>('approval-hours');
    hours.min = String(a.minHoldHours);
    hours.max = String(a.maxHoldHours);
    hours.value = String(a.holdHours);
    this.$('approval-form').hidden = this.ctx.role() !== 'owner';
  }

  private async saveApproval(): Promise<void> {
    const state = this.$('approval-state');
    const hoursInput = this.$<HTMLInputElement>('approval-hours');
    const min = Number(hoursInput.min) || 1;
    const max = Number(hoursInput.max) || 720;
    const hours = parseIntInput(hoursInput.value, min, max);
    if (hours === undefined) {
      state.textContent = `Enter a whole number of hours from ${min} to ${max}.`;
      return;
    }
    const mode = this.$<HTMLInputElement>('approval-manual').checked ? 'manual' : 'off';
    const asked = this.generation;
    const r = await this.ctx.api.setInvoiceApproval(mode, hours);
    if (asked !== this.generation) return;
    if (!r.ok) {
      state.textContent = describeError(r);
      return;
    }
    state.textContent = !r.value.changed ? 'Nothing changed.' : mode === 'manual' ? `Saved: new invoices wait for an owner, for up to ${hours} hours.` : 'Saved: new invoices open straight away.';
    await this.loadApproval();
  }

  /** Whether the checkout shows the address without a click (ADR 0005 addendum): everyone reads it, an owner changes it. */
  private async loadAutoReveal(): Promise<void> {
    const out = this.$('autoreveal-result');
    const asked = this.generation;
    const r = await this.ctx.api.autoReveal();
    if (asked !== this.generation) return;
    if (!r.ok) return this.ctx.fail(out, r);
    out.replaceChildren(keyValues(this.ctx.doc, [{ label: 'Payment address', value: r.value.autoReveal ? 'Shown automatically' : 'Shown after the shopper taps the button' }]));
    this.$<HTMLInputElement>('autoreveal-input').checked = r.value.autoReveal === true;
    this.$('autoreveal-form').hidden = this.ctx.role() !== 'owner';
  }

  private async saveAutoReveal(): Promise<void> {
    const state = this.$('autoreveal-state');
    const value = this.$<HTMLInputElement>('autoreveal-input').checked;
    const asked = this.generation;
    const r = await this.ctx.api.setAutoReveal(value);
    if (asked !== this.generation) return;
    if (!r.ok) {
      state.textContent = describeError(r);
      return;
    }
    state.textContent = !r.value.changed ? 'Nothing changed.' : value ? 'Saved: the payment address is shown automatically.' : 'Saved: the shopper taps the button first.';
    await this.loadAutoReveal();
  }

  /** The public shop page (ADR 0016): everyone reads it, an owner edits the address and the price list. */
  private shopCurrency = '';
  private async loadShop(): Promise<void> {
    const out = this.$('shop-result');
    const asked = this.generation;
    const r = await this.ctx.api.shop();
    if (asked !== this.generation) return;
    if (!r.ok) return this.ctx.fail(out, r);
    const shopItems = Array.isArray(r.value.items) ? r.value.items : [];
    this.shopCurrency = r.value.currency ?? '';
    const origin = this.ctx.doc.location.origin;
    out.replaceChildren(keyValues(this.ctx.doc, [
      { label: 'Page', value: r.value.slug ? `${origin}/shop/${r.value.slug}` : 'Off' },
      { label: 'Items', value: `${shopItems.length} (prices in ${this.shopCurrency})` },
    ]));
    this.$('shop-prefix').textContent = `${origin}/shop/`;
    this.$<HTMLInputElement>('shop-slug').value = r.value.slug ?? '';
    this.$('shop-rows').replaceChildren();
    for (const it of shopItems) this.addShopRow(it);
    this.$('shop-form').hidden = this.ctx.role() !== 'owner';
  }

  private addShopRow(it: { id?: string; name?: string; amount?: string } = {}): void {
    const { doc } = this.ctx;
    const name = el(doc, 'input', { class: 'input', attrs: { type: 'text', maxlength: '60', placeholder: 'Item name', 'aria-label': 'Item name', autocomplete: 'off' } });
    name.value = it.name ?? '';
    const amount = el(doc, 'input', { class: 'input shop-price', attrs: { type: 'text', inputmode: 'decimal', placeholder: `Price${this.shopCurrency ? ` (${this.shopCurrency})` : ''}`, 'aria-label': 'Price', autocomplete: 'off' } });
    amount.value = it.amount ?? '';
    const remove = el(doc, 'button', { class: 'btn btn-small', text: 'Remove', attrs: { type: 'button' } });
    const row = el(doc, 'li', { class: 'shop-row' }, name, amount, remove);
    if (it.id) row.dataset.id = it.id;
    remove.addEventListener('click', () => row.remove());
    this.$('shop-rows').append(row);
  }

  private async saveShop(): Promise<void> {
    const state = this.$('shop-state');
    const items = [...this.$('shop-rows').querySelectorAll<HTMLElement>('.shop-row')].map((row) => {
      const [name, amount] = [...row.querySelectorAll<HTMLInputElement>('input')];
      return { ...(row.dataset.id ? { id: row.dataset.id } : {}), name: name!.value.trim(), amount: amount!.value.trim() };
    });
    const slug = this.$<HTMLInputElement>('shop-slug').value.trim().toLowerCase();
    const asked = this.generation;
    const r = await this.ctx.api.setShop({ slug: slug === '' ? null : slug, items });
    if (asked !== this.generation) return;
    if (!r.ok) {
      state.textContent = describeError(r);
      return;
    }
    state.textContent = r.value.slug ? 'Saved: the page is on.' : 'Saved: the page is off.';
    await this.loadShop();
  }

  /** Payment requests (ADR 0017): everyone reads the list, an owner creates and closes. */
  private async loadPaymentRequests(): Promise<void> {
    const out = this.$('payreq-result');
    const asked = this.generation;
    const r = await this.ctx.api.paymentRequests();
    if (asked !== this.generation) return;
    if (!r.ok) return this.ctx.fail(out, r);
    const { doc } = this.ctx;
    const requests = Array.isArray(r.value.requests) ? r.value.requests : [];
    const origin = doc.location.origin;
    const owner = this.ctx.role() === 'owner';
    out.replaceChildren(requests.length === 0 ? el(doc, 'p', { class: 'muted', text: 'None yet.' }) : doc.createDocumentFragment());
    const list = this.$('payreq-list');
    list.replaceChildren();
    for (const p of requests) {
      const price = p.amount === null ? 'Payer chooses the amount' : `${p.amount} ${p.currency}`;
      const expiry = p.expiresAt === null ? '' : ` · expires ${new Date(p.expiresAt).toLocaleDateString()}`;
      const link = `${origin}/pay/${p.id}`;
      const row = el(doc, 'li', { class: 'payreq-row' },
        el(doc, 'span', { class: 'payreq-main' },
          el(doc, 'strong', { text: p.title }),
          el(doc, 'span', { class: 'muted small', text: ` ${price} · ${p.status}${expiry} · ${p.invoices} payment${p.invoices === 1 ? '' : 's'}` }),
          el(doc, 'br'),
          p.status === 'open' ? el(doc, 'a', { class: 'small', text: link, attrs: { href: link } }) : el(doc, 'span', { class: 'muted small', text: link })));
      if (owner && p.status !== 'closed') {
        const close = el(doc, 'button', { class: 'btn btn-small', text: 'Close', attrs: { type: 'button', 'aria-label': `Close ${p.title}` } });
        close.addEventListener('click', () => void this.closePaymentRequest(p.id));
        row.append(close);
      }
      list.append(row);
    }
    this.$('payreq-form').hidden = !owner;
  }

  private async createPaymentRequest(): Promise<void> {
    const state = this.$('payreq-state');
    const amount = this.$<HTMLInputElement>('payreq-amount').value.trim().replace(',', '.');
    const days = this.$<HTMLInputElement>('payreq-days').value.trim();
    if (days !== '' && !/^\d{1,3}$/.test(days)) {
      state.textContent = 'Days must be a whole number, or empty for no expiry.';
      return;
    }
    const asked = this.generation;
    const r = await this.ctx.api.createPaymentRequest({
      title: this.$<HTMLInputElement>('payreq-title').value.trim(),
      description: this.$<HTMLTextAreaElement>('payreq-desc').value.trim(),
      amount: amount === '' ? null : amount,
      expiresAt: days === '' || Number(days) === 0 ? null : Date.now() + Number(days) * 86_400_000,
    });
    if (asked !== this.generation) return;
    if (!r.ok) {
      state.textContent = describeError(r);
      return;
    }
    state.textContent = `Created. Share this link: ${r.value.link}`;
    for (const id of ['payreq-title', 'payreq-desc', 'payreq-amount', 'payreq-days']) this.$<HTMLInputElement>(id).value = '';
    await this.loadPaymentRequests();
  }

  private async closePaymentRequest(id: string): Promise<void> {
    const asked = this.generation;
    const r = await this.ctx.api.closePaymentRequest(id);
    if (asked !== this.generation) return;
    this.$('payreq-state').textContent = r.ok ? 'Closed: no new payments can be made on it.' : describeError(r);
    await this.loadPaymentRequests();
  }

  /** Which payment emails go out (docs/email-notifications-plan.md): everyone reads it, an owner changes it. */
  private async loadNotify(): Promise<void> {
    const out = this.$('notify-result');
    const asked = this.generation;
    const r = await this.ctx.api.notifications();
    if (asked !== this.generation) return;
    if (!r.ok) return this.ctx.fail(out, r);
    const on = (v: boolean) => (v ? 'On' : 'Off');
    out.replaceChildren(keyValues(this.ctx.doc, [
      { label: 'Owners: payment received', value: on(r.value.paid) },
      { label: 'Owners: needs attention', value: on(r.value.attention) },
      { label: 'Owners: expired unpaid', value: on(r.value.expired) },
      { label: 'Shopper receipt', value: on(r.value.receipt) },
    ]));
    for (const k of ['paid', 'attention', 'expired', 'receipt'] as const) this.$<HTMLInputElement>(`notify-${k}`).checked = r.value[k];
    this.$('notify-form').hidden = this.ctx.role() !== 'owner';
  }

  private async saveNotify(): Promise<void> {
    const state = this.$('notify-state');
    const get = (k: string) => this.$<HTMLInputElement>(`notify-${k}`).checked;
    const asked = this.generation;
    const r = await this.ctx.api.setNotifications({ paid: get('paid'), attention: get('attention'), expired: get('expired'), receipt: get('receipt') });
    if (asked !== this.generation) return;
    if (!r.ok) {
      state.textContent = describeError(r);
      return;
    }
    state.textContent = 'Saved.';
    await this.loadNotify();
  }

  /** The checkout's brand colour and logo (plan item 10): everyone reads it, an owner changes it. */
  private async loadBranding(): Promise<void> {
    const out = this.$('branding-result');
    const asked = this.generation;
    const r = await this.ctx.api.branding();
    if (asked !== this.generation) return;
    if (!r.ok) return this.ctx.fail(out, r);
    out.replaceChildren(
      keyValues(this.ctx.doc, [
        { label: 'Store name', value: r.value.name },
        { label: 'Brand colour', value: r.value.color ?? 'Default' },
        { label: 'Logo', value: r.value.hasLogo ? 'Set' : 'None' },
      ]),
    );
    const on = this.$<HTMLInputElement>('branding-color-on');
    on.checked = r.value.color !== null;
    if (r.value.color) this.$<HTMLInputElement>('branding-color').value = r.value.color;
    this.$<HTMLInputElement>('branding-logo').value = '';
    this.$<HTMLInputElement>('branding-logo-remove').checked = false;
    this.$('branding-form').hidden = this.ctx.role() !== 'owner';
  }

  private async saveBranding(): Promise<void> {
    const state = this.$('branding-state');
    const body: { color?: string | null; logo?: string | null } = {
      color: this.$<HTMLInputElement>('branding-color-on').checked ? this.$<HTMLInputElement>('branding-color').value : null,
    };
    const file = this.$<HTMLInputElement>('branding-logo').files?.[0];
    if (file) {
      if (file.size > 32 * 1024) {
        state.textContent = 'The logo is larger than 32 KB. Use a smaller image.';
        return;
      }
      const url = await readAsDataUrl(file);
      if (!url) {
        state.textContent = 'That file could not be read.';
        return;
      }
      body.logo = url;
    } else if (this.$<HTMLInputElement>('branding-logo-remove').checked) {
      body.logo = null;
    }
    const asked = this.generation;
    const r = await this.ctx.api.setBranding(body);
    if (asked !== this.generation) return;
    if (!r.ok) {
      state.textContent = describeError(r);
      return;
    }
    state.textContent = 'Saved. New checkout pages use it; a page already open, or a cached logo, can take a few minutes.';
    await this.loadBranding();
  }

  /** Adding a store belongs to the account, not to the store on screen (ADR 0018). */
  private renderNewStore(): void {
    const offer = this.ctx.session()?.newStore;
    this.$('newstore').hidden = !offer;
    const select = this.$<HTMLSelectElement>('newstore-currency');
    const chosen = select.value;
    const currencies = offer?.currencies ?? [];
    select.replaceChildren(...currencies.map((c) => el(this.ctx.doc, 'option', { text: c, attrs: { value: c } })));
    if (currencies.includes(chosen)) select.value = chosen;
  }

  private async createStore(): Promise<void> {
    const state = this.$('newstore-state');
    const button = this.$<HTMLButtonElement>('newstore-save');
    if (button.disabled) return;
    const name = this.$<HTMLInputElement>('newstore-name').value.trim();
    if (!name) {
      state.textContent = 'Give the store a name.';
      return;
    }
    button.disabled = true;
    state.textContent = 'Adding the store…';
    try {
      const r = await this.ctx.auth.createStore(name, this.$<HTMLSelectElement>('newstore-currency').value);
      if (!r.ok) {
        state.textContent = describeError(r);
        return;
      }
      if (!(await this.ctx.refresh())) return;
      this.ctx.openStore(r.value.id, 'wallet');
      this.ctx.announce(`${r.value.name} was added. Connect its wallet to take payments.`);
    } finally {
      button.disabled = false;
    }
  }

  private renderAccount(): void {
    const { doc } = this.ctx;
    const s = this.ctx.session();
    const store = this.ctx.store();
    const out = el(doc, 'button', { class: 'btn btn-small', text: 'Sign out', attrs: { type: 'button' } });
    out.addEventListener('click', () => void this.ctx.signOut());
    this.$('conn-detail').replaceChildren(
      keyValues(doc, [
        { label: 'Signed in as', value: s?.user.email ?? '' },
        { label: 'Store', value: store ? `${store.name} (${store.id})` : 'None', mono: false },
        { label: 'Your role', value: store?.role === 'owner' ? 'Owner: can change everything, including the wallet' : 'Viewer: read only' },
        { label: 'Session', value: s ? `Ends after 30 minutes without activity, at the latest ${new Date(s.expiresAt).toLocaleString()}` : '' },
      ]),
      el(doc, 'div', { class: 'row' }, out),
    );
  }
}

/** A file as a `data:` URL, or undefined when it cannot be read. */
function readAsDataUrl(file: Blob): Promise<string | undefined> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : undefined);
    reader.onerror = () => resolve(undefined);
    reader.readAsDataURL(file);
  });
}
