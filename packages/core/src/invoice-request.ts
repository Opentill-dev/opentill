/**
 * Validation of a Greenfield "create invoice" request (audit CODE-05).
 *
 * Everything is checked before any side effect (no index, no Durable Object,
 * no D1 row). Pricing needs a rate for fiat currencies; `priceInSats` then
 * checks the resulting amount against the same bounds.
 */
import { MAX_SATS } from './chain/esplora';
import { parseRedirectUrl } from './redirect-url';

/** Outputs below the dust limit are not relayed; an invoice must be payable. */
export const MIN_INVOICE_SATS = 546;
export const MAX_INVOICE_SATS = MAX_SATS;
export const MIN_EXPIRATION_MINUTES = 1;
export const MAX_EXPIRATION_MINUTES = 1440;
export const DEFAULT_EXPIRATION_MINUTES = 15;
/** UTF-8 bytes of JSON.stringify(metadata). */
export const MAX_METADATA_BYTES = 4096;

export interface InvoiceRequest {
  /** Decimal string as requested (normalised for numbers). */
  amount: string;
  /** Upper-case currency code: BTC, SATS or a fiat code. */
  currency: string;
  expirationMinutes: number;
  metadata: Record<string, unknown>;
  /** JSON of `metadata`, at most MAX_METADATA_BYTES. */
  metadataJson: string;
  /**
   * `checkout.redirectURL`, normalised, when the request has one. It is only well formed here: whether its origin is
   * one the store allows is the Worker's check (redirect-url.ts says why).
   */
  redirect?: { url: string; origin: string; automatically: boolean };
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; message: string };

const DECIMAL = /^(?:0|[1-9]\d{0,15})(?:\.\d{1,8})?$/;
const CURRENCY = /^[A-Za-z]{3,5}$/;
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Clamp a stored store default into the allowed range (CODE-17). */
export function normalizeExpirationMinutes(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_EXPIRATION_MINUTES && value <= MAX_EXPIRATION_MINUTES
    ? value
    : DEFAULT_EXPIRATION_MINUTES;
}

export function parseInvoiceRequest(
  body: unknown,
  defaults: { currency: string; expirationMinutes: number },
): ParseResult<InvoiceRequest> {
  const fail = (message: string): ParseResult<InvoiceRequest> => ({ ok: false, message });
  if (!isPlainObject(body)) return fail('body must be a JSON object');

  let amount: string;
  if (typeof body.amount === 'string') amount = body.amount.trim();
  else if (typeof body.amount === 'number' && Number.isFinite(body.amount)) amount = String(body.amount);
  else return fail('amount is required (decimal string)');
  if (!DECIMAL.test(amount)) return fail('amount must be a plain decimal number with at most 8 decimals');
  if (Number(amount) <= 0) return fail('amount must be positive');

  const currencyIn = body.currency ?? defaults.currency;
  if (typeof currencyIn !== 'string' || !CURRENCY.test(currencyIn)) return fail('currency must be a 3-5 letter code');
  const currency = currencyIn.toUpperCase();

  let expirationMinutes = normalizeExpirationMinutes(defaults.expirationMinutes);
  let redirect: InvoiceRequest['redirect'];
  if (body.checkout !== undefined && body.checkout !== null) {
    if (!isPlainObject(body.checkout)) return fail('checkout must be an object');
    const m = body.checkout.expirationMinutes;
    if (m !== undefined && m !== null) {
      if (typeof m !== 'number' || !Number.isInteger(m) || m < MIN_EXPIRATION_MINUTES || m > MAX_EXPIRATION_MINUTES) {
        return fail(`checkout.expirationMinutes must be an integer from ${MIN_EXPIRATION_MINUTES} to ${MAX_EXPIRATION_MINUTES}`);
      }
      expirationMinutes = m;
    }
    const to = body.checkout.redirectURL;
    const auto = body.checkout.redirectAutomatically;
    if (auto !== undefined && auto !== null && typeof auto !== 'boolean') return fail('checkout.redirectAutomatically must be true or false');
    if (to !== undefined && to !== null) {
      const r = parseRedirectUrl(to);
      if (!r.ok) return fail(r.message);
      redirect = { ...r.value, automatically: auto === true };
    }
  }

  const metadata = body.metadata ?? {};
  if (!isPlainObject(metadata)) return fail('metadata must be an object');
  const metadataJson = JSON.stringify(metadata);
  if (new TextEncoder().encode(metadataJson).length > MAX_METADATA_BYTES) {
    return fail(`metadata must be at most ${MAX_METADATA_BYTES} bytes of JSON`);
  }

  if (currency === 'BTC' || currency === 'SATS') {
    const r = priceInSats(amount, currency);
    if (!r.ok) return fail(r.message);
  }
  return { ok: true, value: { amount, currency, expirationMinutes, metadata, metadataJson, ...(redirect ? { redirect } : {}) } };
}

function btcToSats(amount: string): number | undefined {
  const m = /^(\d+)(?:\.(\d{1,8}))?$/.exec(amount);
  if (!m) return undefined;
  return Number(m[1]) * 100_000_000 + Number((m[2] ?? '').padEnd(8, '0'));
}

/**
 * Convert a validated amount to sats. `rate` is the price of 1 BTC in
 * `currency`, required for fiat. Checks MIN_INVOICE_SATS..MAX_INVOICE_SATS.
 */
export function priceInSats(amount: string, currency: string, rate?: number): ParseResult<number> {
  let sats: number | undefined;
  if (!DECIMAL.test(amount)) return { ok: false, message: 'invalid amount' };
  if (currency === 'BTC') sats = btcToSats(amount);
  else if (currency === 'SATS') sats = /^\d+$/.test(amount) ? Number(amount) : undefined;
  else {
    if (rate === undefined || !Number.isFinite(rate) || rate <= 0) return { ok: false, message: `no rate for ${currency}` };
    sats = Math.ceil((Number(amount) / rate) * 100_000_000);
  }
  if (sats === undefined || !Number.isSafeInteger(sats)) return { ok: false, message: `invalid ${currency} amount` };
  if (sats < MIN_INVOICE_SATS) return { ok: false, message: `amount must be at least ${MIN_INVOICE_SATS} sats` };
  if (sats > MAX_INVOICE_SATS) return { ok: false, message: 'amount exceeds 21 million BTC' };
  return { ok: true, value: sats };
}

/** Sats as a BTC decimal string with 8 decimals. */
export function satsToBtc(sats: number): string {
  const whole = Math.floor(sats / 100_000_000);
  return `${whole}.${String(sats % 100_000_000).padStart(8, '0')}`;
}

/** BIP21 payment URI for an on-chain address and amount. */
export function bip21(address: string, sats: number): string {
  return `bitcoin:${address}?amount=${satsToBtc(sats).replace(/\.?0+$/, '')}`;
}
