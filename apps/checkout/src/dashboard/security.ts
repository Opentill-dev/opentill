// Settings → Security (ADR 0011): passkeys (add, rename, remove), recovery codes (count; generate a new set,
// shown once), where you are signed in (revoke one), and sign out everywhere. Adding or removing a passkey and
// new recovery codes need a fresh step-up: the API layer opens the dialog by itself.
import { byId, el } from '../shared/dom';
import type { Ctx, Screen } from './app';
import { addPasskey } from './auth';
import { copyButton, keyValues, newFactorNotice, twoClick } from './ui';
import { describeError, formatTime } from './view';

/** A short, recognisable name for a session from its user agent. */
export function deviceName(ua: string | null): string {
  if (!ua) return 'Unknown browser';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

export class SecurityScreen implements Screen {
  private wired = false;
  private dropCodes: (() => void) | undefined;
  constructor(private readonly ctx: Ctx) {}
  private $<T extends HTMLElement = HTMLElement>(id: string): T {
    return byId<T>(this.ctx.doc, id);
  }

  show(): void {
    if (!this.wired) {
      this.wired = true;
      this.$('pk-add-form').addEventListener('submit', (e) => {
        e.preventDefault();
        void this.add();
      });
      this.$('rc-generate').addEventListener('click', () => void this.generate());
      this.$('signout-all').addEventListener('click', () => void this.signOutAll());
    }
    const hold = newFactorNotice(this.ctx.doc, this.ctx.session(), this.ctx.now());
    this.$('sec-hold').replaceChildren(...(hold ? [hold] : []));
    void this.loadPasskeys();
    void this.loadCodes();
    void this.loadSessions();
  }

  async loadPasskeys(): Promise<void> {
    const { doc } = this.ctx;
    const out = this.$('pk-list');
    const r = await this.ctx.auth.passkeys();
    if (!r.ok) return this.ctx.fail(out, r);
    const { passkeys, canRemoveLast } = r.value;
    if (passkeys.length === 0) {
      out.replaceChildren(el(doc, 'p', { class: 'notice notice-warning', text: 'You have no passkey. Add one: it is the safest way to sign in, and you need it to connect or change the wallet, add webhooks or create API keys (an email link is not enough for those).' }));
      return;
    }
    const body = el(doc, 'tbody');
    for (const p of passkeys) {
      const status = el(doc, 'span', { class: 'small', attrs: { role: 'status' } });
      const rename = el(doc, 'button', { class: 'btn btn-small', text: 'Rename', attrs: { type: 'button' } });
      rename.addEventListener('click', () => {
        const name = doc.defaultView?.prompt('New name for this passkey', p.name)?.trim();
        if (!name) return;
        void this.ctx.auth.renamePasskey(p.id, name).then((x) => (x.ok ? this.loadPasskeys() : void (status.textContent = describeError(x))));
      });
      const last = passkeys.length === 1 && !canRemoveLast;
      const remove = twoClick(doc, {
        label: 'Remove',
        confirmLabel: 'Yes, remove it',
        warning: 'That device can no longer sign in to this account.',
        className: 'btn btn-small',
        status,
        onConfirm: (reset) =>
          void this.ctx.auth.removePasskey(p.id).then(async (x) => {
            reset();
            if (!x.ok) return void (status.textContent = describeError(x));
            this.ctx.announce('Passkey removed.');
            await this.ctx.refresh();
            await this.loadPasskeys();
          }),
      });
      remove.disabled = last;
      if (last) remove.title = 'Your only passkey: add another one first.';
      body.append(
        el(doc, 'tr', {},
          el(doc, 'td', {}, el(doc, 'span', { class: 'cell-main', text: p.name }), el(doc, 'span', { class: 'cell-sub', text: p.backedUp ? 'Synced passkey' : 'Device-bound passkey' })),
          el(doc, 'td', { text: formatTime(p.createdAt) }),
          el(doc, 'td', { text: p.lastUsedAt ? formatTime(p.lastUsedAt) : 'Never' }),
          el(doc, 'td', { class: 'actions' }, el(doc, 'div', { class: 'actions-inner' }, rename, remove), status),
        ),
      );
    }
    out.replaceChildren(
      el(doc, 'div', { class: 'table-card table-card-flat' },
        el(doc, 'table', { class: 'table table-compact' },
          el(doc, 'caption', { class: 'sr-only', text: 'Your passkeys' }),
          el(doc, 'thead', {}, el(doc, 'tr', {}, ...['Passkey', 'Added', 'Last used', ''].map((t) => el(doc, 'th', { text: t, attrs: { scope: 'col' } })))),
          body,
        ),
      ),
    );
  }

  private async add(): Promise<void> {
    const state = this.$('pk-add-state');
    state.textContent = 'Follow your browser or device prompt…';
    const r = await addPasskey(this.ctx.authUi, this.$<HTMLInputElement>('pk-name').value.trim());
    if (!r.ok) {
      state.textContent = r.message;
      return;
    }
    state.textContent = 'Passkey added.';
    this.$<HTMLInputElement>('pk-name').value = '';
    await this.loadPasskeys();
  }

  async loadCodes(): Promise<void> {
    const r = await this.ctx.auth.recoveryCodes();
    const out = this.$('rc-state');
    if (!r.ok) return this.ctx.fail(out, r);
    out.replaceChildren(
      keyValues(this.ctx.doc, [
        { label: 'Unused codes', value: String(r.value.remaining), hint: r.value.remaining <= 3 ? 'Generate a new set soon.' : '' },
        { label: 'Generated', value: r.value.generatedAt ? formatTime(r.value.generatedAt) : 'Never' },
      ]),
    );
  }

  private async generate(): Promise<void> {
    const out = this.$('rc-codes');
    const current = this.ctx.secrets.ticket();
    const r = await this.ctx.auth.newRecoveryCodes();
    if (!r.ok) return this.ctx.fail(out, r);
    if (current()) this.showCodes(r.value.codes, r.value.message);
    await this.loadCodes();
    await this.ctx.refresh();
  }

  /** Hidden until "Show": while hidden the codes are not in the DOM, so nothing can read or select them. */
  private showCodes(newCodes: string[], message: string): void {
    const { doc } = this.ctx;
    const out = this.$('rc-codes');
    this.dropCodes?.();
    let codes: string[] | undefined = newCodes;
    const text = () => codes?.join('\n') ?? '';
    const mask = newCodes.map(() => '•••••-•••••').join('\n');
    const list = el(doc, 'pre', { class: 'code-block codes', attrs: { id: 'rc-list' } });
    const hiddenNote = el(doc, 'p', { class: 'sr-only', text: 'The codes are hidden. Use Show codes to read them, or copy them without showing them.' });
    const toggle = el(doc, 'button', { class: 'btn btn-small', attrs: { type: 'button', id: 'rc-toggle', 'aria-controls': 'rc-list' } });
    const render = (shown: boolean) => {
      list.textContent = shown ? text() : mask;
      if (shown) list.removeAttribute('aria-hidden');
      else list.setAttribute('aria-hidden', 'true');
      hiddenNote.hidden = shown;
      toggle.textContent = shown ? 'Hide codes' : 'Show codes';
      toggle.setAttribute('aria-expanded', String(shown));
    };
    toggle.addEventListener('click', () => render(toggle.getAttribute('aria-expanded') !== 'true'));
    render(false);
    const done = el(doc, 'button', { class: 'btn btn-small', text: 'I have saved them', attrs: { type: 'button', id: 'rc-done' } });
    done.addEventListener('click', () => {
      this.dropCodes?.();
      this.$('rc-generate').focus();
      this.ctx.announce('Recovery codes removed from this page.');
    });
    out.replaceChildren(
      // No live region here: it would read the codes aloud when they are shown.
      el(doc, 'div', { class: 'panel panel-highlight' },
        el(doc, 'p', { class: 'save-title', text: 'Your new recovery codes' }),
        el(doc, 'p', { class: 'small', text: message }),
        list,
        hiddenNote,
        el(doc, 'div', { class: 'row' }, toggle, copyButton(doc, text, 'Copy the recovery codes', this.$('live'), this.ctx.copy), done),
      ),
    );
    this.dropCodes = this.ctx.secrets.hold(() => {
      codes = undefined;
      list.textContent = '';
      out.replaceChildren();
    });
    this.ctx.announce('New recovery codes are ready. They are hidden.');
  }

  async loadSessions(): Promise<void> {
    const { doc } = this.ctx;
    const out = this.$('sess-list');
    const r = await this.ctx.auth.sessions();
    if (!r.ok) return this.ctx.fail(out, r);
    const body = el(doc, 'tbody');
    for (const s of r.value.sessions) {
      const status = el(doc, 'span', { class: 'small', attrs: { role: 'status' } });
      const actions = el(doc, 'div', { class: 'actions-inner' });
      if (s.current) actions.append(el(doc, 'span', { class: 'pill pill-success', text: 'This browser' }));
      else {
        const revoke = el(doc, 'button', { class: 'btn btn-small', text: 'Sign out', attrs: { type: 'button' } });
        revoke.addEventListener('click', () =>
          void this.ctx.auth.revokeSession(s.id).then((x) => (x.ok ? this.loadSessions() : void (status.textContent = describeError(x)))),
        );
        actions.append(revoke);
      }
      body.append(
        el(doc, 'tr', {},
          el(doc, 'td', {}, el(doc, 'span', { class: 'cell-main', text: deviceName(s.userAgent) }), el(doc, 'span', { class: 'cell-sub', text: s.method === 'passkey' ? 'Signed in with a passkey' : 'Signed in with an email link' })),
          el(doc, 'td', { text: formatTime(s.createdAt) }),
          el(doc, 'td', { text: formatTime(s.lastSeenAt) }),
          el(doc, 'td', { class: 'actions' }, actions, status),
        ),
      );
    }
    out.replaceChildren(
      el(doc, 'div', { class: 'table-card table-card-flat' },
        el(doc, 'table', { class: 'table table-compact' },
          el(doc, 'caption', { class: 'sr-only', text: 'Where you are signed in' }),
          el(doc, 'thead', {}, el(doc, 'tr', {}, ...['Browser', 'Signed in', 'Last active', ''].map((t) => el(doc, 'th', { text: t, attrs: { scope: 'col' } })))),
          body,
        ),
      ),
    );
  }

  private async signOutAll(): Promise<void> {
    const r = await this.ctx.auth.signOutEverywhere();
    if (!r.ok) return this.ctx.fail(this.$('sess-list'), r);
    this.ctx.ended(`You are signed out everywhere (${r.value.sessions} session${r.value.sessions === 1 ? '' : 's'}).`);
  }
}
