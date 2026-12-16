// A stand-in for the worker, for looking at the pages in a real browser (scripts/screenshots.mjs).
// It serves the built pages with the worker's REAL security headers and answers the two checkout
// routes from a scenario that can be switched with GET /__scenario/<name>. Not used in production.
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PAGE_HEADERS, pageConfig } from '../../worker/src/pages';

export const INVOICE = '3f0c1d2e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
export const ADDRESS = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';
const TYPES: Record<string, string> = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.txt': 'text/plain' };

export type Scenario = 'stepup' | 'wallet-ready' | 'wallet-choices' | 'wallet-connected' | 'wallet-pending' | 'wallet-alerts-pending' | 'wallet-cooldown' | 'new-factor' | 'not-me' | 'signed-out' | 'first-run' | 'viewer' | 'new' | 'seen' | 'confirming' | 'settled' | 'settled-return' | 'underpaid' | 'expired' | 'late' | 'partial' | 'reorged' | 'invalid' | 'held' | 'declined' | 'branded' | 'unavailable' | 'maintenance';

export function startPreview(dist: string, network: 'mainnet' | 'testnet' = 'mainnet'): Promise<{ url: string; server: Server; set(s: Scenario): void }> {
  let scenario: Scenario = 'new';
  const config = JSON.stringify(pageConfig({ NETWORK: network, TURNSTILE_SITE_KEY: '1x00000000000000000000AA' }));
  const attr = config.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  const status = () => {
    const now = Math.floor(Date.now() / 1000);
    const o = {
      invoiceId: INVOICE, status: 'New', amount: '49.90', currency: 'USD', amountSats: 52_800, paidSats: 0, dueSats: 52_800,
      confirmations: 0, requiredConfirmations: 3, expiresAt: now + 14 * 60 + 32, now, addressAssigned: false,
      paidLate: false, paidPartial: false, paymentReorged: false,
    };
    const paid = { paidSats: 52_800, dueSats: 0, addressAssigned: true };
    switch (scenario) {
      case 'seen': Object.assign(o, paid, { status: 'Seen' }); break;
      case 'confirming': Object.assign(o, paid, { status: 'Confirming', confirmations: 1 }); break;
      case 'settled': Object.assign(o, paid, { status: 'Settled', confirmations: 3 }); break;
      case 'settled-return': Object.assign(o, paid, { status: 'Settled', confirmations: 3, returnTo: { url: 'https://shop.example.com/orders/1042/thanks', host: 'shop.example.com', automatically: false } }); break;
      case 'underpaid': Object.assign(o, { status: 'Underpaid', paidSats: 20_000, dueSats: 32_800, addressAssigned: true }); break;
      case 'expired': Object.assign(o, { status: 'Expired', expiresAt: now - 60 }); break;
      case 'late': Object.assign(o, paid, { status: 'Expired', expiresAt: now - 600, paidLate: true }); break;
      case 'partial': Object.assign(o, { status: 'Expired', expiresAt: now - 600, paidSats: 20_000, dueSats: 32_800, paidPartial: true, addressAssigned: true }); break;
      case 'reorged': Object.assign(o, paid, { status: 'Expired', paymentReorged: true }); break;
      case 'invalid': Object.assign(o, { status: 'Invalid' }); break;
      case 'held': Object.assign(o, { approval: 'pending', amountSats: 0, dueSats: 0, expiresAt: now + 71 * 3600 }); break;
      case 'branded': Object.assign(o, { branding: { name: 'Corner Shop', color: '#c85a14', logo: true } }); break;
      case 'declined': Object.assign(o, { status: 'Invalid', approval: 'declined' }); break;
    }
    const sats = (n: number) => `${Math.floor(n / 1e8)}.${String(n % 1e8).padStart(8, '0')}`;
    return { ...o, amountBtc: sats(o.amountSats), dueBtc: sats(o.dueSats) };
  };
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const send = (code: number, body: string | Buffer, headers: Record<string, string> = {}) => {
      res.writeHead(code, { 'Cache-Control': 'no-store', ...headers });
      res.end(body);
    };
    const json = (code: number, body: unknown) => send(code, JSON.stringify(body), { 'Content-Type': 'application/json' });
    const sc = /^\/__scenario\/(\w+)$/.exec(path);
    if (sc) {
      scenario = sc[1] as Scenario;
      return send(200, 'ok');
    }
    if (path === `/i/${INVOICE}/logo`) return send(200, Buffer.from(LOGO_PNG, 'base64'), { 'Content-Type': 'image/png', 'X-Content-Type-Options': 'nosniff' });
    if (path === '/shop/corner-shop/items') {
      return json(200, { name: 'Corner Shop', currency: 'USD', color: '#c85a14', items: [
        { id: 'a1', name: 'Flat white', amount: '4.50' }, { id: 'a2', name: 'Almond croissant', amount: '3.80' },
        { id: 'a3', name: 'Beans, 250 g', amount: '12.00' }, { id: 'a4', name: 'Gift card', amount: '25.00' } ] });
    }
    if (/^\/pay\/[0-9a-f-]{36}\/info$/.test(path)) {
      return json(200, { title: 'Deposit for order 1042', description: 'Custom oak shelf, 50% up front.', amount: path.includes('f0000000-0000-4000-8000-000000000002') ? null : '120.00', currency: 'USD', status: 'open', storeName: 'Corner Shop', color: '#c85a14' });
    }
    if (path.startsWith('/i/') || path === '/dashboard' || path.startsWith('/shop/') || path.startsWith('/pay/')) {
      const html = readFileSync(join(dist, path === '/dashboard' ? 'dashboard.html' : path.startsWith('/shop/') ? 'shop.html' : path.startsWith('/pay/') ? 'pay.html' : 'checkout.html'), 'utf8').replace('__OPENTILL_CONFIG__', attr);
      return send(200, html, PAGE_HEADERS as Record<string, string>);
    }
    if (path.startsWith('/static/')) {
      const ext = path.slice(path.lastIndexOf('.'));
      try {
        return send(200, readFileSync(join(dist, path.replace(/\.\./g, ''))), { 'Content-Type': TYPES[ext] ?? 'text/plain' });
      } catch {
        return send(404, 'nope');
      }
    }
    if (path === `/checkout/${INVOICE}/status`) return json(200, status());
    if (path === `/checkout/${INVOICE}/onchain` && req.method === 'POST') {
      if (scenario === 'maintenance') return json(503, { code: 'service-unavailable', message: 'The service is temporarily unavailable. Try again later.' });
      if (scenario === 'unavailable') return json(429, { code: 'onchain-unavailable', message: 'On-chain payment is temporarily unavailable for this store. Try again later or use another payment method.' });
      const s = status();
      const amount = (s.dueSats / 1e8).toFixed(8).replace(/\.?0+$/, '');
      return json(200, { invoiceId: INVOICE, address: ADDRESS, amountSats: s.amountSats, dueSats: s.dueSats, bip21: `bitcoin:${ADDRESS}?amount=${amount}`, expiresAt: s.expiresAt });
    }
    if (path.startsWith('/auth/') || path.startsWith('/account/')) return account(path, req.method ?? 'GET', scenario, json);
    if (path.endsWith('/wallet/preview')) {
      if (scenario === 'wallet-choices') {
        return json(200, { status: 'address-type-required', network: 'mainnet', choices: [
          { scriptType: 'p2wpkh', label: 'Native SegWit (bc1q...)', firstAddress: WALLET_FIRST },
          { scriptType: 'p2sh-p2wpkh', label: 'Nested SegWit (3...)', firstAddress: '37VucYSaXLCAsxYyAPfbSi9eh4iEcbShgf' },
          { scriptType: 'p2tr', label: 'Taproot (bc1p...)', firstAddress: 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr' },
        ] });
      }
      return json(200, { status: 'ready', network: 'mainnet', scriptType: 'p2wpkh', firstAddress: scenario === 'wallet-connected' ? NEW_FIRST : WALLET_FIRST });
    }
    if (path.endsWith('/wallet')) return json(200, walletState(scenario));
    if (scenario === 'new-factor' && req.method === 'POST' && path.endsWith('/wallet/change-request')) {
      return json(403, { code: 'new-factor-hold', holdUntil: Date.now() + 40 * 3_600_000, holdHours: 72, message: 'The passkey or recovery codes you confirmed with are less than 72 hours old, so they cannot do this yet (a new sign-in factor is held for 72 hours, in case it was added by someone else). Confirm with an older passkey or recovery code, or try again after 2026-12-05 06:21:00 UTC.' });
    }
    if (scenario === 'stepup' && req.method === 'POST' && path.endsWith('/api-keys')) return json(403, { code: 'step-up-required', strong: true, message: 'Confirm it is you with a passkey or a recovery code to continue.' });
    if (path.startsWith('/session/v1/')) return merchant(path.replace('/session/v1/', '/api/v1/'), req.method ?? 'GET', json);
    return json(404, { code: 'not-found', message: 'Not found' });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as { port: number };
    resolve({ url: `http://127.0.0.1:${port}`, server, set: (s) => void (scenario = s) });
  }));
}

// --- Merchant API stand-in (dashboard screenshots). Sample data only. -------------------------------------------
const WALLET_FIRST = 'bc1qxmp4w5h8e9kd2s7hfw3n6c0r4tq8zv2ju8rq';
const NEW_FIRST = 'bc1q7m3vk9d2c8qpz5w0yfr3l6ah4n8xetu5j2sg9e';
const NOW_MS = Date.UTC(2026, 11, 3, 14, 21);
const session = (scenario: Scenario) => ({
  authenticated: true, user: { id: 'u1', email: 'maria@cornershop.example' }, method: scenario === 'first-run' ? 'magic-link' : 'passkey', csrfToken: 'preview-csrf',
  stepUpUntil: Date.now() + 300_000, stepUpStrong: scenario !== 'first-run', expiresAt: Date.now() + 12 * 3_600_000, passkeys: scenario === 'first-run' ? 0 : 2, recoveryCodesLeft: 8,
  stores: [{ id: 'store-1', name: 'Corner Shop', role: scenario === 'viewer' ? 'viewer' : 'owner' }, { id: 'store-2', name: 'Market Stall', role: 'viewer' }],
  features: { email: true, walletConnect: true, walletChange: true },
  ...(scenario === 'new-factor' ? { newFactorHoldUntil: Date.now() + 40 * 3_600_000, newFactorHoldHours: 72 } : {}),
});
const CHALLENGE = `Opentill wallet change | host pay.example.com | store store-1 | new first address ${NEW_FIRST} | new wallet 9f8e7d6c5b4a3921 | request 6d1f0c2a-8b47-4e5d-9a31-27c4f0e8b915 | valid until 2026-12-04T14:21:00Z`;
function walletState(scenario: Scenario) {
  const wallet = { id: 'w1', scriptType: 'p2wpkh', firstAddress: WALLET_FIRST, fingerprint: '1a2b3c4d5e6f7a8b', origin: "a1b2c3d4/84'/0'/0'", createdAt: NOW_MS - 40 * 86_400_000 };
  const base = { features: { connect: true, change: true, email: true }, cooldownHours: 72, emailCooldownHours: 168, network: 'mainnet' };
  const change = { id: '6d1f0c2a-8b47-4e5d-9a31-27c4f0e8b915', requestedAt: Date.now() - 600_000, requestedBy: 'maria@cornershop.example', scriptType: 'p2wpkh', newFirstAddress: NEW_FIRST, newFingerprint: '9f8e7d6c5b4a3921', oldFirstAddress: WALLET_FIRST };
  if (scenario === 'wallet-pending') return { ...base, wallet, change: { ...change, status: 'pending', challenge: CHALLENGE, approveBy: Date.now() + 86_400_000 - 600_000, approvedAt: null, approvalMethod: null, effectiveAt: null } };
  if (scenario === 'wallet-alerts-pending') return { ...base, wallet, change: { ...change, status: 'approved', challenge: null, approveBy: null, approvedAt: Date.now() - 300_000, approvalMethod: 'signature', effectiveAt: Date.now() + 71 * 3_600_000 + 55 * 60_000, alertsPending: true } };
  if (scenario === 'wallet-cooldown' || scenario === 'viewer') return { ...base, wallet, change: { ...change, status: 'approved', challenge: null, approveBy: null, approvedAt: Date.now() - 300_000, approvalMethod: 'signature', effectiveAt: Date.now() + 71 * 3_600_000 + 55 * 60_000 } };
  if (scenario === 'wallet-connected' || scenario === 'new-factor') return { ...base, wallet, change: null };
  return { ...base, wallet: null, change: null };
}
const UA_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const UA_PHONE = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
function account(path: string, method: string, scenario: Scenario, json: (code: number, body: unknown) => void): void {
  if (path === '/auth/session') return json(200, scenario === 'signed-out' || scenario === 'not-me' ? { authenticated: false, signIn: true, email: true } : session(scenario));
  if (path === '/auth/not-me' && method === 'POST') return json(200, { done: true, passkeysRemoved: 1, recoveryCodesRemoved: 0, sessionsEnded: 2, changesCancelled: 1 });
  if (path === '/auth/magic-link') return json(202, { sent: true, message: 'If an account exists for that address, a sign-in link is on its way. It works once, for 15 minutes, in this browser only.' });
  if (path === '/account/passkeys') {
    return json(200, { canRemoveLast: true, passkeys: [
      { id: 'p1', name: 'MacBook Air (Touch ID)', createdAt: NOW_MS - 40 * 86_400_000, lastUsedAt: NOW_MS - 3_600_000, backedUp: true },
      { id: 'p2', name: 'YubiKey 5C', createdAt: NOW_MS - 12 * 86_400_000, lastUsedAt: null, backedUp: false },
    ] });
  }
  if (path === '/account/recovery-codes' && method === 'POST') {
    return json(201, { codes: ['k7m2p-x9q4r', 'b3n8t-w2z6c', 'h5v9d-q7m3k', 'r2x6p-n8b4t', 'z9c3w-k5h7m', 'p4t8n-v2r6x', 'w6k2z-c9d3q', 'm8q4h-t3x7b', 'd2r7v-p6n9w', 't5b3k-z8m2c'], message: 'Store these codes somewhere safe. Each works once, in place of a passkey, to confirm a sensitive change. They are not shown again.' });
  }
  if (path === '/account/recovery-codes') return json(200, { remaining: 8, generatedAt: NOW_MS - 40 * 86_400_000 });
  if (path === '/account/sessions') {
    return json(200, { sessions: [
      { id: 'sa', current: true, method: 'passkey', createdAt: NOW_MS - 1_800_000, lastSeenAt: NOW_MS, expiresAt: NOW_MS + 9 * 3_600_000, userAgent: UA_MAC },
      { id: 'sb', current: false, method: 'magic-link', createdAt: NOW_MS - 5 * 3_600_000, lastSeenAt: NOW_MS - 20 * 60_000, expiresAt: NOW_MS + 7 * 3_600_000, userAgent: UA_PHONE },
    ] });
  }
  return json(404, { code: 'not-found', message: 'Not found' });
}
const T = Math.floor(Date.UTC(2026, 11, 3, 14, 21) / 1000);
const H = 3600;
const sample: Array<[string, number, string, string, string, string]> = [
  // id prefix, created, amount (EUR), status, additionalStatus, paid BTC
  ['4c9e1a07', T, '42.50', 'New', 'None', '0.00000000'],
  ['b81f3d22', T - 3 * H, '9.80', 'Settled', 'None', '0.00011280'],
  ['e0a4c5f9', T - 24 * H - 31 * 60, '18.00', 'Expired', 'None', '0.00000000'],
  ['7d2b90c4', T - 29 * H, '64.00', 'Processing', 'None', '0.00073670'],
  ['19f6e3ab', T - 45 * H, '120.00', 'New', 'PaidPartial', '0.00110500'],
  ['a3c8d1e6', T - 52 * H, '27.40', 'Expired', 'PaidLate', '0.00031540'],
  ['5be27f80', T - 68 * H, '15.20', 'Settled', 'None', '0.00017500'],
  ['c6d0a94b', T - 74 * H, '42.50', 'Settled', 'PaidOver', '0.00049000'],
  ['0f8a3e5d', T - 89 * H, '33.00', 'Invalid', 'None', '0.00000000'],
];
const LOGO_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAABRklEQVR4nO3aQZLCMAxEUR+C03FibgV7KrGlVreUyEmxdv83zBQDZHxvfo3qgOjFB3zer8mDPscBzKOlmBAA6+ZKQAArPc5wAxTpEYYPoK4HDFZATjrAMAHy6+2GNaCq3mhYAGrrLYYZoDzdYjgFEIelBiFAd9oaoNgTGQ4Aup+W4mQ+4KxedPg/QFqvmGACLPX0lSE6N83AAXjriXMEAFbPWhzEs0oMIUC8Pj6NA1j1wXUQwK2PBIyL1MMZboCuHivxAdT1QIwDkFPv7bECMutdSdsAbv8r1OGPOMfgLenyQnYFAxaw6z9zXENkutEbmhJDfPF5U48aWFu9PtgKHm00cCfafbgb35gYFCd3/IJDsad7Vvt+yccaltYvABcxzAu732pQa7C07XG7TTLDlbTZLWdSBlay622XFAll+rn1uPq6PeAHmmJ2ZP3WXssAAAAASUVORK5CYII=';
const uuid = (p: string) => `${p}-${p.slice(0, 4)}-4${p.slice(1, 4)}-8${p.slice(5, 8)}-${p}${p.slice(0, 4)}`;
const invoices = sample.map(([p, created, amount, status, additionalStatus, paid], i) => ({
  id: uuid(p), storeId: 'store-1', amount, currency: 'EUR', paidAmount: paid, status, additionalStatus, type: 'Standard',
  checkoutLink: `https://pay.example.com/i/${uuid(p)}`, createdTime: created, expirationTime: created + 15 * 60, monitoringExpiration: created + 3 * H,
  archived: false, metadata: { orderId: `#${1049 - i}`, ...(i === 4 ? { note: 'Wholesale order' } : {}) },
  availableStatusesForManualMarking: status === 'Expired' ? ['Settled', 'Invalid'] : [], derivationIndex: status === 'New' && i === 0 ? null : 40 - i,
  verificationNote: null,
}));

function merchant(path: string, method: string, json: (code: number, body: unknown) => void): void {
  const m = /^\/api\/v1\/stores\/[^/]+(\/.*)$/.exec(path);
  const rest = m?.[1] ?? '';
  if (rest === '') return json(200, { id: 'store-1', name: 'Corner Shop', defaultCurrency: 'EUR' });
  if (rest === '/shop') return json(200, { slug: 'corner-shop', currency: 'USD', maxItems: 24, items: [{ id: 'a1', name: 'Flat white', amount: '4.50' }, { id: 'a2', name: 'Almond croissant', amount: '3.80' }, { id: 'a3', name: 'Beans, 250 g', amount: '12.00' }] });
  if (rest === '/payment-requests') return json(200, { max: 200, requests: [{ id: 'f0000000-0000-4000-8000-000000000001', title: 'Deposit for order 1042', description: '', amount: '120.00', currency: 'USD', createdAt: NOW_MS - 86_400_000, expiresAt: NOW_MS + 6 * 86_400_000, invoices: 1, status: 'open' }, { id: 'f0000000-0000-4000-8000-000000000002', title: 'Tip jar', description: '', amount: null, currency: 'USD', createdAt: NOW_MS - 5 * 86_400_000, expiresAt: null, invoices: 14, status: 'open' }] });
  if (rest === '/branding') return json(200, { name: 'Corner Shop', color: '#c85a14', hasLogo: true, maxLogoBytes: 32768 });
  if (rest === '/auto-reveal') return json(200, { autoReveal: false });
  if (rest === '/invoices' && method === 'POST') {
    const id = uuid('7a1c9e55');
    return json(200, { ...invoices[0], id, amount: '25.00', currency: 'EUR', status: 'New', checkoutLink: `https://pay.example.com/i/${id}`, metadata: { orderId: 'A-2041', itemDesc: 'Gift card' } });
  }
  if (rest === '/invoices') return json(200, invoices);
  const inv = /^\/invoices\/([^/]+)(\/payment-methods)?$/.exec(rest);
  if (inv) {
    const found = invoices.find((i) => i.id === inv[1]);
    if (!found) return json(404, { code: 'invoice-not-found', message: 'Invoice not found' });
    if (!inv[2]) return json(200, found);
    const addr = found.derivationIndex === null ? null : 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';
    return json(200, [{ paymentMethodId: 'BTC-CHAIN', destination: addr, paymentLink: null, amount: '0.00031540', due: '0.00000000', totalPaid: found.paidAmount, activated: addr !== null,
      payments: Number(found.paidAmount) > 0 ? [{ id: `${'3f9a'.padEnd(60, '7')}c21e-0`, receivedDate: found.createdTime + 1200, value: found.paidAmount, fee: '0.00000000', status: 'Settled', destination: addr }] : [] }]);
  }
  if (rest === '/wallet-gap-limit') {
    if (method === 'PUT') return json(200, { walletGapLimit: 40 });
    return json(200, { wallet: true, walletGapLimit: 20, run: 13, nextIndex: 41, lastUsedIndex: 27, outstanding: 4, abandoned: 9, headroom: 7, canIssue: true, overLimit: false, usedPercent: 65, level: 'notice', suggestedLimit: 40,
      advice: '65% of the wallet gap limit is in use (13 of 20 addresses since the last confirmed payment, 9 of them abandoned and never reused). Raise the gap limit in your wallet to 40 first, then set it here.' });
  }
  if (rest === '/invoice-approval') {
    return json(200, { mode: 'manual', holdHours: 72, minHoldHours: 1, maxHoldHours: 720, defaultHoldHours: 72, pending: 2 });
  }
  if (rest === '/checkout-redirects') {
    return json(200, { origins: ['https://shop.example.com', 'https://pay.example.com:8443'], max: 10 });
  }
  if (rest === '/limits') {
    return json(200, { maxInvoiceSats: 1_000_000, maxInvoiceSatsCeiling: 100_000_000, defaultMaxInvoiceSats: 1_000_000, requiredConfirmations: 2,
      confirmationTiers: [{ minSats: 0, confirmations: 2 }, { minSats: 1_000_000, confirmations: 3 }, { minSats: 10_000_000, confirmations: 6 }], disabled: false });
  }
  if (rest === '/webhooks') {
    return json(200, [
      { id: 'a1b2c3d4-0000-4000-8000-000000000001', url: 'https://shop.example.com/hooks/payments', enabled: true, events: ['*'], createdAt: (T - 30 * 24 * H) * 1000 },
      { id: 'a1b2c3d4-0000-4000-8000-000000000002', url: 'https://erp.example.net/bitcoin/settled', enabled: false, events: ['InvoiceSettled', 'InvoiceInvalid'], createdAt: (T - 9 * 24 * H) * 1000 },
    ]);
  }
  if (rest === '/api-keys' && method === 'POST') {
    return json(201, { id: 'k3', label: 'Point of sale tablet', permissions: ['btcpay.store.cancreateinvoice', 'btcpay.store.canviewinvoices'], createdAt: NOW_MS, prefix: 'otk_Qm7rX2', key: 'otk_Qm7rX2vLp9cT4wZ8nB3kH6yF1sD5gJ0aE7uR2iO9xMq', message: 'Copy the key now: it is not shown again.' }); // gitleaks:allow
  }
  if (rest === '/api-keys') {
    return json(200, [
      { id: 'k1', label: 'WooCommerce', permissions: ['btcpay.store.cancreateinvoice', 'btcpay.store.canviewinvoices'], createdAt: NOW_MS - 30 * 86_400_000, lastUsedAt: NOW_MS - 600_000, revokedAt: null, prefix: 'otk_8fKd2a', createdBy: 'maria@cornershop.example' },
      { id: 'k2', label: 'Accounting export', permissions: ['btcpay.store.canviewinvoices'], createdAt: NOW_MS - 9 * 86_400_000, lastUsedAt: NOW_MS - 2 * 86_400_000, revokedAt: null, prefix: 'otk_Zp4mQ1', createdBy: 'maria@cornershop.example' },
      { id: 'k0', label: 'provisioned', permissions: ['btcpay.store.cancreateinvoice', 'btcpay.store.canviewinvoices'], createdAt: NOW_MS - 41 * 86_400_000, lastUsedAt: NOW_MS - 31 * 86_400_000, revokedAt: NOW_MS - 30 * 86_400_000, prefix: null, createdBy: null },
    ]);
  }
  if (rest.startsWith('/activity')) {
    const e = (i: number, mins: number, action: string, actor: string, detail: Record<string, unknown>, outcome = 'ok') => ({ id: 200 - i, at: NOW_MS - mins * 60_000, action, outcome, actor, detail });
    return json(200, { retentionDays: 400, entries: [
      e(0, 4, 'wallet_change_approved', 'maria@cornershop.example', { method: 'signature', effectiveAt: NOW_MS + 72 * 3_600_000 }),
      e(1, 9, 'wallet_change_requested', 'maria@cornershop.example', { newFirstAddress: NEW_FIRST }),
      e(2, 11, 'step_up', 'maria@cornershop.example', { method: 'passkey' }),
      e(3, 32, 'sign_in', 'maria@cornershop.example', { method: 'passkey' }),
      e(4, 75, 'api_key_created', 'maria@cornershop.example', { label: 'Point of sale tablet' }),
      e(5, 190, 'sign_in', 'unknown', { method: 'passkey' }, 'fail'),
      e(6, 26 * 60, 'webhook_updated', 'maria@cornershop.example', { host: 'shop.example.com' }),
      e(7, 27 * 60, 'invoice_marked', 'sam@cornershop.example', { status: 'Settled' }),
      e(8, 3 * 24 * 60, 'wallet_gap_limit_changed', 'API key 3f9c1a2b', { from: 20, to: 40 }),
      e(9, 9 * 24 * 60, 'passkey_added', 'maria@cornershop.example', { name: 'YubiKey 5C' }),
    ] });
  }
  if (/^\/webhooks\/[^/]+\/deliveries$/.test(rest)) {
    const d = (i: number, type: string, status: string, http: number | null, err: string | null) => ({
      id: `d${i}`, invoiceId: invoices[i]!.id, type, eventId: `e${i}`, sequence: i, status, attempts: status === 'failed' ? 6 : 1, httpStatus: http, lastError: err,
      createdAt: (invoices[i]!.createdTime + 900) * 1000, deliveredAt: status === 'delivered' ? (invoices[i]!.createdTime + 901) * 1000 : null, redeliveries: 0,
    });
    return json(200, { counts: { delivered: 41, failed: 1 }, deliveries: [d(1, 'InvoiceSettled', 'delivered', 200, null), d(3, 'InvoiceProcessing', 'delivered', 200, null), d(5, 'InvoiceExpired', 'failed', 502, 'HTTP 502 Bad Gateway'), d(6, 'InvoiceSettled', 'delivered', 200, null)] });
  }
  return json(404, { code: 'not-found', message: 'Not found' });
}
