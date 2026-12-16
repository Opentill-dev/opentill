// Who is acting on a store (ADR 0011). The store routes the dashboard uses (src/store-routes.ts) are mounted
// twice: under /api/v1 for API keys (plugins, scripts) and under /session/v1 for signed-in merchants. Both
// mounts end in the same handlers, which see only `storeId`, `permissions` and `actor`:
//
//   API key   -> the key's Greenfield permissions (bound to the store in D1 and by scope).
//   session   -> the user's membership in that store: owner -> canmodifystoresettings (everything),
//                viewer -> canviewstoresettings (read only). No membership: 404, like an unknown store.
//
// The API-key mount never reads cookies and the session mount refuses an Authorization header, so a browser's
// session cannot be ridden by a cross-site request to /api/v1 and a key cannot reach session-only routes.
import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from './auth/session';
import { requireSession } from './auth/session';
import { sha256Hex } from './crypto';
import { parsePermissions, permissionsForStore, Policies } from './permissions';
import { apiKeyInfoRules, checkRateLimits } from './rate-limit';

/** API key `last_used_at` is refreshed at most this often (CODE-08). */
const LAST_USED_THROTTLE_MS = 10 * 60_000;

/** Refreshes `last_used_at` for a key, at most every LAST_USED_THROTTLE_MS and never in the request's way. */
async function touchLastUsed(c: Parameters<MiddlewareHandler<AppEnv>>[0], row: { id: string; last_used_at: number | null }): Promise<void> {
  const now = Date.now();
  if (row.last_used_at !== null && now - row.last_used_at <= LAST_USED_THROTTLE_MS) return;
  const write = c.env.DB.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').bind(now, row.id).run().catch(() => undefined);
  try {
    c.executionCtx.waitUntil(write);
  } catch {
    await write; // no execution context (tests)
  }
}

/** Greenfield `Authorization: token <apikey>` for /api/v1/stores/:storeId/*. */
export const apiKeyAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const m = /^token\s+(\S+)$/i.exec(c.req.header('Authorization') ?? '');
  if (!m) return c.json({ code: 'unauthenticated', message: 'Missing API key' }, 401);
  const storeId = c.req.param('storeId')!;
  const row = await c.env.DB.prepare(
    'SELECT id, permissions, last_used_at FROM api_keys WHERE key_hash = ? AND store_id = ? AND revoked_at IS NULL',
  )
    .bind(await sha256Hex(m[1]!), storeId)
    .first<{ id: string; permissions: string; last_used_at: number | null }>();
  if (!row) return c.json({ code: 'unauthorized', message: 'API key not valid for this store' }, 403);
  c.set('storeId', storeId);
  c.set('apiKeyId', row.id);
  c.set('permissions', parsePermissions(row.permissions));
  c.set('actor', { kind: 'api-key', apiKeyId: row.id });
  await touchLastUsed(c, row);
  await next();
};

/**
 * Greenfield `GET /api/v1/api-keys/current`: what the presented key is and may do. It is not under a store, so the key
 * is found by its hash alone (the hash is unique). The answer is the key's label and the permissions that apply to
 * its own store (one scoped to another store grants nothing, so it is not listed); the key itself is never echoed.
 * Wrong, revoked or unknown keys all get the same 403, like the store routes. Because no store narrows the lookup,
 * it is limited per client IP before the database is read (fails open: nothing scarce is spent).
 */
export const currentApiKey: MiddlewareHandler<AppEnv> = async (c) => {
  c.header('Cache-Control', 'no-store'); // every answer, refusals too
  const m = /^token\s+(\S+)$/i.exec(c.req.header('Authorization') ?? '');
  if (!m) return c.json({ code: 'unauthenticated', message: 'Missing API key' }, 401);
  const decision = await checkRateLimits(apiKeyInfoRules(c.env.API_KEY_INFO_RATE_LIMIT_PER_IP, c.req.header('CF-Connecting-IP') ?? 'unknown'), {
    onError: 'open',
    log: (msg) => console.error(msg),
  });
  if (!decision.ok) {
    c.header('Retry-After', String(decision.retryAfterSeconds));
    return c.json({ code: 'rate-limited', message: `Too many requests; retry after ${decision.retryAfterSeconds} seconds.` }, 429);
  }
  const row = await c.env.DB.prepare('SELECT id, store_id, label, permissions, last_used_at FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL')
    .bind(await sha256Hex(m[1]!))
    .first<{ id: string; store_id: string; label: string | null; permissions: string; last_used_at: number | null }>();
  if (!row) return c.json({ code: 'unauthorized', message: 'API key not valid' }, 403);
  await touchLastUsed(c, row);
  return c.json({ label: row.label, permissions: permissionsForStore(parsePermissions(row.permissions), row.store_id) });
};

export const ROLE_PERMISSIONS: Record<'owner' | 'viewer', string> = {
  owner: Policies.CanModifyStoreSettings,
  viewer: Policies.CanViewStoreSettings,
};

/** A signed-in member of /session/v1/stores/:storeId/*. */
export const sessionStoreAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const gate = requireSession();
  let passed = false;
  const res = await gate(c, async () => {
    passed = true;
  });
  if (!passed) return res ?? c.json({ code: 'unauthenticated', message: 'Sign in to continue.' }, 401);
  const storeId = c.req.param('storeId')!;
  const userId = c.get('userId');
  const m = await c.env.DB.prepare('SELECT role FROM memberships WHERE user_id = ? AND store_id = ?').bind(userId, storeId).first<{ role: 'owner' | 'viewer' }>();
  if (!m) return c.json({ code: 'store-not-found', message: 'Store not found' }, 404);
  c.set('storeId', storeId);
  c.set('role', m.role);
  c.set('permissions', [`${ROLE_PERMISSIONS[m.role]}:${storeId}`]);
  c.set('actor', { kind: 'session', userId, role: m.role });
  await next();
};

/** Owner-only session routes (API keys, activity, wallet). */
export const requireOwner: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get('role') !== 'owner') return c.json({ code: 'forbidden', message: 'Only an owner of this store can do this.' }, 403);
  await next();
};

/** For audit rows and logs: who did it. */
export const actorFields = (c: { get(k: 'actor'): AppEnv['Variables']['actor'] }): { userId: string | null; apiKeyId: string | null } => {
  const a = c.get('actor');
  return { userId: a?.kind === 'session' ? a.userId : null, apiKeyId: a?.kind === 'api-key' ? a.apiKeyId : null };
};
