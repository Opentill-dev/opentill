// What an owner may save as a payment request (docs/adr/0017-payment-requests.md). Pure, so it is tested without a store.
const AMOUNT = /^\d{1,9}(\.\d{1,8})?$/;
export const MAX_PAYMENT_REQUESTS = 200;
export const PAYMENT_REQUEST_MAX_EXPIRY_MS = 366 * 86_400_000;
const BAD_TEXT = /[\u0000-\u0008\u000b-\u001f\u007f<>]/;

export interface PaymentRequestInput {
  title: string;
  description: string;
  /** null = open amount: the payer types it. */
  amount: string | null;
  expiresAt: number | null;
}

export const isValidAmount = (a: string): boolean => AMOUNT.test(a) && Number(a) > 0;
/** `04.50` as `4.50`: a typed leading zero is harmless, but the invoice request rule (core) refuses it. */
export const withoutLeadingZeros = (a: string): string => a.replace(/^0+(?=\d)/, '');

export function parsePaymentRequest(body: unknown, now: number): { ok: true; value: PaymentRequestInput } | { ok: false; message: string } {
  if (!body || typeof body !== 'object') return { ok: false, message: 'Send { title, description, amount, expiresAt }.' };
  const b = body as { title?: unknown; description?: unknown; amount?: unknown; expiresAt?: unknown };
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  if (title.length < 1 || title.length > 80 || BAD_TEXT.test(title) || /\n/.test(title)) return { ok: false, message: 'A title of 1 to 80 characters is needed, without angle brackets or line breaks.' };
  const description = typeof b.description === 'string' ? b.description.trim() : '';
  if (description.length > 300 || BAD_TEXT.test(description)) return { ok: false, message: 'The description can be up to 300 characters, without angle brackets.' };
  let amount: string | null = null;
  if (b.amount !== null && b.amount !== undefined && b.amount !== '') {
    amount = typeof b.amount === 'string' ? b.amount.trim() : '';
    if (!isValidAmount(amount)) return { ok: false, message: 'The amount must be a number above zero, for example 25.00, or empty to let the payer choose.' };
    amount = withoutLeadingZeros(amount);
  }
  let expiresAt: number | null = null;
  if (b.expiresAt !== null && b.expiresAt !== undefined && b.expiresAt !== '') {
    expiresAt = typeof b.expiresAt === 'number' ? b.expiresAt : NaN;
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + PAYMENT_REQUEST_MAX_EXPIRY_MS) return { ok: false, message: 'The expiry must be a future time within one year.' };
  }
  return { ok: true, value: { title, description, amount, expiresAt } };
}
