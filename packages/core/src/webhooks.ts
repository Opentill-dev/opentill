/**
 * Greenfield-compatible webhook payloads and signatures (audit CODE-13,
 * WH-01, WH-02; ADR 0009).
 *
 * BTCPay signs the raw body: header `BTCPay-Sig: sha256=<hex HMAC-SHA256(
 * UTF8(secret), body)>` (BTCPay Greenfield API docs, webhooks). We send that
 * header unchanged for plugin compatibility, plus `Opentill-Sig` over
 * `timestamp.deliveryId.body` so receivers can reject replays (WH-01).
 */
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import type { GreenfieldEventType } from './invoice-events';

export const BTCPAY_SIG_HEADER = 'BTCPay-Sig';
export const OPENTILL_SIG_HEADER = 'Opentill-Sig';
/**
 * Same format as `Opentill-Sig`, but `t` is the time of this send, not of the event (REV-39). An event
 * retried an hour later keeps its event `t` in `Opentill-Sig`; apply a replay window to this header.
 */
export const OPENTILL_DELIVERY_SIG_HEADER = 'Opentill-Delivery-Sig';
/** Monotonic per-invoice sequence (the invoice state version) of the event. */
export const OPENTILL_SEQUENCE_HEADER = 'Opentill-Sequence';

export function btcpaySignature(secret: string, body: string): string {
  return `sha256=${bytesToHex(hmac(sha256, utf8ToBytes(secret), utf8ToBytes(body)))}`;
}

/** `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<deliveryId>.<body>")>`. */
export function opentillSignature(secret: string, timestamp: number, deliveryId: string, body: string): string {
  const mac = hmac(sha256, utf8ToBytes(secret), utf8ToBytes(`${timestamp}.${deliveryId}.${body}`));
  return `t=${timestamp},v1=${bytesToHex(mac)}`;
}

/**
 * Stable delivery id for one event to one webhook: retries of the same event
 * reuse it, so receivers (and our `webhook_deliveries` table) can dedupe.
 */
export function deliveryIdFor(eventId: string, webhookId: string): string {
  return bytesToHex(sha256(utf8ToBytes(`${eventId}|${webhookId}`))).slice(0, 32);
}

export interface WebhookPayloadInput {
  deliveryId: string;
  webhookId: string;
  type: GreenfieldEventType;
  /** Unix seconds. */
  timestamp: number;
  storeId: string;
  invoiceId: string;
  metadata: Record<string, unknown>;
  /** Event-specific fields (overPaid, manuallyMarked, partiallyPaid, afterExpiration). */
  data: Record<string, boolean>;
  paymentMethodId?: string;
  /** Invoice state version of the event; receivers apply only the highest sequence per invoice (REV-08). */
  sequence?: number;
  /** Set for a merchant redelivery: `deliveryId` is then new and this is the original's id. */
  originalDeliveryId?: string;
}

/** The JSON body, field names as in BTCPay's WebhookInvoice*Event schemas. */
export function webhookBody(p: WebhookPayloadInput): string {
  const body: Record<string, unknown> = {
    deliveryId: p.deliveryId,
    webhookId: p.webhookId,
    originalDeliveryId: p.originalDeliveryId ?? p.deliveryId,
    isRedelivery: p.originalDeliveryId !== undefined,
    type: p.type,
    timestamp: p.timestamp,
    storeId: p.storeId,
    invoiceId: p.invoiceId,
    metadata: p.metadata,
    ...p.data,
  };
  if (p.sequence !== undefined) body.sequence = p.sequence;
  if (p.type === 'InvoiceReceivedPayment' && p.paymentMethodId) body.paymentMethodId = p.paymentMethodId;
  return JSON.stringify(body);
}

/** Whether a webhook subscribed to `events` (JSON array, "*" = all) wants `type`. */
export function webhookWants(eventsJson: string, type: string): boolean {
  try {
    const events = JSON.parse(eventsJson) as unknown;
    return Array.isArray(events) && (events.includes('*') || events.includes(type));
  } catch {
    return false;
  }
}

/** Suffixes (after trailing dots are removed) that never name a public host. */
export const NON_PUBLIC_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.lan',
  '.home.arpa',
  '.intranet',
  '.corp',
  '.private',
] as const;

export interface WebhookUrlOptions {
  /**
   * Ports other than the https default (443) that are accepted. Empty by default: a webhook to
   * `https://example.com:22/` is refused. An operator opts in per deployment (`WEBHOOK_ALLOWED_PORTS`).
   */
  allowedPorts?: readonly number[];
}

/** Longest webhook URL accepted. */
export const MAX_WEBHOOK_URL_LENGTH = 2048;

/** Parse the `WEBHOOK_ALLOWED_PORTS` variable: comma-separated ports 1..65535; anything else is ignored. */
export function parseAllowedPorts(raw: string | undefined): number[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((p) => p.trim())
    .filter((p) => /^\d{1,5}$/.test(p))
    .map(Number)
    .filter((n) => n >= 1 && n <= 65535 && n !== 443);
}

/**
 * Refuse webhook URLs that could reach internal services (WH-02, REV-40): https
 * only, no credentials, no IP literal in any encoding, no local or internal
 * hostnames (a trailing dot does not hide them), and no port other than 443
 * unless the operator allow-listed it.
 *
 * IP literals are refused outright rather than range-checked: the WHATWG URL
 * parser (which Workers and Node use) rewrites decimal (`2130706433`), octal
 * (`0177.0.0.1`), hex (`0x7f.1`) and short (`127.1`) IPv4 forms to dotted
 * quads, IPv6 (including IPv4-mapped `[::ffff:7f00:1]`) keeps its brackets, and
 * a host whose last label is numeric is either one of those or a parse
 * failure. A webhook receiver must be a name, so loopback, private and
 * link-local ranges are covered because no IP is accepted at all.
 *
 * DNS-based rebinding (a public name that resolves to a private address) is not
 * covered here; Workers fetch cannot reach private networks anyway.
 */
export function checkWebhookUrl(raw: string, opts: WebhookUrlOptions = {}): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_WEBHOOK_URL_LENGTH) return 'not a URL';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'not a URL';
  }
  if (url.protocol !== 'https:') return 'webhook URL must use https';
  if (url.username || url.password) return 'webhook URL must not contain credentials';
  if (url.port !== '' && !(opts.allowedPorts ?? []).includes(Number(url.port))) {
    return 'webhook URL must use the default https port';
  }
  // The parser keeps a trailing dot (`localhost.`); the name is the same host.
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (host === '' || host.startsWith('[') || host.includes(':')) return 'webhook URL must use a hostname, not an IP address';
  const lastLabel = host.slice(host.lastIndexOf('.') + 1);
  if (/^(0x[0-9a-f]*|\d+)$/i.test(lastLabel)) return 'webhook URL must use a hostname, not an IP address';
  if (host === 'localhost' || NON_PUBLIC_SUFFIXES.some((s) => host.endsWith(s))) return 'webhook URL must be a public host';
  if (!host.includes('.')) return 'webhook URL must be a public host';
  return undefined;
}

/**
 * Store events (ADR 0011): security alerts about the store's wallet, sent to every enabled webhook that
 * subscribes to them (or to `*`). They carry no invoice. BTCPay-compatible receivers ignore unknown types.
 */
export const STORE_EVENT_TYPES = [
  'StoreWalletConnected',
  'StoreWalletChangeRequested',
  'StoreWalletChangeApproved',
  'StoreWalletChangeCancelled',
  'StoreWalletChangeApplied',
] as const;
export type StoreEventType = (typeof STORE_EVENT_TYPES)[number];

export interface StoreEventPayloadInput {
  deliveryId: string;
  webhookId: string;
  type: StoreEventType;
  /** Unix seconds. */
  timestamp: number;
  storeId: string;
  /** Event fields, e.g. requestId, effectiveAt (unix seconds), oldFirstAddress, newFirstAddress. */
  data: Record<string, string | number | null>;
  originalDeliveryId?: string;
}

/** The JSON body of a store event; same envelope fields as an invoice event, no invoiceId or metadata. */
export function storeEventBody(p: StoreEventPayloadInput): string {
  return JSON.stringify({
    deliveryId: p.deliveryId,
    webhookId: p.webhookId,
    originalDeliveryId: p.originalDeliveryId ?? p.deliveryId,
    isRedelivery: p.originalDeliveryId !== undefined,
    type: p.type,
    timestamp: p.timestamp,
    storeId: p.storeId,
    ...p.data,
  });
}
