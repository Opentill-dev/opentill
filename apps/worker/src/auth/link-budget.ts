// Hourly budgets for email links (ADR 0011), one per kind so that one kind cannot use up another's (LOGINFIX-04).
//
// An anonymous caller who knows an address can ask for sign-in links; that must not stop the signed-in owner from
// getting the link that approves a wallet change (the only way to approve one when the old wallet is lost). So:
// - sign-in links: LINKS_PER_HOUR per user (the mail-bomb guard; the passkey sign-in is not affected by it)
// - step-up links: LINKS_PER_HOUR per user (only a signed-in session can ask for one)
// - wallet-change approval links: WALLET_LINKS_PER_REQUEST per wallet change request (signed in, strongly stepped up)
import type { Env } from '../env';
import { LINKS_PER_HOUR } from './config';

export const WALLET_LINKS_PER_REQUEST = 3;

export type LinkKind = 'sign-in' | 'step-up' | 'wallet-change';

/** True when the budget of this kind is used up for the last hour. */
export async function linkBudgetUsed(env: Env, o: { userId: string; kind: LinkKind; requestId?: string; now?: number }): Promise<boolean> {
  const since = (o.now ?? Date.now()) - 3_600_000;
  if (o.kind === 'wallet-change') {
    const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM magic_links WHERE user_id = ? AND purpose = 'wallet-change' AND request_id = ? AND created_at > ?`)
      .bind(o.userId, o.requestId ?? '', since)
      .first<{ n: number }>();
    return (r?.n ?? 0) >= WALLET_LINKS_PER_REQUEST;
  }
  const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM magic_links WHERE user_id = ? AND purpose = ? AND created_at > ?').bind(o.userId, o.kind, since).first<{ n: number }>();
  return (r?.n ?? 0) >= LINKS_PER_HOUR;
}
