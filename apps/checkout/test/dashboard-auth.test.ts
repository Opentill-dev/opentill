// @vitest-environment node
// Merchant sign-in in the real dashboard page (jsdom), ADR 0011: sign-in with a passkey or an email link (both
// behind Turnstile), the link taken out of the address bar, first-run passkey, CSRF on every write, the step-up
// dialog with retry, the store switcher and roles, the wallet connect and change screens, Security, API keys and
// Activity. The server is a fake same-origin API; WebAuthn and Turnstile are fakes.
import { beforeEach, describe, expect, it } from 'vitest';
import { Dashboard } from '../src/dashboard/app';
import type { Webauthn } from '../src/dashboard/auth';
import { FakeTurnstile, page, settle } from './helpers';

interface Call { url: string; method: string; headers: Record<string, string>; body: unknown; credentials?: string }
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const OLD = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';
const NEW = 'bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g';
const TOKEN = 'A'.repeat(43);

const session = (o: Record<string, unknown> = {}) => ({
  authenticated: true, user: { id: 'u1', email: 'owner@shop.example' }, method: 'passkey', csrfToken: 'csrf-1', stepUpUntil: NOW + 300_000, expiresAt: NOW + 12 * 3_600_000,
  passkeys: 1, recoveryCodesLeft: 10, stores: [{ id: 's1', name: 'Corner Shop', role: 'owner' }], features: { email: true, walletConnect: true, walletChange: true }, ...o,
});
const walletState = (o: Record<string, unknown> = {}) => ({ features: { connect: true, change: true, email: true }, cooldownHours: 72, network: 'mainnet', wallet: null, change: null, ...o });
const connected = { id: 'w1', scriptType: 'p2wpkh', firstAddress: OLD, fingerprint: '1a2b3c4d5e6f7a8b', origin: null, createdAt: NOW - 86_400_000 };
const CHALLENGE = `Opentill wallet change | host pay.example.com | store s1 | new first address ${NEW} | new wallet 9f8e7d6c5b4a3921 | request r1 | valid until 2026-12-04T12:00:00Z`;
const pending = { id: 'r1', status: 'pending', requestedAt: NOW, requestedBy: 'owner@shop.example', scriptType: 'p2wpkh', newFirstAddress: NEW, newFingerprint: '9f8e7d6c5b4a3921', oldFirstAddress: OLD, challenge: CHALLENGE, approveBy: NOW + 86_400_000, approvedAt: null, approvalMethod: null, effectiveAt: null };
const approved = { ...pending, status: 'approved', challenge: null, approveBy: null, approvedAt: NOW, approvalMethod: 'signature', effectiveAt: NOW + 72 * 3_600_000 };

let calls: Call[];
let routes: Array<(c: Call) => Response | undefined>;
let defaults: Array<(c: Call) => Response | undefined>;
let dom: ReturnType<typeof page>;
let doc: Document;
let copied: string[];
let turnstile: FakeTurnstile;
let webauthn: Webauthn & { gets: unknown[]; creates: unknown[]; fail?: Error };
let dash: Dashboard;
let sessionAnswer: Record<string, unknown>;
let wallet: Record<string, unknown>;

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const call: Call = { url: String(input), method: init?.method ?? 'GET', headers: { ...((init?.headers ?? {}) as Record<string, string>) }, body: init?.body ? JSON.parse(String(init.body)) : undefined, credentials: init?.credentials };
  calls.push(call);
  for (const r of [...routes, ...defaults]) {
    const res = r(call);
    if (res) return res;
  }
  return json(404, { code: 'not-found', message: 'Not found' });
}) as typeof fetch;
const route = (method: string, pattern: RegExp, res: (c: Call) => Response) => routes.push((c) => (c.method === method && pattern.test(c.url) ? res(c) : undefined));
/** Answer `first` once, then `then` for every later call. */
const once = (method: string, pattern: RegExp, first: () => Response, then: () => Response) => {
  let n = 0;
  route(method, pattern, () => (n++ === 0 ? first() : then()));
};
const $ = <T extends HTMLElement = HTMLElement>(id: string) => doc.getElementById(id) as T;
const visible = (id: string) => !$(id).hidden;
const text = (id: string) => $(id).textContent ?? '';
const submit = async (id: string) => {
  $(id).dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await settle();
};
const click = async (el: HTMLElement) => {
  el.click();
  await settle();
};
const goTo = async (view: string) => {
  dom.window.location.hash = view;
  dom.window.dispatchEvent(new dom.window.HashChangeEvent('hashchange'));
  await settle();
};

function boot(url = 'https://pay.example.com/dashboard') {
  dom = page('dashboard.html', { network: 'mainnet', turnstileSiteKey: 'k' }, url);
  doc = dom.window.document;
  copied = [];
  turnstile = new FakeTurnstile();
  webauthn = {
    gets: [],
    creates: [],
    supported: () => true,
    get: async (o) => {
      if (webauthn.fail) throw webauthn.fail;
      webauthn.gets.push(o);
      return { id: 'cred-1', type: 'public-key', response: { signature: 'sig' } };
    },
    create: async (o) => {
      webauthn.creates.push(o);
      return { id: 'cred-2', type: 'public-key', response: { attestationObject: 'att' } };
    },
  };
  dash = new Dashboard({ doc, fetch: fakeFetch, storage: dom.window.sessionStorage, now: () => NOW, copy: async (t) => (copied.push(t), true), webauthn, loadTurnstile: async () => turnstile.api });
}
const start = async () => {
  await dash.start();
  await settle();
};

beforeEach(() => {
  calls = [];
  routes = [];
  sessionAnswer = session();
  wallet = walletState({ wallet: connected });
  defaults = [
    (c) => (c.method === 'GET' && c.url === '/auth/session' ? json(200, sessionAnswer) : undefined),
    (c) => (c.method === 'GET' && /\/wallet$/.test(c.url) ? json(200, wallet) : undefined),
    (c) => (c.method === 'GET' && /wallet-gap-limit$/.test(c.url) ? json(200, { wallet: false, walletGapLimit: 20 }) : undefined),
    (c) => (c.method === 'GET' && /\/invoices\?/.test(c.url) ? json(200, []) : undefined),
    (c) => (c.method === 'GET' && /\/limits$/.test(c.url) ? json(200, { maxInvoiceSats: 1_000_000, maxInvoiceSatsCeiling: 100_000_000, defaultMaxInvoiceSats: 1_000_000, requiredConfirmations: 2, confirmationTiers: [], disabled: false }) : undefined),
  ];
  boot();
});

describe('sign-in', () => {
  beforeEach(() => {
    sessionAnswer = { authenticated: false, signIn: true, email: true };
  });

  it('signed out: only the sign-in screen, no navigation, and only GET /auth/session was called', async () => {
    await start();
    expect(visible('signin-view')).toBe(true);
    expect(visible('sidebar-nav')).toBe(false);
    for (const v of ['invoices', 'wallet', 'security', 'api-keys']) expect(visible(`${v}-view`)).toBe(false);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['GET /auth/session']);
    expect(text('view-title')).toBe('Sign in');
  });

  it('passkey: Turnstile for "sign-in", then the options with its token, the browser prompt, verify -> the store', async () => {
    route('POST', /^\/auth\/passkey\/options$/, () => json(200, { challengeId: 'ch1', options: { challenge: 'c1', rpId: 'pay.example.com' } }));
    route('POST', /^\/auth\/passkey\/verify$/, () => json(200, session()));
    await start();
    $('signin-passkey').click();
    await settle();
    expect(turnstile.renders.at(-1)!.options.action).toBe('sign-in');
    turnstile.solve('ts-token');
    await settle();
    const opts = calls.find((c) => c.url === '/auth/passkey/options')!;
    expect(opts.headers['cf-turnstile-response']).toBe('ts-token');
    expect(opts.credentials).toBe('same-origin');
    expect(webauthn.gets).toEqual([{ challenge: 'c1', rpId: 'pay.example.com' }]);
    expect(calls.find((c) => c.url === '/auth/passkey/verify')!.body).toEqual({ challengeId: 'ch1', response: { id: 'cred-1', type: 'public-key', response: { signature: 'sig' } } });
    expect(visible('invoices-view')).toBe(true);
    expect(text('store-card-title')).toBe('Corner Shop');
    expect(text('store-card-sub')).toBe('Owner');
  });

  it('a cancelled passkey prompt says so plainly and stays on sign-in', async () => {
    route('POST', /^\/auth\/passkey\/options$/, () => json(200, { challengeId: 'ch1', options: { challenge: 'c1' } }));
    webauthn.fail = Object.assign(new Error('x'), { name: 'NotAllowedError' });
    await start();
    $('signin-passkey').click();
    await settle();
    turnstile.solve();
    await settle();
    expect(text('signin-state')).toMatch(/passkey prompt was closed/);
    expect(visible('signin-view')).toBe(true);
    expect(calls.some((c) => c.url === '/auth/passkey/verify')).toBe(false);
  });

  it('email: Turnstile for "email-link", then the same neutral answer for any address', async () => {
    route('POST', /^\/auth\/magic-link$/, () => json(202, { sent: true, message: 'If an account exists for that address, a sign-in link is on its way.' }));
    await start();
    $<HTMLInputElement>('signin-email').value = 'owner@shop.example';
    await submit('signin-email-form');
    expect(turnstile.renders.at(-1)!.options.action).toBe('email-link');
    turnstile.solve('t2');
    await settle();
    const req = calls.find((c) => c.url === '/auth/magic-link')!;
    expect(req.body).toEqual({ email: 'owner@shop.example' });
    expect(req.headers['cf-turnstile-response']).toBe('t2');
    expect(text('signin-state')).toMatch(/If an account exists/);
  });

  it('sign-in not configured: says so and offers nothing', async () => {
    sessionAnswer = { authenticated: false, signIn: false, email: false };
    await start();
    expect(visible('signin-unavailable')).toBe(true);
    expect(visible('signin-methods')).toBe(false);
  });

  it('an email link: the token leaves the address bar before anything else, is POSTed once, and a user without a passkey is asked to add one', async () => {
    boot(`https://pay.example.com/dashboard#link=${TOKEN}`);
    route('POST', /^\/auth\/magic-link\/consume$/, () => json(200, session({ method: 'magic-link', passkeys: 0, purpose: 'sign-in' })));
    route('POST', /^\/account\/passkeys\/options$/, () => json(200, { challengeId: 'reg1', options: { challenge: 'r', user: { id: 'u' } } }));
    route('POST', /^\/account\/passkeys$/, () => json(201, { passkey: { id: 'cred-2', name: 'MacBook' }, session: session({ csrfToken: 'csrf-2' }) }));
    await start();
    expect(dom.window.location.hash).toBe('');
    expect(dom.window.location.href).not.toContain(TOKEN);
    const consume = calls.filter((c) => c.url === '/auth/magic-link/consume');
    expect(consume).toHaveLength(1);
    expect(consume[0]!.body).toEqual({ token: TOKEN });
    expect(visible('firstrun-view')).toBe(true);
    $<HTMLInputElement>('firstrun-name').value = 'MacBook';
    await submit('firstrun-form');
    expect(webauthn.creates).toHaveLength(1);
    const reg = calls.find((c) => c.url === '/account/passkeys')!;
    expect(reg.body).toMatchObject({ challengeId: 'reg1', name: 'MacBook' });
    expect(reg.headers['X-CSRF-Token']).toBe('csrf-1');
    expect(visible('invoices-view')).toBe(true);
  });

  it('a link that cannot be used shows why on the sign-in screen', async () => {
    boot(`https://pay.example.com/dashboard#link=${TOKEN}`);
    sessionAnswer = { authenticated: false, signIn: true, email: true };
    route('POST', /^\/auth\/magic-link\/consume$/, () => json(400, { code: 'link-invalid', message: 'This link cannot be used: it was used already.' }));
    await start();
    expect(visible('signin-view')).toBe(true);
    expect(text('signin-state')).toMatch(/used already/);
  });
});

describe('the session', () => {
  it('every write sends the CSRF token, same-origin credentials and never an Authorization header', async () => {
    route('PUT', /wallet-gap-limit$/, () => json(200, { walletGapLimit: 40 }));
    await start();
    await goTo('wallet');
    $<HTMLInputElement>('gap-input').value = '40';
    await submit('gap-form');
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(put.url).toBe('/session/v1/stores/s1/wallet-gap-limit');
    expect(put.headers['X-CSRF-Token']).toBe('csrf-1');
    expect(put.credentials).toBe('same-origin');
    expect(calls.every((c) => !('Authorization' in c.headers))).toBe(true);
    expect(dom.window.sessionStorage.length).toBeLessThanOrEqual(1); // at most the chosen store id, never a secret
    expect(JSON.stringify({ ...dom.window.sessionStorage })).not.toMatch(/csrf|otk_/);
  });

  it('step-up: a 403 step-up-required opens the dialog; the passkey confirms and the request is retried once with the new token', async () => {
    once('PUT', /wallet-gap-limit$/, () => json(403, { code: 'step-up-required', message: 'Confirm it is you.' }), () => json(200, { walletGapLimit: 40 }));
    route('POST', /^\/auth\/step-up\/passkey\/options$/, () => json(200, { challengeId: 's1', options: { challenge: 'su' } }));
    route('POST', /^\/auth\/step-up\/passkey\/verify$/, () => json(200, session({ csrfToken: 'csrf-2' })));
    await start();
    await goTo('wallet');
    $<HTMLInputElement>('gap-input').value = '40';
    $('gap-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await settle();
    expect(visible('stepup')).toBe(true);
    expect(visible('stepup-passkey')).toBe(true);
    expect(visible('stepup-email')).toBe(false);
    await click($('stepup-passkey'));
    expect(visible('stepup')).toBe(false);
    const puts = calls.filter((c) => c.method === 'PUT');
    expect(puts.map((c) => c.headers['X-CSRF-Token'])).toEqual(['csrf-1', 'csrf-2']);
    expect(text('gap-save-state')).toMatch(/now 40/);
  });

  it('step-up cancelled: the request stays refused and is not retried; a recovery code also works', async () => {
    route('PUT', /wallet-gap-limit$/, () => json(403, { code: 'step-up-required', message: 'Confirm it is you (passkey) to continue.' }));
    route('POST', /^\/auth\/step-up\/recovery-code$/, () => json(200, session({ csrfToken: 'csrf-3' })));
    await start();
    await goTo('wallet');
    $<HTMLInputElement>('gap-input').value = '40';
    $('gap-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await settle();
    await click($('stepup-cancel'));
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
    expect(text('gap-save-state')).toMatch(/Confirm it is you/);
    $('gap-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await settle();
    $<HTMLInputElement>('stepup-code').value = 'abcde-fghij';
    await submit('stepup-recovery');
    expect(calls.find((c) => c.url === '/auth/step-up/recovery-code')!.body).toEqual({ code: 'abcde-fghij' });
  });

  it('a user without a passkey is offered the email confirmation in the dialog', async () => {
    sessionAnswer = session({ passkeys: 0 });
    dom.window.sessionStorage.setItem('opentill:dashboard:passkey-later', '1');
    route('PUT', /wallet-gap-limit$/, () => json(403, { code: 'step-up-required', message: 'x' }));
    route('POST', /^\/auth\/step-up\/email$/, () => json(202, { sent: true, message: 'We sent a confirmation link to owner@shop.example.' }));
    await start();
    await goTo('wallet');
    $<HTMLInputElement>('gap-input').value = '40';
    $('gap-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await settle();
    expect(visible('stepup-passkey')).toBe(false);
    expect(visible('stepup-email')).toBe(true);
    await click($('stepup-email'));
    expect(text('stepup-state')).toMatch(/We sent a confirmation link/);
  });

  it('LOGIN-01: a strong step-up (wallet, webhooks, keys) is never offered by email; a user without a passkey is told to add one first', async () => {
    sessionAnswer = session({ passkeys: 0 });
    dom.window.sessionStorage.setItem('opentill:dashboard:passkey-later', '1');
    route('PUT', /wallet-gap-limit$/, () => json(403, { code: 'step-up-required', strong: true, message: 'An email link is not enough for this.' }));
    await start();
    await goTo('wallet');
    $<HTMLInputElement>('gap-input').value = '40';
    $('gap-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await settle();
    expect(visible('stepup')).toBe(true);
    expect(visible('stepup-passkey')).toBe(false);
    expect(visible('stepup-email')).toBe(false);
    expect(text('stepup-lead')).toMatch(/needs a passkey or a recovery code/);
    expect(text('stepup-lead')).toMatch(/add a passkey/);
    await click($('stepup-cancel'));
    expect(calls.some((c) => c.url === '/auth/step-up/email')).toBe(false);
  });

  it('LOGIN-01: a user with a passkey asked for a strong step-up gets the passkey and recovery code, no email', async () => {
    route('PUT', /wallet-gap-limit$/, () => json(403, { code: 'step-up-required', strong: true, message: 'x' }));
    await start();
    await goTo('wallet');
    $<HTMLInputElement>('gap-input').value = '40';
    $('gap-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await settle();
    expect(visible('stepup-passkey')).toBe(true);
    expect(visible('stepup-recovery')).toBe(true);
    expect(visible('stepup-email')).toBe(false);
  });

  it('a 401 (session ended) goes back to sign-in', async () => {
    await start();
    sessionAnswer = { authenticated: false, signIn: true, email: true };
    route('GET', /wallet-gap-limit$/, () => json(401, { code: 'unauthenticated', message: 'Sign in to continue.' }));
    await goTo('wallet');
    await settle();
    expect(visible('signin-view')).toBe(true);
    expect(text('signin-state')).toMatch(/session ended/);
  });

  it('sign out', async () => {
    route('POST', /^\/auth\/sign-out$/, () => json(200, { signedOut: true }));
    await start();
    sessionAnswer = { authenticated: false, signIn: true, email: true };
    await click($('sidebar-signout'));
    expect(calls.find((c) => c.url === '/auth/sign-out')!.headers['X-CSRF-Token']).toBe('csrf-1');
    expect(visible('signin-view')).toBe(true);
    expect(text('signin-state')).toMatch(/signed out/);
  });
});

describe('stores and roles', () => {
  it('several stores: a switcher; switching changes the store of every request', async () => {
    sessionAnswer = session({ stores: [{ id: 's1', name: 'Corner Shop', role: 'owner' }, { id: 's2', name: 'Market Stall', role: 'viewer' }] });
    await start();
    expect(visible('store-switch-wrap')).toBe(true);
    const sw = $<HTMLSelectElement>('store-switch');
    sw.value = 's2';
    sw.dispatchEvent(new dom.window.Event('change'));
    await settle();
    expect(calls.at(-1)!.url).toMatch(/^\/session\/v1\/stores\/s2\//);
    expect(text('store-card-title')).toBe('Market Stall');
    expect(text('store-card-sub')).toBe('Viewer (read only)');
  });

  it('a viewer sees no owner-only navigation and no write controls', async () => {
    sessionAnswer = session({ stores: [{ id: 's1', name: 'Corner Shop', role: 'viewer' }] });
    wallet = walletState({ wallet: connected, change: approved });
    await start();
    for (const v of ['activity', 'api-keys']) expect(doc.querySelector(`.nav-link[data-view="${v}"]`)!.closest('li')!.hidden).toBe(true);
    await goTo('api-keys');
    expect(visible('invoices-view')).toBe(true); // owner-only screen: back to invoices
    await goTo('wallet');
    expect(text('wallet-status')).toMatch(/takes effect in 3 days/);
    expect(doc.getElementById('wallet-cancel')).toBeNull();
    expect(doc.getElementById('wallet-change-start')).toBeNull();
    expect(visible('gap-form')).toBe(false);
    await goTo('webhooks');
    expect(visible('wh-add')).toBe(false);
  });
});

describe('wallet: connect and protected change', () => {
  beforeEach(() => {
    route('POST', /wallet\/preview$/, () => json(200, { status: 'ready', network: 'mainnet', scriptType: 'p2wpkh', firstAddress: NEW }));
  });

  it('no wallet: preview, then "yes" connects with the confirmed first address', async () => {
    wallet = walletState();
    route('POST', /wallet\/connect$/, () => {
      wallet = walletState({ wallet: { ...connected, firstAddress: NEW } });
      return json(201, { connected: true, firstAddress: NEW });
    });
    await start();
    await goTo('wallet');
    expect(visible('wallet-entry')).toBe(true);
    $<HTMLTextAreaElement>('wallet-input').value = 'zpub6rExample';
    await submit('wallet-form');
    expect(text('wallet-result')).toMatch(/Does this match the first receive address in your wallet\?/);
    await click($('wallet-confirm'));
    expect(calls.find((c) => c.url.endsWith('/wallet/connect'))!.body).toEqual({ descriptor: 'zpub6rExample', scriptType: 'p2wpkh', confirmedFirstAddress: NEW });
    expect(text('wallet-status')).toMatch(/Connected wallet/);
    expect(text('wallet-status')).toContain(NEW.slice(-4));
  });

  it('a bare xpub: nothing happens without a pick; the pick and its first address are sent', async () => {
    wallet = walletState();
    routes.unshift((c) => (c.method === 'POST' && /wallet\/preview$/.test(c.url) ? json(200, { status: 'address-type-required', network: 'mainnet', choices: [
      { scriptType: 'p2wpkh', label: 'Native SegWit (bc1q...)', firstAddress: OLD },
      { scriptType: 'p2tr', label: 'Taproot (bc1p...)', firstAddress: 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr' },
    ] }) : undefined));
    route('POST', /wallet\/connect$/, () => json(201, { connected: true }));
    await start();
    await goTo('wallet');
    $<HTMLTextAreaElement>('wallet-input').value = 'xpubXXX';
    await submit('wallet-form');
    const form = $('wallet-result').querySelector('form')!;
    form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await settle();
    expect(form.textContent).toMatch(/Nothing is saved without a choice/);
    expect(calls.some((c) => c.url.endsWith('/wallet/connect'))).toBe(false);
    $<HTMLInputElement>('wallet-choice-1').checked = true;
    form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await settle();
    expect(calls.find((c) => c.url.endsWith('/wallet/connect'))!.body).toEqual({ descriptor: 'xpubXXX', scriptType: 'p2tr', confirmedFirstAddress: 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr' });
  });

  it('a private key is refused in the page, before anything is sent', async () => {
    wallet = walletState();
    await start();
    await goTo('wallet');
    $<HTMLTextAreaElement>('wallet-input').value = 'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi';
    await submit('wallet-form');
    expect(text('wallet-result')).toMatch(/That is a private key/);
    expect(calls.filter((c) => c.url.includes('wallet/preview'))).toHaveLength(0);
  });

  it('a wallet: "Change wallet" files a request; the pending panel shows the exact challenge to sign with the CURRENT wallet', async () => {
    route('POST', /wallet\/change-request$/, () => {
      wallet = walletState({ wallet: connected, change: pending });
      return json(202, pending);
    });
    await start();
    await goTo('wallet');
    expect(text('wallet-status')).toMatch(/Connected wallet/);
    expect(text('wallet-status')).toMatch(/1a2b 3c4d 5e6f 7a8b/);
    await click($('wallet-change-start'));
    expect(text('wallet-entry-note')).toMatch(/signature by your CURRENT wallet/);
    $<HTMLTextAreaElement>('wallet-input').value = 'zpubNEW';
    await submit('wallet-form');
    await click($('wallet-confirm'));
    expect(calls.find((c) => c.url.endsWith('/wallet/change-request'))!.body).toEqual({ descriptor: 'zpubNEW', scriptType: 'p2wpkh', confirmedFirstAddress: NEW });
    expect(text('wallet-status')).toMatch(/waiting for approval/);
    expect(text('wallet-challenge')).toBe(CHALLENGE);
    expect(text('wallet-sign')).toContain(OLD);
    expect(text('wallet-sign')).toMatch(/Sparrow/);
    expect(text('wallet-sign')).toMatch(/Electrum/);
    $('wallet-sign').querySelector<HTMLButtonElement>('button[aria-label="Copy the text to sign"]')!.click();
    await settle();
    expect(copied).toEqual([CHALLENGE]);
  });

  it('pending: the signature is sent; a refusal says why; success shows the cooldown banner', async () => {
    wallet = walletState({ wallet: connected, change: pending });
    once('POST', /change-request\/r1\/signature$/, () => json(422, { code: 'signature-invalid', message: `The signature does not verify. Sign the exact text with the address ${OLD}.` }), () => {
      wallet = walletState({ wallet: connected, change: approved });
      return json(200, approved);
    });
    await start();
    await goTo('wallet');
    $<HTMLTextAreaElement>('wallet-signature').value = ' H1x2y3== ';
    await submit('wallet-sign-form');
    expect(text('wallet-sign-state')).toMatch(/does not verify/);
    await submit('wallet-sign-form');
    expect(calls.filter((c) => c.url.endsWith('/signature')).map((c) => c.body)).toEqual([{ signature: 'H1x2y3==' }, { signature: 'H1x2y3==' }]);
    expect(text('wallet-cooldown')).toMatch(/takes effect in 3 days/);
    expect(text('wallet-cooldown')).toMatch(/new invoices keep using the current wallet/);
  });

  it('pending: "my wallet cannot sign" asks for the email approval', async () => {
    wallet = walletState({ wallet: connected, change: pending });
    route('POST', /change-request\/r1\/email$/, () => json(202, { sent: true, message: 'We sent an approval link to owner@shop.example.' }));
    await start();
    await goTo('wallet');
    await click($('wallet-email'));
    expect(text('wallet-sign')).toMatch(/We sent an approval link/);
  });

  it('LOGIN-04: a change on hold because no owner could be alerted says so; the entry note and the email button state the longer email cooldown', async () => {
    wallet = walletState({ wallet: connected, change: { ...pending, alertsPending: true }, emailCooldownHours: 168 });
    await start();
    await goTo('wallet');
    expect(text('wallet-status')).toMatch(/No owner has been alerted by email yet/);
    expect(text('wallet-status')).toMatch(/on hold/);
    expect(text('wallet-email')).toMatch(/waits 168 hours/);
    wallet = walletState({ wallet: connected, change: pending });
    await goTo('wallet');
    expect(text('wallet-status')).not.toMatch(/No owner has been alerted/);
  });

  it('cooldown: the banner, the old and new first address, and Cancel with two clicks', async () => {
    wallet = walletState({ wallet: connected, change: approved });
    route('POST', /change-request\/r1\/cancel$/, () => {
      wallet = walletState({ wallet: connected });
      return json(200, { cancelled: true });
    });
    await start();
    await goTo('wallet');
    expect(text('wallet-status')).toContain(OLD.slice(-4));
    expect(text('wallet-status')).toContain(NEW.slice(-4));
    $('wallet-cancel').click();
    expect(calls.some((c) => c.url.endsWith('/cancel'))).toBe(false);
    await click($('wallet-cancel'));
    expect(calls.find((c) => c.url.endsWith('/cancel'))!.headers['X-CSRF-Token']).toBe('csrf-1');
    expect(text('wallet-status')).toMatch(/Connected wallet/);
  });

  it('change turned off (no email on this deployment): says so, offers no change button', async () => {
    wallet = walletState({ wallet: connected, features: { connect: true, change: false, email: false } });
    await start();
    await goTo('wallet');
    expect(text('wallet-status')).toMatch(/email is not configured/);
    expect(doc.getElementById('wallet-change-start')).toBeNull();
  });
});

describe('Security', () => {
  beforeEach(() => {
    route('GET', /^\/account\/passkeys$/, () => json(200, { passkeys: [{ id: 'p1', name: 'MacBook', createdAt: NOW - 1000, lastUsedAt: NOW, backedUp: true }, { id: 'p2', name: 'YubiKey', createdAt: NOW - 500, lastUsedAt: null, backedUp: false }], canRemoveLast: true }));
    route('GET', /^\/account\/recovery-codes$/, () => json(200, { remaining: 3, generatedAt: NOW - 86_400_000 }));
    route('GET', /^\/account\/sessions$/, () => json(200, { sessions: [
      { id: 'sa', current: true, method: 'passkey', createdAt: NOW, lastSeenAt: NOW, expiresAt: NOW + 1, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15' },
      { id: 'sb', current: false, method: 'magic-link', createdAt: NOW, lastSeenAt: NOW, expiresAt: NOW + 1, userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/120.0' },
    ] }));
  });

  it('lists passkeys, recovery codes and sessions; removes a passkey with two clicks; revokes another session', async () => {
    route('DELETE', /^\/account\/passkeys\/p2$/, () => json(200, { removed: true }));
    route('DELETE', /^\/account\/sessions\/sb$/, () => json(200, { revoked: true }));
    await start();
    await goTo('security');
    expect(text('pk-list')).toMatch(/MacBook.*Synced passkey/);
    expect(text('pk-list')).toMatch(/YubiKey.*Device-bound/);
    expect(text('rc-state')).toMatch(/Unused codes3/);
    expect(text('sess-list')).toMatch(/Safari on macOS/);
    expect(text('sess-list')).toMatch(/Chrome on Android/);
    expect(text('sess-list')).toMatch(/This browser/);
    const removeBtn = [...$('pk-list').querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent === 'Remove')[1]!;
    removeBtn.click();
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await click(removeBtn);
    expect(calls.find((c) => c.method === 'DELETE')!.url).toBe('/account/passkeys/p2');
    await click([...$('sess-list').querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Sign out')!);
    expect(calls.some((c) => c.method === 'DELETE' && c.url === '/account/sessions/sb')).toBe(true);
  });

  it('adds a passkey with its name', async () => {
    route('POST', /^\/account\/passkeys\/options$/, () => json(200, { challengeId: 'reg', options: { challenge: 'x' } }));
    route('POST', /^\/account\/passkeys$/, () => json(201, { passkey: { id: 'p3', name: 'Phone' }, session: session({ csrfToken: 'csrf-9' }) }));
    await start();
    await goTo('security');
    $<HTMLInputElement>('pk-name').value = 'Phone';
    await submit('pk-add-form');
    expect(calls.find((c) => c.url === '/account/passkeys' && c.method === 'POST')!.body).toMatchObject({ name: 'Phone' });
    expect(text('pk-add-state')).toBe('Passkey added.');
  });

  it('new recovery codes are given once: shown on request, with a copy button', async () => {
    const codes = Array.from({ length: 10 }, (_, i) => `abcd${i}-efgh${i}`);
    route('POST', /^\/account\/recovery-codes$/, () => json(201, { codes, message: 'Store these codes somewhere safe.' }));
    await start();
    await goTo('security');
    await click($('rc-generate'));
    await click($('rc-toggle'));
    expect(text('rc-list').split('\n')).toEqual(codes);
    $('rc-codes').querySelector<HTMLButtonElement>('button[aria-label="Copy the recovery codes"]')!.click();
    await settle();
    expect(copied).toEqual([codes.join('\n')]);
  });

  it('sign out everywhere returns to sign-in', async () => {
    route('POST', /^\/auth\/sign-out-everywhere$/, () => json(200, { signedOut: true, sessions: 2 }));
    await start();
    await goTo('security');
    sessionAnswer = { authenticated: false, signIn: true, email: true };
    await click($('signout-all'));
    expect(visible('signin-view')).toBe(true);
    expect(text('signin-state')).toMatch(/signed out everywhere \(2 sessions\)/);
  });
});

describe('LOGINFIX-01: a new passkey or recovery code is held for a while', () => {
  const HOLD_UNTIL = NOW + 40 * 3_600_000;
  const HOLD_MESSAGE = 'The passkey or recovery codes you confirmed with are less than 72 hours old, so they cannot do this yet. Confirm with an older passkey or recovery code, or try again after 2026-12-05 04:00:00 UTC.';

  it('the Security and Wallet screens say what cannot be done yet, why, and until when; nothing is said when no hold applies', async () => {
    sessionAnswer = session({ newFactorHoldUntil: HOLD_UNTIL, newFactorHoldHours: 72 });
    route('GET', /^\/account\/passkeys$/, () => json(200, { passkeys: [], canRemoveLast: true }));
    route('GET', /^\/account\/recovery-codes$/, () => json(200, { remaining: 0, generatedAt: null }));
    route('GET', /^\/account\/sessions$/, () => json(200, { sessions: [] }));
    await start();
    await goTo('security');
    expect(text('sec-hold')).toMatch(/less than 72 hours old/);
    expect(text('sec-hold')).toMatch(/wallet change, approve one by email, remove a passkey or replace an existing set of recovery codes/);
    expect(text('sec-hold')).toMatch(/older passkey or recovery code/);
    expect($('sec-hold').textContent).toContain('2026');
    await goTo('wallet');
    expect(text('wallet-status')).toMatch(/cannot do everything yet/);
    // a viewer is not told (they cannot change the wallet anyway); an aged factor shows nothing
    sessionAnswer = session({ newFactorHoldUntil: null, newFactorHoldHours: 72 });
    await dash.refresh();
    await goTo('security');
    expect(text('sec-hold')).toBe('');
  });

  it('403 new-factor-hold: the dialog gives the reason with the time and asks for an older passkey or recovery code; the old passkey confirms and the request is retried once', async () => {
    once('POST', /wallet\/change-request$/, () => json(403, { code: 'new-factor-hold', holdUntil: HOLD_UNTIL, holdHours: 72, message: HOLD_MESSAGE }), () => json(202, pending));
    route('POST', /wallet\/preview$/, () => json(200, { status: 'ready', network: 'mainnet', scriptType: 'p2wpkh', firstAddress: NEW }));
    route('POST', /^\/auth\/step-up\/passkey\/options$/, () => json(200, { challengeId: 's1', options: { challenge: 'su' } }));
    route('POST', /^\/auth\/step-up\/passkey\/verify$/, () => json(200, session({ csrfToken: 'csrf-2' })));
    await start();
    await goTo('wallet');
    await click($('wallet-change-start'));
    $<HTMLTextAreaElement>('wallet-input').value = 'zpubNEW';
    await submit('wallet-form');
    await click($('wallet-confirm'));
    // the dialog is open with the reason
    expect(visible('stepup')).toBe(true);
    expect(text('stepup-lead')).toContain('less than 72 hours old');
    expect(text('stepup-lead')).toMatch(/older passkey or recovery code/);
    expect(visible('stepup-email')).toBe(false);
    await click($('stepup-passkey'));
    expect(visible('stepup')).toBe(false);
    const posts = calls.filter((c) => c.method === 'POST' && /change-request$/.test(c.url));
    expect(posts.map((c) => c.headers['X-CSRF-Token'])).toEqual(['csrf-1', 'csrf-2']);
  });

  it('a hold that remains after the retry is shown as the server\'s message, not asked for again', async () => {
    route('DELETE', /^\/account\/passkeys\/p2$/, () => json(403, { code: 'new-factor-hold', holdUntil: HOLD_UNTIL, holdHours: 72, message: HOLD_MESSAGE }));
    route('GET', /^\/account\/passkeys$/, () => json(200, { passkeys: [{ id: 'p1', name: 'A', createdAt: NOW - 1000, lastUsedAt: NOW, backedUp: true }, { id: 'p2', name: 'B', createdAt: NOW - 500, lastUsedAt: null, backedUp: false }], canRemoveLast: true }));
    route('GET', /^\/account\/recovery-codes$/, () => json(200, { remaining: 3, generatedAt: NOW }));
    route('GET', /^\/account\/sessions$/, () => json(200, { sessions: [] }));
    route('POST', /^\/auth\/step-up\/passkey\/options$/, () => json(200, { challengeId: 's1', options: { challenge: 'su' } }));
    route('POST', /^\/auth\/step-up\/passkey\/verify$/, () => json(200, session({ csrfToken: 'csrf-2' })));
    await start();
    await goTo('security');
    const removeBtn = [...$('pk-list').querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent === 'Remove')[1]!;
    removeBtn.click();
    await click(removeBtn);
    expect(visible('stepup')).toBe(true);
    await click($('stepup-passkey')); // the same young passkey again
    expect(visible('stepup')).toBe(false);
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(2); // one retry, no loop
    expect($('pk-list').textContent).toMatch(/less than 72 hours old/);
  });
});

describe('LOGINFIX-02: "this was not me"', () => {
  const RESULT = { done: true, passkeysRemoved: 1, recoveryCodesRemoved: 0, sessionsEnded: 3, changesCancelled: 1 };

  it('opening the link only shows the question: the token leaves the address bar, nothing is sent, no navigation is shown', async () => {
    boot(`https://pay.example.com/dashboard#notme=${TOKEN}`);
    sessionAnswer = { authenticated: false, signIn: true, email: true };
    await start();
    expect(dom.window.location.hash).toBe('');
    expect(dom.window.location.href).not.toContain(TOKEN);
    expect(visible('notme-view')).toBe(true);
    expect(visible('sidebar-nav')).toBe(false);
    expect(calls).toEqual([]); // no request at all: a mail scanner or a prefetch changes nothing
    expect(text('notme-view')).toMatch(/lock the account/);
    expect(text('notme-view')).toMatch(/Every owner of your stores gets an email/);
  });

  it('"Yes": one POST with the token, no CSRF header needed, then what happened, in words; the account is signed out', async () => {
    boot(`https://pay.example.com/dashboard#notme=${TOKEN}`);
    sessionAnswer = { authenticated: false, signIn: true, email: true };
    route('POST', /^\/auth\/not-me$/, () => json(200, RESULT));
    await start();
    await click($('notme-confirm'));
    const posts = calls.filter((c) => c.url === '/auth/not-me');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toEqual({ token: TOKEN });
    expect(text('notme-state')).toMatch(/locked.*1 new passkey and 0 new recovery codes.*3 sessions signed out.*1 wallet change cancelled.*Every owner has been told/);
    expect(visible('notme-ask')).toBe(false);
    await click($('notme-confirm')); // gone: cannot be pressed twice
    expect(calls.filter((c) => c.url === '/auth/not-me')).toHaveLength(1);
    await click($('notme-signin'));
    expect(visible('signin-view')).toBe(true);
  });

  it('a used or expired link says so, without a stack trace or a hint of what exists', async () => {
    boot(`https://pay.example.com/dashboard#notme=${TOKEN}`);
    sessionAnswer = { authenticated: false, signIn: true, email: true };
    route('POST', /^\/auth\/not-me$/, () => json(400, { code: 'link-invalid', message: 'This link cannot be used.' }));
    await start();
    await click($('notme-confirm'));
    expect(text('notme-state')).toMatch(/already been used, or it has expired/);
  });

  it('"No, this was me": nothing is sent and the page goes on to sign-in', async () => {
    boot(`https://pay.example.com/dashboard#notme=${TOKEN}`);
    sessionAnswer = { authenticated: false, signIn: true, email: true };
    await start();
    await click($('notme-cancel'));
    expect(calls.some((c) => c.url === '/auth/not-me')).toBe(false);
    expect(visible('signin-view')).toBe(true);
  });

  it('a token of the wrong shape is ignored (not shown, not sent)', async () => {
    boot('https://pay.example.com/dashboard#notme=short');
    sessionAnswer = { authenticated: false, signIn: true, email: true };
    await start();
    expect(visible('notme-view')).toBe(false);
    expect(calls.some((c) => c.url === '/auth/not-me')).toBe(false);
  });
});

describe('API keys', () => {
  it('lists keys without secrets, creates one shown once, revokes with two clicks', async () => {
    const list = [{ id: 'k1', label: 'WooCommerce', permissions: ['btcpay.store.cancreateinvoice', 'btcpay.store.canviewinvoices'], createdAt: NOW, lastUsedAt: null, revokedAt: null, prefix: 'otk_abcdef', createdBy: 'owner@shop.example' }];
    route('GET', /api-keys$/, () => json(200, list));
    route('POST', /api-keys$/, (c) => json(201, { id: 'k2', label: (c.body as { label: string }).label, permissions: (c.body as { permissions: string[] }).permissions, createdAt: NOW, prefix: 'otk_zzzzzz', key: 'otk_zzzzzzSECRET' }));
    route('DELETE', /api-keys\/k1$/, () => json(200, { revoked: true }));
    await start();
    await goTo('api-keys');
    expect(text('key-list')).toMatch(/WooCommerce/);
    expect(text('key-list')).toMatch(/otk_abcdef…/);
    expect(text('key-list')).toMatch(/Create invoices, View invoices/);
    $<HTMLInputElement>('key-label').value = 'POS';
    await submit('key-form');
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ label: 'POS', permissions: ['btcpay.store.cancreateinvoice', 'btcpay.store.canviewinvoices'] });
    expect(text('key-secret')).toBe('otk_zzzzzzSECRET');
    const revoke = [...$('key-list').querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Revoke')!;
    revoke.click();
    await click(revoke);
    expect(calls.find((c) => c.method === 'DELETE')!.url).toBe('/session/v1/stores/s1/api-keys/k1');
  });
});

describe('Activity', () => {
  it('shows the audit entries in words, newest first, and loads older ones', async () => {
    const entries = Array.from({ length: 50 }, (_, i) => ({ id: 100 - i, at: NOW - i * 60_000, action: i === 0 ? 'wallet_change_requested' : 'sign_in', outcome: i === 1 ? 'fail' : 'ok', actor: 'owner@shop.example', detail: i === 0 ? { newFirstAddress: NEW } : { method: 'passkey' } }));
    route('GET', /activity/, (c) => json(200, { entries: c.url.includes('before=') ? [] : entries, retentionDays: 400 }));
    await start();
    await goTo('activity');
    const rows = [...$('act-rows').querySelectorAll('tr')];
    expect(rows).toHaveLength(50);
    expect(rows[0]!.textContent).toMatch(/Requested a wallet change/);
    expect(rows[0]!.textContent).toContain(NEW);
    expect(rows[1]!.textContent).toMatch(/Signed in.*Failed/);
    await click($('act-more'));
    expect(calls.at(-1)!.url).toBe('/session/v1/stores/s1/activity?before=51');
  });
});
