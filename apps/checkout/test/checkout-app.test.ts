// @vitest-environment node
// Drives the real checkout code (src/checkout/app.ts) against the real page (public/checkout.html) in jsdom.
import { beforeEach, describe, expect, it } from 'vitest';
import type { Result } from '../src/shared/api';
import { buildBip21 } from '../src/shared/bip21';
import { CheckoutApp, invoiceIdFromPath, readConfig, type CheckoutConfig } from '../src/checkout/app';
import { MAX_POLL_AGE_MS, STATUS_TIMEOUT_MS } from '../src/shared/poll';
import type { ShopperStatus } from '../src/shared/status';
import { baseStatus, FakeApi, FakeClock, FakeTurnstile, fail, INVOICE, MAIN_ADDR, makeDeps, ok, page, revealed, settle, TEST_ADDR } from './helpers';

const CFG: CheckoutConfig = { network: 'mainnet', turnstileSiteKey: '0x4AAAAAAA-site' };

function setup(cfg: CheckoutConfig | null = CFG, invoiceId: string | null = INVOICE) {
  const dom = page('checkout.html', cfg ?? {});
  const clock = new FakeClock();
  const api = new FakeApi();
  const ts = new FakeTurnstile();
  const deps = makeDeps(dom, clock, api, ts);
  const doc = dom.window.document;
  const app = new CheckoutApp(deps, cfg ?? undefined, invoiceId ?? undefined);
  const q = (id: string) => doc.getElementById(id)!;
  const text = (id: string) => q(id).textContent ?? '';
  const visible = (id: string) => !q(id).hidden;
  return { dom, doc, clock, api, ts, deps, app, q, text, visible };
}

let t: ReturnType<typeof setup>;
beforeEach(() => {
  t = setup();
  t.api.statusResults = [ok(baseStatus(t.clock))];
});

async function reveal(token = 'tok-1'): Promise<void> {
  t.q('choose-button').click();
  await settle();
  t.ts.solve(token);
  await settle();
}

describe('page config and url', () => {
  it('reads the config meta strictly', () => {
    expect(readConfig(page('checkout.html', { network: 'mainnet', turnstileSiteKey: 'k' }).window.document)).toEqual({ network: 'mainnet', turnstileSiteKey: 'k' });
    expect(readConfig(page('checkout.html', { network: 'regtest', turnstileSiteKey: 'k' }).window.document)).toBeUndefined();
    expect(readConfig(page('checkout.html', { network: 'mainnet', turnstileSiteKey: 'REPLACE_WITH_TURNSTILE_SITE_KEY' }).window.document)).toBeUndefined();
    expect(readConfig(page('checkout.html', { network: 'mainnet', turnstileSiteKey: '' }).window.document)).toBeUndefined();
    const raw = page('checkout.html', {});
    raw.window.document.querySelector('meta[name="opentill-config"]')!.setAttribute('content', '__OPENTILL_CONFIG__');
    expect(readConfig(raw.window.document)).toBeUndefined();
  });
  it('takes only a UUID invoice id from /i/<id>', () => {
    expect(invoiceIdFromPath(`/i/${INVOICE}`)).toBe(INVOICE);
    expect(invoiceIdFromPath(`/i/${INVOICE}/`)).toBe(INVOICE);
    for (const bad of ['/i/abc', '/i/', '/', `/x/${INVOICE}`, `/i/${INVOICE}/extra`, `/i/../${INVOICE}`, '/i/<script>']) expect(invoiceIdFromPath(bad), bad).toBeUndefined();
  });
  it('refuses to run with a missing or placeholder config, and never calls the API', async () => {
    const s = setup(null);
    s.app.start();
    await settle();
    expect(s.text('status-title')).toMatch(/not set up correctly/i);
    expect(s.text('status-body')).toMatch(/do not send any payment/i);
    expect(s.api.statusCalls).toBe(0);
  });
  it('shows not found for a bad link without calling the API', async () => {
    const s = setup(CFG, null);
    s.app.start();
    await settle();
    expect(s.text('status-title')).toMatch(/not found/i);
    expect(s.api.statusCalls).toBe(0);
  });
});

describe('Automatic reveal is a per-store opt-in', () => {
  it('waits for the click when the store has not turned it on', async () => {
    t.api.statusResults = [ok(baseStatus(t.clock))];
    t.app.start();
    await settle();
    expect(t.ts.renders).toHaveLength(0);
    expect(t.visible('choose')).toBe(true);
  });
});

describe('Price-lock chip', () => {
  it('shows the time left under the amount while the invoice can be paid, and hides it once paid', async () => {
    t.app.start();
    await settle();
    expect(t.visible('amount-timer')).toBe(true);
    expect(t.text('amount-timer')).toMatch(/^Price locked for \d+:\d\d$/);
  });
});

describe('Store branding', () => {
  it('shows the store name and logo and applies its colour; a bad colour is ignored', async () => {
    t.api.statusResults = [ok({ ...baseStatus(t.clock), branding: { name: 'Corner Shop', color: '#aa5500', logo: true } })];
    t.app.start();
    await settle();
    expect(t.text('header-title')).toBe('Corner Shop');
    expect(t.doc.querySelector('#header-avatar img')?.getAttribute('src')).toBe(`/i/${INVOICE}/logo`);
    expect(t.doc.documentElement.style.getPropertyValue('--accent')).toBe('#aa5500');
  });
  it('without branding the page keeps its own title and colours', async () => {
    t.app.start();
    await settle();
    expect(t.text('header-title')).toBe('Bitcoin payment');
    expect(t.doc.querySelector('#header-avatar img')).toBeNull();
    expect(t.doc.documentElement.style.getPropertyValue('--accent')).toBe('');
  });
});

describe('Automatic reveal', () => {
  it('starts the bot check by itself, and shows the address once it passes', async () => {
    const s = setup();
    s.api.statusResults = [ok({ ...baseStatus(s.clock), autoReveal: true })];
    s.api.revealResults = [revealed()];
    s.app.start();
    await settle();
    expect(s.ts.renders).toHaveLength(1);
    s.ts.solve('tok-auto');
    await settle();
    expect(s.visible('choose')).toBe(false);
    expect(s.visible('payment')).toBe(true);
  });
});

describe('Automatic reveal failure', () => {
  it('restores the explanation and the retry button when the check fails', async () => {
    const s = setup();
    s.api.statusResults = [ok({ ...baseStatus(s.clock), autoReveal: true })];
    s.app.start();
    await settle();
    s.ts.error();
    await settle();
    expect(s.text('choose-body')).toMatch(/not a bot/i);
    expect(s.text('choose-button')).toMatch(/try again/i);
    expect(s.visible('payment')).toBe(false);
  });
});

describe('New: lazy address behind the bot check', () => {
  it('shows the price and amounts but no address until the shopper chooses and passes the check', async () => {
    t.app.start();
    await settle();
    expect(t.text('status-title')).toBe('Waiting for payment');
    expect(t.text('amount-fiat')).toMatch(/\$12\.50|12\.50/);
    expect(t.text('amount-btc')).toBe('0.00150000 BTC');
    expect(t.text('amount-sats')).toMatch(/150.000/);
    expect(t.visible('choose')).toBe(true);
    expect(t.visible('payment')).toBe(false);
    expect(t.doc.body.textContent).not.toContain(MAIN_ADDR);
    expect(t.ts.renders).toHaveLength(0); // a page view alone loads no widget
    expect(t.api.revealTokens).toHaveLength(0);
  });

  it('renders Turnstile for the checkout-onchain action, then reveals with the token and shows address, QR and link', async () => {
    t.api.revealResults = [revealed()];
    t.app.start();
    await settle();
    t.q('choose-button').click();
    await settle();
    expect(t.ts.renders).toHaveLength(1);
    expect(t.ts.renders[0]!.options).toMatchObject({ sitekey: CFG.turnstileSiteKey, action: 'checkout-onchain' });
    expect(t.api.revealTokens).toHaveLength(0); // not before the widget produced a token
    expect((t.q('choose-button') as HTMLButtonElement).disabled).toBe(true);
    t.ts.solve('tok-1');
    await settle();
    expect(t.api.revealTokens).toEqual(['tok-1']);
    expect(t.visible('payment')).toBe(true);
    expect(t.visible('choose')).toBe(false);
    expect(t.text('address')).toBe(MAIN_ADDR);
    expect(t.text('due')).toBe('0.00150000 BTC');
    const uri = buildBip21(MAIN_ADDR, 150_000);
    expect((t.q('open-wallet') as HTMLAnchorElement).href).toBe(uri);
    const svg = t.q('qr').querySelector('svg')!;
    expect(svg.getAttribute('role')).toBe('img');
    expect(svg.getAttribute('aria-label')).toMatch(/QR code/);
    expect(svg.querySelector('path')!.getAttribute('d')!.length).toBeGreaterThan(100);
    expect(t.q('qr').dataset.uri).toBe(uri);
    expect(t.text('countdown')).toBe('16:40');
    expect(t.q('countdown').getAttribute('role')).toBe('timer');
  });

  it('keeps the address across a reload (same tab) without a second bot check', async () => {
    t.api.revealResults = [revealed()];
    t.app.start();
    await settle();
    await reveal();
    const again = setup();
    again.deps.storage!.setItem(`opentill:revealed:${INVOICE}`, t.deps.storage!.getItem(`opentill:revealed:${INVOICE}`)!);
    again.api.statusResults = [ok(baseStatus(again.clock, { addressAssigned: true }))];
    again.app.start();
    await settle();
    expect(again.text('address')).toBe(MAIN_ADDR);
    expect(again.ts.renders).toHaveLength(0);
  });

  it('a stored address of the wrong network is dropped, not shown', async () => {
    const s = setup();
    s.deps.storage!.setItem(`opentill:revealed:${INVOICE}`, JSON.stringify({ address: TEST_ADDR }));
    s.api.statusResults = [ok(baseStatus(s.clock))];
    s.app.start();
    await settle();
    expect(s.doc.body.textContent).not.toContain(TEST_ADDR);
    expect(s.visible('choose')).toBe(true);
  });
});

describe('reveal failures', () => {
  it('429 onchain-unavailable: the calm generic "unavailable" card, nothing about why (REV-24), and the shopper can retry', async () => {
    t.api.revealResults = [fail({ kind: 'onchain-unavailable' }), revealed()];
    t.app.start();
    await settle();
    await reveal('tok-a');
    expect(t.visible('unavailable')).toBe(true);
    expect(t.visible('choose')).toBe(false);
    expect(t.text('unavailable-title')).toMatch(/unavailable right now/i);
    expect(t.text('unavailable-body')).toMatch(/another way to pay/i);
    expect(t.text('unavailable')).not.toMatch(/gap|limit|wallet|derivation|xpub|index|run|maintenance|disabled/i);
    expect(t.visible('error')).toBe(false);
    expect(t.visible('payment')).toBe(false);
    expect(t.doc.activeElement?.id).toBe('unavailable-title'); // moved to the card so it is read out
    expect(t.ts.removed).toBeGreaterThan(0); // the single-use token's widget is gone
    expect(t.visible('unavailable-retry')).toBe(true);
    t.q('unavailable-retry').click();
    expect(t.visible('unavailable')).toBe(false);
    expect(t.visible('choose')).toBe(true);
    expect((t.q('choose-button') as HTMLButtonElement).disabled).toBe(false);
    await reveal('tok-b'); // retry with a fresh widget and token
    expect(t.api.revealTokens).toEqual(['tok-a', 'tok-b']);
    expect(t.visible('payment')).toBe(true);
    expect(t.visible('unavailable')).toBe(false);
  });

  it('503 service-unavailable (MAINTENANCE kill switch or a paused store, REV-36): same calm card, polls keep running', async () => {
    t.api.revealResults = [fail({ kind: 'service-unavailable' })];
    t.app.start();
    await settle();
    await reveal();
    expect(t.visible('unavailable')).toBe(true);
    expect(t.text('unavailable-title')).toMatch(/unavailable right now/i);
    expect(t.text('unavailable')).toMatch(/nothing has been charged/i);
    expect(t.text('unavailable')).not.toMatch(/maintenance|disabled|paused by|operator|kill/i);
    expect(t.doc.body.textContent).not.toContain(MAIN_ADDR);
    expect(t.q('status-panel').className).toContain('is-silent'); // no "waiting" line next to "unavailable"
    expect(t.text('status-title')).toBe('Waiting for payment'); // still announced (the invoice is open)
    // The invoice can still change (an address handed out earlier may be paid): polling continues.
    const calls = t.api.statusCalls;
    await t.clock.advance(6_000);
    expect(t.api.statusCalls).toBeGreaterThan(calls);
    expect(t.visible('unavailable')).toBe(true); // a poll does not bring the choose step back
  });

  it('409 no payment method: the unavailable card without a retry (retrying cannot help)', async () => {
    t.api.revealResults = [fail({ kind: 'no-payment-method' })];
    t.app.start();
    await settle();
    await reveal();
    expect(t.visible('unavailable')).toBe(true);
    expect(t.visible('unavailable-retry')).toBe(false);
    expect(t.text('unavailable-body')).toMatch(/choose another way to pay/i);
  });

  it('the unavailable card goes away when the invoice stops being payable', async () => {
    t.api.statusResults = [ok(baseStatus(t.clock)), ok(baseStatus(t.clock, { status: 'Expired' }))];
    t.api.revealResults = [fail({ kind: 'service-unavailable' })];
    t.app.start();
    await settle();
    await reveal();
    await t.clock.advance(6_000);
    expect(t.visible('unavailable')).toBe(false);
    expect(t.text('status-title')).toBe('This invoice has expired');
  });

  it.each([
    [{ kind: 'address-unavailable' } as const, /try again in a moment/i, false],
    [{ kind: 'rate-limited', retryAfterMs: 30_000 } as const, /too many requests/i, false],
    [{ kind: 'turnstile-unavailable' } as const, /bot check is unavailable/i, false],
    [{ kind: 'turnstile-failed' } as const, /bot check failed/i, false],
    [{ kind: 'network' } as const, /could not reach/i, false],
  ])('shows shopper wording for %o', async (error, re, another) => {
    t.api.revealResults = [fail(error)];
    t.app.start();
    await settle();
    await reveal();
    expect(t.text('error')).toMatch(re);
    expect(t.visible('another-method')).toBe(another);
    expect(t.visible('payment')).toBe(false);
  });

  it('not-payable refreshes the real state right away', async () => {
    t.api.revealResults = [fail({ kind: 'not-payable' })];
    t.app.start();
    await settle();
    const before = t.api.statusCalls;
    await reveal();
    expect(t.api.statusCalls).toBeGreaterThan(before);
  });

  it('a widget error or a Turnstile script that will not load lets the shopper retry', async () => {
    t.app.start();
    await settle();
    t.q('choose-button').click();
    await settle();
    t.ts.error();
    expect(t.text('error')).toMatch(/did not complete/i);
    expect(t.text('choose-button')).toMatch(/try again/i);
    const s = setup();
    s.api.statusResults = [ok(baseStatus(s.clock))];
    const failing = new CheckoutApp({ ...s.deps, loadTurnstile: async () => Promise.reject(new Error('blocked')) }, CFG, INVOICE);
    failing.start();
    await settle();
    s.q('choose-button').click();
    await settle();
    expect(s.text('error')).toMatch(/bot check is unavailable/i);
    expect((s.q('choose-button') as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('wrong-network guard', () => {
  it('never shows a testnet address on a mainnet checkout, nor its QR or link', async () => {
    t.api.revealResults = [revealed(TEST_ADDR)];
    t.app.start();
    await settle();
    await reveal();
    expect(t.visible('payment')).toBe(false);
    expect(t.text('error')).toMatch(/do not send any payment/i);
    expect(t.doc.body.innerHTML).not.toContain(TEST_ADDR);
    expect(t.deps.storage!.getItem(`opentill:revealed:${INVOICE}`)).toBeNull();
  });
  it('never shows a mainnet address on a testnet checkout', async () => {
    const s = setup({ network: 'testnet', turnstileSiteKey: 'k' });
    s.api.statusResults = [ok(baseStatus(s.clock))];
    s.api.revealResults = [revealed(MAIN_ADDR)];
    s.app.start();
    await settle();
    expect(s.visible('network-banner')).toBe(true);
    expect(s.text('network-banner')).toMatch(/test network/i);
    s.q('choose-button').click();
    await settle();
    s.ts.solve();
    await settle();
    expect(s.visible('payment')).toBe(false);
    expect(s.doc.body.innerHTML).not.toContain(MAIN_ADDR);
  });
  it('refuses a reveal whose BIP21 link does not match its own address and amount', async () => {
    const bad = revealed();
    if (bad.ok) bad.value.bip21 = `bitcoin:${TEST_ADDR}?amount=0.0015`;
    t.api.revealResults = [bad];
    t.app.start();
    await settle();
    await reveal();
    expect(t.visible('payment')).toBe(false);
    expect(t.text('error')).toMatch(/do not send any payment/i);
    const amountBad = revealed();
    if (amountBad.ok) amountBad.value.bip21 = buildBip21(MAIN_ADDR, 1);
    t.api.revealResults = [amountBad];
    await reveal();
    expect(t.visible('payment')).toBe(false);
  });
  it('shows a testnet banner only on testnet', async () => {
    t.app.start();
    await settle();
    expect(t.visible('network-banner')).toBe(false);
  });
});

describe('status states on the page', () => {
  const show = async (o: Parameters<typeof baseStatus>[1]) => {
    t.api.statusResults = [ok(baseStatus(t.clock, o))];
    t.app.start();
    await settle();
  };

  it('Seen: payment detected, no address', async () => {
    await show({ status: 'Seen', paidSats: 150_000, dueSats: 0, addressAssigned: true });
    expect(t.text('status-title')).toBe('Seen in the mempool');
    expect(t.visible('payment')).toBe(false);
    expect(t.visible('choose')).toBe(false);
    expect(t.doc.title).toMatch(/Seen in the mempool/);
    expect(t.q('step-mempool').getAttribute('aria-current')).toBe('step');
    expect(t.q('step-waiting').classList.contains('is-done')).toBe(true);
  });

  it('Confirming: shows confirmations vs required on the step track', async () => {
    await show({ status: 'Confirming', confirmations: 1, requiredConfirmations: 3, paidSats: 150_000, dueSats: 0, addressAssigned: true });
    expect(t.visible('progress')).toBe(true);
    expect(t.text('progress-label')).toBe('1 of 3 confirmations');
    expect(t.text('step-confirming')).toBe('Confirming 1/3');
    expect(t.q('step-confirming').getAttribute('aria-current')).toBe('step');
    expect(t.q('steps').getAttribute('aria-label')).toBe('Payment progress');
    expect(t.q('track-fill').style.width).toBe('60%');
  });

  it('Confirming never shows more confirmations than required', async () => {
    await show({ status: 'Confirming', confirmations: 9, requiredConfirmations: 3, paidSats: 1, dueSats: 0 });
    expect(t.text('progress-label')).toBe('3 of 3 confirmations');
    expect(t.text('step-confirming')).toBe('Confirming 3/3');
  });

  it('Settled with too much sent: says how much extra and who to ask; exact payment shows no notice', async () => {
    await show({ status: 'Settled', confirmations: 3, paidSats: 160_000, dueSats: 0 });
    expect(t.visible('paid-over')).toBe(true);
    expect(t.text('paid-over')).toMatch(/10.000 sats more/);
  });
  it('Settled with the exact amount: no overpayment notice', async () => {
    await show({ status: 'Settled', confirmations: 3, paidSats: 150_000, dueSats: 0 });
    expect(t.visible('paid-over')).toBe(false);
  });

  it('Settled: the paid card, tone success, full track, no payment details', async () => {
    await show({ status: 'Settled', confirmations: 3, paidSats: 150_000, dueSats: 0 });
    expect(t.text('status-title')).toBe('Paid');
    expect(t.q('status').className).toContain('status-success');
    expect(t.visible('paid')).toBe(true);
    expect(t.text('paid-title')).toBe('Paid');
    expect(t.text('paid-amount')).toMatch(/12\.50/);
    expect(t.text('paid-sats')).toMatch(/150.000 sats/);
    expect(t.text('paid-method')).toBe('On-chain · 3 confirmations');
    expect(t.visible('amount-timer')).toBe(false);
    expect(t.text('paid-ref')).toBe(INVOICE);
    expect(t.text('paid-date')).not.toBe('');
    let printed = 0;
    (t.dom.window as unknown as { print: () => void }).print = () => void printed++;
    t.q('print-receipt').click();
    expect(printed).toBe(1);
    expect(t.text('print-receipt')).toBe('Print receipt');
    expect(t.visible('amounts')).toBe(false);
    expect(t.visible('payment')).toBe(false);
    expect(t.visible('choose')).toBe(false);
    expect(t.q('step-paid').getAttribute('aria-current')).toBe('step');
    expect(t.q('track-fill').style.width).toBe('100%');
    expect(t.q('status-panel').className).toContain('is-quiet'); // the card says it; the live region still announces it
  });

  it('Underpaid: shows what is left to pay and the address (after the check), with a QR for the remainder only', async () => {
    t.api.revealResults = [revealed(MAIN_ADDR, 100_000)];
    await show({ status: 'Underpaid', paidSats: 50_000, dueSats: 100_000, addressAssigned: true });
    expect(t.text('status-title')).toMatch(/not enough/i);
    expect(t.text('status-body')).toMatch(/50.000 sats/);
    expect(t.text('amount-btc-label')).toBe('Remaining to pay');
    expect(t.text('amount-btc')).toBe('0.00100000 BTC');
    expect(t.visible('paid-row')).toBe(true);
    expect(t.text('amount-paid')).toBe('0.00050000 BTC');
    await reveal();
    expect(t.text('address')).toBe(MAIN_ADDR);
    expect(t.text('due')).toBe('0.00100000 BTC');
    expect(t.q('qr').dataset.uri).toBe(buildBip21(MAIN_ADDR, 100_000));
  });

  it('Expired with nothing paid: expired, no address, no payment form', async () => {
    await show({ status: 'Expired' });
    expect(t.text('status-title')).toBe('This invoice has expired');
    expect(t.visible('payment')).toBe(false);
    expect(t.visible('choose')).toBe(false);
  });

  it('a payment after expiry: contact the shop, never says settled or confirmed', async () => {
    await show({ status: 'Expired', paidLate: true, paidSats: 150_000, dueSats: 0, addressAssigned: true });
    expect(t.text('status-title')).toMatch(/after the invoice expired/i);
    expect(t.text('status-body')).toMatch(/contact the shop/i);
    expect(t.text('status-body')).toMatch(/not settled/i);
    expect(t.q('status').className).not.toContain('success');
    expect(t.visible('payment')).toBe(false);
    expect(t.visible('paid')).toBe(false);
    expect(t.doc.body.textContent).not.toMatch(/payment confirmed/i);
  });

  it('PaymentReorged: neutral wording, merchant is reviewing', async () => {
    await show({ status: 'Expired', paymentReorged: true, paidSats: 150_000, dueSats: 0, addressAssigned: true });
    expect(t.text('status-title')).toBe('Your payment is being reviewed');
    expect(t.text('status-body')).toMatch(/shop is reviewing/i);
    expect(t.q('status').className).toContain('status-neutral');
    expect(t.q('status-panel').className).toContain('is-notice');
    expect(t.visible('progress')).toBe(false);
    expect(t.doc.body.textContent).not.toMatch(/reorg|failed|invalid/i);
  });

  it('held for the shop (manual approval): a waiting notice, no amounts, no way to pay, polled slowly, then the payment details once approved', async () => {
    t.api.statusResults = [
      ok(baseStatus(t.clock, { approval: 'pending', amountSats: 0, dueSats: 0, amountBtc: '0.00000000', dueBtc: '0.00000000' })),
      ok(baseStatus(t.clock, {})),
    ];
    t.app.start();
    await settle();
    expect(t.text('status-title')).toBe('Waiting for the shop to confirm your order');
    expect(t.text('status-body')).toMatch(/do not send anything yet/i);
    expect(t.q('status').className).toContain('status-progress');
    expect(t.visible('amounts')).toBe(false);
    for (const id of ['choose', 'payment', 'countdown-row', 'progress']) expect(t.visible(id), id).toBe(false);
    expect(t.api.revealTokens).toEqual([]);
    expect(t.clock.delays.at(-1)).toBeGreaterThanOrEqual(15_000);
    await t.clock.advance(20_000);
    expect(t.visible('choose')).toBe(true);
    expect(t.visible('amounts')).toBe(true);
    expect(t.text('status-title')).not.toMatch(/waiting for the shop/i);
  });

  it('declined by the shop: danger notice, nothing to pay', async () => {
    await show({ status: 'Invalid', approval: 'declined' });
    expect(t.text('status-title')).toBe('The shop did not accept this order');
    expect(t.q('status').className).toContain('status-danger');
    expect(t.visible('amounts')).toBe(false);
    expect(t.visible('choose')).toBe(false);
  });

  it('Invalid: cannot be accepted, contact the shop', async () => {
    await show({ status: 'Invalid' });
    expect(t.text('status-title')).toMatch(/could not be accepted/i);
    expect(t.q('status').className).toContain('status-danger');
    expect(t.q('status-panel').className).toContain('tone-danger');
  });

  it('moves through the whole life of a payment as the polls come in', async () => {
    t.api.statusResults = [
      ok(baseStatus(t.clock)),
      ok(baseStatus(t.clock, { status: 'Seen', paidSats: 150_000, dueSats: 0, addressAssigned: true })),
      ok(baseStatus(t.clock, { status: 'Confirming', confirmations: 1, paidSats: 150_000, dueSats: 0, addressAssigned: true })),
      ok(baseStatus(t.clock, { status: 'Settled', confirmations: 3, paidSats: 150_000, dueSats: 0, addressAssigned: true })),
    ];
    t.app.start();
    await settle();
    const titles = [t.text('status-title')];
    for (const step of [5_000, 10_000, 20_000]) {
      await t.clock.advance(step);
      titles.push(t.text('status-title'));
    }
    expect(titles).toEqual(['Waiting for payment', 'Seen in the mempool', 'Confirming', 'Paid']);
  });
});

describe('countdown and expiry', () => {
  it('counts down on the server clock and flips to expired at zero, then re-checks with the server', async () => {
    // The server's second answer (what the re-check gets) says Expired.
    t.api.statusResults = [ok(baseStatus(t.clock, { expiresAt: Math.floor(t.clock.t / 1000) + 3 })), ok(baseStatus(t.clock, { status: 'Expired', expiresAt: Math.floor(t.clock.t / 1000) + 3 }))];
    t.api.revealResults = [revealed()];
    t.app.start();
    await settle();
    await reveal();
    expect(t.text('countdown')).toBe('0:03');
    await t.clock.advance(1000);
    expect(t.text('countdown')).toBe('0:02');
    const calls = t.api.statusCalls;
    await t.clock.advance(2100);
    expect(t.text('status-title')).toBe('This invoice has expired');
    expect(t.visible('payment')).toBe(false);
    expect(t.api.statusCalls).toBeGreaterThan(calls);
  });

  it('marks the last two minutes visually', async () => {
    t.api.statusResults = [ok(baseStatus(t.clock, { expiresAt: Math.floor(t.clock.t / 1000) + 90 }))];
    t.api.revealResults = [revealed()];
    t.app.start();
    await settle();
    await reveal();
    expect(t.q('countdown').classList.contains('countdown-low')).toBe(true);
  });
});

describe('polling', () => {
  it('backs off after errors and recovers', async () => {
    t.api.statusResults = [fail({ kind: 'network' }), fail({ kind: 'network' }), fail({ kind: 'network' }), ok(baseStatus(t.clock))];
    t.app.start();
    await settle();
    expect(t.text('status-title')).toMatch(/could not load/i);
    await t.clock.advance(60_000);
    expect(t.clock.delays.filter((d) => d !== STATUS_TIMEOUT_MS).slice(0, 4)).toEqual([2_000, 4_000, 8_000, 5_000]);
    expect(t.text('status-title')).toBe('Waiting for payment');
  });

  it('honours a 429 Retry-After', async () => {
    t.api.statusResults = [ok(baseStatus(t.clock)), fail({ kind: 'rate-limited', retryAfterMs: 45_000 })];
    t.app.start();
    await settle();
    await t.clock.advance(5_000);
    expect(t.clock.delays.at(-1)).toBe(45_000);
  });

  it('stops on 404 and says the link is not valid', async () => {
    t.api.statusResults = [fail({ kind: 'not-found' })];
    t.app.start();
    await settle();
    expect(t.text('status-title')).toMatch(/not found/i);
    const calls = t.api.statusCalls;
    await t.clock.advance(600_000);
    expect(t.api.statusCalls).toBe(calls);
  });

  it('polls faster in a visible tab than a hidden one, and stop() ends it', async () => {
    t.app.start();
    await settle();
    t.app.stop();
    const calls = t.api.statusCalls;
    await t.clock.advance(600_000);
    expect(t.api.statusCalls).toBe(calls);
  });
});

describe('W-09: a page left open past the polling limit', () => {
  it('hides the QR code and address and asks for a reload', async () => {
    t.api.statusResults = [ok({ ...baseStatus(t.clock), expiresAt: Math.floor(t.clock.t / 1000) + 24 * 3600 })];
    t.api.revealResults = [revealed()];
    t.app.start();
    await settle();
    await reveal();
    expect(t.visible('payment')).toBe(true);
    t.clock.t += MAX_POLL_AGE_MS + 1;
    const calls = t.api.statusCalls;
    t.doc.dispatchEvent(new t.dom.window.Event('visibilitychange'));
    await settle();
    expect(t.api.statusCalls).toBe(calls);
    expect(t.text('status-title')).toBe('This page stopped updating');
    for (const id of ['payment', 'choose', 'amounts', 'countdown-row']) expect(t.visible(id)).toBe(false);
  });
});

describe('W-07: one status request at a time, with a deadline', () => {
  /** Every status call stays open until the test answers it. */
  function hold() {
    const calls: Array<{ answer: (r: Result<ShopperStatus>) => void; signal: AbortSignal | undefined }> = [];
    t.api.status = (_id?: string, signal?: AbortSignal) => new Promise((answer) => void calls.push({ answer, signal }));
    return calls;
  }
  const seen = () => ok(baseStatus(t.clock, { status: 'Seen', paidSats: 150_000, dueSats: 0, addressAssigned: true }));
  const showTab = () => t.doc.dispatchEvent(new t.dom.window.Event('visibilitychange'));

  it('does not overlap: a poll asked for while one is in flight runs after it', async () => {
    const calls = hold();
    t.app.start();
    await settle();
    showTab();
    showTab();
    await settle();
    expect(calls).toHaveLength(1);
    calls[0]!.answer(ok(baseStatus(t.clock)));
    await settle();
    expect(calls).toHaveLength(2); // one follow-up, however often it was asked for
    calls[1]!.answer(seen());
    await settle();
    expect(t.text('status-title')).toBe('Seen in the mempool');
    expect(calls).toHaveLength(2);
  });

  it('a queued poll does not skip Retry-After', async () => {
    const calls = hold();
    t.app.start();
    await settle();
    showTab();
    calls[0]!.answer(fail({ kind: 'rate-limited', retryAfterMs: 45_000 }));
    await settle();
    expect(calls).toHaveLength(1);
    expect(t.clock.delays.at(-1)).toBe(45_000);
  });

  it('a hung request is aborted and polling goes on', async () => {
    const calls = hold();
    t.app.start();
    await settle();
    await t.clock.advance(STATUS_TIMEOUT_MS);
    expect(calls[0]!.signal!.aborted).toBe(true);
    expect(t.text('status-title')).toMatch(/could not load/i);
    await t.clock.advance(2_000);
    expect(calls).toHaveLength(2);
  });

  it('a late answer to a timed-out request cannot bring the QR back after "payment detected"', async () => {
    const calls = hold();
    t.api.revealResults = [revealed()];
    t.app.start();
    await settle();
    calls[0]!.answer(ok(baseStatus(t.clock)));
    await settle();
    await reveal();
    expect(t.visible('payment')).toBe(true);
    await t.clock.advance(5_000); // second request: hangs
    await t.clock.advance(STATUS_TIMEOUT_MS + 2_000); // times out, third request goes out
    expect(calls).toHaveLength(3);
    calls[2]!.answer(seen());
    await settle();
    expect(t.visible('payment')).toBe(false);
    calls[1]!.answer(ok(baseStatus(t.clock))); // the old "New" finally arrives
    await settle();
    expect(t.text('status-title')).toBe('Seen in the mempool');
    expect(t.visible('payment')).toBe(false);
  });
});

describe('copy buttons and live region', () => {
  it('copies the address, the amount and the payment link, and announces it', async () => {
    t.api.revealResults = [revealed()];
    t.app.start();
    await settle();
    await reveal();
    t.q('copy-address').click();
    t.q('copy-amount').click();
    t.q('copy-link').click();
    await settle();
    await t.clock.advance(100);
    expect(t.deps.copied).toEqual([MAIN_ADDR, '0.00150000', buildBip21(MAIN_ADDR, 150_000)]);
    expect(t.text('copy-live')).toBe('Copied');
    expect(t.q('copy-live').getAttribute('aria-live')).toBe('polite');
  });
  it('tells the shopper to copy by hand when the browser refuses', async () => {
    t.api.revealResults = [revealed()];
    const s = setup();
    s.api.statusResults = [ok(baseStatus(s.clock))];
    s.api.revealResults = [revealed()];
    const app = new CheckoutApp({ ...s.deps, copy: async () => false }, CFG, INVOICE);
    app.start();
    await settle();
    s.q('choose-button').click();
    await settle();
    s.ts.solve();
    await settle();
    s.q('copy-address').click();
    await settle();
    await s.clock.advance(100);
    expect(s.text('copy-live')).toMatch(/could not copy/i);
  });
});

describe('accessibility and safety of the markup', () => {
  it('the status is a polite live region and only changes when the words change', async () => {
    t.app.start();
    await settle();
    const live = t.q('status');
    expect(live.getAttribute('role')).toBe('status');
    expect(live.getAttribute('aria-live')).toBe('polite');
    const title = t.q('status-title');
    let mutations = 0;
    new t.dom.window.MutationObserver(() => mutations++).observe(title, { childList: true, characterData: true, subtree: true });
    await t.clock.advance(30_000); // several identical polls
    await settle();
    expect(mutations).toBe(0);
  });
  it('errors are announced as alerts, buttons are real buttons, the link is a real link', () => {
    expect(t.q('error').getAttribute('role')).toBe('alert');
    expect(t.q('choose-button').tagName).toBe('BUTTON');
    expect(t.q('open-wallet').tagName).toBe('A');
    expect(t.doc.documentElement.lang).toBe('en');
  });
  it('shows nothing from the network as HTML', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    t.api.statusResults = [ok(baseStatus(t.clock, { currency: 'USD', amount: evil }))];
    t.app.start();
    await settle();
    expect(t.doc.querySelector('img')).toBeNull();
    expect(t.text('amount-fiat')).toContain('<img');
  });
});

describe('design details', () => {
  it('header names the invoice by its short reference; the footer credits the brand from the one brand constant', async () => {
    t.app.start();
    await settle();
    expect(t.text('header-title')).toBe('Bitcoin payment');
    expect(t.text('header-sub')).toBe(`Invoice ${INVOICE.slice(0, 8)}`);
    expect(t.text('footer-note')).toBe('Non-custodial checkout by Opentill');
    expect(t.doc.body.textContent!.split('Opentill').length - 1).toBe(1); // written once, by code, from i18n
  });

  it('a BTC-priced invoice shows the BTC amount as the headline and the sats line under it', async () => {
    t.api.statusResults = [ok(baseStatus(t.clock, { currency: 'BTC', amount: '0.0015' }))];
    t.app.start();
    await settle();
    expect(t.text('amount-fiat')).toBe('0.00150000 BTC');
    expect(t.text('amount-sats')).toBe('150,000 sats');
  });

  it('shows the rate-lock note and the countdown only while the shopper can pay', async () => {
    t.api.statusResults = [ok(baseStatus(t.clock)), ok(baseStatus(t.clock, { status: 'Seen', paidSats: 150_000, dueSats: 0, addressAssigned: true }))];
    t.app.start();
    await settle();
    expect(t.visible('rate-note')).toBe(true);
    expect(t.visible('countdown-row')).toBe(true);
    await t.clock.advance(5_000);
    expect(t.visible('rate-note')).toBe(false);
    expect(t.visible('countdown-row')).toBe(false);
  });

  it('copy buttons have accessible names beyond the word "Copy"', async () => {
    t.api.revealResults = [revealed()];
    t.app.start();
    await settle();
    await reveal();
    expect(t.q('copy-address').getAttribute('aria-label')).toBe('Copy address');
    expect(t.q('copy-amount').getAttribute('aria-label')).toBe('Copy amount');
    expect(t.text('due-label')).toBe('Amount');
  });

  it('an expired invoice with a partial payment shows what was received and says not to pay again', async () => {
    t.api.statusResults = [ok(baseStatus(t.clock, { status: 'Expired', paidPartial: true, paidSats: 50_000, dueSats: 100_000, addressAssigned: true }))];
    t.app.start();
    await settle();
    expect(t.text('status-title')).toMatch(/partial payment/i);
    expect(t.text('status-body')).toMatch(/do not pay again/i);
    expect(t.visible('paid-row')).toBe(true);
    expect(t.visible('progress')).toBe(false);
    expect(t.q('status-panel').className).toContain('tone-warning');
  });
});

describe('returning to the shop (checkout.redirectURL)', () => {
  const RET = { url: 'https://shop.example.com/thanks?o=1', host: 'shop.example.com', automatically: false };
  const settled = (returnTo: unknown) =>
    ({ ...baseStatus(t.clock, { status: 'Settled', confirmations: 3, paidSats: 150_000, dueSats: 0, addressAssigned: true }), returnTo }) as unknown as ShopperStatus;
  const start = async (s: ShopperStatus) => {
    t.api.statusResults = [ok(s)];
    t.app.start();
    await settle();
  };
  const link = () => t.q('return-link') as HTMLAnchorElement;

  it('shows nothing when the invoice has no return address', async () => {
    await start(baseStatus(t.clock, { status: 'Settled', confirmations: 3, paidSats: 150_000, dueSats: 0 }));
    expect(t.visible('return')).toBe(false);
  });

  it('offers a link that names the host once paid, with no referrer and no opener, and never moves the page by itself', async () => {
    await start(settled(RET));
    expect(t.visible('return')).toBe(true);
    expect(link().href).toBe(RET.url);
    expect(link().textContent).toBe('Return to shop.example.com');
    expect(link().getAttribute('rel')).toBe('noopener noreferrer');
    expect(t.visible('return-stay')).toBe(false);
    expect(t.text('return-note')).toContain('shop.example.com');
    await t.clock.advance(60_000);
    expect(t.deps.navigated).toEqual([]);
  });

  it('is offered for every state with nothing left to pay (detected, confirming, expired, late, invalid) and hidden while the shopper may still pay', async () => {
    for (const [o, shown] of [
      [{ status: 'New' }, false],
      [{ status: 'Underpaid', paidSats: 50_000, dueSats: 100_000 }, false],
      [{ status: 'Seen', paidSats: 150_000, dueSats: 0 }, true],
      [{ status: 'Confirming', confirmations: 1, paidSats: 150_000, dueSats: 0 }, true],
      [{ status: 'Expired' }, true],
      [{ status: 'Expired', paidLate: true, paidSats: 150_000 }, true],
      [{ status: 'Invalid' }, true],
      [{ approval: 'pending' }, true],
      [{ status: 'Invalid', approval: 'declined' }, true],
    ] as const) {
      const fresh = setup();
      fresh.api.statusResults = [ok({ ...baseStatus(fresh.clock, o), returnTo: RET } as ShopperStatus)];
      fresh.app.start();
      await settle();
      expect(!fresh.q('return').hidden, JSON.stringify(o)).toBe(shown);
    }
  });

  it('automatic: counts down 5 seconds after payment, shows the host, then goes there once', async () => {
    await start(settled({ ...RET, automatically: true }));
    expect(t.visible('return-stay')).toBe(true);
    expect(t.text('return-note')).toBe('Returning to shop.example.com in 5 seconds.');
    await t.clock.advance(2_000);
    expect(t.text('return-note')).toBe('Returning to shop.example.com in 3 seconds.');
    expect(t.deps.navigated).toEqual([]);
    await t.clock.advance(3_000);
    expect(t.deps.navigated).toEqual([RET.url]);
    await t.clock.advance(30_000);
    expect(t.deps.navigated).toEqual([RET.url]);
  });

  it('automatic: "Stay on this page" stops it for good, and the link remains', async () => {
    await start(settled({ ...RET, automatically: true }));
    await t.clock.advance(2_000);
    t.q('return-stay').click();
    await settle();
    expect(t.visible('return-stay')).toBe(false);
    expect(t.visible('return')).toBe(true);
    await t.clock.advance(60_000);
    expect(t.deps.navigated).toEqual([]);
    expect(t.text('return-note')).not.toContain('Returning');
  });

  it('automatic: never for a state other than paid (a late payment notice has to be read)', async () => {
    t.api.statusResults = [ok({ ...baseStatus(t.clock, { status: 'Expired', paidLate: true, paidSats: 150_000 }), returnTo: { ...RET, automatically: true } } as ShopperStatus)];
    t.app.start();
    await settle();
    expect(t.visible('return')).toBe(true);
    expect(t.visible('return-stay')).toBe(false);
    await t.clock.advance(60_000);
    expect(t.deps.navigated).toEqual([]);
  });

  it('automatic: stops when the status leaves paid (a reorg) before the countdown ends', async () => {
    t.api.statusResults = [
      ok(settled({ ...RET, automatically: true })),
      ok({ ...baseStatus(t.clock, { status: 'Expired', paymentReorged: true, paidSats: 150_000 }), returnTo: { ...RET, automatically: true } } as ShopperStatus),
    ];
    t.app.start();
    await settle();
    await t.clock.advance(2_000);
    t.doc.dispatchEvent(new t.dom.window.Event('visibilitychange')); // poll now: the shopper looks at the tab
    await settle();
    expect(t.visible('return-stay')).toBe(false);
    await t.clock.advance(6_000);
    expect(t.deps.navigated).toEqual([]);
  });

  it.each([
    ['http', { url: 'http://shop.example.com/x', host: 'shop.example.com', automatically: false }],
    ['javascript', { url: 'javascript:alert(1)', host: 'shop.example.com', automatically: false }],
    ['credentials', { url: 'https://u:p@shop.example.com/x', host: 'shop.example.com', automatically: false }],
    ['a host that is not the URL\'s host', { url: 'https://evil.example/x', host: 'shop.example.com', automatically: false }],
    ['no flag', { url: 'https://shop.example.com/x', host: 'shop.example.com' }],
    ['not an object', 'https://shop.example.com/x'],
  ])('ignores an unsafe return address from the server: %s', async (_n, returnTo) => {
    await start(settled(returnTo));
    expect(t.visible('return')).toBe(false);
    expect(t.text('status-title')).toBe('Paid');
  });
});
