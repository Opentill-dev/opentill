// What the sign-in and wallet features may do on this deployment (ADR 0011). Computed from the config on
// every request, so an operator turns a feature off by changing a var or removing a secret, never by code.
import type { Env } from '../env';
import { emailSender } from './email';
import { pepperBytes } from './tokens';

export interface AuthConfig {
  /** SESSION_PEPPER and TURNSTILE_SECRET are set: sign-in works. */
  signIn: boolean;
  /** An email sender exists: email links, the wallet-change email fallback and email alerts work. */
  email: boolean;
  /** Connecting the first wallet from the dashboard. */
  walletConnect: boolean;
  /** Requesting a wallet change from the dashboard (needs email for the alerts to every owner). */
  walletChange: boolean;
  /** Why something is off, for the operator (never shown to the public). */
  problems: string[];
}

const OFF = /^(0|false|off|no)$/i;

/** The deployment kill switch WALLET_CHANGE_REQUESTS_ENABLED is off (connect, change, and the cron apply). */
export const walletChangesKilled = (env: Pick<Env, 'WALLET_CHANGE_REQUESTS_ENABLED'>): boolean => OFF.test((env.WALLET_CHANGE_REQUESTS_ENABLED ?? '').trim());

export function authConfig(env: Env): AuthConfig {
  const problems: string[] = [];
  if (!pepperBytes(env.SESSION_PEPPER)) problems.push('SESSION_PEPPER is missing or shorter than 32 bytes');
  if (!env.TURNSTILE_SECRET) problems.push('TURNSTILE_SECRET is missing');
  const signIn = problems.length === 0;
  const email = emailSender(env) !== undefined;
  if (!email) problems.push('no email sender (EMAIL binding and EMAIL_FROM)');
  const killed = walletChangesKilled(env);
  if (newFactorHoldProblem(env)) problems.push(newFactorHoldProblem(env)!);
  if (killed) problems.push('WALLET_CHANGE_REQUESTS_ENABLED is off');
  return { signIn, email, walletConnect: signIn && !killed, walletChange: signIn && !killed && email, problems };
}

/** Session timeouts and the step-up window. */
export const SESSION_IDLE_MS = 30 * 60_000;
export const SESSION_ABSOLUTE_MS = 12 * 3_600_000;
export const STEP_UP_MS = 5 * 60_000;
export const LINK_TTL_MS = 15 * 60_000;
export const INVITE_TTL_MS = 24 * 3_600_000;
export const CHALLENGE_TTL_MS = 5 * 60_000;
/** Email links per user per hour (beyond the per-minute rate limits). */
export const LINKS_PER_HOUR = 5;
/** Wallet changes: the approval window for a filed request, and the shortest cooldown honoured. */
export const WALLET_CHANGE_APPROVAL_MS = 24 * 3_600_000;
export const MIN_COOLDOWN_HOURS = 24;

export function cooldownHours(env: Pick<Env, 'WALLET_CHANGE_COOLDOWN_HOURS'>): number {
  const n = Number(env.WALLET_CHANGE_COOLDOWN_HOURS);
  return Number.isFinite(n) && n >= MIN_COOLDOWN_HOURS ? Math.min(n, 24 * 30) : n > 0 ? MIN_COOLDOWN_HOURS : 72;
}

/**
 * Cooldown of a change approved by email (the old wallet could not sign): at least 7 days and at least twice
 * the signature cooldown (LOGIN-01, LOGIN-05). The signature proves control of the old wallet; the email path
 * proves only a passkey or recovery code plus a mailbox, so owners get much longer to notice and cancel.
 */
export const EMAIL_APPROVAL_MIN_COOLDOWN_HOURS = 7 * 24;
export const emailCooldownHours = (env: Pick<Env, 'WALLET_CHANGE_COOLDOWN_HOURS'>): number => Math.max(EMAIL_APPROVAL_MIN_COOLDOWN_HOURS, 2 * cooldownHours(env));

/**
 * How long a new sign-in factor is quarantined (LOGINFIX-01): a passkey or recovery-code set younger than this cannot
 * be the strong step-up for a wallet change request, its email approval, removing a passkey or generating recovery
 * codes. Default 72 h, never below 24 h: an unset value means 72, a lower or invalid one is refused (72 is used and
 * authConfig reports it; scripts/preflight.mjs fails on it).
 */
export const NEW_FACTOR_HOLD_DEFAULT_HOURS = 72;
export const NEW_FACTOR_HOLD_MIN_HOURS = 24;
/** 30 days: a larger value is capped (and reported as a config problem). */
export const NEW_FACTOR_HOLD_MAX_HOURS = 24 * 30;
export function newFactorHoldHours(env: Pick<Env, 'NEW_FACTOR_HOLD_HOURS'>): number {
  const raw = env.NEW_FACTOR_HOLD_HOURS;
  if (raw === undefined || String(raw).trim() === '') return NEW_FACTOR_HOLD_DEFAULT_HOURS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= NEW_FACTOR_HOLD_MIN_HOURS ? Math.min(n, NEW_FACTOR_HOLD_MAX_HOURS) : NEW_FACTOR_HOLD_DEFAULT_HOURS;
}
export function newFactorHoldProblem(env: Pick<Env, 'NEW_FACTOR_HOLD_HOURS'>): string | undefined {
  const raw = env.NEW_FACTOR_HOLD_HOURS;
  if (raw === undefined || String(raw).trim() === '') return undefined;
  const n = Number(raw);
  if (Number.isFinite(n) && n > NEW_FACTOR_HOLD_MAX_HOURS) return `NEW_FACTOR_HOLD_HOURS is "${raw}": it is capped at ${NEW_FACTOR_HOLD_MAX_HOURS} hours (30 days); ${NEW_FACTOR_HOLD_MAX_HOURS} is used`;
  return Number.isFinite(n) && n >= NEW_FACTOR_HOLD_MIN_HOURS ? undefined : `NEW_FACTOR_HOLD_HOURS is "${raw}": it must be a number of at least ${NEW_FACTOR_HOLD_MIN_HOURS}; ${NEW_FACTOR_HOLD_DEFAULT_HOURS} is used`;
}
export const newFactorHoldMs = (env: Pick<Env, 'NEW_FACTOR_HOLD_HOURS'>): number => newFactorHoldHours(env) * 3_600_000;

/** Relying party (WebAuthn) and the only origin allowed to send state-changing session requests. */
export function rp(env: Pick<Env, 'PUBLIC_BASE_URL'>): { id: string; origin: string; name: string } {
  const u = new URL(env.PUBLIC_BASE_URL);
  return { id: u.hostname, origin: u.origin, name: 'Opentill' };
}
