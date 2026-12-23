import type { GreenfieldEventType, Network, StoreEventType } from '@opentill/core';
import type { AddressAllocatorObject } from './address-allocator-object';
import type { HeaderChainObject } from './header-chain-object';
import type { InvoiceObject } from './invoice-object';

/** The part of Cloudflare Email Service's `send_email` binding used here (`env.EMAIL.send({ to, from, subject, text })`). */
export interface EmailBinding {
  send(message: { to: string; from: string; subject: string; text: string }): Promise<unknown>;
}

/**
 * One committed invoice event to deliver to the store's webhooks (ADR 0009).
 * `eventId` is stable (`<invoiceId>:<version>:<type>`), so a duplicate send or
 * a queue retry delivers with the same delivery ids and is deduplicated.
 */
export interface WebhookJob {
  eventId: string;
  storeId: string;
  /** Empty for a store event (`kind: 'store'`). */
  invoiceId: string;
  /** Greenfield event type, e.g. InvoiceSettled, or a store event type (StoreWalletChange*). */
  type: GreenfieldEventType | StoreEventType;
  /** Event-specific fields (overPaid, manuallyMarked, partiallyPaid, afterExpiration). */
  data: Record<string, boolean>;
  /** `store` for store events (no invoice); absent for invoice events. */
  kind?: 'store';
  /** Store event fields (wallet change: request id, effective time, first addresses). Strings and numbers only. */
  store?: Record<string, string | number | null>;
  /** Invoice state version that produced the event. */
  version: number;
  /** Unix ms when the transition was committed. */
  timestamp: number;
}

export interface Env {
  DB: D1Database;
  RATES: KVNamespace;
  WEBHOOKS: Queue<WebhookJob>;
  INVOICE: DurableObjectNamespace<InvoiceObject>;
  /** One per store: the only path to a derivation index / address. */
  ALLOCATOR: DurableObjectNamespace<AddressAllocatorObject>;
  /** The shared verified header chain, one instance per network (ADR 0010). */
  HEADER_CHAIN: DurableObjectNamespace<HeaderChainObject>;
  MEMPOOL_URL: string;
  BLOCKSTREAM_URL: string;
  PUBLIC_BASE_URL: string;
  /** The deployment's bitcoin network; wallets for other networks are refused (CODE-09). */
  NETWORK: Network;
  /**
   * Headers the header-chain object fetches per sync run (default 20, max 200). A run costs about
   * 4 + this many subrequests: the Workers free plan allows 50, paid plans 1000 (REV-27).
   */
  HEADER_SYNC_BATCH?: string;
  /**
   * Operator reset of the header chain (ADR 0010, "Recovery"): when this value changes, the object drops its
   * stored headers and re-syncs from the checkpoint. Set only by a deploy; nothing in a request can set it.
   */
  HEADER_CHAIN_RESET?: string;
  /** Comma-separated fiat codes the cron refreshes, e.g. "USD,EUR". */
  RATE_CURRENCIES?: string;
  /**
   * First rate source: any mempool instance with `/api/v1/prices`. Default: MEMPOOL_URL. Set it when MEMPOOL_URL is an
   * Esplora server without a price feed, or fiat invoices are refused once the last rate is 10 minutes old.
   */
  RATES_URL?: string;
  /** Second rate source (Coinbase-style exchange-rates API); default https://api.coinbase.com. */
  COINBASE_URL?: string;
  /** Hours an approved wallet change waits before it takes effect (ADDR-01, ADR 0011); default 72, at least 24. */
  WALLET_CHANGE_COOLDOWN_HOURS: string;
  /**
   * Deployment kill switch for wallet connect and change from the dashboard (ADR 0011). `false`/`0`/`off` turns
   * both off (501). Unset or `true`: on, but only while the sign-in config is complete (SESSION_PEPPER and
   * TURNSTILE_SECRET set; a wallet CHANGE also needs email, for the alerts). See src/auth/config.ts.
   */
  WALLET_CHANGE_REQUESTS_ENABLED?: string;
  /**
   * Whether an owner can add another store from the dashboard (ADR 0018). `false`/`0`/`off`: only the operator creates
   * stores (scripts/provision.mjs). Unset or `true`: on.
   */
  STORE_CREATION_ENABLED?: string;
  /**
   * Hours a new sign-in factor (a passkey just enrolled, a recovery-code set just generated) cannot confirm a wallet
   * change request, its email approval, removing a passkey or generating recovery codes (LOGINFIX-01, ADR 0011).
   * Default 72; a value below 24 or that is not a number is refused (the default is used and the config reports it).
   */
  NEW_FACTOR_HOLD_HOURS?: string;
  /**
   * Secret: base64 of at least 32 random bytes. Keys the HMAC of every session id, email link token, recovery
   * code and the CSRF token. Without it nobody can sign in (the sign-in routes answer 503). Rotating it signs
   * everyone out and voids open email links and recovery codes (users then regenerate codes).
   */
  SESSION_PEPPER?: string;
  /**
   * Optional Cloudflare Email Service binding (`[[send_email]] name = "EMAIL"`) for sign-in links and security
   * alerts. Without it (and outside localhost, where links are logged for development) email sign-in is off and
   * wallet changes cannot be requested. See docs/deployment.md, "Email".
   */
  EMAIL?: EmailBinding;
  /** Sender address for EMAIL, on a domain onboarded to Cloudflare Email Service, e.g. "Opentill <no-reply@pay.example.com>". */
  EMAIL_FROM?: string;
  /** Sign-in routes per client IP (`auth:<route>:<ip>`, namespace 1010). Fails closed. */
  AUTH_RATE_LIMIT_PER_IP?: RateLimit;
  /** Email link requests per email address (`ml:<hash>`, namespace 1011). Fails closed. */
  MAGIC_LINK_RATE_LIMIT_PER_EMAIL?: RateLimit;
  /** Signed-in dashboard requests per user (`user:<userId>`, namespace 1012). Reads fail open, writes closed. */
  SESSION_RATE_LIMIT_PER_USER?: RateLimit;
  /** Wallet preview, connect and change routes per store (`wallet:<storeId>`, namespace 1013). Fails closed. */
  WALLET_RATE_LIMIT_PER_STORE?: RateLimit;
  /** Secret: base64 of a 32-byte AES-256-GCM key for wallet configs and webhook secrets. */
  WALLET_ENC_KEY: string;
  /** Rate limit on invoice creation per API key (`key:<apiKeyId>`); see rate-limit.ts. */
  INVOICE_RATE_LIMIT_PER_KEY?: RateLimit;
  /** Rate limit on invoice creation per store (`store:<storeId>`). */
  INVOICE_RATE_LIMIT_PER_STORE?: RateLimit;
  /** Rate limit on the merchant invoice list per API key (`list:<apiKeyId>`); fails open. */
  INVOICE_LIST_RATE_LIMIT_PER_KEY?: RateLimit;
  /** Rate limit on public checkout address reveals per client IP (`ip:<ip>`). */
  CHECKOUT_RATE_LIMIT_PER_IP?: RateLimit;
  /**
   * Burst brake on public checkout address reveals per store (`reveal:<storeId>`, namespace 1005).
   * Fails closed: a missing or failing binding refuses the reveal (REV-30).
   */
  CHECKOUT_REVEAL_RATE_LIMIT_PER_STORE?: RateLimit;
  /**
   * Hourly reveal budgets (REV-30, ADR 0005), positive integers. Unset: per store half the store's wallet
   * gap limit (at least 10), per shopper (client IP) 5. Raising them weakens the lockout defence.
   */
  REVEAL_BUDGET_PER_STORE_HOUR?: string;
  REVEAL_BUDGET_PER_SHOPPER_HOUR?: string;
  /** Rate limit on public checkout status reads per client IP (`status-ip:<ip>`). */
  CHECKOUT_STATUS_RATE_LIMIT_PER_IP?: RateLimit;
  /** Static assets of the checkout UI (apps/checkout/dist): the page templates and scripts. */
  ASSETS?: Fetcher;
  /** Rate limit on merchant webhook redeliveries per store (`redeliver:<storeId>`). */
  WEBHOOK_REDELIVER_RATE_LIMIT_PER_STORE?: RateLimit;
  /**
   * Global kill switch (REV-36). Any of `1`, `true`, `on`, `yes` (case-insensitive) makes invoice creation and the
   * address reveal answer 503; status reads, the cron and webhook delivery keep working. Set in [vars] and deploy,
   * or in the dashboard (Settings, Variables), see docs/launch-controls.md.
   */
  MAINTENANCE?: string;
  /**
   * Deployment ceiling for a store's invoice cap: bounds changes (default 100,000,000 = 1 BTC) and, when set, every new invoice.
   * A leaked `canmodifystoresettings` key cannot raise a store's cap above it; the operator can in SQL.
   */
  MAX_INVOICE_SATS_CEILING?: string;
  /**
   * Amount-tiered confirmations (REV-36): `minSats:confirmations` pairs, comma separated, e.g.
   * `0:2,1000000:3,10000000:6`. Default is that value. Never lowers a store's own `required_confirmations`.
   */
  CONFIRMATION_TIERS?: string;
  /** Transactions proven per invoice check (default 10, max 50): each costs about 3 requests per source plus one header-chain call (REV-38). Use 3 or less on the free plan. */
  PROOF_TX_BUDGET?: string;
  /** Extra https ports a webhook URL may use, comma separated (REV-40). Default: only 443. */
  WEBHOOK_ALLOWED_PORTS?: string;
  /** Rate limit on webhook create/update/disable per store (`webhook-admin:<storeId>`); fails closed. */
  WEBHOOK_ADMIN_RATE_LIMIT_PER_STORE?: RateLimit;
  /** Rate limit on the `/health/chain`, `/health/webhooks`, `/health/sources` and `/health/config` monitoring routes per client IP (`health:<ip>`, shared); fails open (the answers are cached or free anyway). */
  HEALTH_RATE_LIMIT_PER_IP?: RateLimit;
  /** Rate limit on `GET /api/v1/api-keys/current` per client IP (`key-info:<ip>`); fails open (a read of one row, nothing scarce). */
  API_KEY_INFO_RATE_LIMIT_PER_IP?: RateLimit;
  /** Secret: bearer token that unlocks the detailed `/health/chain` body (REV-42). Unset means the detail is never served. */
  HEALTH_TOKEN?: string;
  /**
   * Optional KV namespace for the shared chain-data cache (REV-34). Only data that a hash or the header chain
   * verifies is stored there (raw transactions, block sizes); see chain-cache.ts. Without it each isolate caches alone.
   */
  CHAIN_CACHE?: KVNamespace;
  /** `1`/`true` turns the chain-data cache and coalescing off (debugging an incident); every check then asks the sources itself. */
  CHAIN_CACHE_DISABLED?: string;
  /** Secret: optional `Header-Name: value` sent with every request to the MEMPOOL_URL source (hosted esplora with an API key). */
  MEMPOOL_AUTH_HEADER?: string;
  /** Secret: same for BLOCKSTREAM_URL. */
  BLOCKSTREAM_AUTH_HEADER?: string;
  /** Public Turnstile site key for browser-facing forms (var). */
  TURNSTILE_SITE_KEY: string;
  /**
   * Var: where users get this deployment's source code (AGPL-3.0 section 13, final audit O-14). `/source` redirects
   * there. Unset means the upstream repository; set it to your own repository if you run a modified version.
   */
  SOURCE_URL?: string;
  /** Secret: Turnstile secret key. Unset means Turnstile-gated routes refuse (fail closed). */
  TURNSTILE_SECRET?: string;
}

/** Associated data binding a wallet ciphertext to its row and field (audit ADDR-03). */
export const walletAad = (storeId: string, walletId: string): string =>
  `${storeId}|wallets.encrypted_config|${walletId}`;

/** Associated data binding a webhook secret ciphertext to its row (WH-03). */
export const webhookSecretAad = (storeId: string, webhookId: string): string =>
  `${storeId}|webhooks.encrypted_secret|${webhookId}`;

export const networkOf = (env: Pick<Env, 'NETWORK'>): Network => (env.NETWORK === 'testnet' ? 'testnet' : 'mainnet');
