// Point of sale (plan item 12, first slice): a keypad for taking a payment in person. The cashier types the amount, taps
// Charge, and the screen shows a large QR for the shopper's wallet and the invoice's live status. It signs in like the
// rest of the dashboard and creates an ordinary invoice through the same session route, so nothing new is exposed to
// the public: a shareable shop page is a later step.
import { byId } from '../shared/dom';
import type { Invoice } from './api';
import type { Ctx, Screen } from './app';
import { copyButton, qrSvg } from './ui';
import { awaitsApproval, buildInvoiceRequest, describeError, formatAmount, shortId } from './view';

const POLL_MS = 3000;
const EXPIRY_MINUTES = '15';
const FINAL = ['Settled', 'Expired', 'Invalid'];
const MAX_FAILURES = 3;

/** Decimal places the keypad allows for a currency. */
export const decimalsFor = (currency: string): number => (currency === 'SATS' ? 0 : currency === 'BTC' ? 8 : 2);

/** One key press on the amount, as a plain string ('' is zero). Pure, so it can be tested without a page. */
export function pressKey(amount: string, key: string, decimals: number): string {
  if (key === 'back') return amount.slice(0, -1);
  if (key === '.') return decimals === 0 || amount.includes('.') ? amount : `${amount === '' ? '0' : amount}.`;
  if (!/^\d$/.test(key)) return amount;
  if (amount === '') return key === '0' ? '' : key; // a leading zero is ignored; "0.5" is typed as ".5"
  const frac = amount.split('.')[1];
  if (frac !== undefined) return frac.length >= decimals ? amount : amount + key;
  return amount.length >= 9 ? amount : amount + key;
}

/** What the cashier reads for an invoice's status. */
export function saleStatus(inv: Pick<Invoice, 'status' | 'additionalStatus'> & Partial<Invoice>): { text: string; tone: 'waiting' | 'seen' | 'paid' | 'bad' } {
  if (inv.status === 'Settled') return { text: 'Paid', tone: 'paid' };
  if (inv.status === 'Processing') return { text: 'Payment seen, waiting for confirmations', tone: 'seen' };
  if (inv.status === 'Expired') {
    // Money may have arrived although the invoice expired: never tell the cashier otherwise.
    switch (inv.additionalStatus) {
      case 'PaidPartial':
        return { text: 'Expired after a partial payment: review it in Invoices with the shopper', tone: 'bad' };
      case 'PaidLate':
        return { text: 'Payment seen, but too late or not confirmed in time: review it in Invoices before handing anything over', tone: 'bad' };
      case 'PaymentReorged':
        return { text: 'The payment was undone after it had settled: review it in Invoices before handing anything over', tone: 'bad' };
      default:
        return inv.verificationNote
          ? { text: 'Expired, and the payment could not be checked: look it up in Invoices', tone: 'bad' }
          : { text: 'Expired, no payment seen. If the shopper did pay, look it up in Invoices', tone: 'bad' };
    }
  }
  if (inv.status === 'Invalid') return { text: 'Cancelled', tone: 'bad' };
  if (awaitsApproval(inv as Invoice)) return { text: 'Waiting for you to approve this invoice in Invoices', tone: 'waiting' };
  if (inv.additionalStatus === 'PaidPartial') return { text: 'Partial payment received: the shopper still owes the rest', tone: 'seen' };
  return { text: 'Waiting for payment', tone: 'waiting' };
}

export class PosScreen implements Screen {
  private amount = '';
  private currency: string | undefined;
  private generation = 0;
  private wired = false;
  private sale: Invoice | undefined;
  /** Bumped to end the running poll loop (a new loop, a new sale, a store switch). */
  private pollRun = 0;
  private failures = 0;

  constructor(
    private readonly ctx: Ctx,
    private readonly wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => (ctx.doc.defaultView ?? window).setTimeout(r, ms)),
  ) {}

  private $<T extends HTMLElement = HTMLElement>(id: string): T {
    return byId<T>(this.ctx.doc, id);
  }

  reset(): void {
    this.generation++;
    this.pollRun++;
    this.amount = '';
    this.currency = undefined;
    this.sale = undefined;
    this.$<HTMLInputElement>('pos-note').value = '';
    this.$('pos-state').textContent = '';
    this.$('pos-sale').hidden = true;
    this.$('pos-entry').hidden = false;
    this.render();
  }

  show(): void {
    if (!this.wired) {
      this.wired = true;
      for (const b of this.ctx.doc.querySelectorAll<HTMLButtonElement>('[data-pos-key]')) {
        b.addEventListener('click', () => {
          this.amount = pressKey(this.amount, b.dataset.posKey ?? '', decimalsFor(this.currency ?? 'USD'));
          this.render();
        });
      }
      this.$('pos-clear').addEventListener('click', () => {
        this.amount = '';
        this.render();
      });
      this.$('pos-charge').addEventListener('click', () => void this.charge());
      this.$('pos-new').addEventListener('click', () => this.newSale());
    }
    void this.ensureCurrency();
    this.render();
    // Coming back to a sale that is still open: show where it stands now and keep watching.
    if (this.sale && !this.$('pos-sale').hidden && !FINAL.includes(this.sale.status)) void this.poll(this.sale.id);
  }

  private async ensureCurrency(): Promise<void> {
    if (this.currency !== undefined) return;
    const asked = this.generation;
    const r = await this.ctx.api.storeInfo();
    if (asked !== this.generation) return;
    this.currency = r.ok && /^[A-Za-z]{3,5}$/.test(r.value.defaultCurrency) ? r.value.defaultCurrency.toUpperCase() : 'USD';
    // Digits typed before the currency was known were limited as USD: cut them to this currency's decimals.
    const [whole = '', frac] = this.amount.split('.');
    const d = decimalsFor(this.currency);
    if (frac !== undefined) this.amount = d === 0 ? whole : `${whole}.${frac.slice(0, d)}`;
    this.render();
  }

  private render(): void {
    const cur = this.currency ?? '';
    this.$('pos-display').textContent = `${this.amount === '' ? '0' : this.amount} ${cur}`.trim();
    this.$<HTMLButtonElement>('pos-charge').disabled = !(Number(this.amount) > 0) || this.currency === undefined;
  }

  private async charge(): Promise<void> {
    const state = this.$('pos-state');
    const built = buildInvoiceRequest({
      amount: this.amount,
      currency: this.currency ?? 'USD',
      orderId: '',
      itemDesc: this.$<HTMLInputElement>('pos-note').value,
      buyerEmail: '',
      expirationMinutes: EXPIRY_MINUTES,
      redirectUrl: '',
      redirectAutomatically: false,
    });
    if (!built.ok) {
      state.textContent = built.message;
      return;
    }
    const button = this.$<HTMLButtonElement>('pos-charge');
    button.disabled = true;
    state.textContent = 'Creating…';
    const asked = this.generation;
    const r = await this.ctx.api.createInvoice(built.body);
    if (asked !== this.generation) return;
    this.render();
    if (!r.ok) {
      state.textContent = describeError(r);
      return;
    }
    state.textContent = '';
    this.sale = r.value;
    this.showSale(r.value);
    this.ctx.announce('Sale created. Show the QR code to the shopper.');
    void this.poll(r.value.id);
  }

  private showSale(inv: Invoice): void {
    const { doc } = this.ctx;
    this.$('pos-entry').hidden = true;
    this.$('pos-sale').hidden = false;
    this.$('pos-sale-amount').textContent = formatAmount(inv.amount, inv.currency);
    this.$('pos-sale-ref').textContent = `Invoice ${shortId(inv.id)}`;
    this.$('pos-sale-qr').replaceChildren(qrSvg(doc, inv.checkoutLink, 'QR code: scan with a phone camera to open the payment page', 'pos-qr'));
    this.$('pos-sale-copy').replaceChildren(copyButton(doc, () => inv.checkoutLink, 'Copy payment link', this.$('live'), this.ctx.copy));
    this.paintStatus(inv);
  }

  private paintStatus(inv: Invoice): void {
    const s = saleStatus(inv);
    const box = this.$('pos-sale-status');
    box.textContent = s.text;
    box.dataset.tone = s.tone;
  }

  /** Watch one sale until it is final. One loop at a time; leaving the page ends it and coming back restarts it. */
  private async poll(id: string): Promise<void> {
    const run = ++this.pollRun;
    const asked = this.generation;
    this.failures = 0;
    for (;;) {
      const r = await this.ctx.api.invoice(id);
      if (asked !== this.generation || run !== this.pollRun || this.sale?.id !== id) return;
      if (r.ok) {
        this.failures = 0;
        const before = saleStatus(this.sale).text;
        this.sale = r.value;
        this.paintStatus(r.value);
        if (saleStatus(r.value).text !== before) this.ctx.announce(saleStatus(r.value).text);
        if (FINAL.includes(r.value.status)) return;
      } else if (++this.failures >= MAX_FAILURES) {
        // Never keep showing a status that cannot be confirmed: the cashier is about to hand over goods.
        const box = this.$('pos-sale-status');
        box.textContent = "Can't check the payment. Look the invoice up in Invoices before handing anything over.";
        box.dataset.tone = 'bad';
      }
      await this.wait(POLL_MS);
      // Stop when another screen took over: show() restarts the loop on return.
      if (asked !== this.generation || run !== this.pollRun || this.$('pos-view').hidden || this.$('pos-sale').hidden) return;
    }
  }

  private newSale(): void {
    this.pollRun++;
    this.sale = undefined;
    this.amount = '';
    this.$<HTMLInputElement>('pos-note').value = '';
    this.$('pos-sale').hidden = true;
    this.$('pos-entry').hidden = false;
    this.render();
  }
}

