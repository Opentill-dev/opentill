// Invoices screen (Invoices artboard): filters, the invoice table from GET /api/v1/stores/:id/invoices, paging,
// and the detail drawer with the review decision (mark Settled or Invalid, two clicks).
import { byId, el } from '../shared/dom';
import type { Invoice, PaymentMethod } from './api';
import type { Ctx, Screen } from './app';
import { copyButton, icon, keyValues, notice, pill, qrSvg, twoClick } from './ui';
import {
  STATUS_FILTERS,
  approvalQuery,
  buildInvoiceRequest,
  invoicesToCsv,
  explorerUrl,
  invoiceTimeline,
  awaitsApproval,
  describeError,
  UUID_PATTERN,
  formatAmount,
  formatShortDate,
  formatUnixSeconds,
  invoicePill,
  markingView,
  matchesSearch,
  needsReview,
  orderIdOf,
  paidLine,
  rangeStart,
  shortId,
  statusQuery,
  type DateRange,
  type StatusFilter,
} from './view';

export const PAGE_SIZE = 50;

export class InvoicesScreen implements Screen {
  private skip = 0;
  private range: DateRange = 'all';
  private rows: Invoice[] = [];
  private loading = 0;
  /** Bumped by `reset`: an invoice asked for before it belongs to another store. */
  private generation = 0;
  private opener: HTMLElement | undefined;
  private wired = false;
  private defaultCurrency: string | undefined;
  /** An exact order id typed into the search box and sent to the server (Enter). */
  private orderFilter: string | undefined;

  constructor(private readonly ctx: Ctx) {}

  private $<T extends HTMLElement = HTMLElement>(id: string): T {
    return byId<T>(this.ctx.doc, id);
  }

  reset(): void {
    this.generation++;
    this.loading++;
    this.rows = [];
    this.$('inv-message').replaceChildren();
    this.renderRows();
    this.$('drawer').hidden = true; // its buttons act on the previous store's invoice
    this.defaultCurrency = undefined;
    this.orderFilter = undefined;
    this.closeNewInvoice();
    this.$('ni-result').replaceChildren();
  }

  show(): void {
    if (!this.wired) this.wire();
    this.$('inv-new').hidden = this.ctx.role() !== 'owner';
    void this.load();
  }

  private wire(): void {
    this.wired = true;
    const select = this.$<HTMLSelectElement>('inv-status');
    for (const f of STATUS_FILTERS) select.append(el(this.ctx.doc, 'option', { text: f.label, attrs: { value: f.value } }));
    select.addEventListener('change', () => this.reload());
    for (const b of this.ctx.doc.querySelectorAll<HTMLButtonElement>('#inv-filters .seg')) {
      b.addEventListener('click', () => {
        this.range = (b.dataset.range as DateRange) ?? 'all';
        for (const o of this.ctx.doc.querySelectorAll<HTMLButtonElement>('#inv-filters .seg')) o.setAttribute('aria-pressed', String(o === b));
        this.reload();
      });
    }
    this.$('inv-search').addEventListener('input', () => {
      if (this.orderFilter !== undefined && this.$<HTMLInputElement>('inv-search').value.trim() !== this.orderFilter) {
        this.orderFilter = undefined;
        this.reload();
        return;
      }
      this.renderRows();
    });
    this.$('inv-export').addEventListener('click', () => this.exportCsv());
    this.$('inv-filters').addEventListener('submit', (e) => {
      e.preventDefault();
      void this.findById();
    });
    this.$('inv-refresh').addEventListener('click', () => void this.load());
    this.$('inv-prev').addEventListener('click', () => {
      this.skip = Math.max(0, this.skip - PAGE_SIZE);
      void this.load();
    });
    this.$('inv-next').addEventListener('click', () => {
      this.skip += PAGE_SIZE;
      void this.load();
    });
    this.$('inv-new').addEventListener('click', () => void this.toggleNewInvoice());
    this.$('new-invoice-close').addEventListener('click', () => this.closeNewInvoice());
    this.$('new-invoice-form').addEventListener('submit', (e) => {
      e.preventDefault();
      void this.createInvoice();
    });
    this.$('drawer-close').addEventListener('click', () => this.closeDrawer());
    this.ctx.doc.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !this.$('drawer').hidden) this.closeDrawer();
    });
  }

  // --- New invoice (plan item 1) ------------------------------------------------------------
  private async toggleNewInvoice(): Promise<void> {
    const panel = this.$('new-invoice');
    if (!panel.hidden) return this.closeNewInvoice();
    panel.hidden = false;
    this.$('new-invoice-form').hidden = false;
    this.$('inv-new').setAttribute('aria-expanded', 'true');
    this.$('ni-state').textContent = '';
    const currency = this.$<HTMLInputElement>('ni-currency');
    if (currency.value === '') {
      if (this.defaultCurrency === undefined) {
        const asked = this.generation;
        const r = await this.ctx.api.storeInfo();
        if (asked !== this.generation) return;
        this.defaultCurrency = r.ok && /^[A-Za-z]{3,5}$/.test(r.value.defaultCurrency) ? r.value.defaultCurrency.toUpperCase() : 'USD';
      }
      currency.value = this.defaultCurrency;
    }
    this.$('ni-amount').focus();
  }

  private closeNewInvoice(): void {
    this.$('new-invoice').hidden = true;
    this.$('inv-new').setAttribute('aria-expanded', 'false');
  }

  private async createInvoice(): Promise<void> {
    const v = (id: string) => this.$<HTMLInputElement>(id).value;
    const state = this.$('ni-state');
    const built = buildInvoiceRequest({
      amount: v('ni-amount'),
      currency: v('ni-currency'),
      orderId: v('ni-order'),
      itemDesc: v('ni-item'),
      buyerEmail: v('ni-email'),
      expirationMinutes: v('ni-expiry'),
      redirectUrl: v('ni-redirect'),
      redirectAutomatically: this.$<HTMLInputElement>('ni-redirect-auto').checked,
    });
    if (!built.ok) {
      state.textContent = built.message;
      const field = { amount: 'ni-amount', currency: 'ni-currency', expirationMinutes: 'ni-expiry', redirectUrl: 'ni-redirect', buyerEmail: 'ni-email', orderId: 'ni-order', itemDesc: 'ni-item' }[built.field];
      this.$(field).focus();
      return;
    }
    const submit = this.$<HTMLButtonElement>('ni-submit');
    submit.disabled = true;
    state.textContent = 'Creating…';
    const asked = this.generation;
    const r = await this.ctx.api.createInvoice(built.body);
    if (asked !== this.generation) return;
    submit.disabled = false;
    if (!r.ok) {
      state.textContent = describeError(r);
      return;
    }
    state.textContent = '';
    for (const id of ['ni-amount', 'ni-order', 'ni-item', 'ni-email', 'ni-expiry', 'ni-redirect']) this.$<HTMLInputElement>(id).value = '';
    this.$<HTMLInputElement>('ni-redirect-auto').checked = false;
    this.renderCreated(r.value);
    this.$('new-invoice-form').hidden = true; // the result takes its place; "Create another" brings the form back
    this.ctx.announce('Invoice created.');
    this.rows = [r.value, ...this.rows.filter((i) => i.id !== r.value.id)].slice(0, PAGE_SIZE);
    this.skip = 0;
    this.renderRows();
  }

  /** The new invoice: its link, a QR the buyer can scan from this screen, and a way into the details. */
  private renderCreated(inv: Invoice): void {
    const { doc } = this.ctx;
    const live = this.$('live');
    const held = awaitsApproval(inv);
    const link = el(doc, 'a', { class: 'ni-link inline-link', text: inv.checkoutLink, attrs: { href: inv.checkoutLink, target: '_blank', rel: 'noopener noreferrer' } });
    const open = el(doc, 'button', { class: 'btn btn-small', text: 'View details', attrs: { type: 'button' } });
    open.addEventListener('click', () => void this.openDrawer(inv, open));
    const another = el(doc, 'button', { class: 'btn btn-small', text: 'Create another', attrs: { type: 'button' } });
    another.addEventListener('click', () => {
      this.$('ni-result').replaceChildren();
      this.$('new-invoice-form').hidden = false;
      this.$('ni-amount').focus();
    });
    const info = el(
      doc,
      'div',
      { class: 'ni-info' },
      el(doc, 'p', { class: 'cell-main', text: `${formatAmount(inv.amount, inv.currency)} · ${shortId(inv.id)}` }),
      held ? el(doc, 'p', { class: 'small', text: 'The store holds new invoices for your approval. The shopper cannot pay until you approve it.' }) : el(doc, 'p', { class: 'small muted', text: `Expires ${formatUnixSeconds(inv.expirationTime)}` }),
      link,
      el(doc, 'div', { class: 'row' }, copyButton(doc, () => inv.checkoutLink, 'Copy checkout link', live, this.ctx.copy), open, another),
    );
    this.$('ni-result').replaceChildren(el(doc, 'div', { class: 'ni-result' }, qrSvg(doc, inv.checkoutLink, 'QR code of the checkout link'), info));
  }

  /** The invoices now on screen, as a CSV download (nothing is sent anywhere). */
  private exportCsv(): void {
    const rows = this.visibleRows();
    if (rows.length === 0) return void this.ctx.announce('There are no invoices to export.');
    const { doc } = this.ctx;
    const blob = new Blob([invoicesToCsv(rows)], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = el(doc, 'a', { attrs: { href: url, download: `invoices-${new Date(this.ctx.now()).toISOString().slice(0, 10)}.csv` } });
    doc.body.append(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    this.ctx.announce(`Exported the ${rows.length} invoices on screen (one page at most).`);
  }

  private reload(): void {
    this.skip = 0;
    void this.load();
  }

  private filter(): StatusFilter {
    return this.$<HTMLSelectElement>('inv-status').value as StatusFilter;
  }

  async load(): Promise<void> {
    const seq = ++this.loading;
    const start = rangeStart(this.range, this.ctx.now());
    const r = await this.ctx.api.listInvoices({
      status: statusQuery(this.filter()),
      ...(approvalQuery(this.filter()) ? { approval: approvalQuery(this.filter())! } : {}),
      ...(this.orderFilter ? { orderId: this.orderFilter } : {}),
      take: PAGE_SIZE,
      skip: this.skip,
      ...(start !== undefined ? { startDate: start } : {}),
    });
    if (seq !== this.loading) return; // a newer request is on its way
    const msg = this.$('inv-message');
    if (!r.ok) {
      this.rows = [];
      this.renderRows();
      return this.ctx.fail(msg, r);
    }
    msg.replaceChildren();
    this.rows = r.value;
    this.renderRows();
  }

  /** A full invoice id typed into the search box (Enter) opens it even when it is not on this page. */
  private async findById(): Promise<void> {
    const q = this.$<HTMLInputElement>('inv-search').value.trim();
    if (q !== '' && !UUID_PATTERN.test(q) && q.length <= 100) {
      this.orderFilter = q; // not an invoice id: ask the server for the invoices of that order
      this.skip = 0;
      return void this.load();
    }
    if (!UUID_PATTERN.test(q)) return;
    const known = this.rows.find((i) => i.id === q.toLowerCase());
    if (known) return void this.openDrawer(known);
    const asked = this.generation;
    const r = await this.ctx.api.invoice(q.toLowerCase());
    if (asked !== this.generation) return;
    if (!r.ok) return this.ctx.fail(this.$('inv-message'), r);
    void this.openDrawer(r.value);
  }

  private visibleRows(): Invoice[] {
    const q = this.$<HTMLInputElement>('inv-search').value;
    const review = this.filter() === 'review';
    return this.rows.filter((i) => matchesSearch(i, q) && (!review || needsReview(i)));
  }

  private renderRows(): void {
    const { doc } = this.ctx;
    const body = this.$('inv-rows');
    const rows = this.visibleRows();
    body.replaceChildren();
    if (rows.length === 0) {
      const td = el(doc, 'td', { class: 'empty', attrs: { colspan: '4' } });
      td.append(
        el(doc, 'p', { class: 'empty-title', text: this.rows.length === 0 ? 'No invoices yet' : 'No invoices match' }),
        el(doc, 'p', {
          class: 'muted small',
          text: this.rows.length === 0 ? 'Invoices your shop creates through the API appear here.' : 'Try another search, status or date range.',
        }),
      );
      body.append(el(doc, 'tr', {}, td));
    }
    for (const inv of rows) body.append(this.row(inv));
    const from = this.skip + 1;
    const to = this.skip + this.rows.length;
    this.$('inv-count').textContent =
      this.rows.length === 0 ? '' : `Showing ${from}–${to}${rows.length !== this.rows.length ? ` (${rows.length} match on this page)` : ''}`;
    this.$<HTMLButtonElement>('inv-prev').disabled = this.skip === 0;
    this.$<HTMLButtonElement>('inv-next').disabled = this.rows.length < PAGE_SIZE;
  }

  private row(inv: Invoice): HTMLElement {
    const { doc } = this.ctx;
    const p = invoicePill(inv);
    const open = el(doc, 'button', { class: 'link-button mono', text: shortId(inv.id), attrs: { type: 'button', 'aria-label': `Invoice ${shortId(inv.id)}, ${p.label}. Show details` } });
    open.addEventListener('click', () => void this.openDrawer(inv, open));
    const idCell = el(doc, 'td', { class: 'cell-id' }, open);
    const order = orderIdOf(inv);
    if (order) idCell.append(el(doc, 'span', { class: 'cell-sub', text: `Order ${order}` }));
    const amount = el(doc, 'td', { class: 'num' }, el(doc, 'span', { class: 'cell-main', text: formatAmount(inv.amount, inv.currency) }));
    const paid = paidLine(inv);
    if (paid) amount.append(el(doc, 'span', { class: 'cell-sub mono', text: paid }));
    const status = el(doc, 'td', {}, pill(doc, p.label, p.tone));
    const tr = el(doc, 'tr', { class: 'row-link' }, idCell, el(doc, 'td', { class: 'muted', text: formatShortDate(inv.createdTime) }), amount, status);
    tr.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      void this.openDrawer(inv, open);
    });
    return tr;
  }

  // --- Drawer -------------------------------------------------------------------------------
  private async openDrawer(inv: Invoice, opener?: HTMLElement): Promise<void> {
    this.opener = opener;
    this.$('drawer').hidden = false;
    this.renderDrawer(inv);
    this.$('drawer-close').focus();
    const pm = await this.ctx.api.paymentMethods(inv.id);
    if (pm.ok && !this.$('drawer').hidden && this.$('drawer').dataset.invoice === inv.id) this.renderPayment(pm.value[0], inv);
  }

  private closeDrawer(): void {
    this.$('drawer').hidden = true;
    this.opener?.focus();
    this.opener = undefined;
  }

  private renderDrawer(inv: Invoice): void {
    const { doc } = this.ctx;
    const drawer = this.$('drawer');
    drawer.dataset.invoice = inv.id;
    this.$('drawer-title').textContent = formatAmount(inv.amount, inv.currency);
    this.$('drawer-sub').textContent = inv.id;
    const body = this.$('drawer-body');
    const p = invoicePill(inv);
    const head = el(doc, 'div', { class: 'drawer-status' }, pill(doc, p.label, p.tone));
    body.replaceChildren(head);

    if (awaitsApproval(inv)) body.append(this.approvalBox(inv));
    const mv = markingView(inv);
    if (mv.needsReview) body.append(this.reviewBox(inv, mv));

    if (inv.verificationNote) body.append(notice(doc, 'warning', 'Held for review', inv.verificationNote));

    const link = el(doc, 'a', { text: 'Open checkout', attrs: { href: inv.checkoutLink, target: '_blank', rel: 'noopener noreferrer' } }, icon(doc, 'external'));
    link.className = 'inline-link';
    const live = this.$('live');
    const rows: Parameters<typeof keyValues>[1] = [
      { label: 'Amount', value: formatAmount(inv.amount, inv.currency) },
      { label: 'Paid', value: `${inv.paidAmount} BTC`, mono: true },
      { label: 'Created', value: formatUnixSeconds(inv.createdTime) },
      { label: 'Expires', value: formatUnixSeconds(inv.expirationTime) },
    ];
    const order = orderIdOf(inv);
    if (order) rows.push({ label: 'Order', value: order });
    const meta = inv.metadata ?? {};
    if (typeof meta.itemDesc === 'string' && meta.itemDesc) rows.push({ label: 'Item', value: meta.itemDesc });
    if (typeof meta.buyerEmail === 'string' && meta.buyerEmail) rows.push({ label: 'Buyer email', value: meta.buyerEmail });
    rows.push({ label: 'Invoice ID', value: el(doc, 'span', { class: 'row-inline' }, el(doc, 'span', { class: 'mono', text: inv.id }), copyButton(doc, () => inv.id, 'Copy invoice ID', live, this.ctx.copy)) });
    rows.push({ label: 'Address index', value: inv.derivationIndex === null ? 'Not revealed yet' : String(inv.derivationIndex) });
    const linkRow = el(doc, 'span', { class: 'row-inline' }, link, copyButton(doc, () => inv.checkoutLink, 'Copy checkout link', live, this.ctx.copy));
    rows.push({ label: 'Checkout', value: linkRow });
    body.append(el(doc, 'h3', { class: 'drawer-section', text: 'Details' }), keyValues(doc, rows));
    body.append(el(doc, 'div', { attrs: { id: 'drawer-payment' } }));
    if (Object.keys(inv.metadata ?? {}).length > 0) {
      body.append(el(doc, 'h3', { class: 'drawer-section', text: 'Metadata' }), el(doc, 'pre', { class: 'code-block', text: JSON.stringify(inv.metadata, null, 2) }));
    }
  }

  private renderPayment(pm: PaymentMethod | undefined, inv: Invoice): void {
    const { doc } = this.ctx;
    const box = this.ctx.doc.getElementById('drawer-payment');
    if (!box || !pm) return;
    const rows: Parameters<typeof keyValues>[1] = [
      { label: 'Address', value: pm.destination ?? 'Not revealed yet', mono: pm.destination !== null },
      { label: 'Amount', value: `${pm.amount} BTC`, mono: true },
      { label: 'Due', value: `${pm.due} BTC`, mono: true },
    ];
    const live = this.$('live');
    if (pm.destination) {
      rows[0] = {
        label: 'Address',
        value: el(doc, 'span', { class: 'row-inline' }, el(doc, 'a', { class: 'mono inline-link', text: pm.destination, attrs: { href: explorerUrl('address', pm.destination), target: '_blank', rel: 'noopener noreferrer' } }), copyButton(doc, () => pm.destination!, 'Copy address', live, this.ctx.copy)),
      };
    }
    box.replaceChildren(el(doc, 'h3', { class: 'drawer-section', text: 'On-chain payment' }), keyValues(doc, rows));
    {
      const ol = el(doc, 'ol', { class: 'timeline', attrs: { 'aria-label': 'Progress' } });
      for (const s of invoiceTimeline(inv, pm.payments)) {
        const li = el(doc, 'li', { class: `is-${s.state}`, text: s.label });
        if (s.detail) li.append(el(doc, 'span', { class: 'tl-detail', text: s.detail }));
        ol.append(li);
      }
      box.prepend(el(doc, 'h3', { class: 'drawer-section', text: 'Progress' }), ol);
    }
    if (pm.payments.length > 0) {
      const list = el(doc, 'ul', { class: 'payments' });
      for (const p of pm.payments) {
        const txid = p.id.split('-')[0] ?? p.id;
        list.append(
          el(doc, 'li', {}, el(doc, 'a', { class: 'mono inline-link', text: `${txid.slice(0, 8)}…${txid.slice(-6)}`, attrs: { title: p.id, href: explorerUrl('tx', txid, p.destination), target: '_blank', rel: 'noopener noreferrer' } }), el(doc, 'span', { class: 'mono', text: `${p.value} BTC` }), pill(doc, p.status === 'Settled' ? 'Confirmed' : 'Unconfirmed', p.status === 'Settled' ? 'success' : 'progress')),
        );
      }
      box.append(list);
    }
  }

  private reviewBox(inv: Invoice, mv: ReturnType<typeof markingView>): HTMLElement {
    const { doc } = this.ctx;
    const box = el(doc, 'div', { class: 'review' });
    box.append(el(doc, 'p', { class: 'review-title', text: needsReview(inv) ? 'Decision needed' : 'Expired' }), el(doc, 'p', { class: 'small', text: mv.reason }));
    const status = el(doc, 'p', { class: 'small review-state', attrs: { role: 'status', 'aria-live': 'polite' } });
    const row = el(doc, 'div', { class: 'row' });
    if (this.ctx.role() !== 'owner') {
      box.append(el(doc, 'p', { class: 'muted small', text: 'An owner of this store decides it (you have read access).' }));
      return box;
    }
    for (const option of mv.options) {
      row.append(
        twoClick(doc, {
          label: `Mark ${option}`,
          confirmLabel: `Confirm: mark ${option}`,
          warning: `This cannot be undone. Choose "Confirm: mark ${option}" to proceed.`,
          className: option === 'Invalid' ? 'btn btn-danger' : 'btn btn-primary',
          status,
          onConfirm: (reset) => void this.mark(inv.id, option, status, reset),
        }),
      );
    }
    box.append(row, status);
    return box;
  }

  /**
   * A held invoice (manual approval, ADR 0013): nothing can be paid until an owner approves it. The owner may change the
   * amount (for instance to add shipping), then approves (two clicks) or declines (two clicks). Both are dashboard-only
   * and ask for a strong step-up by themselves.
   */
  private approvalBox(inv: Invoice): HTMLElement {
    const { doc } = this.ctx;
    const box = el(doc, 'div', { class: 'review' });
    box.append(
      el(doc, 'p', { class: 'review-title', text: 'Waiting for your decision' }),
      el(doc, 'p', { class: 'small', text: `The shop asked for ${formatAmount(inv.approval?.requestedAmount ?? inv.amount, inv.currency)}. The shopper sees a waiting message and cannot pay until you approve. If you do not decide before ${formatUnixSeconds(inv.expirationTime)}, the invoice expires.` }),
    );
    if (this.ctx.role() !== 'owner') {
      box.append(el(doc, 'p', { class: 'muted small', text: 'An owner of this store decides it (you have read access).' }));
      return box;
    }
    const status = el(doc, 'p', { class: 'small review-state', attrs: { role: 'status', 'aria-live': 'polite' } });
    const input = el(doc, 'input', { attrs: { id: 'approve-amount', type: 'text', inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false', value: inv.approval?.requestedAmount ?? inv.amount } });
    const label = el(doc, 'label', { text: `Amount to approve (${inv.currency})`, attrs: { for: 'approve-amount' } });
    const row = el(doc, 'div', { class: 'row' });
    row.append(
      twoClick(doc, {
        label: 'Approve',
        confirmLabel: 'Confirm: approve',
        warning: 'The shopper can pay at once, at the amount above priced at the current rate, and the time to pay starts now. Choose "Confirm: approve" to proceed.',
        className: 'btn btn-primary',
        status,
        onConfirm: (reset) => void this.decide(inv, 'approve', status, reset, input.value.trim()),
      }),
      twoClick(doc, {
        label: 'Decline',
        confirmLabel: 'Confirm: decline',
        warning: 'The shopper is told the shop did not accept the order. This cannot be undone. Choose "Confirm: decline" to proceed.',
        className: 'btn btn-danger',
        status,
        onConfirm: (reset) => void this.decide(inv, 'decline', status, reset),
      }),
    );
    box.append(label, input, row, status);
    return box;
  }

  private async decide(inv: Invoice, kind: 'approve' | 'decline', status: HTMLElement, reset: () => void, amount?: string): Promise<void> {
    const asked = this.generation;
    const requested = inv.approval?.requestedAmount ?? inv.amount;
    const r = kind === 'approve' ? await this.ctx.api.approveInvoice(inv.id, amount !== undefined && amount !== '' && amount !== requested ? amount : undefined) : await this.ctx.api.declineInvoice(inv.id);
    if (asked !== this.generation) return;
    if (!r.ok) {
      reset();
      status.textContent = describeError(r);
      return;
    }
    const done = kind === 'approve' ? `Approved at ${formatAmount(r.value.amount, r.value.currency)}. The shopper can pay now.` : 'Declined. The shopper is told the shop did not accept the order.';
    this.rows = this.rows.map((i) => (i.id === inv.id ? r.value : i));
    this.renderRows();
    this.renderDrawer(r.value);
    this.$('drawer-body').prepend(el(this.ctx.doc, 'p', { class: 'notice notice-success', text: done }));
    this.ctx.announce(done);
  }

  private async mark(id: string, option: 'Settled' | 'Invalid', status: HTMLElement, reset: () => void): Promise<void> {
    const r = await this.ctx.api.markInvoice(id, option);
    if (!r.ok) {
      reset();
      status.textContent = describeError(r);
      return;
    }
    this.rows = this.rows.map((i) => (i.id === id ? r.value : i));
    this.renderRows();
    this.renderDrawer(r.value);
    this.$('drawer-body').prepend(el(this.ctx.doc, 'p', { class: 'notice notice-success', text: `Marked ${option}.` }));
    this.ctx.announce(`Invoice marked ${option}.`);
  }
}
