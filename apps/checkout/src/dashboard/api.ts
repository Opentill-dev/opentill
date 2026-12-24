// Merchant dashboard client (ADR 0011). Same origin only, signed in with the HttpOnly session cookie: the store
// routes under /session/v1/stores/:storeId are the same handlers as the Greenfield /api/v1 routes, plus the
// session-only wallet, API key and activity routes. Every write carries the CSRF token. Two answers are handled
// here for every screen: 403 step-up-required opens the "confirm it is you" dialog and retries once; 401 means
// the session ended (idle, signed out elsewhere) and sends the page back to sign-in.
import type { GreenfieldAdditionalStatus } from '@opentill/core';

export type MerchantResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; code: string; message: string; retryAfterSeconds?: number; choices?: WalletChoice[] };
export type MerchantError = Extract<MerchantResult<unknown>, { ok: false }>;

export type RunLevel = 'ok' | 'notice' | 'warning' | 'exhausted';
/** `GET .../wallet-gap-limit` once a wallet has issued an address (core RunSummary plus the route's texts). */
export interface PaymentRequestRow {
  id: string;
  title: string;
  description: string;
  amount: string | null;
  currency: string;
  createdAt: number;
  expiresAt: number | null;
  invoices: number;
  status: 'open' | 'closed' | 'expired';
}

export interface ShopConfig {
  slug: string | null;
  currency: string;
  items: Array<{ id: string; name: string; amount: string }>;
  maxItems: number;
}

export interface NotifySettings {
  paid: boolean;
  attention: boolean;
  expired: boolean;
  receipt: boolean;
}

export interface GapLimitRun {
  walletGapLimit: number;
  /** Addresses issued since the last confirmed payment: what the wallet has to scan. */
  run: number;
  nextIndex: number;
  lastUsedIndex: number;
  outstanding: number;
  /** Abandoned (never paid) addresses in the run. Never reused, so they keep counting (ADR 0005). */
  abandoned: number;
  headroom: number;
  canIssue: boolean;
  overLimit: boolean;
  usedPercent: number;
  level: RunLevel;
  suggestedLimit: number;
  advice?: string;
  warning?: string;
}
export type GapLimitResponse = ({ wallet: true } & GapLimitRun) | { wallet: false; walletGapLimit: number };

export interface Delivery {
  id: string;
  invoiceId: string;
  type: string;
  eventId: string;
  sequence: number;
  status: string;
  attempts: number;
  httpStatus: number | null;
  lastError: string | null;
  createdAt: number;
  deliveredAt: number | null;
  redeliveries?: number;
}
export interface DeliveriesResponse {
  counts: Record<string, number>;
  deliveries: Delivery[];
}
export interface RedeliverResponse {
  delivered: boolean;
  httpStatus: number | null;
  error: string | null;
  deliveryId: string;
}

export type GreenfieldStatus = 'New' | 'Processing' | 'Settled' | 'Expired' | 'Invalid';
export interface Invoice {
  id: string;
  storeId?: string;
  status: GreenfieldStatus | string;
  /** The core's own names, so a name the server never sends does not compile. */
  additionalStatus: GreenfieldAdditionalStatus;
  amount: string;
  paidAmount: string;
  currency: string;
  checkoutLink: string;
  createdTime: number;
  expirationTime: number;
  monitoringExpiration?: number;
  metadata: Record<string, unknown>;
  availableStatusesForManualMarking: Array<'Settled' | 'Invalid'>;
  derivationIndex: number | null;
  verificationNote?: string | null;
  /** Only on an invoice created while the store required approval (ADR 0013). */
  approval?: { status: 'pending' | 'approved' | 'declined' | 'expired'; requestedAmount: string | null; decidedTime: number | null };
}

export interface InvoiceApprovalSetting {
  mode: 'off' | 'manual';
  holdHours: number;
  minHoldHours: number;
  maxHoldHours: number;
  defaultHoldHours: number;
  /** Invoices waiting for a decision now. */
  pending: number;
}

export interface InvoicePayment {
  id: string;
  receivedDate: number;
  value: string;
  status: string;
  destination: string;
}
export interface PaymentMethod {
  paymentMethodId: string;
  destination: string | null;
  paymentLink: string | null;
  amount: string;
  due: string;
  totalPaid: string;
  activated: boolean;
  payments: InvoicePayment[];
}

export interface InvoiceQuery {
  status?: GreenfieldStatus[];
  take?: number;
  skip?: number;
  /** Unix seconds. */
  startDate?: number;
  endDate?: number;
  /** Only invoices waiting for the owner's decision. */
  approval?: 'pending';
  /** The shop's own order id (exact match). */
  orderId?: string;
}

export interface StoreLimits {
  maxInvoiceSats: number;
  maxInvoiceSatsCeiling: number;
  defaultMaxInvoiceSats: number;
  requiredConfirmations: number;
  confirmationTiers: Array<{ minSats: number; confirmations: number }>;
  disabled: boolean;
}

/** `GET/PUT .../checkout-redirects`: the sites a shopper may be sent back to after paying. */
export interface CheckoutRedirects {
  origins: string[];
  max: number;
}

export interface Webhook {
  id: string;
  /** The whole URL for an owner; for a viewer only its site, with `urlHidden`. */
  url: string;
  urlHidden?: true;
  enabled: boolean;
  events: string[];
  createdAt: number;
  /** Only in the creation answer, once. */
  secret?: string;
  warning?: string;
}
export interface WebhookInput {
  url?: string;
  events?: string[];
  enabled?: boolean;
}

export interface WalletChoice {
  scriptType: string;
  label: string;
  firstAddress: string;
}
export type WalletPreview =
  | { status: 'ready'; network: string; scriptType: string; firstAddress: string }
  | { status: 'address-type-required'; network: string; choices: WalletChoice[] };

export interface WalletInfo {
  id: string;
  scriptType: string;
  firstAddress: string;
  fingerprint: string;
  origin: string | null;
  createdAt: number;
}
export interface WalletChange {
  id: string;
  status: 'pending' | 'approved';
  requestedAt: number;
  requestedBy: string | null;
  scriptType: string | null;
  newFirstAddress: string | null;
  newFingerprint: string | null;
  oldFirstAddress: string | null;
  challenge: string | null;
  approveBy: number | null;
  approvedAt: number | null;
  approvalMethod: 'signature' | 'email' | null;
  effectiveAt: number | null;
  /** No owner has been reached by email about this request or its approval yet: the change is on hold (LOGIN-04). */
  alertsPending?: boolean;
}
export interface WalletState {
  features: { connect: boolean; change: boolean; email: boolean };
  cooldownHours: number;
  /** How long a change approved by email waits (longer than a signed one, LOGIN-01). */
  emailCooldownHours?: number;
  network: string;
  wallet: WalletInfo | null;
  change: WalletChange | null;
  /** A stored wallet exists but the server could not read it (WALLET_ENC_KEY). */
  problem?: 'unreadable';
}
export interface ApiKey {
  id: string;
  label: string | null;
  permissions: string[];
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
  prefix: string | null;
  createdBy: string | null;
}
export interface ActivityEntry {
  id: number;
  at: number;
  action: string;
  outcome: 'ok' | 'fail';
  actor: string;
  detail: Record<string, unknown>;
}

export interface MerchantApi {
  listInvoices(q: InvoiceQuery): Promise<MerchantResult<Invoice[]>>;
  invoice(invoiceId: string): Promise<MerchantResult<Invoice>>;
  paymentMethods(invoiceId: string): Promise<MerchantResult<PaymentMethod[]>>;
  branding(): Promise<MerchantResult<{ name: string; color: string | null; hasLogo: boolean; maxLogoBytes: number }>>;
  setBranding(body: { color?: string | null; logo?: string | null }): Promise<MerchantResult<{ ok: true }>>;
  createInvoice(body: Record<string, unknown>): Promise<MerchantResult<Invoice>>;
  storeInfo(): Promise<MerchantResult<{ id: string; name: string; defaultCurrency: string }>>;
  markInvoice(invoiceId: string, status: 'Settled' | 'Invalid'): Promise<MerchantResult<Invoice>>;
  /** Approve a held invoice, at `amount` (invoice currency) or, when left out, the amount the shop asked for. */
  approveInvoice(invoiceId: string, amount?: string): Promise<MerchantResult<Invoice>>;
  declineInvoice(invoiceId: string): Promise<MerchantResult<Invoice>>;
  invoiceApproval(): Promise<MerchantResult<InvoiceApprovalSetting>>;
  autoReveal(): Promise<MerchantResult<{ autoReveal: boolean }>>;
  setAutoReveal(value: boolean): Promise<MerchantResult<{ autoReveal: boolean; changed: boolean }>>;
  shop(): Promise<MerchantResult<ShopConfig>>;
  setShop(value: { slug: string | null; items: Array<{ id?: string; name: string; amount: string }> }): Promise<MerchantResult<{ slug: string | null; items: number }>>;
  paymentRequests(): Promise<MerchantResult<{ requests: PaymentRequestRow[]; max: number }>>;
  createPaymentRequest(value: { title: string; description: string; amount: string | null; expiresAt: number | null }): Promise<MerchantResult<{ id: string; link: string }>>;
  closePaymentRequest(id: string): Promise<MerchantResult<{ id: string; status: 'closed' }>>;
  notifications(): Promise<MerchantResult<NotifySettings>>;
  setNotifications(value: NotifySettings): Promise<MerchantResult<NotifySettings>>;
  setInvoiceApproval(mode: 'off' | 'manual', holdHours: number): Promise<MerchantResult<{ mode: 'off' | 'manual'; holdHours: number; changed: boolean }>>;
  gapLimit(): Promise<MerchantResult<GapLimitResponse>>;
  setGapLimit(value: number): Promise<MerchantResult<{ walletGapLimit: number }>>;
  limits(): Promise<MerchantResult<StoreLimits>>;
  setLimits(maxInvoiceSats: number): Promise<MerchantResult<{ maxInvoiceSats: number }>>;
  checkoutRedirects(): Promise<MerchantResult<CheckoutRedirects>>;
  setCheckoutRedirects(origins: string[]): Promise<MerchantResult<CheckoutRedirects>>;
  webhooks(): Promise<MerchantResult<Webhook[]>>;
  createWebhook(input: WebhookInput): Promise<MerchantResult<Webhook>>;
  updateWebhook(webhookId: string, input: WebhookInput): Promise<MerchantResult<Webhook>>;
  deliveries(webhookId: string, status?: string): Promise<MerchantResult<DeliveriesResponse>>;
  redeliver(webhookId: string, deliveryId: string): Promise<MerchantResult<RedeliverResponse>>;
  wallet(): Promise<MerchantResult<WalletState>>;
  walletPreview(descriptor: string, scriptType?: string): Promise<MerchantResult<WalletPreview>>;
  walletConnect(descriptor: string, scriptType: string | undefined, confirmedFirstAddress: string): Promise<MerchantResult<{ connected: true; firstAddress: string }>>;
  walletChange(descriptor: string, scriptType: string | undefined, confirmedFirstAddress: string): Promise<MerchantResult<WalletChange>>;
  walletSign(requestId: string, signature: string): Promise<MerchantResult<WalletChange>>;
  walletEmail(requestId: string): Promise<MerchantResult<{ sent: true; message: string }>>;
  walletCancel(requestId: string): Promise<MerchantResult<{ cancelled: true }>>;
  apiKeys(): Promise<MerchantResult<ApiKey[]>>;
  createApiKey(label: string, permissions: string[]): Promise<MerchantResult<ApiKey & { key: string }>>;
  revokeApiKey(keyId: string): Promise<MerchantResult<{ revoked: true }>>;
  activity(before?: number): Promise<MerchantResult<{ entries: ActivityEntry[]; retentionDays: number }>>;
}

/** The server's answer when the confirming passkey or recovery-code set is younger than the hold (LOGINFIX-01). */
export interface NewFactorHold {
  /** Unix ms: when the factor is old enough. */
  until: number;
  message: string;
}

/** What every request needs from the signed-in page. */
export interface SessionTransport {
  /** The CSRF token of the current session (changes on every rotation). */
  csrf(): string;
  /**
   * 403 step-up-required: confirm (dialog). `strong`: an email link will not do (passkey or recovery code). true = retry the request once.
   * `hold` (403 new-factor-hold): the passkey or recovery codes used are too new for this action; the dialog says until when and
   * asks for an older one (LOGINFIX-01).
   */
  stepUp(strong: boolean, hold?: NewFactorHold): Promise<boolean>;
  /** 401: the session is gone. */
  signedOut(): void;
  /** 403 csrf: the session id rotated (another tab confirmed, or signed in again). Fetch the new token; true = retry. */
  refresh?(): Promise<boolean>;
  fetch?: typeof fetch;
}

export interface MerchantApiOptions extends SessionTransport {
  storeId: () => string;
}

/** Query string for the invoice list (Greenfield names; `status` repeats). */
export function invoiceQueryString(q: InvoiceQuery): string {
  const p = new URLSearchParams();
  for (const s of q.status ?? []) p.append('status', s);
  if (q.take !== undefined) p.set('take', String(q.take));
  if (q.skip) p.set('skip', String(q.skip));
  if (q.startDate !== undefined) p.set('startDate', String(q.startDate));
  if (q.endDate !== undefined) p.set('endDate', String(q.endDate));
  if (q.approval) p.set('approval', q.approval);
  if (q.orderId) p.set('orderId', q.orderId);
  const s = p.toString();
  return s ? `?${s}` : '';
}

/** One same-origin JSON request with the session cookie; the CSRF token on writes; step-up and sign-out handled. */
export function sessionCaller(t: SessionTransport) {
  const doFetch: typeof fetch = t.fetch ?? ((...a) => fetch(...a));
  return async function call<T>(method: string, path: string, body?: unknown, retried = false): Promise<MerchantResult<T>> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (method !== 'GET') headers['X-CSRF-Token'] = t.csrf();
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await doFetch(path, {
        method,
        headers,
        cache: 'no-store',
        credentials: 'same-origin',
        referrerPolicy: 'no-referrer',
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      return { ok: false, status: 0, code: 'network', message: 'Could not reach the service.' };
    }
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const code = typeof json?.code === 'string' ? json.code : 'error';
      if (res.status === 403 && code === 'step-up-required' && !retried) {
        if (await t.stepUp(json?.strong === true)) return call<T>(method, path, body, true);
      }
      if (res.status === 403 && code === 'new-factor-hold' && !retried && typeof json?.holdUntil === 'number') {
        const hold = { until: json.holdUntil, message: typeof json.message === 'string' ? json.message : 'This passkey or recovery code is too new to do this yet.' };
        if (await t.stepUp(true, hold)) return call<T>(method, path, body, true);
      }
      if (res.status === 403 && code === 'csrf' && !retried && t.refresh) {
        if (await t.refresh()) return call<T>(method, path, body, true);
      }
      if (res.status === 401 && code === 'unauthenticated') t.signedOut();
      const retry = Number(res.headers.get('Retry-After'));
      return {
        ok: false,
        status: res.status,
        code,
        message: typeof json?.message === 'string' ? json.message : `Request failed (${res.status}).`,
        ...(Number.isFinite(retry) && retry > 0 ? { retryAfterSeconds: retry } : {}),
        ...(json && Array.isArray(json.choices) ? { choices: json.choices as WalletChoice[] } : {}),
      };
    }
    return { ok: true, value: json as T };
  };
}

export function createMerchantApi(o: MerchantApiOptions): MerchantApi {
  const call = sessionCaller(o);
  const seg = encodeURIComponent;
  const store = () => `/session/v1/stores/${seg(o.storeId())}`;
  const wallet = (descriptor: string, scriptType: string | undefined, confirmedFirstAddress?: string) => ({
    descriptor,
    ...(scriptType ? { scriptType } : {}),
    ...(confirmedFirstAddress ? { confirmedFirstAddress } : {}),
  });
  return {
    listInvoices: (q) => call('GET', `${store()}/invoices${invoiceQueryString(q)}`),
    invoice: (id) => call('GET', `${store()}/invoices/${seg(id)}`),
    paymentMethods: (id) => call('GET', `${store()}/invoices/${seg(id)}/payment-methods`),
    branding: () => call('GET', `${store()}/branding`),
    setBranding: (body) => call('PUT', `${store()}/branding`, body),
    createInvoice: (body) => call('POST', `${store()}/invoices`, body),
    storeInfo: () => call('GET', `${store()}`),
    markInvoice: (id, status) => call('POST', `${store()}/invoices/${seg(id)}/status`, { status }),
    approveInvoice: (id, amount) => call('POST', `${store()}/invoices/${seg(id)}/approve`, amount === undefined ? {} : { amount }),
    declineInvoice: (id) => call('POST', `${store()}/invoices/${seg(id)}/decline`, {}),
    invoiceApproval: () => call('GET', `${store()}/invoice-approval`),
    autoReveal: () => call('GET', `${store()}/auto-reveal`),
    setAutoReveal: (autoReveal) => call('PUT', `${store()}/auto-reveal`, { autoReveal }),
    shop: () => call('GET', `${store()}/shop`),
    setShop: (value) => call('PUT', `${store()}/shop`, value),
    paymentRequests: () => call('GET', `${store()}/payment-requests`),
    createPaymentRequest: (value) => call('POST', `${store()}/payment-requests`, value),
    closePaymentRequest: (id) => call('POST', `${store()}/payment-requests/${id}/close`, {}),
    notifications: () => call('GET', `${store()}/notifications`),
    setNotifications: (value) => call('PUT', `${store()}/notifications`, value),
    setInvoiceApproval: (mode, holdHours) => call('PUT', `${store()}/invoice-approval`, { mode, holdHours }),
    gapLimit: () => call('GET', `${store()}/wallet-gap-limit`),
    setGapLimit: (walletGapLimit) => call('PUT', `${store()}/wallet-gap-limit`, { walletGapLimit }),
    limits: () => call('GET', `${store()}/limits`),
    setLimits: (maxInvoiceSats) => call('PUT', `${store()}/limits`, { maxInvoiceSats }),
    checkoutRedirects: () => call('GET', `${store()}/checkout-redirects`),
    setCheckoutRedirects: (origins) => call('PUT', `${store()}/checkout-redirects`, { origins }),
    webhooks: () => call('GET', `${store()}/webhooks`),
    createWebhook: (input) => call('POST', `${store()}/webhooks`, input),
    updateWebhook: (id, input) => call('PUT', `${store()}/webhooks/${seg(id)}`, input),
    deliveries: (webhookId, status) => call('GET', `${store()}/webhooks/${seg(webhookId)}/deliveries${status ? `?status=${seg(status)}` : ''}`),
    redeliver: (webhookId, deliveryId) => call('POST', `${store()}/webhooks/${seg(webhookId)}/deliveries/${seg(deliveryId)}/redeliver`),
    wallet: () => call('GET', `${store()}/wallet`),
    walletPreview: (d, t) => call('POST', `${store()}/wallet/preview`, wallet(d, t)),
    walletConnect: (d, t, first) => call('POST', `${store()}/wallet/connect`, wallet(d, t, first)),
    walletChange: (d, t, first) => call('POST', `${store()}/wallet/change-request`, wallet(d, t, first)),
    walletSign: (id, signature) => call('POST', `${store()}/wallet/change-request/${seg(id)}/signature`, { signature }),
    walletEmail: (id) => call('POST', `${store()}/wallet/change-request/${seg(id)}/email`, {}),
    walletCancel: (id) => call('POST', `${store()}/wallet/change-request/${seg(id)}/cancel`, {}),
    apiKeys: () => call('GET', `${store()}/api-keys`),
    createApiKey: (label, permissions) => call('POST', `${store()}/api-keys`, { label, permissions }),
    revokeApiKey: (id) => call('DELETE', `${store()}/api-keys/${seg(id)}`),
    activity: (before) => call('GET', `${store()}/activity${before ? `?before=${before}` : ''}`),
  };
}
