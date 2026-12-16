/**
 * BTC exchange rates (audit RATE-01, CODE-13).
 *
 * The cron refreshes rates into KV as `{ rate, sources, fetchedAt }`. Pricing
 * refuses a rate older than MAX_RATE_AGE_MS (fail closed for that currency),
 * and a rate is only stored when at least two independent sources agree within
 * MAX_RATE_SPREAD.
 */

export const MAX_RATE_AGE_MS = 10 * 60_000;
/** Two sources must agree within 2% for a rate to be stored. */
export const MAX_RATE_SPREAD = 0.02;
export const MIN_RATE_SOURCES = 2;

export interface StoredRate {
  /** Price of 1 BTC in the currency. */
  rate: number;
  sources: string[];
  /** Unix ms. */
  fetchedAt: number;
}

export type RateQuotes = Record<string, number>;

const validRate = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 1e12;

/** Parse a KV value; refuse anything malformed, missing a timestamp, or stale. */
export function parseStoredRate(
  raw: string | null,
  now: number,
  maxAgeMs: number = MAX_RATE_AGE_MS,
): { ok: true; value: StoredRate } | { ok: false; message: string } {
  if (raw === null) return { ok: false, message: 'no rate available' };
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return { ok: false, message: 'rate is malformed' };
  }
  if (typeof v !== 'object' || v === null) return { ok: false, message: 'rate has no timestamp' };
  const r = v as Partial<StoredRate>;
  if (!validRate(r.rate) || typeof r.fetchedAt !== 'number' || !Array.isArray(r.sources)) {
    return { ok: false, message: 'rate is malformed' };
  }
  if (r.fetchedAt > now + 60_000) return { ok: false, message: 'rate timestamp is in the future' };
  if (now - r.fetchedAt > maxAgeMs) return { ok: false, message: 'rate is stale' };
  return { ok: true, value: { rate: r.rate, sources: r.sources.map(String), fetchedAt: r.fetchedAt } };
}

/**
 * Combine quotes from several sources for one currency: the median of the
 * valid quotes, only if at least MIN_RATE_SOURCES answered and all are within
 * MAX_RATE_SPREAD of the median.
 */
export function combineRates(
  quotes: Array<{ source: string; rate: number | undefined }>,
  now: number,
  opts: { minSources?: number; maxSpread?: number } = {},
): StoredRate | undefined {
  const minSources = opts.minSources ?? MIN_RATE_SOURCES;
  const maxSpread = opts.maxSpread ?? MAX_RATE_SPREAD;
  const valid = quotes.filter((q): q is { source: string; rate: number } => validRate(q.rate));
  if (valid.length < minSources) return undefined;
  const sorted = valid.map((q) => q.rate).sort((a, b) => a - b);
  const mid = sorted.length / 2;
  const median = sorted.length % 2 ? sorted[Math.floor(mid)]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  if (valid.some((q) => Math.abs(q.rate - median) / median > maxSpread)) return undefined;
  return { rate: median, sources: valid.map((q) => q.source), fetchedAt: now };
}

/** mempool.space `/api/v1/prices`: `{ time, USD: 98000, EUR: ... }`. */
export function parseMempoolPrices(json: unknown): RateQuotes {
  const out: RateQuotes = {};
  if (typeof json !== 'object' || json === null) return out;
  for (const [k, v] of Object.entries(json)) {
    if (/^[A-Z]{3}$/.test(k) && validRate(v)) out[k] = v;
  }
  return out;
}

/** Coinbase `/v2/exchange-rates?currency=BTC`: `{ data: { currency: 'BTC', rates: { USD: '98000.1' } } }`. */
export function parseCoinbaseRates(json: unknown): RateQuotes {
  const out: RateQuotes = {};
  const data = (json as { data?: { currency?: unknown; rates?: unknown } } | null)?.data;
  if (!data || data.currency !== 'BTC' || typeof data.rates !== 'object' || data.rates === null) return out;
  for (const [k, v] of Object.entries(data.rates)) {
    const n = typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? Number(v) : NaN;
    if (/^[A-Z]{3}$/.test(k) && validRate(n)) out[k] = n;
  }
  return out;
}
