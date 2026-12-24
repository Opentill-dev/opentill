// The shop page's price list: what an owner may save (docs/adr/0016-shop-page.md). Pure, so it is tested without a store.
import { isValidAmount, withoutLeadingZeros } from './payment-requests';

export const MAX_SHOP_ITEMS = 24;
export const SHOP_RESERVED_SLUGS = new Set(['api', 'admin', 'dashboard', 'checkout', 'static', 'shop', 'session', 'auth', 'health', 'source', 'i']);
const SLUG = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;

export interface ShopItemInput {
  id?: string;
  name: string;
  amount: string;
}
export interface ShopConfig {
  slug: string | null;
  items: ShopItemInput[];
}

export function parseShopConfig(body: unknown): { ok: true; value: ShopConfig } | { ok: false; message: string } {
  if (!body || typeof body !== 'object') return { ok: false, message: 'Send { slug, items }.' };
  const { slug, items } = body as { slug?: unknown; items?: unknown };
  let outSlug: string | null = null;
  if (slug !== null && slug !== undefined && slug !== '') {
    if (typeof slug !== 'string' || !SLUG.test(slug) || slug.includes('--')) return { ok: false, message: 'The web address must be 3 to 40 characters: lowercase letters, digits and single hyphens, not starting or ending with a hyphen.' };
    if (SHOP_RESERVED_SLUGS.has(slug)) return { ok: false, message: 'That web address is reserved. Choose another.' };
    outSlug = slug;
  }
  if (!Array.isArray(items)) return { ok: false, message: 'items must be a list.' };
  if (items.length > MAX_SHOP_ITEMS) return { ok: false, message: `A shop page holds at most ${MAX_SHOP_ITEMS} items.` };
  const out: ShopItemInput[] = [];
  for (const raw of items) {
    const i = raw as { id?: unknown; name?: unknown; amount?: unknown } | null;
    const name = typeof i?.name === 'string' ? i.name.trim() : '';
    if (name.length < 1 || name.length > 60 || /[\u0000-\u001f\u007f<>]/.test(name)) return { ok: false, message: 'Each item needs a name of 1 to 60 characters, without angle brackets or line breaks.' };
    const amount = typeof i?.amount === 'string' ? i.amount.trim() : '';
    if (!isValidAmount(amount)) return { ok: false, message: `The price of "${name}" must be a number above zero, for example 4.50.` };
    const id = typeof i?.id === 'string' && /^[0-9a-f-]{36}$/.test(i.id) ? i.id : undefined;
    out.push({ ...(id ? { id } : {}), name, amount: withoutLeadingZeros(amount) });
  }
  return { ok: true, value: { slug: outSlug, items: out } };
}
