// Greenfield API key permissions (audit CODE-08, GF-01).
//
// Names and the "includes" hierarchy follow BTCPay Server
// (BTCPayServer.Client Policies and the policy definitions in
// BTCPayServerServices.cs). A permission may be unscoped
// ("btcpay.store.canviewinvoices") or scoped to one store
// ("btcpay.store.canviewinvoices:<storeId>"). Keys are bound to a store in
// D1 as well, so a scope for another store simply grants nothing.
import type { MiddlewareHandler } from 'hono';

export const Policies = {
  Unrestricted: 'unrestricted',
  CanModifyStoreSettings: 'btcpay.store.canmodifystoresettings',
  CanViewStoreSettings: 'btcpay.store.canviewstoresettings',
  CanModifyInvoices: 'btcpay.store.canmodifyinvoices',
  CanViewInvoices: 'btcpay.store.canviewinvoices',
  CanCreateInvoice: 'btcpay.store.cancreateinvoice',
  CanManageInvoiceStatus: 'btcpay.store.canmanageinvoicestatus',
} as const;
export type Policy = (typeof Policies)[keyof typeof Policies];

/** Direct inclusions, as in BTCPay's PolicyDefinitions. */
const INCLUDES: Record<string, readonly string[]> = {
  [Policies.Unrestricted]: [Policies.CanModifyStoreSettings],
  [Policies.CanModifyStoreSettings]: [Policies.CanModifyInvoices, Policies.CanViewStoreSettings],
  [Policies.CanViewStoreSettings]: [Policies.CanViewInvoices],
  [Policies.CanModifyInvoices]: [Policies.CanViewInvoices, Policies.CanCreateInvoice, Policies.CanManageInvoiceStatus],
  [Policies.CanManageInvoiceStatus]: [Policies.CanViewInvoices],
};

function closure(policy: string, out = new Set<string>()): Set<string> {
  if (out.has(policy)) return out;
  out.add(policy);
  for (const p of INCLUDES[policy] ?? []) closure(p, out);
  return out;
}

/** Parse the `api_keys.permissions` JSON array. Anything malformed grants nothing. */
export function parsePermissions(json: string | null | undefined): string[] {
  try {
    const v = JSON.parse(json ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

/** The granted permissions that apply to `storeId`: unscoped ones and ones scoped to it. A scope for another store grants nothing. */
export function permissionsForStore(granted: readonly string[], storeId: string): string[] {
  return granted.filter((raw) => {
    const sep = raw.indexOf(':');
    return sep === -1 || raw.slice(sep + 1) === storeId;
  });
}

/** Whether `granted` includes `required` for `storeId`. */
export function hasPermission(granted: readonly string[], required: Policy, storeId: string): boolean {
  for (const raw of granted) {
    const sep = raw.indexOf(':');
    const policy = (sep === -1 ? raw : raw.slice(0, sep)).trim().toLowerCase();
    const scope = sep === -1 ? undefined : raw.slice(sep + 1);
    if (scope !== undefined && scope !== storeId) continue;
    if (closure(policy).has(required)) return true;
  }
  return false;
}

/** Hono guard for `/api/v1/stores/:storeId/...` routes, after the API key middleware. */
export function requirePermission(
  required: Policy,
): MiddlewareHandler<{ Variables: { storeId: string; permissions: string[]; actor: { kind: 'api-key' | 'session' } } }> {
  return async (c, next) => {
    if (!hasPermission(c.get('permissions') ?? [], required, c.get('storeId'))) {
      const who = c.get('actor')?.kind === 'session' ? 'Your role in this store does not allow this (viewers can only read).' : `This API key lacks the ${required} permission.`;
      return c.json({ code: 'missing-permission', message: who }, 403);
    }
    await next();
  };
}
