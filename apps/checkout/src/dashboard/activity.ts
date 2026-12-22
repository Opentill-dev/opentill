// Activity (ADR 0011), owners only: the store's audit log (sign-ins of its members, passkeys, sessions, API keys,
// wallet connect and change, webhooks, limits, invoice decisions), newest first, 50 at a time. Read only: the
// table behind it is append-only, kept 400 days.
import { byId, el } from '../shared/dom';
import type { ActivityEntry } from './api';
import type { Ctx, Screen } from './app';
import { pill } from './ui';
import { formatTime } from './view';

const LABELS: Record<string, string> = {
  sign_in: 'Signed in',
  session_revoked: 'Signed out a session',
  sessions_revoked_all: 'Signed out everywhere',
  step_up: 'Confirmed identity',
  passkey_added: 'Added a passkey',
  passkey_removed: 'Removed a passkey',
  passkey_renamed: 'Renamed a passkey',
  recovery_code_used: 'Used a recovery code',
  recovery_codes_generated: 'Generated recovery codes',
  email_link_sent: 'Email link sent',
  store_created: 'Created the store',
  api_key_created: 'Created an API key',
  api_key_revoked: 'Revoked an API key',
  wallet_connected: 'Connected the wallet',
  wallet_change_requested: 'Requested a wallet change',
  wallet_change_approved: 'Approved the wallet change',
  wallet_change_approval_failed: 'Wallet change signature refused',
  wallet_change_cancelled: 'Cancelled the wallet change',
  wallet_change_expired: 'Wallet change expired (not approved)',
  wallet_change_applied: 'Wallet change took effect',
  webhook_created: 'Added a webhook',
  webhook_updated: 'Changed a webhook',
  wallet_gap_limit_changed: 'Changed the wallet gap limit',
  max_invoice_sats_changed: 'Changed the invoice limit',
  checkout_redirects_changed: 'Changed the sites shoppers return to',
  invoice_marked: 'Decided an invoice in review',
  invoice_approval_changed: 'Changed invoice approval',
  branding_changed: 'Changed the checkout branding',
  auto_reveal_changed: 'Changed the automatic payment reveal',
  invoice_approved: 'Approved a held invoice',
  invoice_declined: 'Declined a held invoice',
  operator_access_reset: 'Operator reset sign-in access',
};
export const activityLabel = (action: string): string => LABELS[action] ?? action.replaceAll('_', ' ');

/** A short, safe summary of the detail fields (text only). */
export function activityDetail(e: Pick<ActivityEntry, 'action' | 'detail'>): string {
  const d = e.detail;
  const parts: string[] = [];
  if (typeof d.method === 'string') parts.push(d.method.replace('-', ' '));
  if (typeof d.name === 'string') parts.push(d.name);
  if (typeof d.label === 'string') parts.push(d.label);
  if (d.from !== undefined && d.to !== undefined) parts.push(`${String(d.from)} → ${String(d.to)}`);
  if (typeof d.newFirstAddress === 'string') parts.push(`new first address ${d.newFirstAddress}`);
  if (typeof d.firstAddress === 'string') parts.push(`first address ${d.firstAddress}`);
  if (typeof d.host === 'string') parts.push(d.host);
  if (typeof d.status === 'string') parts.push(d.status);
  if (typeof d.reason === 'string') parts.push(d.reason);
  return parts.join(' · ');
}

export class ActivityScreen implements Screen {
  private wired = false;
  private oldest: number | undefined;
  constructor(private readonly ctx: Ctx) {}
  private $<T extends HTMLElement = HTMLElement>(id: string): T {
    return byId<T>(this.ctx.doc, id);
  }

  show(): void {
    if (!this.wired) {
      this.wired = true;
      this.$('act-more').addEventListener('click', () => void this.load(true));
      this.$('act-refresh').addEventListener('click', () => void this.load(false));
    }
    void this.load(false);
  }

  async load(more: boolean): Promise<void> {
    const { doc } = this.ctx;
    const body = this.$('act-rows');
    const r = await this.ctx.api.activity(more ? this.oldest : undefined);
    if (!r.ok) return this.ctx.fail(this.$('act-message'), r);
    this.$('act-message').replaceChildren();
    if (!more) body.replaceChildren();
    for (const e of r.value.entries) {
      body.append(
        el(doc, 'tr', {},
          el(doc, 'td', { class: 'nowrap', text: formatTime(e.at) }),
          el(doc, 'td', {}, el(doc, 'span', { class: 'cell-main', text: activityLabel(e.action) }), el(doc, 'span', { class: 'cell-sub', text: activityDetail(e) })),
          el(doc, 'td', { text: e.actor }),
          el(doc, 'td', {}, pill(doc, e.outcome === 'ok' ? 'OK' : 'Failed', e.outcome === 'ok' ? 'success' : 'danger')),
        ),
      );
    }
    this.oldest = r.value.entries.at(-1)?.id ?? this.oldest;
    this.$('act-more').hidden = r.value.entries.length < 50;
    if (!more && r.value.entries.length === 0) body.append(el(doc, 'tr', {}, el(doc, 'td', { text: 'Nothing yet.', attrs: { colspan: '4' } })));
  }
}
