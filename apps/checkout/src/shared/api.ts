// Client for the worker's public checkout routes. Same origin only.
import { parseShopperStatus, type ShopperStatus } from './status';

export type ApiError =
  | { kind: 'not-found' }
  | { kind: 'rate-limited'; retryAfterMs: number | undefined }
  | { kind: 'onchain-unavailable' } // 429, generic on purpose (REV-24)
  | { kind: 'no-payment-method' } // 409
  | { kind: 'not-payable' } // 409
  | { kind: 'turnstile-required' | 'turnstile-failed' | 'turnstile-unavailable' }
  | { kind: 'address-unavailable' } // 503
  | { kind: 'service-unavailable' } // 503: kill switch or paused store (REV-36), generic on purpose
  | { kind: 'network' }
  | { kind: 'unexpected'; status: number };

export type Result<T> = { ok: true; value: T } | { ok: false; error: ApiError };

export interface RevealedPayment {
  address: string;
  amountSats: number;
  dueSats: number;
  bip21: string;
  expiresAt: number;
}

const retryAfter = (res: Response): number | undefined => {
  const n = Number(res.headers.get('Retry-After'));
  return Number.isFinite(n) && n > 0 ? Math.min(n, 600) * 1000 : undefined;
};

async function code(res: Response): Promise<string | undefined> {
  const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
  return typeof body?.code === 'string' ? body.code : undefined;
}

export interface Api {
  status(invoiceId: string, signal?: AbortSignal): Promise<Result<ShopperStatus>>;
  reveal(invoiceId: string, turnstileToken: string): Promise<Result<RevealedPayment>>;
}

export function createApi(fetchImpl: typeof fetch = (...a) => fetch(...a)): Api {
  return {
    async status(invoiceId, signal) {
      let res: Response;
      try {
        res = await fetchImpl(`/checkout/${encodeURIComponent(invoiceId)}/status`, { headers: { accept: 'application/json' }, cache: 'no-store', credentials: 'omit', ...(signal ? { signal } : {}) });
      } catch {
        return { ok: false, error: { kind: 'network' } };
      }
      if (res.status === 404) return { ok: false, error: { kind: 'not-found' } };
      if (res.status === 429) return { ok: false, error: { kind: 'rate-limited', retryAfterMs: retryAfter(res) } };
      if (!res.ok) return { ok: false, error: { kind: 'unexpected', status: res.status } };
      const parsed = parseShopperStatus(await res.json().catch(() => null));
      return parsed ? { ok: true, value: parsed } : { ok: false, error: { kind: 'unexpected', status: res.status } };
    },

    async reveal(invoiceId, turnstileToken) {
      let res: Response;
      try {
        res = await fetchImpl(`/checkout/${encodeURIComponent(invoiceId)}/onchain`, {
          method: 'POST',
          headers: { accept: 'application/json', 'cf-turnstile-response': turnstileToken },
          cache: 'no-store',
          credentials: 'omit',
        });
      } catch {
        return { ok: false, error: { kind: 'network' } };
      }
      if (res.ok) {
        const b = (await res.json().catch(() => null)) as Partial<RevealedPayment> | null;
        if (
          b && typeof b.address === 'string' && typeof b.bip21 === 'string' && Number.isSafeInteger(b.amountSats) &&
          Number.isSafeInteger(b.dueSats) && Number.isSafeInteger(b.expiresAt)
        ) {
          return { ok: true, value: { address: b.address, bip21: b.bip21, amountSats: b.amountSats!, dueSats: b.dueSats!, expiresAt: b.expiresAt! } };
        }
        return { ok: false, error: { kind: 'unexpected', status: res.status } };
      }
      const c = await code(res);
      switch (res.status) {
        case 404: return { ok: false, error: { kind: 'not-found' } };
        case 429:
          return c === 'onchain-unavailable'
            ? { ok: false, error: { kind: 'onchain-unavailable' } }
            : { ok: false, error: { kind: 'rate-limited', retryAfterMs: retryAfter(res) } };
        case 409:
          return { ok: false, error: { kind: c === 'invoice-not-payable' ? 'not-payable' : 'no-payment-method' } };
        case 403:
          return { ok: false, error: { kind: c === 'turnstile-required' ? 'turnstile-required' : 'turnstile-failed' } };
        case 503:
          return { ok: false, error: { kind: c === 'turnstile-unavailable' ? 'turnstile-unavailable' : c === 'service-unavailable' ? 'service-unavailable' : 'address-unavailable' } };
        default:
          return { ok: false, error: { kind: 'unexpected', status: res.status } };
      }
    },
  };
}
