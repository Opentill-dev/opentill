// Launch controls (audit #4, REV-36): the kill switch, the per-store invoice cap and amount-tiered
// confirmations. Pure helpers; the routes in app.ts apply them. See docs/launch-controls.md.
import type { Env } from './env';

/** Default per-store cap: 0.01 BTC. Deliberately small for launch; also what stores that predate migration 0010 get. */
export const DEFAULT_MAX_INVOICE_SATS = 1_000_000;
/** Smallest cap a store may set: the dust floor of invoice-request.ts. */
export const MIN_MAX_INVOICE_SATS = 546;
/** Default deployment ceiling for the API-settable cap: 1 BTC. */
export const DEFAULT_MAX_INVOICE_SATS_CEILING = 100_000_000;
/** Bitcoin's supply in sats: nothing above it exists, and the D1 trigger refuses it. */
export const ABSOLUTE_MAX_SATS = 2_100_000_000_000_000;

/** Default tiers: under 0.01 BTC the store's own setting (2 unless raised), from 0.01 BTC 3, from 0.1 BTC 6. */
export const DEFAULT_CONFIRMATION_TIERS = '0:2,1000000:3,10000000:6';
/** Verification rejects a depth above 100 and single-source adds 1; D1 limits a store to 99 (migration 0009). */
export const MAX_REQUIRED_CONFIRMATIONS = 99;

export interface ConfirmationTier {
  /** The tier applies to amounts of at least this many sats. */
  minSats: number;
  confirmations: number;
}

/** Whether the global kill switch is on. Fails closed (O-10): unset, empty or an explicit off-value is off; any other value, a typo included, is on. */
export function isMaintenance(env: Pick<Env, 'MAINTENANCE'>): boolean {
  return !/^(|0|false|off|no)$/i.test((env.MAINTENANCE ?? '').trim());
}

/**
 * Parse `minSats:confirmations,...`. Returns undefined for a spec that is malformed (not integers, a duplicate
 * threshold, confirmations outside 1..99): the caller then uses the default, which is the safe direction.
 * The result is sorted by threshold.
 */
export function parseConfirmationTiers(raw: string | undefined): ConfirmationTier[] | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const tiers: ConfirmationTier[] = [];
  for (const part of raw.split(',')) {
    const m = /^\s*(\d{1,16})\s*:\s*(\d{1,2})\s*$/.exec(part);
    if (!m) return undefined;
    const tier = { minSats: Number(m[1]), confirmations: Number(m[2]) };
    if (!Number.isSafeInteger(tier.minSats) || tier.confirmations < 1 || tier.confirmations > MAX_REQUIRED_CONFIRMATIONS) return undefined;
    tiers.push(tier);
  }
  tiers.sort((a, b) => a.minSats - b.minSats);
  for (let i = 1; i < tiers.length; i++) if (tiers[i]!.minSats === tiers[i - 1]!.minSats) return undefined;
  return tiers;
}

/** The deployment's tiers: the variable if it parses, else the default. `invalid` is set when the variable was ignored. */
export function confirmationTiers(env: Pick<Env, 'CONFIRMATION_TIERS'>): { tiers: ConfirmationTier[]; invalid: boolean } {
  const parsed = parseConfirmationTiers(env.CONFIRMATION_TIERS);
  if (parsed) return { tiers: parsed, invalid: false };
  return { tiers: parseConfirmationTiers(DEFAULT_CONFIRMATION_TIERS)!, invalid: env.CONFIRMATION_TIERS !== undefined && env.CONFIRMATION_TIERS.trim() !== '' };
}

/** Confirmations the tiers ask for `sats`: the highest tier whose threshold is reached; 1 if none is. */
export function tierConfirmations(sats: number, tiers: readonly ConfirmationTier[]): number {
  let c = 1;
  for (const t of tiers) if (sats >= t.minSats) c = t.confirmations;
  return c;
}

/**
 * Required confirmations for a new invoice: the larger of the store's own setting and the tier for the
 * amount, so tiers only ever raise the depth (a store that asked for 4 keeps 4 on a small invoice).
 */
export function requiredConfirmationsFor(sats: number, storeRequired: number, tiers: readonly ConfirmationTier[]): number {
  const own = Number.isFinite(storeRequired) ? Math.max(1, Math.floor(storeRequired)) : 1;
  return Math.min(MAX_REQUIRED_CONFIRMATIONS, Math.max(own, tierConfirmations(sats, tiers)));
}

/** `MAX_INVOICE_SATS_CEILING` as written: its value, `unset` (absent or blank), or `invalid`. */
function parseCeiling(raw: string | undefined): number | 'unset' | 'invalid' {
  const s = raw?.trim();
  if (!s) return 'unset';
  const n = /^\d{1,16}$/.test(s) ? Number(s) : NaN;
  return Number.isSafeInteger(n) && n >= MIN_MAX_INVOICE_SATS ? Math.min(n, ABSOLUTE_MAX_SATS) : 'invalid';
}

/** Whether the operator set a ceiling the code cannot read. The caller logs it. */
export function invoiceCapCeilingInvalid(env: Pick<Env, 'MAX_INVOICE_SATS_CEILING'>): boolean {
  return parseCeiling(env.MAX_INVOICE_SATS_CEILING) === 'invalid';
}

/**
 * The ceiling for the API-settable cap (`MAX_INVOICE_SATS_CEILING`, else 1 BTC), never above the supply. A value
 * that is set but unreadable gives the smallest cap: the operator meant to limit amounts and we cannot tell to
 * what, so anything higher could exceed it.
 */
export function invoiceCapCeiling(env: Pick<Env, 'MAX_INVOICE_SATS_CEILING'>): number {
  const parsed = parseCeiling(env.MAX_INVOICE_SATS_CEILING);
  if (parsed === 'unset') return DEFAULT_MAX_INVOICE_SATS_CEILING;
  return parsed === 'invalid' ? MIN_MAX_INVOICE_SATS : parsed;
}

/**
 * A store's effective cap: its column (a trigger keeps it in range), else the conservative default; never above
 * `MAX_INVOICE_SATS_CEILING` when the operator set one, so the ceiling limits invoices and not only changes.
 */
export function effectiveCap(column: number | null | undefined, env: Pick<Env, 'MAX_INVOICE_SATS_CEILING'>): number {
  const own = typeof column === 'number' && Number.isSafeInteger(column) && column >= MIN_MAX_INVOICE_SATS ? column : DEFAULT_MAX_INVOICE_SATS;
  return env.MAX_INVOICE_SATS_CEILING?.trim() ? Math.min(own, invoiceCapCeiling(env)) : own;
}
