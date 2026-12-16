// The two HTML pages of apps/checkout, served by the worker so that every response
// carries the security headers and the deployment's public config (Turnstile site key,
// network). Scripts and styles are static assets served under /static/.
// Deliberately free of imports from the worker's Durable Object modules, so the checkout
// workspace can type-check and test it (it generates dist/_headers from PAGE_HEADERS).

/** The slice of the worker env these pages need (structurally satisfied by `Env`). */
export interface PageEnv {
  NETWORK: string;
  TURNSTILE_SITE_KEY: string;
  ASSETS?: { fetch(request: Request): Promise<Response> } | undefined;
}

/**
 * No inline script or style anywhere; fonts are self-hosted; Turnstile's script and
 * frame are the only third party. The invoice link is a capability, so no referrer is ever sent.
 */
export const PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self' https://challenges.cloudflare.com",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'", // self-hosted Inter, Space Grotesk, JetBrains Mono (apps/checkout/fonts)
  "connect-src 'self' https://challenges.cloudflare.com",
  'frame-src https://challenges.cloudflare.com',
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');

/**
 * HSTS on every answer of the Worker (audit W-12). Two years, no includeSubDomains or preload: the operator's zone
 * may serve other hosts this deployment knows nothing about, and those are set at the zone (docs/deployment.md).
 * Browsers ignore it over plain http, so local development is unaffected.
 */
export const HSTS = 'max-age=63072000';

/** Headers every Worker answer carries, JSON included (app.ts sets them; W-12). */
export const ALWAYS_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Strict-Transport-Security': HSTS,
  'X-Content-Type-Options': 'nosniff',
});

export const PAGE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  ...ALWAYS_HEADERS,
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': PAGE_CSP,
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  // No window opened by or opening these pages shares a browsing context group with them (W-12). Passkeys and the
  // Turnstile frame do not need one.
  'Cross-Origin-Opener-Policy': 'same-origin',
  'X-Robots-Tag': 'noindex, nofollow',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
});

/** The upstream repository: the default answer of `/source` (O-14). */
export const DEFAULT_SOURCE_URL = 'https://github.com/opentill-dev/opentill';

/** Where `/source` sends users: SOURCE_URL when it is an https URL, else the upstream repository. */
export function sourceUrl(env: { SOURCE_URL?: string | undefined }): string {
  const v = env.SOURCE_URL?.trim();
  if (v) {
    try {
      if (new URL(v).protocol === 'https:') return v;
    } catch {
      /* not a URL */
    }
  }
  return DEFAULT_SOURCE_URL;
}

/** Placeholder in the page template's <meta name="opentill-config">. */
const CONFIG_TOKEN = '__OPENTILL_CONFIG__';

const escapeAttr = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Public, non-secret config the page needs. Nothing about stores or invoices. */
export function pageConfig(env: Pick<PageEnv, 'NETWORK' | 'TURNSTILE_SITE_KEY'>): { network: string; turnstileSiteKey: string } {
  return { network: env.NETWORK === 'testnet' ? 'testnet' : 'mainnet', turnstileSiteKey: env.TURNSTILE_SITE_KEY };
}

/** Serve `/<template>` from the assets with the config filled in and the page headers set. */
export async function servePage(env: PageEnv, requestUrl: string, template: 'checkout.html' | 'dashboard.html' | 'shop.html' | 'pay.html'): Promise<Response> {
  const notFound = () => Response.json({ code: 'not-found', message: 'Not found' }, { status: 404 });
  if (!env.ASSETS) return notFound();
  const asset = await env.ASSETS.fetch(new Request(new URL(`/${template}`, requestUrl)));
  if (!asset.ok) return notFound();
  const html = (await asset.text()).replace(CONFIG_TOKEN, escapeAttr(JSON.stringify(pageConfig(env))));
  return new Response(html, { status: 200, headers: PAGE_HEADERS });
}
