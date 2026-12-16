// "This was not me" (ADR 0011, LOGINFIX-02). The link in the passkey-added and new-recovery-codes mails is
// /dashboard#notme=<token>. Opening it only shows this page (so a mail scanner that fetches the link does
// nothing, and the token never leaves the address bar until the button is pressed); the button sends one POST. The
// request can only take access away: it signs nobody in.
import { byId, el } from '../shared/dom';
import type { AuthApi } from './auth';

export class NotMe {
  private token = '';
  private wired = false;
  constructor(
    private readonly doc: Document,
    private readonly auth: AuthApi,
    private readonly announce: (text: string) => void,
    /** Leave this page (the user said it was them, or the account is locked): back to sign-in or the dashboard. */
    private readonly leave: () => void,
  ) {}
  private $<T extends HTMLElement = HTMLElement>(id: string): T {
    return byId<T>(this.doc, id);
  }

  show(token: string): void {
    this.token = token;
    this.$('notme-ask').hidden = false;
    this.$('notme-done').hidden = true;
    this.$('notme-state').replaceChildren();
    this.$<HTMLButtonElement>('notme-confirm').disabled = false;
    if (this.wired) return;
    this.wired = true;
    this.$('notme-confirm').addEventListener('click', () => void this.confirm());
    this.$('notme-cancel').addEventListener('click', () => {
      this.token = '';
      this.leave();
    });
    this.$('notme-signin').addEventListener('click', () => this.leave());
  }

  private async confirm(): Promise<void> {
    const btn = this.$<HTMLButtonElement>('notme-confirm');
    btn.disabled = true;
    const state = this.$('notme-state');
    const r = await this.auth.notMe(this.token);
    if (!r.ok) {
      const text = r.code === 'link-invalid' ? 'This link has already been used, or it has expired. If you still think someone else has access, sign in with an older passkey and remove what you do not recognise, or ask the operator.' : r.message;
      state.replaceChildren(el(this.doc, 'p', { class: 'notice notice-danger', text }));
      this.$('notme-done').hidden = false;
      return;
    }
    this.token = '';
    const v = r.value;
    const text =
      `The account is locked. Removed: ${v.passkeysRemoved} new passkey${v.passkeysRemoved === 1 ? '' : 's'} and ${v.recoveryCodesRemoved} new recovery code${v.recoveryCodesRemoved === 1 ? '' : 's'}. ` +
      `${v.sessionsEnded} session${v.sessionsEnded === 1 ? '' : 's'} signed out. ${v.changesCancelled} wallet change${v.changesCancelled === 1 ? '' : 's'} cancelled. Every owner has been told by email.`;
    state.replaceChildren(el(this.doc, 'p', { class: 'notice notice-success', text }));
    this.$('notme-ask').hidden = true;
    this.$('notme-done').hidden = false;
    this.announce(text);
  }
}
