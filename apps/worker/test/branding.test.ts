// Store branding on the hosted checkout (plan item 10).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHarness, createInvoice, STORE, type Harness } from './harness';
import { addUser, ownerWithPasskey } from './auth-helpers';
import { parseLogoDataUrl } from '../src/branding';

const session = (p: string) => `/session/v1/stores/${STORE}/${p}`;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const dataUrl = (mime: string, bytes: Uint8Array) => `data:${mime};base64,${btoa(String.fromCharCode(...bytes))}`;
let h: Harness;

beforeEach(async () => {
  h = await createHarness();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const shopper = async (id: string) => (await (await h.request(`/checkout/${id}/status`)).json()) as { branding?: { name: string; color?: string; logo?: boolean } };

describe('parseLogoDataUrl', () => {
  it('accepts a real PNG and refuses SVG, a lying type, and too much data', () => {
    expect(parseLogoDataUrl(dataUrl('image/png', PNG)).ok).toBe(true);
    expect(parseLogoDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=').ok).toBe(false);
    expect(parseLogoDataUrl(dataUrl('image/jpeg', PNG)).ok).toBe(false);
    expect(parseLogoDataUrl(dataUrl('image/png', new Uint8Array(40_000).fill(0x89))).ok).toBe(false);
    expect(parseLogoDataUrl('https://example.com/x.png').ok).toBe(false);
  });
});

describe('branding', () => {
  it('shows only the store name until branding is set, and serves no logo', async () => {
    const id = await createInvoice(h);
    expect((await shopper(id)).branding).toEqual({ name: expect.any(String) });
    expect((await h.request(`/i/${id}/logo`)).status).toBe(404);
  });

  it('an owner sets colour and logo: the shopper status carries them and the logo route serves the bytes safely', async () => {
    const { b } = await ownerWithPasskey(h);
    const put = (json: unknown) => b.fetch(session('branding'), { method: 'PUT', json });
    expect((await put({ color: 'red' })).status).toBe(422);
    expect((await put({ logo: dataUrl('image/png', new Uint8Array([1, 2, 3])) })).status).toBe(422);
    expect((await put({ color: '#AA5500', logo: dataUrl('image/png', PNG) })).status).toBe(200);
    expect(await (await b.fetch(session('branding'))).json()).toMatchObject({ color: '#aa5500', hasLogo: true });
    const id = await createInvoice(h);
    expect((await shopper(id)).branding).toMatchObject({ color: '#aa5500', logo: true });
    const logo = await h.request(`/i/${id}/logo`);
    expect(logo.status).toBe(200);
    expect(logo.headers.get('content-type')).toBe('image/png');
    expect(logo.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await logo.arrayBuffer())).toEqual(PNG);
    expect(h.db.prepare("SELECT outcome FROM audit_log WHERE action = 'branding_changed'").all()).toHaveLength(1);
    expect((await put({ color: null, logo: null })).status).toBe(200);
    expect((await shopper(id)).branding).toEqual({ name: expect.any(String) });
    expect((await h.request(`/i/${id}/logo`)).status).toBe(404);
  });

  it('a viewer and an API key cannot change it', async () => {
    addUser(h, { id: 'u2', email: 'viewer@example.com', store: STORE, role: 'viewer' });
    const v = (await ownerWithPasskey(h, 'viewer@example.com')).b;
    expect((await v.fetch(session('branding'), { method: 'PUT', json: { color: '#112233' } })).status).toBe(403);
    const res = await h.api(`/api/v1/stores/${STORE}/branding`, { method: 'PUT', body: JSON.stringify({ color: '#112233' }) });
    expect(res.status).toBe(403);
  });
});
