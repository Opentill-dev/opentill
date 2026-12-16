// All user-visible text. English only for now; to add a language, add a catalogue with the
// same keys and select it in `setLocale`. Keys are checked at compile time (MessageKey).

const en = {
  // The product name: this is the only place it is written (BRAND in brand.ts reads it).
  'brand.name': 'Opentill',

  'page.title': 'Pay with bitcoin',
  'page.titleStatus': '{status} - Pay with bitcoin',
  'network.testnet': 'Test network. These coins have no value; do not send real bitcoin.',
  'header.title': 'Bitcoin payment',
  'header.sub': 'Invoice {ref}',

  'loading': 'Loading your invoice…',
  'notFound.title': 'Invoice not found',
  'notFound.body': 'This payment link is not valid. Check the link or go back to the shop and start again.',
  'noInvoiceId.title': 'Invoice not found',
  'loadError.title': 'Could not load this invoice',
  'loadError.body': 'We could not reach the payment service. Retrying automatically.',
  'configError.title': 'This checkout is not set up correctly',
  'configError.body': 'Do not send any payment. Please contact the shop.',

  'amount.label': 'Amount due',
  'amount.fiat': 'Price',
  'amount.btc': 'Amount in BTC',
  'amount.sats': 'Amount in sats',
  'amount.satsValue': '{sats} sats',
  'amount.paid': 'Received so far',
  'amount.remaining': 'Remaining to pay',

  'choose.title': 'Pay with bitcoin',
  'choose.body': 'Getting your payment address ready. This takes a moment.',
  'choose.bodyManual': 'Pay on-chain from any bitcoin wallet. We show the payment address after a quick check that you are not a bot.',
  'choose.point1': 'A fresh address, made for this order only',
  'choose.point2': 'Your payment goes straight to the shop\'s own wallet',
  'choose.button': 'Show payment address',
  'choose.verifying': 'Checking your browser…',
  'choose.retry': 'Try again',
  'choose.checkFailed': 'The check did not complete. Please try again.',

  'pay.title': 'Send this exact amount',
  'pay.step1': 'Scan the QR code with your wallet, or copy the address and amount.',
  'pay.step2': 'Send exactly the amount shown, in one payment if you can.',
  'pay.hint': 'Send exactly this amount, in one payment if you can. Bitcoin payments cannot be reversed: check the address before you send.',
  'pay.qrLabel': 'QR code for the bitcoin payment request. It contains the address and the amount.',
  'pay.address': 'Bitcoin address (fresh for this order)',
  'pay.amount': 'Amount',
  'pay.openWallet': 'Open in wallet',
  'pay.expiresIn': 'Time left to pay',
  'pay.expiresNote': 'The price is locked until the timer ends.',
  'pay.rateNote': 'The price is locked until the timer ends. Your payment goes straight to the shop\'s own wallet.',

  'copy.button': 'Copy',
  'copy.address': 'Copy address',
  'copy.amount': 'Copy amount',
  'copy.link': 'Copy payment link',
  'copy.done': 'Copied',
  'copy.failed': 'Could not copy. Select the text and copy it by hand.',

  'steps.waiting': 'Waiting',
  'steps.mempool': 'In mempool',
  'steps.confirming': 'Confirming',
  'steps.confirmingCount': 'Confirming {confirmations}/{required}',
  'steps.paid': 'Paid',

  'paid.title': 'Paid',
  'paid.body': 'Thanks! The shop has received your payment. You can close this page.',
  'paid.amount': 'Amount',
  'paid.paid': 'Paid',
  'paid.over': 'You sent {extra} sats more than the invoice asked for. The shop received everything that was sent. If you want the difference back, contact the shop and quote this invoice reference.',
  'timer.locked': 'Price locked for {time}',
  'paid.ref': 'Invoice',
  'paid.date': 'Printed',
  'paid.print': 'Print receipt',
  'paid.method': 'Method',
  'paid.methodValue': 'On-chain · {count} confirmations',
  'paid.methodValueOne': 'On-chain · 1 confirmation',

  'unavailable.title': 'Bitcoin payments are unavailable right now',
  'unavailable.body': 'Nothing has been charged. Try again in a little while, or go back to the shop to choose another way to pay.',
  'unavailable.bodyFinal': 'Nothing has been charged. Please go back to the shop to choose another way to pay.',
  'unavailable.retry': 'Try again',

  'status.label': 'Status',
  'status.new.title': 'Waiting for payment',
  'status.new.body': 'This page updates by itself when your payment arrives.',
  'status.seen.title': 'Seen in the mempool',
  'status.seen.body': 'Your payment is on the network and waiting for its first confirmation. Keep this page open or come back later.',
  'status.confirming.title': 'Confirming',
  'status.confirming.body': 'Your payment is being confirmed by the network.',
  'status.confirming.progress': '{confirmations} of {required} confirmations',
  'status.settled.title': 'Paid',
  'return.link': 'Return to {host}',
  'return.note': 'This opens {host}, the address the shop gave us. Nothing is sent from this page.',
  'return.auto': 'Returning to {host} in {seconds} seconds.',
  'return.stay': 'Stay on this page',
  'status.settled.body': 'Your payment has been received and confirmed.',
  'status.underpaid.title': 'Payment received, but not enough',
  'status.underpaid.body': 'We received {paid} sats, which is less than the amount due. Please send the remaining amount to the same address.',
  'status.expired.title': 'This invoice has expired',
  'status.expired.body': 'The time to pay ran out. If you have not sent anything, go back to the shop and start a new payment. Do not send bitcoin to this address.',
  'status.expiredNoReveal.body': 'The time to pay ran out. Go back to the shop and start a new payment.',
  'status.stale.title': 'This page stopped updating',
  'status.stale.body': 'This page has been open a long time and no longer checks the payment. Reload the page to see the current status before you send anything.',
  'status.late.title': 'Payment received after the invoice expired',
  'status.late.body': 'Your payment arrived after the time to pay ended, so it has not been accepted automatically. It is not settled. Please contact the shop and quote your order reference. Do not pay again.',
  'status.partial.title': 'Invoice expired with a partial payment',
  'status.partial.body': 'The invoice expired after we received less than the full amount. It is not settled. Please contact the shop and quote your order reference. Do not pay again.',
  'status.reorged.title': 'Your payment is being reviewed',
  'status.reorged.body': 'The shop is reviewing this payment. You do not need to pay again. Please contact the shop if you have questions and quote your order reference.',
  'status.held.title': 'Waiting for the shop to confirm your order',
  'status.held.body': 'The shop checks each order before it asks for payment. Keep this page open or come back to this link later: the payment details appear here once the shop confirms. Do not send anything yet.',
  'status.declined.title': 'The shop did not accept this order',
  'status.declined.body': 'The shop turned this order down, so there is nothing to pay. Please contact the shop and quote your order reference. Do not send bitcoin for this invoice.',
  'status.invalid.title': 'This payment could not be accepted',
  'status.invalid.body': 'This invoice is no longer valid. Please contact the shop and quote your order reference before sending anything else.',

  'error.onchainUnavailable': 'On-chain payment is temporarily unavailable for this shop. Try again later.',
  'error.noPaymentMethod': 'On-chain payment is not available for this shop.',
  'error.serviceUnavailable': 'Bitcoin payments are paused for the moment. Try again later.',
  'error.addressUnavailable': 'We could not issue a payment address right now. Please try again in a moment.',
  'error.rateLimited': 'Too many requests. Please wait a moment and try again.',
  'error.turnstileUnavailable': 'The bot check is unavailable right now. Please try again in a moment.',
  'error.turnstileFailed': 'The bot check failed. Reload the page and try again.',
  'error.notPayable': 'This invoice can no longer be paid.',
  'error.network': 'Could not reach the payment service. Please check your connection and try again.',
  'error.wrongNetwork': 'The payment details do not match this network, so they are hidden for your safety. Do not send any payment. Please contact the shop.',
  'error.generic': 'Something went wrong. Please try again.',
  'error.anotherMethod': 'Go back to the shop to choose another payment method.',

  'a11y.statusRegion': 'Payment status',
  'a11y.progress': 'Payment progress',
  'a11y.countdown': 'Time left to pay',
  'footer.note': 'Non-custodial checkout by {brand}',

  // Dashboard, wallet gap limit: shown after "Which wallet do you use?".
  'gapWallet.sparrow': 'First set the gap limit to 100 in Sparrow, under Settings > Advanced. Then save it here.',
  'gapWallet.electrum': 'Electrum scans 20 unless you raised it. Enter a higher number only if you have already raised the gap limit in Electrum to at least that number.',
  'gapWallet.nunchuk': 'Nunchuk scans 20 unless you raised it. Enter a higher number only if you have already raised the gap limit in Nunchuk to at least that number.',
  'gapWallet.bluewallet': 'BlueWallet scans 20 and, according to third-party guides, this cannot be changed. Keep 20, even if a higher limit is suggested.',
  'gapWallet.exodus': 'Exodus scans 20 and this cannot be changed. It may not show every payment, so we do not recommend it for shops. Keep 20, even if a higher limit is suggested.',
  'gapWallet.other': 'Enter the gap limit your wallet actually uses. Check the number in the box: payments beyond what your wallet scans will not show in it.',
} as const;

export type MessageKey = keyof typeof en;
type Catalogue = Record<MessageKey, string>;

const catalogues: Record<string, Catalogue> = { en };
let current: Catalogue = en;

export function setLocale(locale: string): void {
  current = catalogues[locale.toLowerCase().split('-')[0]!] ?? en;
}

/** Look up a message and fill `{name}` placeholders. Unknown placeholders stay visible, never empty. */
export function t(key: MessageKey, params: Record<string, string | number> = {}): string {
  return current[key].replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m));
}

export const messageKeys = Object.keys(en) as MessageKey[];
