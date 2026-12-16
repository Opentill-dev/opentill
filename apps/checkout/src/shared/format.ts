// Amount and time formatting. Pure; the locale is a parameter so tests do not depend on the host.

/** 150000 -> "150,000". */
export function formatSats(sats: number, locale?: string): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(sats);
}

/** Fiat or other invoice currency; falls back to "12.50 XYZ" for codes Intl does not know. */
export function formatPrice(amount: string, currency: string, locale?: string): string {
  const n = Number(amount);
  if (!Number.isFinite(n)) return `${amount} ${currency}`;
  if (currency === 'BTC') return `${amount} BTC`;
  if (currency === 'SATS') return `${formatSats(n, locale)} sats`;
  try {
    return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(n);
  } catch {
    return `${amount} ${currency}`;
  }
}

/** The quote is in a currency other than BTC/SATS, so a fiat line is worth showing. */
export const isFiatCurrency = (currency: string): boolean => currency !== 'BTC' && currency !== 'SATS';

/** Seconds left as "14:59" or "1:02:03"; never negative. */
export function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
