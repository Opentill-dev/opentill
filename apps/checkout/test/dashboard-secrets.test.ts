// @vitest-environment node
// One-time secrets (recovery codes, API key, webhook signing secret) leave the page: sign-out, 401, sign-in,
// another user, store switch, view change, pagehide and the idle limit. Recovery codes are hidden until "Show".
import { beforeEach, describe, expect, it } from 'vitest';
import { Dashboard } from '../src/dashboard/app';
import { SECRET_LIFETIME_MS } from '../src/dashboard/secrets';
import { FakeTurnstile, page, settle } from './helpers';

const NOW = Date.UTC(2026, 11, 3, 21, 56, 0);
const CODES = Array.from({ length: 10 }, (_, i) => `abcd${i}-efgh${i}`);
const KEY = 'otk_zzzzzzSECRET';
const WHSEC = 'whsec_SECRET';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const session = (o: Record<string, unknown> = {}) => ({
  authenticated: true, user: { id: 'u1', email: 'owner@shop.example' }, method: 'passkey', csrfToken: 'csrf-1', stepUpUntil: NOW + 300_000, expiresAt: NOW + 12 * 3_600_000,
  passkeys: 1, recoveryCodesLeft: 10, stores: [{ id: 's1', name: 'Corner Shop', role: 'owner' }, { id: 's2', name: 'Stall', role: 'owner' }], features: { email: true, walletConnect: true, walletChange: true }, ...o,
});
const signedOutAnswer = { authenticated: false, signIn: true, email: true };

let dom: ReturnType<typeof page>;
let doc: Document;
let dash: Dashboard;
let answer: Record<string, unknown>;
let copied: string[];
let timers: Array<{ fn: () => void; ms: number; cleared: boolean }>;
let overrides: Map<string, () => Response | Promise<Response>>;
let turnstile: FakeTurnstile;

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const key = `${init?.method ?? 'GET'} ${String(input).replace(/^\/session\/v1\/stores\/s\d/, '')}`;
  const o = overrides.get(key);
  if (o) return o();
  switch (key) {
    case 'GET /auth/session': return json(200, answer);
    case 'POST /auth/sign-out': return json(200, { signedOut: true });
    case 'POST /auth/passkey/options': return json(200, { challengeId: 'c', options: {} });
    case 'POST /auth/passkey/verify': return json(200, answer);
    case 'POST /auth/step-up/passkey/options': return json(200, { challengeId: 's', options: {} });
    case 'POST /auth/step-up/passkey/verify': return json(200, session({ csrfToken: 'csrf-2' }));
    case 'POST /account/recovery-codes': return json(201, { codes: CODES, message: 'Store these codes.' });
    case 'GET /account/recovery-codes': return json(200, { remaining: 10, generatedAt: NOW });
    case 'GET /account/passkeys': return json(200, { passkeys: [], canRemoveLast: true });
    case 'GET /account/sessions': return json(200, { sessions: [] });
    case 'GET /api-keys': return json(200, []);
    case 'POST /api-keys': return json(201, { id: 'k', label: 'Shop', permissions: [], createdAt: NOW, key: KEY });
    case 'GET /webhooks': return json(200, []);
    case 'GET /wallet': return json(200, { features: { connect: true, change: true, email: true }, cooldownHours: 72, network: 'mainnet', wallet: null, change: null });
    case 'GET /wallet-gap-limit': return json(200, { wallet: false, walletGapLimit: 20 });
    case 'POST /webhooks': return json(201, { id: 'w', url: 'https://a.example/h', enabled: true, events: ['*'], createdAt: NOW, secret: WHSEC });
    case 'GET /limits': return json(200, { maxInvoiceSats: 1, maxInvoiceSatsCeiling: 2, requiredConfirmations: 1, confirmationTiers: [], disabled: false });
    default: return json(200, []);
  }
}) as typeof fetch;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => doc.getElementById(id) as T;
const click = async (e: HTMLElement) => {
  e.click();
  await settle();
};
const submit = async (id: string) => {
  $(id).dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await settle();
};
const goTo = async (view: string) => {
  dom.window.location.hash = view;
  dom.window.dispatchEvent(new dom.window.HashChangeEvent('hashchange'));
  await settle();
};
const signIn = async () => {
  $('signin-passkey').click();
  await settle();
  turnstile.solve();
  await settle();
};
const switchStore = async (id: string) => {
  $<HTMLSelectElement>('store-switch').value = id;
  $('store-switch').dispatchEvent(new dom.window.Event('change'));
  await settle();
};
/** Everything a reader of the DOM could get: text, attributes and field values. */
const everything = () => doc.documentElement.outerHTML + [...doc.querySelectorAll<HTMLInputElement>('input, textarea')].map((i) => i.value).join(' ');

beforeEach(async () => {
  answer = session();
  copied = [];
  timers = [];
  overrides = new Map();
  turnstile = new FakeTurnstile();
  dom = page('dashboard.html', { turnstileSiteKey: 'k' }, 'https://pay.example.com/dashboard');
  doc = dom.window.document;
  dash = new Dashboard({
    doc, fetch: fakeFetch, storage: dom.window.sessionStorage, now: () => NOW, copy: async (t) => (copied.push(t), true),
    webauthn: { supported: () => true, get: async () => ({}), create: async () => ({}) },
    loadTurnstile: async () => turnstile.api,
    timers: { set: (fn, ms) => timers.push({ fn, ms, cleared: false }) - 1, clear: (id) => void (typeof id === 'number' && (timers[id]!.cleared = true)) },
  });
  await dash.start();
  await settle();
});

const SECRETS = [
  {
    name: 'recovery codes', secret: CODES[3]!, view: 'security', box: 'rc-codes', copyLabel: 'Copy the recovery codes',
    request: 'POST /account/recovery-codes',
    make: async () => {
      await click($('rc-generate'));
      const show = doc.getElementById('rc-toggle');
      if (show) await click(show);
    },
    ask: () => $('rc-generate').click(),
  },
  {
    name: 'the API key', secret: KEY, view: 'api-keys', box: 'key-created', copyLabel: 'Copy the API key',
    request: 'POST /api-keys',
    make: async () => {
      $<HTMLInputElement>('key-label').value = 'Shop';
      await submit('key-form');
    },
    ask: () => {
      $<HTMLInputElement>('key-label').value = 'Shop';
      $('key-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    },
  },
  {
    name: 'the webhook secret', secret: WHSEC, view: 'webhooks', box: 'wh-secret', copyLabel: 'Copy the signing secret',
    request: 'POST /webhooks',
    make: async () => {
      await click($('wh-add'));
      $<HTMLInputElement>('wh-url').value = 'https://a.example/h';
      await submit('wh-form');
    },
    ask: () => {
      $('wh-add').click();
      $<HTMLInputElement>('wh-url').value = 'https://a.example/h';
      $('wh-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    },
  },
];

const LEAVES: Array<[string, () => Promise<void>]> = [
  ['sign-out', async () => {
    answer = signedOutAnswer;
    await click($('sidebar-signout'));
  }],
  ['a 401', async () => {
    // The session read still succeeds (same user: nothing is removed for that); the store request after it is refused.
    let n = 0;
    overrides.set('GET /auth/session', () => json(200, n++ === 0 ? session() : signedOutAnswer));
    overrides.set('GET /limits', () => json(401, { code: 'unauthenticated', message: 'x' }));
    await dash.refresh();
    await settle();
    expect($('signin-view').hidden).toBe(false);
  }],
  ['signing in again after the session ended', async () => {
    answer = signedOutAnswer;
    await dash.refresh();
    await settle();
    answer = session();
    await signIn();
  }],
  ['another user taking over the session', async () => {
    answer = session({ user: { id: 'u2', email: 'other@shop.example' } });
    await dash.refresh();
    await settle();
  }],
  ['a store switch', () => switchStore('s2')],
  ['another view', () => goTo('invoices')],
  ['pagehide', async () => void dom.window.dispatchEvent(new dom.window.Event('pagehide'))],
  ['the idle limit with no request made', async () => {
    const t = timers.filter((x) => !x.cleared).at(-1)!;
    expect(t.ms).toBe(SECRET_LIFETIME_MS);
    t.fn();
  }],
];

describe.each(SECRETS)('$name', (s) => {
  it.each(LEAVES)('is removed on %s', async (_, leave) => {
    await goTo(s.view);
    await s.make();
    expect(everything()).toContain(s.secret);
    const copy = $(s.box).querySelector<HTMLButtonElement>(`button[aria-label="${s.copyLabel}"]`)!;
    await leave();
    expect(everything()).not.toContain(s.secret);
    // not kept in memory either: even the detached Copy button has nothing left to give
    copied.length = 0;
    await click(copy);
    expect(copied).toEqual(['']);
  });

  it.each([
    ['another view was opened', () => goTo('invoices')],
    ['the store was switched', () => switchStore('s2')],
    ['the page was hidden', async () => void dom.window.dispatchEvent(new dom.window.Event('pagehide'))],
  ])('an answer arriving after %s is not shown', async (_, leave) => {
    let release!: () => void;
    const body = await (await fakeFetch(s.request.split(' ')[1]!, { method: 'POST' })).text();
    overrides.set(s.request, () => new Promise<Response>((r) => (release = () => r(new Response(body, { status: 201 })))));
    await goTo(s.view);
    s.ask();
    await settle();
    await leave();
    release();
    await settle();
    expect(everything()).not.toContain(s.secret);
  });
});

describe('recovery codes', () => {
  beforeEach(async () => {
    await goTo('security');
  });

  it('are not in the DOM until Show, and leave it again on Hide; Copy works while hidden', async () => {
    await click($('rc-generate'));
    for (const c of CODES) expect(everything()).not.toContain(c);
    expect($('rc-list').getAttribute('aria-hidden')).toBe('true');
    expect($('rc-codes').querySelector('[role="status"], [aria-live]')).toBeNull();
    await click($('rc-codes').querySelector<HTMLButtonElement>('button[aria-label="Copy the recovery codes"]')!);
    expect(copied).toEqual([CODES.join('\n')]);
    for (const c of CODES) expect(everything()).not.toContain(c);
    await click($('rc-toggle'));
    expect($('rc-toggle').textContent).toBe('Hide codes');
    expect($('rc-list').textContent).toBe(CODES.join('\n'));
    await click($('rc-toggle'));
    expect($('rc-toggle').textContent).toBe('Show codes');
    for (const c of CODES) expect(everything()).not.toContain(c);
  });

  it('"I have saved them" removes them', async () => {
    await click($('rc-generate'));
    await click($('rc-toggle'));
    await click($('rc-done'));
    expect($('rc-codes').childElementCount).toBe(0);
    expect(everything()).not.toContain(CODES[0]);
  });

  it('are still shown after the confirm step that the request itself asked for', async () => {
    let n = 0;
    overrides.set('POST /account/recovery-codes', () => (n++ === 0 ? json(403, { code: 'step-up-required', strong: true, message: 'x' }) : json(201, { codes: CODES, message: 'm' })));
    await click($('rc-generate'));
    await click($('stepup-passkey'));
    await click($('rc-toggle'));
    expect($('rc-list').textContent).toBe(CODES.join('\n'));
  });

  it('a code typed into the confirm dialog does not stay in the field', async () => {
    overrides.set('POST /account/recovery-codes', () => json(403, { code: 'step-up-required', strong: true, message: 'x' }));
    await click($('rc-generate'));
    $<HTMLInputElement>('stepup-code').value = CODES[0]!;
    await click($('stepup-cancel'));
    expect($<HTMLInputElement>('stepup-code').value).toBe('');
  });
});

describe('what was typed for one store', () => {
  it('the wallet key does not follow to another store', async () => {
    await goTo('wallet');
    $<HTMLTextAreaElement>('wallet-input').value = 'zpubTYPEDforS1';
    await switchStore('s2');
    expect($<HTMLTextAreaElement>('wallet-input').value).toBe('');
  });

  it('a preview answered after the switch is not shown, so it cannot be confirmed for another store', async () => {
    let release!: () => void;
    overrides.set('POST /wallet/preview', () => new Promise<Response>((r) => (release = () => r(json(200, { status: 'ready', scriptType: 'p2wpkh', network: 'mainnet', firstAddress: 'bc1qs1address' })))));
    await goTo('wallet');
    $<HTMLTextAreaElement>('wallet-input').value = 'zpubTYPEDforS1';
    await submit('wallet-form');
    await switchStore('s2');
    release();
    await settle();
    expect(doc.getElementById('wallet-confirm')).toBeNull();
  });

  it('an open webhook editor is closed and emptied', async () => {
    await goTo('webhooks');
    await click($('wh-add'));
    $<HTMLInputElement>('wh-url').value = 'https://s1.example/hook';
    await switchStore('s2');
    expect($('wh-editor').hidden).toBe(true);
    expect($<HTMLInputElement>('wh-url').value).toBe('');
  });
});

describe('when the chosen store changes', () => {
  it('an open invoice drawer, a typed limit and a typed key label are dropped', async () => {
    await goTo('invoices');
    $('drawer').hidden = false;
    $<HTMLInputElement>('key-label').value = 'for s1';
    await switchStore('s2');
    expect($('drawer').hidden).toBe(true);
    expect($<HTMLInputElement>('key-label').value).toBe('');
  });

  it('limits answered after the switch do not overwrite the new store’s', async () => {
    const limits = (max: number) => json(200, { maxInvoiceSats: max, maxInvoiceSatsCeiling: 9999, requiredConfirmations: 1, confirmationTiers: [], disabled: false });
    const waiting: Array<() => void> = [];
    overrides.set('GET /limits', () => new Promise<Response>((r) => waiting.push(() => r(limits(1111)))));
    await goTo('settings');
    overrides.set('GET /limits', () => limits(2222));
    await switchStore('s2');
    for (const release of waiting) release();
    await settle();
    expect($<HTMLInputElement>('limits-input').value).toBe('2222');
  });

  it('the open screen is loaded again when the session no longer has the chosen store', async () => {
    await goTo('wallet');
    const only = (answer as { stores: Array<{ id: string }> }).stores.filter((x) => x.id === 's2');
    answer = session({ stores: only });
    await dash.refresh();
    await settle();
    expect($('wallet-entry').hidden).toBe(false);
  });
});
