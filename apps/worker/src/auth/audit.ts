// Append-only audit log (ADR 0011): one row per security-relevant action, readable by the store's owners
// (Activity) and by the operator. The table refuses UPDATE, and DELETE of rows younger than 400 days
// (migration 0012); the cron prunes older rows. Every row is also written as an `audit.<action>` log line.
import type { Env } from '../env';
import { logAudit, logEvent } from '../log';
import { pepperedHash } from './tokens';

export type AuditAction =
  | 'sign_in'
  | 'session_revoked'
  | 'sessions_revoked_all'
  | 'step_up'
  | 'passkey_added'
  | 'passkey_removed'
  | 'passkey_renamed'
  | 'recovery_code_used'
  | 'recovery_codes_generated'
  | 'email_link_sent'
  | 'store_created'
  | 'api_key_created'
  | 'api_key_revoked'
  | 'wallet_connected'
  | 'wallet_change_requested'
  | 'wallet_change_approved'
  | 'wallet_change_approval_failed'
  | 'wallet_change_cancelled'
  | 'wallet_change_expired'
  | 'wallet_change_applied'
  | 'webhook_created'
  | 'webhook_updated'
  | 'wallet_gap_limit_changed'
  | 'max_invoice_sats_changed'
  | 'checkout_redirects_changed'
  | 'invoice_marked'
  | 'invoice_approval_changed'
  | 'auto_reveal_changed'
  | 'notifications_changed'
  | 'shop_changed' | 'payment_request_changed'
  | 'branding_changed'
  | 'invoice_approved'
  | 'invoice_declined'
  | 'operator_access_reset'
  | 'security_not_me';

export interface AuditEntry {
  action: AuditAction;
  storeId?: string | null;
  userId?: string | null;
  apiKeyId?: string | null;
  outcome?: 'ok' | 'fail';
  ip?: string | null;
  detail?: Record<string, unknown>;
}

/**
 * Keyed hash of the client IP for the log: HMAC with SESSION_PEPPER, truncated, so a reader of the table alone
 * cannot recover addresses by enumerating the IPv4 space (LOGIN-07), yet equal addresses still correlate. Without
 * a pepper nothing is stored: an unkeyed hash of an IP is reversible.
 */
export const ipHash = async (env: Pick<Env, 'SESSION_PEPPER'>, ip: string | null | undefined): Promise<string | null> => {
  if (!ip) return null;
  try {
    return (await pepperedHash(env.SESSION_PEPPER, 'ip', ip)).slice(0, 16);
  } catch {
    return null;
  }
};

/** Record one entry. Never throws: a failure to write is logged as an error line. */
export async function audit(env: Env, e: AuditEntry): Promise<void> {
  const at = Date.now();
  const fields = { storeId: e.storeId ?? undefined, userId: e.userId ?? undefined, apiKeyId: e.apiKeyId ?? undefined, outcome: e.outcome ?? 'ok', ...e.detail };
  logAudit(e.action, fields);
  try {
    await env.DB.prepare(
      'INSERT INTO audit_log (at, store_id, user_id, api_key_id, action, outcome, ip_hash, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
      .bind(at, e.storeId ?? null, e.userId ?? null, e.apiKeyId ?? null, e.action, e.outcome ?? 'ok', await ipHash(env, e.ip), JSON.stringify(e.detail ?? {}).slice(0, 2000))
      .run();
  } catch (err) {
    logEvent('error', 'audit.write_failed', { action: e.action, error: (err as Error).message });
  }
}

/** Retention: 400 days (docs/operations.md). Called by the cron. */
export const AUDIT_RETENTION_MS = 400 * 86_400_000;
export async function pruneAudit(env: Env, now: number): Promise<void> {
  await env.DB.prepare('DELETE FROM audit_log WHERE at < ?').bind(now - AUDIT_RETENTION_MS - 86_400_000).run();
}
