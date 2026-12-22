// Merchant sign-in in the dashboard (ADR 0011): the /auth and /account client, the sign-in screen (passkey, or
// "email me a link", both behind Turnstile), the "confirm it is you" step-up dialog and the first-run passkey
// prompt. The session itself is an HttpOnly cookie this code never sees; it holds only the CSRF token, which
// the server hands out with every session answer.
import { startAuthentication, startRegistration, browserSupportsWebAuthn } from '@simplewebauthn/browser';
import { byId, el } from '../shared/dom';
import { isSiteKeyConfigured, renderTurnstile, type TurnstileApi } from '../shared/turnstile';
import { sessionCaller, type MerchantResult, type NewFactorHold, type SessionTransport, type WalletChange } from './api';

export interface StoreRef {
  id: string;
  name: string;
  role: 'owner' | 'viewer';
}
export interface SessionState {
  authenticated: true;
  user: { id: string; email: string };
  method: 'passkey' | 'magic-link';
  csrfToken: string;
  stepUpUntil: number | null;
  /** True when the last step-up was a passkey or a recovery code (an email link is not). */
  stepUpStrong?: boolean;
  /** Unix ms until which the passkey or recovery code behind this session cannot confirm a wallet change, passkey removal or replacing recovery codes (LOGINFIX-01); null = not held. */
  newFactorHoldUntil?: number | null;
  newFactorHoldHours?: number;
  expiresAt: number;
  passkeys: number;
  recoveryCodesLeft: number;
  stores: StoreRef[];
  features: { email: boolean; walletConnect: boolean; walletChange: boolean };
  /** What the "add a store" form offers; null or absent when this user cannot add one (ADR 0018). */
  newStore?: { currencies: string[] } | null;
  purpose?: 'sign-in' | 'invite' | 'step-up' | 'wallet-change';
  walletChange?: WalletChange;
}
export type SessionAnswer = SessionState | { authenticated: false; signIn: boolean; email: boolean };

export interface Passkey {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
  backedUp: boolean;
}
export interface SessionRow {
  id: string;
  current: boolean;
  method: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  userAgent: string | null;
}

/** The browser's WebAuthn, injectable for tests. */
export interface Webauthn {
  supported(): boolean;
  get(optionsJSON: unknown): Promise<unknown>;
  create(optionsJSON: unknown): Promise<unknown>;
}
export const browserWebauthn: Webauthn = {
  supported: () => browserSupportsWebAuthn(),
  get: (optionsJSON) => startAuthentication({ optionsJSON: optionsJSON as Parameters<typeof startAuthentication>[0]['optionsJSON'] }),
  create: (optionsJSON) => startRegistration({ optionsJSON: optionsJSON as Parameters<typeof startRegistration>[0]['optionsJSON'] }),
};

type Options = { challengeId: string; options: unknown };

export function createAuthApi(t: SessionTransport) {
  const call = sessionCaller(t);
  const doFetch: typeof fetch = t.fetch ?? ((...a) => fetch(...a));
  /** Public sign-in calls: no CSRF token exists yet (the server checks Origin and Turnstile instead). */
  async function pub<T>(method: string, path: string, body?: unknown, turnstile?: string): Promise<MerchantResult<T>> {
    let res: Response;
    try {
      res = await doFetch(path, {
        method,
        headers: { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(turnstile ? { 'cf-turnstile-response': turnstile } : {}) },
        cache: 'no-store',
        credentials: 'same-origin',
        referrerPolicy: 'no-referrer',
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      return { ok: false, status: 0, code: 'network', message: 'Could not reach the service.' };
    }
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) return { ok: false, status: res.status, code: String(json?.code ?? 'error'), message: String(json?.message ?? `Request failed (${res.status}).`) };
    return { ok: true, value: json as T };
  }
  return {
    session: () => pub<SessionAnswer>('GET', '/auth/session'),
    passkeyOptions: (turnstile: string) => pub<Options>('POST', '/auth/passkey/options', {}, turnstile),
    passkeyVerify: (challengeId: string, response: unknown) => pub<SessionState>('POST', '/auth/passkey/verify', { challengeId, response }),
    magicLink: (email: string, turnstile: string) => pub<{ sent: true; message: string }>('POST', '/auth/magic-link', { email }, turnstile),
    consumeLink: (token: string) => pub<SessionState>('POST', '/auth/magic-link/consume', { token }),
    /** "This was not me" (LOGINFIX-02): the link from a passkey-added or recovery-codes mail. Works without a session. */
    notMe: (token: string) =>
      pub<{ done: true; passkeysRemoved: number; recoveryCodesRemoved: number; sessionsEnded: number; changesCancelled: number }>('POST', '/auth/not-me', { token }),
    signOut: () => call<{ signedOut: true }>('POST', '/auth/sign-out', {}),
    signOutEverywhere: () => call<{ signedOut: true; sessions: number }>('POST', '/auth/sign-out-everywhere', {}),
    stepUpOptions: () => call<Options>('POST', '/auth/step-up/passkey/options', {}),
    stepUpVerify: (challengeId: string, response: unknown) => call<SessionState>('POST', '/auth/step-up/passkey/verify', { challengeId, response }),
    stepUpRecovery: (code: string) => call<SessionState>('POST', '/auth/step-up/recovery-code', { code }),
    stepUpEmail: () => call<{ sent: true; message: string }>('POST', '/auth/step-up/email', {}),
    passkeys: () => call<{ passkeys: Passkey[]; canRemoveLast: boolean }>('GET', '/account/passkeys'),
    registerOptions: () => call<Options>('POST', '/account/passkeys/options', {}),
    register: (challengeId: string, response: unknown, name: string) => call<{ passkey: Passkey; session: SessionState }>('POST', '/account/passkeys', { challengeId, response, name }),
    renamePasskey: (id: string, name: string) => call<{ id: string; name: string }>('PATCH', `/account/passkeys/${encodeURIComponent(id)}`, { name }),
    removePasskey: (id: string) => call<{ removed: true }>('DELETE', `/account/passkeys/${encodeURIComponent(id)}`),
    createStore: (name: string, currency: string) => call<{ id: string; name: string; currency: string }>('POST', '/account/stores', { name, currency }),
    recoveryCodes: () => call<{ remaining: number; generatedAt: number | null }>('GET', '/account/recovery-codes'),
    newRecoveryCodes: () => call<{ codes: string[]; message: string }>('POST', '/account/recovery-codes', {}),
    sessions: () => call<{ sessions: SessionRow[] }>('GET', '/account/sessions'),
    revokeSession: (id: string) => call<{ revoked: true }>('DELETE', `/account/sessions/${encodeURIComponent(id)}`),
  };
}
export type AuthApi = ReturnType<typeof createAuthApi>;

/** A WebAuthn ceremony the user cancelled or the browser refused: say so plainly, never a stack trace. */
export function webauthnError(err: unknown): string {
  const name = (err as { name?: string })?.name ?? '';
  if (name === 'NotAllowedError' || name === 'AbortError') return 'The passkey prompt was closed or timed out. Try again.';
  if (name === 'InvalidStateError') return 'This passkey is already registered on this account.';
  if (name === 'SecurityError') return 'Passkeys only work on the address this service runs at, over https.';
  return 'Your browser could not use a passkey here.';
}

export interface AuthUiDeps {
  doc: Document;
  auth: AuthApi;
  webauthn: Webauthn;
  turnstileKey: string;
  loadTurnstile(): Promise<TurnstileApi>;
  /** A session was established or rotated. */
  onSession(s: SessionState): void;
  session(): SessionState | undefined;
  announce(text: string): void;
}

/** Run Turnstile for `action` in `slot` and resolve with its token (or undefined if it fails). */
async function turnstileToken(d: AuthUiDeps, slot: HTMLElement, action: string): Promise<string | undefined> {
  if (!isSiteKeyConfigured(d.turnstileKey)) return undefined;
  let api: TurnstileApi;
  try {
    api = await d.loadTurnstile();
  } catch {
    return undefined;
  }
  slot.replaceChildren();
  const box = el(d.doc, 'div');
  slot.append(box);
  return new Promise((resolve) => {
    const w = renderTurnstile(api, box, d.turnstileKey, action, {
      onToken: (t) => {
        resolve(t);
        setTimeout(() => w.remove(), 0);
      },
      onError: () => resolve(undefined),
      onExpired: () => resolve(undefined),
    });
  });
}

/** The sign-in screen. */
export class SignIn {
  private wired = false;
  constructor(private readonly d: AuthUiDeps) {}
  private $<T extends HTMLElement = HTMLElement>(id: string): T {
    return byId<T>(this.d.doc, id);
  }

  show(info: { signIn: boolean; email: boolean }, message?: { tone: 'danger' | 'success' | 'neutral'; text: string }): void {
    const state = this.$('signin-state');
    state.replaceChildren();
    if (message) state.append(el(this.d.doc, 'p', { class: `notice notice-${message.tone}`, text: message.text }));
    this.$('signin-unavailable').hidden = info.signIn;
    this.$('signin-methods').hidden = !info.signIn;
    this.$('signin-email-form').hidden = !info.email;
    this.$('signin-or').hidden = !info.email;
    if (!this.d.webauthn.supported()) {
      this.$<HTMLButtonElement>('signin-passkey').disabled = true;
      this.$('signin-passkey-note').textContent = 'This browser cannot use passkeys. Use the email link, or a browser that supports passkeys.';
    }
    if (this.wired) return;
    this.wired = true;
    this.$('signin-passkey').addEventListener('click', () => void this.passkey());
    this.$('signin-email-form').addEventListener('submit', (e) => {
      e.preventDefault();
      void this.email();
    });
  }

  private say(tone: 'danger' | 'success' | 'neutral', text: string): void {
    this.$('signin-state').replaceChildren(el(this.d.doc, 'p', { class: `notice notice-${tone}`, text }));
    this.d.announce(text);
  }

  async passkey(): Promise<void> {
    const btn = this.$<HTMLButtonElement>('signin-passkey');
    btn.disabled = true;
    try {
      this.say('neutral', 'Checking that you are a person…');
      const token = await turnstileToken(this.d, this.$('signin-turnstile'), 'sign-in');
      if (!token) return this.say('danger', 'The bot check did not complete. Reload the page and try again.');
      const o = await this.d.auth.passkeyOptions(token);
      if (!o.ok) return this.say('danger', o.message);
      this.say('neutral', 'Use your passkey in the browser prompt.');
      let response: unknown;
      try {
        response = await this.d.webauthn.get(o.value.options);
      } catch (err) {
        return this.say('danger', webauthnError(err));
      }
      const v = await this.d.auth.passkeyVerify(o.value.challengeId, response);
      if (!v.ok) return this.say('danger', v.message);
      this.$('signin-state').replaceChildren();
      this.d.onSession(v.value);
    } finally {
      btn.disabled = !this.d.webauthn.supported();
      this.$('signin-turnstile').replaceChildren();
    }
  }

  async email(): Promise<void> {
    const input = this.$<HTMLInputElement>('signin-email');
    const email = input.value.trim();
    if (!email) return this.say('danger', 'Enter your email address.');
    const btn = this.$<HTMLButtonElement>('signin-email-send');
    btn.disabled = true;
    try {
      const token = await turnstileToken(this.d, this.$('signin-turnstile'), 'email-link');
      if (!token) return this.say('danger', 'The bot check did not complete. Reload the page and try again.');
      const r = await this.d.auth.magicLink(email, token);
      if (!r.ok) return this.say('danger', r.message);
      this.say('success', r.value.message);
    } finally {
      btn.disabled = false;
      this.$('signin-turnstile').replaceChildren();
    }
  }
}

/** Add a passkey (first run and Security). Resolves with the new session state, or an error text. */
export async function addPasskey(d: AuthUiDeps, name: string): Promise<{ ok: true } | { ok: false; message: string }> {
  const o = await d.auth.registerOptions();
  if (!o.ok) return { ok: false, message: o.message };
  let response: unknown;
  try {
    response = await d.webauthn.create(o.value.options);
  } catch (err) {
    return { ok: false, message: webauthnError(err) };
  }
  const r = await d.auth.register(o.value.challengeId, response, name || 'Passkey');
  if (!r.ok) return { ok: false, message: r.message };
  d.onSession(r.value.session);
  return { ok: true };
}

/**
 * The "confirm it is you" dialog for sensitive actions. A passkey (or a recovery code) if the user has one. For an
 * action that needs a STRONG step-up (wallet, webhooks, API keys, recovery codes) an email link never counts: a user
 * without a passkey is told to add one first. For the rest (enrolling the first passkey) an email link is offered.
 * Resolves true when the session is freshly confirmed (the caller retries its request).
 */
export class StepUp {
  private pending: ((ok: boolean) => void) | undefined;
  private wired = false;
  constructor(private readonly d: AuthUiDeps) {}
  private $<T extends HTMLElement = HTMLElement>(id: string): T {
    return byId<T>(this.d.doc, id);
  }

  open(strong = false, hold?: NewFactorHold): Promise<boolean> {
    const s = this.d.session();
    if (!s) return Promise.resolve(false);
    this.pending?.(false);
    this.wire();
    const hasPasskey = s.passkeys > 0;
    this.$('stepup-passkey').hidden = !hasPasskey;
    this.$('stepup-recovery').hidden = !hasPasskey;
    this.$('stepup-email').hidden = hasPasskey || strong || !s.features.email;
    this.$('stepup-lead').textContent = hold
      ? hold.message
      : hasPasskey
      ? 'This change is protected. Use your passkey (or one of your recovery codes) to continue.'
      : strong
        ? 'This change needs a passkey or a recovery code: an email link is not enough, because whoever reads your mailbox could use it. You have no passkey yet. Close this, open Security, add a passkey, then try again.'
        : 'This change is protected. You have no passkey yet, so we email you a link: open it in this browser, then try again.';
    this.$('stepup-state').textContent = '';
    this.$<HTMLInputElement>('stepup-code').value = '';
    this.$('stepup').hidden = false;
    (hasPasskey ? this.$('stepup-passkey') : this.$('stepup-cancel')).focus();
    return new Promise((resolve) => (this.pending = resolve));
  }

  /** The session is gone or is someone else's: close the dialog and do not retry. */
  cancel(): void {
    this.close(false);
  }

  private close(ok: boolean): void {
    this.$('stepup').hidden = true;
    this.$<HTMLInputElement>('stepup-code').value = '';
    const p = this.pending;
    this.pending = undefined;
    p?.(ok);
  }

  private wire(): void {
    if (this.wired) return;
    this.wired = true;
    this.$('stepup-cancel').addEventListener('click', () => this.close(false));
    this.$('stepup').addEventListener('keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Escape') this.close(false);
    });
    this.$('stepup-passkey').addEventListener('click', () => void this.passkey());
    this.$('stepup-recovery').addEventListener('submit', (e) => {
      e.preventDefault();
      void this.recovery();
    });
    this.$('stepup-email').addEventListener('click', () => void this.email());
  }

  private async passkey(): Promise<void> {
    const state = this.$('stepup-state');
    const o = await this.d.auth.stepUpOptions();
    if (!o.ok) {
      state.textContent = o.message;
      return;
    }
    let response: unknown;
    try {
      response = await this.d.webauthn.get(o.value.options);
    } catch (err) {
      state.textContent = webauthnError(err);
      return;
    }
    const v = await this.d.auth.stepUpVerify(o.value.challengeId, response);
    if (!v.ok) {
      state.textContent = v.message;
      return;
    }
    this.d.onSession(v.value);
    this.close(true);
  }

  private async recovery(): Promise<void> {
    const code = this.$<HTMLInputElement>('stepup-code').value.trim();
    if (!code) return;
    const v = await this.d.auth.stepUpRecovery(code);
    if (!v.ok) {
      this.$('stepup-state').textContent = v.message;
      return;
    }
    this.d.onSession(v.value);
    this.close(true);
  }

  private async email(): Promise<void> {
    const r = await this.d.auth.stepUpEmail();
    this.$('stepup-state').textContent = r.ok ? r.value.message : r.message;
  }
}
