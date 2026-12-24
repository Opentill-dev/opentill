// Webhooks screen: list, create, update and disable endpoints (REV-37 routes), the one-time secret, and the
// delivery list with redelivery (REV-08). URLs are checked by the server (https, no IP literals, ports).
import { byId, el } from '../shared/dom';
import type { Delivery, Webhook } from './api';
import type { Ctx, Screen } from './app';
import { copyButton, notice, pill, twoClick } from './ui';
import { WEBHOOK_EVENTS, describeError, eventsSummary, formatTime, hostOf, isRedeliverable } from './view';

export class WebhooksScreen implements Screen {
  private wired = false;
  private hooks: Webhook[] = [];
  /** The webhook being edited, or undefined for "add". */
  private editing: Webhook | undefined;
  private deliveriesFor: Webhook | undefined;
  private dropSecret: (() => void) | undefined;
  /** Bumped by `reset`: an answer asked for before it belongs to another store and is dropped. */
  private generation = 0;

  constructor(private readonly ctx: Ctx) {}

  private $<T extends HTMLElement = HTMLElement>(id: string): T {
    return byId<T>(this.ctx.doc, id);
  }

  reset(): void {
    this.generation++;
    this.closeEditor();
    this.$<HTMLInputElement>('wh-url').value = '';
    this.$('wh-form-state').textContent = '';
    this.deliveriesFor = undefined;
    this.$<HTMLSelectElement>('wh-status').value = '';
    this.$('wh-deliveries').hidden = true;
    this.hooks = [];
    this.$('wh-list').replaceChildren();
    this.$('wh-result').replaceChildren();
  }

  show(): void {
    if (!this.wired) this.wire();
    void this.load();
  }

  private wire(): void {
    this.wired = true;
    const { doc } = this.ctx;
    const list = this.$('wh-event-list');
    for (const e of WEBHOOK_EVENTS) {
      const id = `wh-ev-${e}`;
      list.append(el(doc, 'label', { class: 'check', attrs: { for: id } }, el(doc, 'input', { attrs: { type: 'checkbox', id, value: e, name: 'wh-event' } }), e));
    }
    list.addEventListener('change', () => (this.$<HTMLInputElement>('wh-events-some').checked = true));
    this.$('wh-add').addEventListener('click', () => this.openEditor(undefined));
    this.$('wh-cancel').addEventListener('click', () => this.closeEditor());
    this.$('wh-form').addEventListener('submit', (e) => {
      e.preventDefault();
      void this.save();
    });
    this.$('wh-status').addEventListener('change', () => void this.loadDeliveries());
    this.$('wh-del-form').addEventListener('submit', (e) => e.preventDefault());
  }

  async load(): Promise<void> {
    const out = this.$('wh-list');
    const asked = this.generation;
    const r = await this.ctx.api.webhooks();
    if (asked !== this.generation) return;
    if (!r.ok) return this.ctx.fail(out, r);
    this.hooks = r.value;
    this.renderList();
  }

  private renderList(): void {
    const { doc } = this.ctx;
    const out = this.$('wh-list');
    if (this.hooks.length === 0) {
      out.replaceChildren(el(doc, 'p', { class: 'empty-inline muted', text: 'No webhooks yet. Add one to tell your shop when an invoice is paid.' }));
      return;
    }
    const body = el(doc, 'tbody');
    for (const h of this.hooks) body.append(this.row(h));
    const head = el(doc, 'tr', {}, ...['Endpoint', 'Events', 'Status', 'Created', ''].map((t) => el(doc, 'th', { text: t, attrs: { scope: 'col' } })));
    out.replaceChildren(
      el(doc, 'div', { class: 'table-card table-card-flat' }, el(doc, 'table', { class: 'table' }, el(doc, 'caption', { class: 'sr-only', text: 'Webhook endpoints' }), el(doc, 'thead', {}, head), body)),
    );
  }

  private row(h: Webhook): HTMLElement {
    const { doc } = this.ctx;
    const cell = el(doc, 'td', { class: 'actions' });
    const actions = el(doc, 'div', { class: 'actions-inner' });
    cell.append(actions);
    const state = el(doc, 'span', { class: 'small', attrs: { role: 'status', 'aria-live': 'polite' } });
    const deliveries = el(doc, 'button', { class: 'btn btn-small', text: 'Deliveries', attrs: { type: 'button', 'aria-label': `Deliveries for ${hostOf(h.url)}` } });
    deliveries.addEventListener('click', () => {
      this.deliveriesFor = h;
      void this.loadDeliveries();
    });
    const edit = el(doc, 'button', { class: 'btn btn-small', text: 'Edit', attrs: { type: 'button', 'aria-label': `Edit ${hostOf(h.url)}` } });
    edit.addEventListener('click', () => this.openEditor(h));
    actions.append(deliveries);
    const owner = this.ctx.role() === 'owner'; // viewers read only (ADR 0011); the server enforces it too
    if (owner) actions.append(edit);
    if (!owner) {
      /* no enable/disable for viewers */
    } else if (h.enabled) {
      actions.append(
        twoClick(doc, {
          label: 'Disable',
          confirmLabel: 'Confirm: disable',
          warning: 'While disabled, events are not queued and cannot be redelivered later. Choose "Confirm: disable" to proceed.',
          className: 'btn btn-small btn-danger',
          status: state,
          onConfirm: (reset) => void this.setEnabled(h, false, state, reset),
        }),
      );
    } else {
      const enable = el(doc, 'button', { class: 'btn btn-small', text: 'Enable', attrs: { type: 'button' } });
      enable.addEventListener('click', () => void this.setEnabled(h, true, state, () => undefined));
      actions.append(enable);
    }
    actions.append(state);
    return el(
      doc,
      'tr',
      {},
      el(doc, 'td', {}, el(doc, 'span', { class: 'mono cell-main url-cell', text: h.urlHidden ? `${h.url}/…` : h.url })),
      el(doc, 'td', { class: 'muted small wrap', text: eventsSummary(h.events) }),
      el(doc, 'td', {}, pill(doc, h.enabled ? 'Enabled' : 'Disabled', h.enabled ? 'success' : 'outline')),
      el(doc, 'td', { class: 'muted', text: formatTime(h.createdAt) }),
      cell,
    );
  }

  private async setEnabled(h: Webhook, enabled: boolean, state: HTMLElement, reset: () => void): Promise<void> {
    const r = await this.ctx.api.updateWebhook(h.id, { enabled });
    if (!r.ok) {
      reset();
      state.textContent = describeError(r);
      return;
    }
    this.hooks = this.hooks.map((x) => (x.id === h.id ? { ...x, ...r.value } : x));
    this.renderList();
    this.ctx.announce(enabled ? 'Webhook enabled.' : 'Webhook disabled.');
    if (!enabled && r.value.warning) this.renderListAfterNotice(r.value.warning);
  }

  /** Keep the table and show the server's warning above it. */
  private renderListAfterNotice(warning: string): void {
    this.renderList();
    this.$('wh-list').prepend(notice(this.ctx.doc, 'warning', 'Webhook disabled', warning));
  }

  // --- Editor -----------------------------------------------------------------------------
  private openEditor(h: Webhook | undefined): void {
    this.editing = h;
    this.dropSecret?.();
    this.$('wh-editor').hidden = false;
    this.$('wh-editor-title').textContent = h ? `Edit ${hostOf(h.url)}` : 'Add webhook';
    this.$<HTMLInputElement>('wh-url').value = h?.url ?? '';
    const all = !h || h.events.includes('*');
    this.$<HTMLInputElement>('wh-events-all').checked = all;
    this.$<HTMLInputElement>('wh-events-some').checked = !all;
    for (const box of this.ctx.doc.querySelectorAll<HTMLInputElement>('#wh-event-list input')) box.checked = !all && Boolean(h?.events.includes(box.value));
    this.$<HTMLInputElement>('wh-enabled').checked = h?.enabled ?? true;
    this.$('wh-form-state').textContent = '';
    this.$<HTMLInputElement>('wh-url').focus();
  }

  private closeEditor(): void {
    this.$('wh-editor').hidden = true;
    this.editing = undefined;
  }

  private chosenEvents(): string[] | undefined {
    if (this.$<HTMLInputElement>('wh-events-all').checked) return ['*'];
    const picked = [...this.ctx.doc.querySelectorAll<HTMLInputElement>('#wh-event-list input:checked')].map((b) => b.value);
    return picked.length > 0 ? picked : undefined;
  }

  private async save(): Promise<void> {
    const state = this.$('wh-form-state');
    const url = this.$<HTMLInputElement>('wh-url').value.trim();
    const events = this.chosenEvents();
    if (!/^https:\/\//i.test(url)) {
      state.textContent = 'Enter an https:// URL.';
      return;
    }
    if (!events) {
      state.textContent = 'Choose at least one event, or All events.';
      return;
    }
    const input = { url, events, enabled: this.$<HTMLInputElement>('wh-enabled').checked };
    const current = this.ctx.secrets.ticket();
    const created = !this.editing;
    const asked = this.generation;
    const r = this.editing ? await this.ctx.api.updateWebhook(this.editing.id, input) : await this.ctx.api.createWebhook(input);
    // Another store is shown by now: say where it went. A new signing secret is not shown there.
    if (asked !== this.generation) return void (r.ok && this.ctx.announce('The webhook was saved on the previous store. Its signing secret is not shown here.'));
    if (!r.ok) {
      state.textContent = describeError(r);
      return;
    }
    this.closeEditor();
    await this.load();
    if (created && r.value.secret && current()) this.showSecret(r.value);
    this.ctx.announce(created ? 'Webhook added.' : 'Webhook saved.');
  }

  /** The signing secret is returned once, on creation, and never again. */
  private showSecret(h: Webhook): void {
    const { doc } = this.ctx;
    const box = this.$('wh-secret');
    this.dropSecret?.();
    let secret: string | undefined = h.secret!;
    box.replaceChildren(
      el(doc, 'p', { class: 'save-title', text: 'Copy the signing secret now' }),
      el(doc, 'p', { class: 'small', text: `Your receiver at ${hostOf(h.url)} checks the BTCPay-Sig header with it. It is shown only this once and cannot be read back later.` }),
      el(doc, 'pre', { class: 'code-block', text: h.secret! }),
      el(
        doc,
        'div',
        { class: 'row' },
        copyButton(doc, () => secret ?? '', 'Copy the signing secret', this.$('live'), this.ctx.copy),
        (() => {
          const done = el(doc, 'button', { class: 'btn btn-small', text: 'I have saved it', attrs: { type: 'button' } });
          done.addEventListener('click', () => this.dropSecret?.());
          return done;
        })(),
      ),
    );
    if (h.warning) box.append(notice(doc, 'warning', 'Disabled', h.warning));
    box.hidden = false;
    this.dropSecret = this.ctx.secrets.hold(() => {
      secret = undefined;
      box.replaceChildren();
      box.hidden = true;
    });
  }

  // --- Deliveries ---------------------------------------------------------------------------
  private async loadDeliveries(): Promise<void> {
    const h = this.deliveriesFor;
    if (!h) return;
    const { doc } = this.ctx;
    this.$('wh-deliveries').hidden = false;
    this.$('wh-del-title').textContent = `Deliveries · ${hostOf(h.url)}`;
    const out = this.$('wh-result');
    const asked = this.generation;
    const r = await this.ctx.api.deliveries(h.id, this.$<HTMLSelectElement>('wh-status').value || undefined);
    if (asked !== this.generation) return;
    if (!r.ok) return this.ctx.fail(out, r);
    const chips = el(doc, 'div', { class: 'chips' });
    for (const [k, n] of Object.entries(r.value.counts)) chips.append(el(doc, 'span', { class: 'chip', text: `${k}: ${n}` }));
    out.replaceChildren(chips);
    if (r.value.deliveries.length === 0) {
      out.append(el(doc, 'p', { class: 'muted', text: 'No deliveries.' }));
      return;
    }
    const head = el(doc, 'tr', {}, ...['Time', 'Event', 'Invoice', 'Status', 'Attempts', 'HTTP', 'Error', ''].map((t) => el(doc, 'th', { text: t, attrs: { scope: 'col' } })));
    const body = el(doc, 'tbody');
    for (const d of r.value.deliveries) body.append(this.deliveryRow(h.id, d));
    out.append(
      el(doc, 'div', { class: 'table-card table-card-flat' }, el(doc, 'table', { class: 'table table-compact' }, el(doc, 'caption', { class: 'sr-only', text: 'Webhook deliveries, newest first' }), el(doc, 'thead', {}, head), body)),
    );
    this.$('wh-deliveries').scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }

  private deliveryRow(webhookId: string, d: Delivery): HTMLElement {
    const { doc } = this.ctx;
    const tr = el(doc, 'tr');
    const cell = (text: string, cls = '') => tr.append(el(doc, 'td', { class: cls, text }));
    cell(formatTime(d.createdAt), 'muted');
    cell(d.type);
    cell(d.invoiceId ? d.invoiceId.slice(0, 8) : '', 'mono');
    tr.append(el(doc, 'td', {}, pill(doc, d.status, d.status === 'delivered' ? 'success' : d.status === 'failed' ? 'danger' : 'progress')));
    cell(String(d.attempts));
    cell(d.httpStatus === null ? '' : String(d.httpStatus), 'mono');
    cell(d.lastError ?? '', 'muted small wrap');
    const td = el(doc, 'td');
    if (isRedeliverable(d) && this.ctx.role() === 'owner') {
      const b = el(doc, 'button', { class: 'btn btn-small', text: 'Redeliver', attrs: { type: 'button', 'aria-label': `Redeliver ${d.type} for invoice ${d.invoiceId}` } });
      b.addEventListener('click', () => {
        b.disabled = true;
        void this.ctx.api.redeliver(webhookId, d.id).then((r) => {
          b.disabled = false;
          b.textContent = !r.ok ? describeError(r) : r.value.delivered ? 'Delivered' : `Failed (${r.value.httpStatus ?? r.value.error ?? 'error'})`;
        });
      });
      td.append(b);
    }
    tr.append(td);
    return tr;
  }
}
