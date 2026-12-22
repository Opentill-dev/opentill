// An owner adds another store from the dashboard (ADR 0018). The route is POST /account/stores (auth/routes.ts): signed
// in, strong step-up, never an API key. The new store starts empty (no wallet, key or webhook) and takes no payment
// until its owner connects a wallet of its own.
import type { Env } from './env';

/** Stores one account may own. There is no delete, so this is also a lifetime cap for the dashboard route. */
export const MAX_STORES_PER_OWNER = 10;
export const STORE_NAME_MAX = 60;

const OFF = /^(0|false|off|no)$/i;
export const storeCreationEnabled = (env: Pick<Env, 'STORE_CREATION_ENABLED'>): boolean => !OFF.test((env.STORE_CREATION_ENABLED ?? '').trim());

/** Fiat codes the cron prices: the only currencies, with BTC, an invoice can be made in. */
export const rateCurrencies = (env: Pick<Env, 'RATE_CURRENCIES'>): string[] =>
  (env.RATE_CURRENCIES ?? 'USD,EUR').split(',').map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{3}$/.test(c));
export const storeCurrencies = (env: Pick<Env, 'RATE_CURRENCIES'>): string[] => [...new Set(['BTC', ...rateCurrencies(env)])];

/** The name shoppers see at checkout: one line, no control, bidi, zero-width or blank characters. Undefined when refused. */
export function parseStoreName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const name = raw.normalize('NFC').trim().replace(/ {2,}/g, ' ');
  if (name === '' || [...name].length > STORE_NAME_MAX || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0]/u.test(name)) return undefined;
  return name;
}

export type StoreCreateResult =
  | { ok: true; id: string }
  | { ok: false; status: 403 | 409; code: 'owner-required' | 'store-paused' | 'store-limit' | 'name-in-use'; message: string };

interface Owned {
  name: string;
  disabled: number;
  required_confirmations: number;
}

/**
 * Create a store owned by `userId`. Only someone who already owns a store here may (a viewer, or a user the operator
 * gave no store, may not), and nobody with a paused store: a new one would be a way round the operator's pause.
 * The conditions are checked again inside the INSERT, so two requests at once cannot pass the limit together.
 */
export async function createStore(env: Env, o: { userId: string; name: string; currency: string }): Promise<StoreCreateResult> {
  const rows = await env.DB.prepare(
    `SELECT s.name, s.disabled, s.required_confirmations FROM memberships m JOIN stores s ON s.id = m.store_id WHERE m.user_id = ? AND m.role = 'owner'`,
  )
    .bind(o.userId)
    .all<Owned>();
  const owned = rows.results ?? [];
  if (owned.length === 0) return { ok: false, status: 403, code: 'owner-required', message: 'Only the owner of a store can add another one. Ask your operator.' };
  if (owned.some((s) => s.disabled === 1)) return { ok: false, status: 403, code: 'store-paused', message: 'One of your stores is paused by the operator, so you cannot add another one now. Ask your operator.' };
  const limit = { ok: false, status: 409, code: 'store-limit', message: `You already own ${MAX_STORES_PER_OWNER} stores, the most one account can have here. Ask your operator.` } as const;
  if (owned.length >= MAX_STORES_PER_OWNER) return limit;
  if (owned.some((s) => s.name.toLowerCase() === o.name.toLowerCase())) return { ok: false, status: 409, code: 'name-in-use', message: 'You already have a store with this name. Choose another, so you can tell them apart.' };

  const id = crypto.randomUUID();
  const now = Date.now();
  // Confirmations cannot be changed from the dashboard, so a new store never asks for fewer than the owner's other
  // stores do (nor fewer than the default 2). Every other setting starts at the schema's default.
  const confirmations = Math.max(2, ...owned.map((s) => s.required_confirmations));
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO stores (id, owner_user_id, name, default_currency, required_confirmations, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6
        WHERE (SELECT COUNT(*) FROM memberships WHERE user_id = ?2 AND role = 'owner') BETWEEN 1 AND ?7
          AND NOT EXISTS (SELECT 1 FROM memberships m JOIN stores s ON s.id = m.store_id
                           WHERE m.user_id = ?2 AND m.role = 'owner' AND (s.disabled = 1 OR lower(s.name) = lower(?3)))`,
    ).bind(id, o.userId, o.name, o.currency, confirmations, now, MAX_STORES_PER_OWNER - 1),
    env.DB.prepare(`INSERT INTO memberships (user_id, store_id, role, created_at) SELECT owner_user_id, id, 'owner', created_at FROM stores WHERE id = ?`).bind(id),
  ]);
  const made = await env.DB.prepare('SELECT 1 AS x FROM stores WHERE id = ?').bind(id).first();
  if (!made) return { ok: false, status: 409, code: 'store-limit', message: 'Your stores changed while this one was being added. Reload the page and try again.' };
  return { ok: true, id };
}
