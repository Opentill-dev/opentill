// Settings → API keys (ADR 0011), owners only. Keys are for the shop plugin and scripts (Greenfield
// `Authorization: token <key>`); the dashboard itself never uses one. Creating a key needs a fresh step-up; the
// key is shown once and only its SHA-256 is stored. Revoking takes effect at once.
import { byId, el } from '../shared/dom';
import type { Ctx, Screen } from './app';
import { copyButton, twoClick } from './ui';
import { describeError, formatTime } from './view';

export const KEY_PERMISSIONS: ReadonlyArray<{ value: string; label: string; hint: string }> = [
  { value: 'btcpay.store.cancreateinvoice', label: 'Create invoices', hint: 'What a shop plugin needs, with "View invoices".' },
  { value: 'btcpay.store.canviewinvoices', label: 'View invoices', hint: 'Read invoices and their payments.' },
  { value: 'btcpay.store.canmanageinvoicestatus', label: 'Decide invoices in review', hint: 'Mark an expired invoice Settled or Invalid.' },
  { value: 'btcpay.store.canmodifyinvoices', label: 'Modify invoices', hint: 'Includes the three above, and assigning addresses.' },
  { value: 'btcpay.store.canviewstoresettings', label: 'View store settings', hint: 'Limits, gap limit, webhooks.' },
  { value: 'btcpay.store.canmodifystoresettings', label: 'Modify store settings', hint: 'Everything above, plus webhooks and limits. Never the wallet.' },
];
export const permissionLabel = (p: string): string => KEY_PERMISSIONS.find((k) => k.value === p)?.label ?? p;

export class ApiKeysScreen implements Screen {
  private wired = false;
  private dropKey: (() => void) | undefined;
  constructor(private readonly ctx: Ctx) {}
  private $<T extends HTMLElement = HTMLElement>(id: string): T {
    return byId<T>(this.ctx.doc, id);
  }

  reset(): void {
    this.$<HTMLInputElement>('key-label').value = '';
  }

  show(): void {
    if (!this.wired) {
      this.wired = true;
      const grid = this.$('key-perms');
      for (const p of KEY_PERMISSIONS) {
        const id = `perm-${p.value.split('.').pop()}`;
        const input = el(this.ctx.doc, 'input', { attrs: { type: 'checkbox', id, value: p.value } });
        if (p.value === 'btcpay.store.cancreateinvoice' || p.value === 'btcpay.store.canviewinvoices') input.checked = true;
        grid.append(el(this.ctx.doc, 'label', { class: 'check', attrs: { for: id } }, input, el(this.ctx.doc, 'span', {}, el(this.ctx.doc, 'strong', { text: p.label }), el(this.ctx.doc, 'span', { class: 'hint', text: ` ${p.hint}` }))));
      }
      this.$('key-form').addEventListener('submit', (e) => {
        e.preventDefault();
        void this.create();
      });
    }
    this.dropKey?.();
    void this.load();
  }

  async load(): Promise<void> {
    const { doc } = this.ctx;
    const out = this.$('key-list');
    const r = await this.ctx.api.apiKeys();
    if (!r.ok) return this.ctx.fail(out, r);
    if (r.value.length === 0) {
      out.replaceChildren(el(doc, 'p', { class: 'muted small', text: 'No API keys yet.' }));
      return;
    }
    const body = el(doc, 'tbody');
    for (const k of r.value) {
      const status = el(doc, 'span', { class: 'small', attrs: { role: 'status' } });
      const cell = el(doc, 'td', { class: 'actions' });
      if (k.revokedAt) cell.append(el(doc, 'span', { class: 'pill pill-outline', text: 'Revoked' }));
      else {
        cell.append(
          twoClick(doc, {
            label: 'Revoke',
            confirmLabel: 'Yes, revoke',
            warning: 'Anything using this key stops working at once.',
            className: 'btn btn-small',
            status,
            onConfirm: (reset) =>
              void this.ctx.api.revokeApiKey(k.id).then(async (x) => {
                reset();
                if (!x.ok) return void (status.textContent = describeError(x));
                this.ctx.announce('API key revoked.');
                await this.load();
              }),
          }),
        );
      }
      cell.append(status);
      body.append(
        el(doc, 'tr', {},
          el(doc, 'td', {}, el(doc, 'span', { class: 'cell-main', text: k.label ?? 'Unnamed' }), el(doc, 'span', { class: 'cell-sub mono', text: k.prefix ? `${k.prefix}…` : 'provisioned key' })),
          el(doc, 'td', { class: 'small', text: k.permissions.map(permissionLabel).join(', ') }),
          el(doc, 'td', {}, el(doc, 'span', { class: 'cell-main', text: formatTime(k.createdAt) }), el(doc, 'span', { class: 'cell-sub', text: k.createdBy ?? 'operator' })),
          el(doc, 'td', { text: k.lastUsedAt ? formatTime(k.lastUsedAt) : 'Never' }),
          cell,
        ),
      );
    }
    out.replaceChildren(
      el(doc, 'div', { class: 'table-card table-card-flat' },
        el(doc, 'table', { class: 'table table-compact' },
          el(doc, 'caption', { class: 'sr-only', text: 'API keys of this store' }),
          el(doc, 'thead', {}, el(doc, 'tr', {}, ...['Key', 'Permissions', 'Created', 'Last used', ''].map((t) => el(doc, 'th', { text: t, attrs: { scope: 'col' } })))),
          body,
        ),
      ),
    );
  }

  private async create(): Promise<void> {
    const state = this.$('key-form-state');
    const label = this.$<HTMLInputElement>('key-label').value.trim();
    const perms = [...this.$('key-perms').querySelectorAll<HTMLInputElement>('input:checked')].map((i) => i.value);
    if (!label) return void (state.textContent = 'Give the key a name, e.g. the shop it is for.');
    if (perms.length === 0) return void (state.textContent = 'Choose at least one permission.');
    state.textContent = '';
    const current = this.ctx.secrets.ticket();
    const r = await this.ctx.api.createApiKey(label, perms);
    if (!r.ok) return void (state.textContent = describeError(r));
    this.$<HTMLInputElement>('key-label').value = '';
    if (current()) this.showKey(r.value.label ?? label, r.value.key);
    await this.load();
  }

  private showKey(label: string, newKey: string): void {
    const { doc } = this.ctx;
    this.dropKey?.();
    let key: string | undefined = newKey;
    const box = this.$('key-created');
    box.replaceChildren(
      el(doc, 'p', { class: 'save-title', text: `API key "${label}" created` }),
      el(doc, 'p', { class: 'small', text: 'Copy it now and paste it into your plugin. It is not shown again: only its hash is stored.' }),
      el(doc, 'pre', { class: 'code-block', text: newKey, attrs: { id: 'key-secret' } }),
      el(doc, 'div', { class: 'row' }, copyButton(doc, () => key ?? '', 'Copy the API key', this.$('live'), this.ctx.copy)),
    );
    box.hidden = false;
    this.dropKey = this.ctx.secrets.hold(() => {
      key = undefined;
      box.replaceChildren();
      box.hidden = true;
    });
  }
}
