// Screenshots of the checkout (and dashboard) in a real browser, against a preview server that
// stands in for the worker but sends the worker's real CSP. Needs Chrome: set CHROME_PATH or have
// `google-chrome` on the PATH. Writes small PNGs to docs/ui/ and FAILS if the page logs a console
// error or a CSP violation, so it doubles as a strict-CSP smoke test.
//   npm run build -w @opentill/checkout && node apps/checkout/scripts/screenshots.mjs
import { build } from 'esbuild';
import { execSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = fileURLToPath(new URL('../../../docs/ui/', import.meta.url));
mkdirSync(out, { recursive: true });

const bundled = await build({ entryPoints: [`${root}scripts/preview-server.ts`], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent' });
const mod = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
const preview = await mod.startPreview(`${root}dist`);

let executablePath = process.env.CHROME_PATH;
if (!executablePath) {
  for (const c of ['google-chrome', 'chromium', 'chromium-browser']) {
    try { executablePath = execSync(`command -v ${c}`).toString().trim(); break; } catch { /* next */ }
  }
}
if (!executablePath) throw new Error('No Chrome found: set CHROME_PATH');
const browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });

// The real Turnstile script is replaced by a stub served on its real URL, so the CSP path is exercised.
const TURNSTILE_STUB = `window.turnstile={render(c,o){const b=document.createElement('div');b.textContent='Verifying...';c.append(b);setTimeout(()=>o.callback('stub-token'),30);return 'w'},reset(){},remove(){}};`;

const problems = [];
async function shot(name, { scenario = 'new', scheme = 'light', size = { width: 390, height: 800 }, path = `/i/${mod.INVOICE}`, act, full = false }) {
  const ctx = await browser.newContext({ viewport: size, colorScheme: scheme, deviceScaleFactor: 1, serviceWorkers: 'block' });
  await ctx.route('https://challenges.cloudflare.com/**', (r) => r.fulfill({ contentType: 'text/javascript', body: TURNSTILE_STUB }));
  const page = await ctx.newPage();
  // The browser logs every 4xx/5xx response as a console error; the scenarios produce 429 and 501 on purpose.
  page.on('console', (m) => { if ((m.type() === 'error' && !/Failed to load resource: the server responded with a status of (4|5)\d\d/.test(m.text())) || /content security policy/i.test(m.text())) problems.push(`${name}: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
  preview.set(scenario);
  await page.goto(`${preview.url}${path}`);
  await page.waitForFunction(() => location.pathname === '/dashboard' ? document.getElementById('brand-name')?.textContent !== '' : !document.getElementById('status-title')?.textContent?.startsWith('Loading'));
  await page.evaluate(() => document.fonts.ready);
  if (act) await act(page);
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${out}${name}.png`, fullPage: full });
  await ctx.close();
}

const reveal = async (page) => {
  await page.click('#choose-button');
  await page.waitForSelector('#payment:not([hidden])');
};
const only = process.env.SHOTS ? new Set(process.env.SHOTS.split(',')) : undefined;
const shots = [
  ['checkout-choose', {}],
  ['checkout-pay', { full: true, act: reveal }],
  ['checkout-pay-dark', { full: true, act: reveal, scheme: 'dark' }],
  ['checkout-seen', { scenario: 'seen' }],
  ['checkout-confirming', { scenario: 'confirming' }],
  ['checkout-settled', { scenario: 'settled' }],
  ['checkout-settled-dark', { scenario: 'settled', scheme: 'dark' }],
  ['checkout-settled-return', { scenario: 'settled-return', full: true }],
  ['checkout-underpaid', { full: true, scenario: 'underpaid', act: reveal }],
  ['checkout-expired', { scenario: 'expired' }],
  ['checkout-late-payment', { scenario: 'late' }],
  ['checkout-partial', { scenario: 'partial' }],
  ['checkout-reorged-review', { scenario: 'reorged' }],
  ['checkout-invalid', { scenario: 'invalid' }],
  ['checkout-held', { scenario: 'held' }],
  ['checkout-declined', { scenario: 'declined' }],
  ['checkout-unavailable', { scenario: 'unavailable', act: async (p) => { await p.click('#choose-button'); await p.waitForSelector('#unavailable:not([hidden])'); } }],
  ['checkout-maintenance', { scenario: 'maintenance', act: async (p) => { await p.click('#choose-button'); await p.waitForSelector('#unavailable:not([hidden])'); } }],
  ['checkout-branded', { scenario: 'branded', full: true, act: reveal }],
  ['checkout-branded-dark', { scenario: 'branded', full: true, act: reveal, scheme: 'dark' }],
  ['checkout-desktop', { act: reveal, size: { width: 1280, height: 900 } }],
  ...dashboardShots(),
];
for (const [name, opts] of shots) if (!only || only.has(name)) await shot(name, opts);

await browser.close();
preview.server.close();
if (problems.length) {
  console.error('Console errors or CSP violations:\n' + problems.join('\n'));
  process.exit(1);
}
console.log(`Screenshots written to ${out}; no console errors or CSP violations.`);

function dashboardShots() {
  const desktop = { width: 1440, height: 920 };
  const tall = { width: 1440, height: 1180 };
  // Signed in through the preview server's session answer (scenario "signed-out" for the sign-in page).
  const go = (view, ready) => async (p) => {
    await p.waitForSelector('#sidebar-nav:not([hidden])');
    await p.evaluate((v) => { location.hash = v; }, view);
    if (ready) await p.waitForSelector(ready);
  };
  const invoices = go('invoices', '#inv-rows tr.row-link');
  const walletEntry = (value, ready) => async (p) => {
    await go('wallet', '#gap-result .stats')(p);
    await p.waitForSelector('#wallet-entry:not([hidden])');
    await p.fill('#wallet-input', value);
    await p.click('#wallet-check');
    await p.waitForSelector(ready);
  };
  return [
    ['dashboard-signin', { path: '/dashboard', size: desktop, scenario: 'signed-out', act: async (p) => p.waitForSelector('#signin-view:not([hidden])') }],
    ['dashboard-signin-email-sent', { path: '/dashboard', size: { width: 390, height: 844 }, scenario: 'signed-out', act: async (p) => {
      await p.waitForSelector('#signin-view:not([hidden])');
      await p.fill('#signin-email', 'maria@cornershop.example');
      await p.click('#signin-email-send');
      await p.waitForSelector('#signin-state .notice-success');
    } }],
    ['dashboard-first-run', { path: '/dashboard', size: desktop, scenario: 'first-run', act: async (p) => p.waitForSelector('#firstrun-view:not([hidden])') }],
    ['dashboard-invoices', { path: '/dashboard', size: desktop, act: invoices }],
    ['shop-page', { path: '/shop/corner-shop', size: { width: 390, height: 760 }, act: async (p) => { await p.waitForSelector('.shop-item'); } }],
    ['pay-request', { path: '/pay/f0000000-0000-4000-8000-000000000001', size: { width: 390, height: 760 }, act: async (p) => { await p.waitForSelector('#pay-card:not([hidden])'); } }],
    ['shop-page-dark', { path: '/shop/corner-shop', size: { width: 390, height: 760 }, scheme: 'dark', act: async (p) => { await p.waitForSelector('.shop-item'); } }],
    ['dashboard-pos', { path: '/dashboard', size: { width: 1100, height: 900 }, act: async (p) => {
      await go('pos', '#pos-entry:not([hidden])')(p);
      for (const k of ['1', '2', '.', '5', '0']) await p.click(`[data-pos-key="${k}"]`);
      await p.fill('#pos-note', 'Coffee x2');
    } }],
    ['dashboard-pos-sale', { path: '/dashboard', size: { width: 390, height: 844 }, act: async (p) => {
      await go('pos', '#pos-entry:not([hidden])')(p);
      for (const k of ['1', '2', '.', '5', '0']) await p.click(`[data-pos-key="${k}"]`);
      await p.click('#pos-charge');
      await p.waitForSelector('#pos-sale-qr svg');
    } }],
    ['dashboard-new-invoice', { path: '/dashboard', size: { width: 1440, height: 1100 }, act: async (p) => {
      await invoices(p);
      await p.click('#inv-new');
      await p.fill('#ni-amount', '25.00');
      await p.fill('#ni-order', 'A-2041');
      await p.fill('#ni-item', 'Gift card');
      await p.click('#ni-submit');
      await p.waitForSelector('#ni-result svg');
    } }],
    ['dashboard-invoices-dark', { path: '/dashboard', size: desktop, scheme: 'dark', act: invoices }],
    ['dashboard-invoices-mobile', { path: '/dashboard', size: { width: 390, height: 844 }, act: invoices }],
    ['dashboard-invoice-review', { path: '/dashboard', size: desktop, act: async (p) => {
      await invoices(p);
      await p.click('#inv-rows tr:nth-child(6) .link-button');
      await p.waitForSelector('#drawer-payment .kv');
      await p.click('#drawer-body .review .btn-primary');
    } }],
    ['dashboard-wallet', { path: '/dashboard', size: tall, scenario: 'wallet-ready', act: walletEntry("wpkh([a1b2c3d4/84'/0'/0']zpub6rExampleOnly.../0/*)", '#wallet-result .compare') }],
    ['dashboard-wallet-choices', { path: '/dashboard', size: tall, scenario: 'wallet-choices', act: async (p) => {
      await walletEntry('xpub6CUGRUonZSQ4TWtTMmzXdrXDtypWKiKrhko4egpiMZbpiaQL2jkwSB1icqYh2cfDfVxdx4df189oLKnC5fSwqPfgyP3hooxujYzAu3fDVmz', '#wallet-result .choice')(p);
      await p.click('#wallet-choice-0');
    } }],
    ['dashboard-wallet-connected', { path: '/dashboard', size: tall, scenario: 'wallet-connected', act: go('wallet', '#wallet-current') }],
    ['dashboard-wallet-change-pending', { path: '/dashboard', size: tall, full: true, scenario: 'wallet-pending', act: async (p) => {
      await go('wallet', '#wallet-sign')(p);
      await p.click('#wallet-sign details summary');
    } }],
    ['dashboard-wallet-cooldown', { path: '/dashboard', size: tall, scenario: 'wallet-cooldown', act: go('wallet', '#wallet-cooldown') }],
    ['dashboard-webhooks', { path: '/dashboard', size: { width: 1440, height: 1000 }, full: true, act: async (p) => {
      await go('webhooks', '#wh-list table')(p);
      await p.click('#wh-list tbody tr:first-child .actions .btn:first-child');
      await p.waitForSelector('#wh-result table');
    } }],
    ['dashboard-settings', { path: '/dashboard', size: { width: 1440, height: 1000 }, full: true, act: go('settings', '#limits-result .kv, #redirects-result ul, #approval-result .kv') }],
    ['dashboard-security', { path: '/dashboard', size: { width: 1440, height: 1000 }, full: true, act: async (p) => {
      await go('security', '#sess-list table')(p);
      await p.click('#rc-generate');
      await p.waitForSelector('#rc-list');
    } }],
    ['dashboard-api-keys', { path: '/dashboard', size: { width: 1440, height: 1000 }, full: true, act: async (p) => {
      await go('api-keys', '#key-list table')(p);
      await p.fill('#key-label', 'Point of sale tablet');
      await p.click('#key-form button[type="submit"]');
      await p.waitForSelector('#key-secret');
    } }],
    ['dashboard-stepup', { path: '/dashboard', size: desktop, scenario: 'stepup', act: async (p) => {
      await go('api-keys', '#key-list table')(p);
      await p.fill('#key-label', 'Point of sale tablet');
      await p.click('#key-form button[type="submit"]');
      await p.waitForSelector('#stepup:not([hidden])');
    } }],
    ['dashboard-security-new-factor', { path: '/dashboard', size: { width: 1440, height: 1000 }, full: true, scenario: 'new-factor', act: go('security', '#sec-hold .notice') }],
    ['dashboard-stepup-new-factor', { path: '/dashboard', size: desktop, scenario: 'new-factor', act: async (p) => {
      await go('wallet', '#wallet-change-start')(p);
      await p.click('#wallet-change-start');
      await p.fill('#wallet-input', "wpkh([a1b2c3d4/84'/0'/1']zpub6rExampleOnly.../0/*)");
      await p.click('#wallet-check');
      await p.waitForSelector('#wallet-confirm');
      await p.click('#wallet-confirm');
      await p.waitForSelector('#stepup:not([hidden])');
    } }],
    ['dashboard-not-me', { path: '/dashboard#notme=' + 'N'.repeat(43), size: desktop, scenario: 'not-me', act: async (p) => p.waitForSelector('#notme-view:not([hidden])') }],
    ['dashboard-not-me-done', { path: '/dashboard#notme=' + 'N'.repeat(43), size: desktop, scenario: 'not-me', act: async (p) => {
      await p.waitForSelector('#notme-view:not([hidden])');
      await p.click('#notme-confirm');
      await p.waitForSelector('#notme-state .notice-success');
    } }],
    ['dashboard-activity', { path: '/dashboard', size: desktop, act: go('activity', '#act-rows tr') }],
    ['dashboard-wallet-alerts-pending', { path: '/dashboard', size: tall, scenario: 'wallet-alerts-pending', act: go('wallet', '#wallet-cooldown') }],
    ['dashboard-viewer-cooldown', { path: '/dashboard', size: tall, scenario: 'viewer', act: go('wallet', '#wallet-cooldown') }],
  ];
}
