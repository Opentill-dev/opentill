// Outgoing email for sign-in links and security alerts (ADR 0011). One small interface, two senders:
//
// - Cloudflare Email Service (`[[send_email]] name = "EMAIL"` plus the EMAIL_FROM var): production.
// - A development logger, used ONLY when PUBLIC_BASE_URL is a local host: the message (link included) is
//   written to the log so `wrangler dev` works without email. Never active on a public deployment, where a
//   logged sign-in link would be a credential in the logs.
//
// Without a sender, email sign-in and wallet changes are unavailable (the routes say so); passkey sign-in,
// first wallet connect and everything else keep working.
import type { Env } from '../env';
import { logAlert, logEvent } from '../log';
import { isLocalBaseUrl } from '../turnstile';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
}
export interface EmailSender {
  kind: 'cloudflare' | 'dev-log';
  send(m: EmailMessage): Promise<void>;
}

export function emailSender(env: Pick<Env, 'EMAIL' | 'EMAIL_FROM' | 'PUBLIC_BASE_URL'>): EmailSender | undefined {
  if (env.EMAIL && env.EMAIL_FROM && !env.EMAIL_FROM.startsWith('REPLACE_')) {
    const binding = env.EMAIL;
    const from = env.EMAIL_FROM;
    return { kind: 'cloudflare', send: async (m) => void (await binding.send({ to: m.to, from, subject: m.subject, text: m.text })) };
  }
  if (isLocalBaseUrl(env.PUBLIC_BASE_URL)) {
    return { kind: 'dev-log', send: async (m) => logEvent('info', 'email.dev', { to: m.to, subject: m.subject, text: m.text }) };
  }
  return undefined;
}

/** Send, never throw: a failed send is logged as an alert (security alerts must not fail silently). */
export async function sendEmail(env: Env, m: EmailMessage): Promise<boolean> {
  const sender = emailSender(env);
  if (!sender) {
    logAlert('email.not_configured', 'an email could not be sent: no email sender is configured', { subject: m.subject });
    return false;
  }
  try {
    await sender.send(m);
    return true;
  } catch (err) {
    logAlert('email.send_failed', 'an email could not be sent', { subject: m.subject, error: (err as Error).message.slice(0, 200) });
    return false;
  }
}

/** Every owner of the store: the alert channels for wallet changes (fixed before any request: there is no email change). */
export async function ownerEmails(env: Env, storeId: string): Promise<string[]> {
  const rows = await env.DB.prepare(
    `SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.store_id = ? AND m.role = 'owner' ORDER BY u.email`,
  )
    .bind(storeId)
    .all<{ email: string }>();
  return (rows.results ?? []).map((r) => r.email);
}

export async function alertOwners(env: Env, storeId: string, subject: string, text: string): Promise<number> {
  let sent = 0;
  for (const to of await ownerEmails(env, storeId)) if (await sendEmail(env, { to, subject, text })) sent++;
  return sent;
}

/**
 * Who hears about a change to one user's sign-in factors (a passkey added or removed, recovery codes made or used):
 * that user, and every owner of every store the user belongs to (LOGIN-02). Deduplicated, at most 50.
 */
export async function accountAlertEmails(env: Env, userId: string): Promise<string[]> {
  const rows = await env.DB.prepare(
    `SELECT email FROM users WHERE id = ?1
     UNION
     SELECT u.email FROM memberships mine
       JOIN memberships o ON o.store_id = mine.store_id AND o.role = 'owner'
       JOIN users u ON u.id = o.user_id
      WHERE mine.user_id = ?1
     ORDER BY 1 LIMIT 50`,
  )
    .bind(userId)
    .all<{ email: string }>();
  return (rows.results ?? []).map((r) => r.email);
}

/** Tell the user and the owners of their stores. Returns how many sends were accepted. Never throws. */
export async function alertAccount(env: Env, userId: string, subject: string, text: string): Promise<number> {
  let sent = 0;
  for (const to of await accountAlertEmails(env, userId)) if (await sendEmail(env, { to, subject, text })) sent++;
  return sent;
}

/**
 * Text chosen by whoever holds a session (a passkey name, an API key label) is untrusted inside an alert mail: it can
 * be written to look like reassurance (LOGINFIX-05). Control, format (bidi, zero width) and line separator characters
 * are removed, whitespace is collapsed, it is cut to 40 characters, and the result is quoted and labelled as chosen by
 * whoever added it. Dots and schemes are defanged so nothing in it becomes a link (W-05).
 */
export function untrustedLabel(raw: unknown, max = 40): string {
  const clean = String(raw ?? '')
    // control, format (bidi, zero width), line and paragraph separators, lone surrogates, private use, and the blank glyphs
    // that render as nothing (Hangul fillers, braille blank, Khmer inherent vowels)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0]/gu, ' ')
    // quote characters cannot close the quoted label
    .replace(/["\u201c\u201d\u201e\u201f\u2033\u00ab\u00bb\uff02]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    // W-05: no link a mail client would make clickable. Dots become [.] and a scheme loses its ://, so "evil.example/x"
    // or "https://x" read as text only (defanged, as in security reports).
    .replace(/\./g, '[.]')
    .replace(/:\/\//g, '[:]//');
  const chars = [...clean];
  const cut = chars.length > max ? `${chars.slice(0, max).join('')}...` : clean;
  return `"${cut}" (a name chosen by whoever added it: do not trust what it says)`;
}
