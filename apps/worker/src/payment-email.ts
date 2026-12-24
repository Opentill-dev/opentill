// Payment emails (docs/email-notifications-plan.md): owners hear about paid, needs-attention and (optionally) expired
// invoices; the shopper gets a receipt only if the store opted in and the invoice carries a buyer email.
//
// Driven by the same events as webhooks (the queue consumer calls `notifyByEmail` for each job). One mail per invoice and
// kind: a claim row in `email_sent` makes a queue retry harmless. It never throws and never delays settlement; a failed
// send releases the claim and logs `email.send_failed`. With no sender configured it does nothing (no log noise).
import type { Env, WebhookJob } from './env';
import { emailSender, ownerEmails, sendEmail } from './auth/email';
import { logAlert } from './log';

/**
 * Mails per store per 24 hours, counted per group: a leaked API key must not turn Opentill into a mail relay, and
 * neither a busy day nor visitors who make public invoices and never pay may use up the "needs your attention" mails.
 */
export const EMAIL_DAILY_CAP_PER_STORE = 200;

export type MailKind = 'paid' | 'receipt' | 'attention' | 'expired';

export interface NotifySettings {
  paid: boolean;
  attention: boolean;
  expired: boolean;
  receipt: boolean;
}

/** Which mails an event can cause. Manual marking and declines are the merchant's own doing: no mail. */
export function mailKindsFor(job: Pick<WebhookJob, 'type' | 'kind' | 'data'>): MailKind[] {
  if (job.kind === 'store') return [];
  const d = job.data ?? {};
  switch (job.type) {
    case 'InvoiceSettled':
      return d.manuallyMarked ? [] : ['paid', 'receipt'];
    case 'InvoicePaymentReorged':
      return ['attention'];
    case 'InvoiceInvalid':
      return d.manuallyMarked || d.declined ? [] : ['attention'];
    case 'InvoiceExpired':
      return [d.partiallyPaid ? 'attention' : 'expired'];
    case 'InvoiceReceivedPayment':
      return d.afterExpiration ? ['attention'] : [];
    default:
      return [];
  }
}

const clean = (s: unknown, max = 80): string => String(s ?? '').replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
const EMAIL_RE = /^[^\s@<>,;"']{1,64}@[^\s@<>,;"']{1,190}\.[^\s@<>,;"']{2,24}$/;
export const validBuyerEmail = (v: unknown): string | undefined => (typeof v === 'string' && v.length <= 254 && EMAIL_RE.test(v) ? v : undefined);

export async function notifyByEmail(env: Env, job: WebhookJob): Promise<void> {
  try {
    const kinds = mailKindsFor(job);
    if (kinds.length === 0 || !emailSender(env)) return;
    const store = await env.DB.prepare('SELECT name, notify_paid, notify_attention, notify_expired, notify_receipt FROM stores WHERE id = ?')
      .bind(job.storeId)
      .first<{ name: string; notify_paid: number; notify_attention: number; notify_expired: number; notify_receipt: number }>();
    const inv = await env.DB.prepare('SELECT amount, currency, metadata FROM invoices WHERE id = ? AND store_id = ?')
      .bind(job.invoiceId, job.storeId)
      .first<{ amount: string | number; currency: string; metadata: string }>();
    if (!store || !inv) return;
    const meta = JSON.parse(inv.metadata) as Record<string, unknown>;
    const storeName = clean(store.name, 60) || 'your store';
    const order = clean(meta.orderId, 60);
    const ref = order ? `order ${order}` : `invoice ${job.invoiceId.slice(0, 8)}`;
    const amount = `${clean(inv.amount, 24)} ${clean(inv.currency, 8)}`.trim();
    const base = env.PUBLIC_BASE_URL.replace(/\/$/, '');
    const dash = `${base}/dashboard`;

    for (const kind of kinds) {
      if (kind === 'paid' && !store.notify_paid) continue;
      if (kind === 'attention' && !store.notify_attention) continue;
      if (kind === 'expired' && !store.notify_expired) continue;
      if (kind === 'receipt' && !store.notify_receipt) continue;
      const buyer = kind === 'receipt' ? validBuyerEmail(meta.buyerEmail) : undefined;
      if (kind === 'receipt' && !buyer) continue;

      const key = kind === 'paid' || kind === 'receipt' ? `${job.invoiceId}:${kind}` : `${job.invoiceId}:${kind}:${job.type}`;
      if (!(await claim(env, job.storeId, key, kind))) continue;

      let sent = false;
      try {
        if (kind === 'receipt') {
          sent = await sendEmail(env, {
            to: buyer!,
            subject: `Receipt from ${storeName}: ${ref}`,
            text: `Thank you. ${storeName} received your bitcoin payment for ${ref}.\n\nAmount: ${amount}\n\nYour receipt: ${base}/i/${job.invoiceId}\n\nThis message was sent because ${storeName} asked for payment receipts. If you did not expect it, you can ignore it.`,
          });
        } else {
          const what = {
            paid: { s: `Payment received: ${ref}`, t: `A payment for ${ref} (${amount}) is settled.${job.data?.overPaid ? ' The shopper paid more than the invoice asked for.' : ''}` },
            attention: { s: `Needs your attention: ${ref}`, t: attentionText(job, ref, amount) },
            expired: { s: `Invoice expired unpaid: ${ref}`, t: `The invoice for ${ref} (${amount}) expired without a payment.` },
          }[kind];
          let any = false;
          for (const to of await ownerEmails(env, job.storeId)) any = (await sendEmail(env, { to, subject: `${what.s} (${storeName})`, text: `${what.t}\n\nOpen the dashboard: ${dash}\nInvoice: ${job.invoiceId}` })) || any;
          sent = any;
        }
      } finally {
        if (!sent) await env.DB.prepare('DELETE FROM email_sent WHERE key = ?').bind(key).run().catch(() => undefined);
      }
    }
  } catch (err) {
    console.error('payment email failed', job.eventId, (err as Error).message);
  }
}

function attentionText(job: WebhookJob, ref: string, amount: string): string {
  switch (job.type) {
    case 'InvoicePaymentReorged':
      return `The payment for ${ref} (${amount}) was settled, then its block left the best chain. Review it before you ship or release anything.`;
    case 'InvoiceExpired':
      return `The invoice for ${ref} (${amount}) expired after the shopper paid only part of it. Review it and decide how to settle it with the shopper.`;
    case 'InvoiceReceivedPayment':
      return `A payment arrived for ${ref} (${amount}) after the invoice had expired. Review it in the dashboard.`;
    default:
      return `The invoice for ${ref} (${amount}) was marked invalid and may need a look.`;
  }
}

/** The keys of `email_sent` (`<invoice>:<kind>...`) that count toward a mail's daily cap. Paid mails and receipts share one. */
const capGroupSql = (kind: MailKind): string =>
  kind === 'attention' || kind === 'expired' ? `key LIKE '%:${kind}:%'` : `key NOT LIKE '%:attention:%' AND key NOT LIKE '%:expired:%'`;

/** True if this call won the claim. Over the daily cap of its group, or already sent: false. */
async function claim(env: Env, storeId: string, key: string, kind: MailKind): Promise<boolean> {
  const now = Date.now();
  const used = await env.DB.prepare(`SELECT COUNT(*) AS n FROM email_sent WHERE store_id = ? AND created_at > ? AND ${capGroupSql(kind)}`).bind(storeId, now - 24 * 3600_000).first<{ n: number }>();
  if ((used?.n ?? 0) >= EMAIL_DAILY_CAP_PER_STORE) {
    logAlert('email.daily_cap', 'a store reached a daily email cap; payment emails of this kind are paused for it', { storeId, kind });
    return false;
  }
  const r = await env.DB.prepare('INSERT OR IGNORE INTO email_sent (key, store_id, created_at) VALUES (?, ?, ?)').bind(key, storeId, now).run();
  return (r.meta?.changes ?? 0) > 0;
}
