import type { ApiError } from './api';
import type { MessageKey } from './i18n';

/**
 * Shopper wording for an API error. The reveal route's 429 `onchain-unavailable` is
 * deliberately generic (REV-24: it must not say why), so the page offers another payment
 * method and says nothing more; so do the not-available answers.
 */
export function messageForError(e: ApiError): MessageKey {
  switch (e.kind) {
    case 'onchain-unavailable': return 'error.onchainUnavailable';
    case 'no-payment-method': return 'error.noPaymentMethod';
    case 'not-payable': return 'error.notPayable';
    case 'rate-limited': return 'error.rateLimited';
    case 'turnstile-unavailable': return 'error.turnstileUnavailable';
    case 'turnstile-required':
    case 'turnstile-failed': return 'error.turnstileFailed';
    case 'address-unavailable': return 'error.addressUnavailable';
    case 'service-unavailable': return 'error.serviceUnavailable';
    case 'network': return 'error.network';
    case 'not-found': return 'notFound.body';
    case 'unexpected': return 'error.generic';
  }
}

/** Errors after which "choose another payment method" is the useful advice. */
export const offersAnotherMethod = (e: ApiError): boolean =>
  e.kind === 'onchain-unavailable' || e.kind === 'no-payment-method' || e.kind === 'service-unavailable';

/**
 * Errors shown as the calm "payments unavailable" card instead of an inline error: the kill switch or a
 * paused store (503 service-unavailable, REV-36), no address can be issued (429 onchain-unavailable, REV-24)
 * or no wallet (409). All say the same generic thing; the shopper never learns which. `retry` is false
 * when trying again cannot help.
 */
export function unavailableKind(e: ApiError): { retry: boolean } | undefined {
  if (e.kind === 'service-unavailable' || e.kind === 'onchain-unavailable') return { retry: true };
  if (e.kind === 'no-payment-method') return { retry: false };
  return undefined;
}
