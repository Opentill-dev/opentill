// Merchant dashboard shell (ADR 0011): sign-in, the store switcher, the sidebar and hash routing between the
// screens (Invoices, Wallet, Webhooks, Activity, Settings, Security, API keys). The session is an HttpOnly,
// SameSite=Strict cookie the page never reads; the page keeps only the CSRF token from the last session answer,
// in memory. An email link arrives as /dashboard#link=<token>: the token is taken out of the address bar at
// once, then sent in a POST from this page (the link only works in the browser that asked for it).
// API keys are for plugins and scripts only; the dashboard no longer accepts one.
import { brandName } from '../shared/brand';
import { copyText } from '../shared/clipboard';
import { byId, el } from '../shared/dom';
import { loadTurnstile as loadTurnstileScript, type TurnstileApi } from '../shared/turnstile';
import { ActivityScreen } from './activity';
import { createMerchantApi, type MerchantApi, type MerchantError, type NewFactorHold } from './api';
import { ApiKeysScreen } from './apikeys';
import { addPasskey, browserWebauthn, createAuthApi, SignIn, StepUp, type AuthApi, type AuthUiDeps, type SessionState, type StoreRef, type Webauthn } from './auth';
import { InvoicesScreen } from './invoices';
import { NotMe } from './notme';
import { OneTimeSecrets, SECRET_LIFETIME_MS, type SecretTimers } from './secrets';
import { SecurityScreen } from './security';
import { PosScreen } from './pos';
import { SettingsScreen } from './settings';
import { describeError } from './view';
import { WalletScreen } from './wallet';
import { WebhooksScreen } from './webhooks';

const STORE_STORAGE = 'opentill:dashboard:store';
const FIRST_RUN_SKIPPED = 'opentill:dashboard:passkey-later';

export type ViewName = 'invoices' | 'pos' | 'wallet' | 'webhooks' | 'activity' | 'settings' | 'security' | 'api-keys';
const VIEWS: Record<ViewName, { title: string; sub: string; owner?: boolean }> = {
  invoices: { title: 'Invoices', sub: '' },
  pos: { title: 'Point of sale', sub: 'Take a payment in person: enter the amount, then show the shopper the QR code.' },
  wallet: { title: 'Wallet', sub: 'Customers pay straight into the wallet you already use. Only a public key is needed to make a fresh address for each invoice.' },
  webhooks: { title: 'Webhooks', sub: 'Tell your shop when an invoice changes.' },
  activity: { title: 'Activity', sub: 'Sign-ins and changes to this store, newest first. Kept for 400 days.', owner: true },
  settings: { title: 'Settings', sub: 'Limits for this store and your account.' },
  security: { title: 'Security', sub: 'Passkeys, recovery codes and where you are signed in.' },
  'api-keys': { title: 'API keys', sub: 'Keys for your shop plugin or scripts. A key is shown once; only its hash is stored.', owner: true },
};
const ALL_VIEWS = ['signin', 'firstrun', 'notme', ...Object.keys(VIEWS)];

export interface DashboardDeps {
  doc: Document;
  fetch?: typeof fetch;
  storage?: Storage | undefined;
  now?: () => number;
  copy?: (text: string) => Promise<boolean>;
  webauthn?: Webauthn;
  loadTurnstile?: () => Promise<TurnstileApi>;
  timers?: SecretTimers;
  /** Pause between status checks of the point-of-sale screen. Tests replace it. */
  posWait?: (ms: number) => Promise<void>;
}

/** What every screen gets from the shell. */
export interface Ctx {
  doc: Document;
  api: MerchantApi;
  auth: AuthApi;
  authUi: AuthUiDeps;
  now: () => number;
  storeId(): string;
  store(): StoreRef | undefined;
  /** The signed-in user's role in the current store. */
  role(): 'owner' | 'viewer';
  session(): SessionState | undefined;
  copy(text: string): Promise<boolean>;
  /** Where a screen registers a one-time secret it shows. */
  secrets: OneTimeSecrets;
  /** Screen-reader announcement (polite). */
  announce(text: string): void;
  /** Put an error or notice into `into`. */
  message(into: HTMLElement, tone: 'neutral' | 'warning' | 'danger' | 'success', text: string): void;
  fail(into: HTMLElement, e: MerchantError): void;
  /** The store is paused by the operator (stores.disabled): show the banner. */
  setPaused(paused: boolean): void;
  signOut(): Promise<void>;
  /** The session was ended by this page (sign out everywhere): back to sign-in with `text`. */
  ended(text: string): void;
  /** Re-read the session (after a change that rotates it). */
  refresh(): Promise<boolean>;
  /** Switch to one of the user's stores and show `view`. */
  openStore(id: string, view: ViewName): void;
}

export interface Screen {
  /** Called when the screen is shown (after sign-in, on navigation, or on a store switch). */
  show(): void;
  /** Drop what was typed or loaded for one store: called before another store or user is shown. */
  reset?(): void;
}

export class Dashboard {
  private readonly doc: Document;
  private readonly storage: Storage | undefined;
  private readonly ctx: Ctx;
  private readonly screens: Record<ViewName, Screen>;
  private readonly signIn: SignIn;
  private readonly stepUp: StepUp;
  private readonly notMe: NotMe;
  private current: string | undefined;
  private state: SessionState | undefined;
  private storeChoice = '';
  private csrf = '';

  constructor(deps: DashboardDeps) {
    this.doc = deps.doc;
    this.storage = deps.storage;
    const doc = this.doc;
    const transport = {
      csrf: () => this.csrf,
      stepUp: (strong: boolean, hold?: NewFactorHold) => this.stepUp.open(strong, hold),
      signedOut: () => this.signedOut('Your session ended. Sign in again.'),
      refresh: () => this.refresh(),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    };
    const api = createMerchantApi({ storeId: () => this.storeChoice, ...transport });
    const auth = createAuthApi(transport);
    const config = readConfig(doc);
    const authUi: AuthUiDeps = {
      doc,
      auth,
      webauthn: deps.webauthn ?? browserWebauthn,
      turnstileKey: config.turnstileSiteKey,
      loadTurnstile: deps.loadTurnstile ?? (() => loadTurnstileScript(doc)),
      onSession: (s) => this.setSession(s),
      session: () => this.state,
      announce: (t) => this.ctx.announce(t),
    };
    const now = deps.now ?? (() => Date.now());
    const secrets = new OneTimeSecrets(
      deps.timers ?? { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id as ReturnType<typeof setTimeout>) },
      () => Math.max(0, Math.min(SECRET_LIFETIME_MS, (this.state?.expiresAt ?? 0) - now())),
    );
    this.ctx = {
      doc,
      secrets,
      api,
      auth,
      authUi,
      now,
      storeId: () => this.storeChoice,
      store: () => this.state?.stores.find((s) => s.id === this.storeChoice),
      role: () => this.state?.stores.find((s) => s.id === this.storeChoice)?.role ?? 'viewer',
      session: () => this.state,
      copy: deps.copy ?? ((text) => copyText(text, doc)),
      announce: (text) => {
        const live = this.$('live');
        live.textContent = '';
        live.textContent = text;
      },
      message: (into, tone, text) => into.replaceChildren(el(doc, 'p', { class: `notice notice-${tone}`, text })),
      fail: (into, e) => into.replaceChildren(el(doc, 'p', { class: 'notice notice-danger', text: describeError(e) })),
      setPaused: (paused) => void (this.$('store-paused').hidden = !paused),
      signOut: () => this.signOutHere(),
      ended: (text) => this.signedOut(text, 'success'),
      refresh: () => this.refresh(),
      openStore: (id, view) => {
        this.go(view);
        this.switchStore(id);
      },
    };
    this.signIn = new SignIn(authUi);
    this.stepUp = new StepUp(authUi);
    this.notMe = new NotMe(doc, auth, (t) => this.ctx.announce(t), () => {
      this.state = undefined;
      this.csrf = '';
      void this.load();
    });
    this.screens = {
      invoices: new InvoicesScreen(this.ctx),
      pos: new PosScreen(this.ctx, deps.posWait),
      wallet: new WalletScreen(this.ctx),
      webhooks: new WebhooksScreen(this.ctx),
      activity: new ActivityScreen(this.ctx),
      settings: new SettingsScreen(this.ctx),
      security: new SecurityScreen(this.ctx),
      'api-keys': new ApiKeysScreen(this.ctx),
    };
  }

  private $<T extends HTMLElement = HTMLElement>(id: string): T {
    return byId<T>(this.doc, id);
  }

  async start(): Promise<void> {
    this.$('brand-name').textContent = brandName();
    this.doc.title = `Dashboard - ${brandName()}`;
    this.doc.defaultView?.addEventListener('hashchange', () => void this.onHash());
    this.$('store-switch').addEventListener('change', () => this.switchStore(this.$<HTMLSelectElement>('store-switch').value));
    this.$('store-add').addEventListener('click', () => {
      this.go('settings');
      this.route();
      this.$('newstore').scrollIntoView?.({ block: 'start' });
      this.$('newstore-name').focus({ preventScroll: true });
    });
    this.$('sidebar-signout').addEventListener('click', () => void this.signOutHere());
    this.doc.defaultView?.addEventListener('pagehide', () => this.forgetSecrets()); // back/forward cache keeps the DOM
    this.$('firstrun-form').addEventListener('submit', (e) => {
      e.preventDefault();
      void this.firstRunAdd();
    });
    this.$('firstrun-later').addEventListener('click', () => {
      try {
        this.storage?.setItem(FIRST_RUN_SKIPPED, '1');
      } catch {
        /* ignore */
      }
      this.route();
    });
    if (this.takeNotMeFromHash()) return;
    if (await this.takeLinkFromHash()) return;
    await this.load();
  }

  /** `#notme=<token>` from a passkey-added or recovery-codes mail: out of the address bar at once, then a page that asks. Nothing is sent yet. */
  private takeNotMeFromHash(): boolean {
    const win = this.doc.defaultView;
    const m = /^#notme=([A-Za-z0-9_-]{40,60})$/.exec(win?.location.hash ?? '');
    if (!m) return false;
    win?.history.replaceState(null, '', `${win.location.pathname}${win.location.search}`);
    this.forgetSecrets();
    this.stepUp.cancel();
    this.state = undefined;
    this.csrf = '';
    this.renderStoreCard();
    this.setView('notme');
    this.notMe.show(m[1]!);
    return true;
  }

  /** `#link=<token>` from an email: remove it from the address bar first, then use it. */
  private async takeLinkFromHash(): Promise<boolean> {
    const win = this.doc.defaultView;
    const m = /^#link=([A-Za-z0-9_-]{40,60})$/.exec(win?.location.hash ?? '');
    if (!m) return false;
    win?.history.replaceState(null, '', `${win.location.pathname}${win.location.search}`);
    this.forgetSecrets();
    const r = await this.ctx.auth.consumeLink(m[1]!);
    if (!r.ok) {
      await this.load({ tone: 'danger', text: r.message });
      return true;
    }
    this.setSession(r.value);
    if (r.value.purpose === 'wallet-change') {
      this.go('wallet');
      this.ctx.announce('Wallet change approved. It takes effect after the cooldown.');
    } else if (r.value.purpose === 'step-up') {
      this.ctx.announce('Confirmed. You can now make the change you started.');
    }
    this.route();
    return true;
  }

  private async load(message?: { tone: 'danger' | 'success' | 'neutral'; text: string }): Promise<void> {
    const r = await this.ctx.auth.session();
    if (!r.ok) {
      this.showSignIn({ signIn: false, email: false }, { tone: 'danger', text: 'Could not reach the service. Reload the page to try again.' });
      return;
    }
    if (!r.value.authenticated) {
      this.showSignIn(r.value, message);
      return;
    }
    this.setSession(r.value);
    this.route();
  }

  async refresh(): Promise<boolean> {
    const r = await this.ctx.auth.session();
    if (!r.ok || !r.value.authenticated) {
      this.signedOut('Your session ended. Sign in again.');
      return false;
    }
    this.setSession(r.value);
    return true;
  }

  private setSession(s: SessionState): void {
    const first = !this.state;
    // A step-up or passkey change rotates the session of the same user: that must not remove what is on screen.
    const otherUser = this.state?.user.id !== s.user.id;
    const storeBefore = this.storeChoice;
    if (!first && otherUser) this.stepUp.cancel();
    this.state = s;
    this.csrf = s.csrfToken;
    const saved = (() => {
      try {
        return this.storage?.getItem(STORE_STORAGE) ?? '';
      } catch {
        return '';
      }
    })();
    const ids = s.stores.map((x) => x.id);
    if (!ids.includes(this.storeChoice)) this.storeChoice = ids.includes(saved) ? saved : (ids[0] ?? '');
    if (otherUser || this.storeChoice !== storeBefore) {
      this.forgetSecrets();
      this.forgetStoreInput();
    }
    const reshow = !first && (otherUser || this.storeChoice !== storeBefore) && this.current !== 'signin';
    this.renderStoreCard();
    if (reshow) this.current = undefined; // the screen was emptied: load it for the store now chosen
    if (reshow || (first && this.current === 'signin')) this.route();
    void this.checkPaused();
  }

  private renderStoreCard(): void {
    const s = this.state;
    const store = this.ctx.store();
    this.$('store-card-title').textContent = !s ? 'Not signed in' : store ? store.name : 'No store yet';
    this.$('store-card-sub').textContent = store ? (store.role === 'owner' ? 'Owner' : 'Viewer (read only)') : '';
    this.$('user-email').textContent = s?.user.email ?? '';
    const sw = this.$<HTMLSelectElement>('store-switch');
    sw.replaceChildren(...(s?.stores ?? []).map((x) => el(this.doc, 'option', { text: x.name, attrs: { value: x.id } })));
    sw.value = this.storeChoice;
    this.$('store-switch-wrap').hidden = (s?.stores.length ?? 0) < 2;
    this.$('store-card').classList.toggle('has-stores', (s?.stores.length ?? 0) >= 2);
    this.$('store-add').hidden = !s?.newStore;
    this.$('sidebar-signout').hidden = !s;
    for (const a of this.doc.querySelectorAll<HTMLElement>('[data-owner-only]')) a.hidden = store?.role !== 'owner';
  }

  private switchStore(id: string): void {
    if (!this.state?.stores.some((s) => s.id === id)) return;
    this.forgetSecrets();
    if (id !== this.storeChoice) this.forgetStoreInput();
    this.storeChoice = id;
    try {
      this.storage?.setItem(STORE_STORAGE, id);
    } catch {
      /* ignore */
    }
    this.renderStoreCard();
    this.ctx.setPaused(false);
    void this.checkPaused();
    this.current = undefined; // re-show the screen for the new store
    this.route();
  }

  /** Show the "store paused" banner when the operator disabled the store. */
  private async checkPaused(): Promise<void> {
    if (!this.storeChoice) return;
    const r = await this.ctx.api.limits();
    if (r.ok) this.ctx.setPaused(r.value.disabled);
  }

  private go(view: ViewName): void {
    const win = this.doc.defaultView;
    if (win) win.history.replaceState(null, '', `${win.location.pathname}#${view}`);
  }

  private async onHash(): Promise<void> {
    if (this.takeNotMeFromHash()) return;
    if (await this.takeLinkFromHash()) return;
    this.route();
  }

  /** The screen named by the hash, the first-run passkey prompt, or sign-in. */
  route(): void {
    if (!this.state) return this.setView('signin');
    const hash = (this.doc.defaultView?.location.hash ?? '').replace(/^#/, '').split('/')[0] as ViewName;
    let name: ViewName = hash in VIEWS ? hash : 'invoices';
    if (VIEWS[name].owner && this.ctx.role() !== 'owner') name = 'invoices';
    const skipped = (() => {
      try {
        return this.storage?.getItem(FIRST_RUN_SKIPPED) === '1';
      } catch {
        return false;
      }
    })();
    if (this.state.passkeys === 0 && !skipped) return this.setView('firstrun');
    if (this.state.stores.length === 0) {
      this.setView('settings');
      return;
    }
    this.setView(name);
  }

  private setView(target: string): void {
    for (const v of ALL_VIEWS) this.$(`${v}-view`).hidden = v !== target;
    this.$('sidebar-nav').hidden = target === 'signin' || target === 'firstrun' || target === 'notme';
    for (const a of this.doc.querySelectorAll<HTMLAnchorElement>('.nav-link')) {
      if (a.dataset.view === target) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
    const meta = target === 'signin' ? { title: 'Sign in', sub: '' } : target === 'firstrun' ? { title: 'Add a passkey', sub: '' } : target === 'notme' ? { title: 'Report: this was not me', sub: '' } : VIEWS[target as ViewName];
    this.$('view-title').textContent = meta.title;
    this.$('view-sub').textContent = meta.sub;
    this.$('view-sub').hidden = !meta.sub;
    if (target !== 'invoices') this.$('drawer').hidden = true;
    const changed = this.current !== target;
    if (changed) this.forgetSecrets();
    this.current = target;
    if (target in this.screens) this.screens[target as ViewName].show();
    if (changed && target !== 'signin') this.$('main').focus({ preventScroll: true });
  }

  private showSignIn(info: { signIn: boolean; email: boolean }, message?: { tone: 'danger' | 'success' | 'neutral'; text: string }): void {
    this.state = undefined;
    this.csrf = '';
    this.renderStoreCard();
    this.setView('signin');
    this.signIn.show(info, message);
  }

  /** A key or URL typed for one store must not be submitted to another. */
  private forgetStoreInput(): void {
    for (const screen of Object.values(this.screens)) screen.reset?.();
  }

  /** Remove one-time secrets, and a recovery code typed into the confirm dialog. */
  private forgetSecrets(): void {
    this.ctx.secrets.wipe();
    this.$<HTMLInputElement>('stepup-code').value = '';
  }

  private signedOut(text: string, tone: 'neutral' | 'success' = 'neutral'): void {
    this.forgetSecrets();
    this.stepUp.cancel();
    if (!this.state) return;
    this.state = undefined;
    this.csrf = '';
    void this.load({ tone, text });
  }

  private async signOutHere(): Promise<void> {
    this.forgetSecrets();
    await this.ctx.auth.signOut();
    this.signedOut('You are signed out.', 'success');
  }

  private async firstRunAdd(): Promise<void> {
    const state = this.$('firstrun-state');
    state.textContent = 'Follow your browser or device prompt…';
    const r = await addPasskey(this.ctx.authUi, this.$<HTMLInputElement>('firstrun-name').value.trim());
    if (!r.ok) {
      state.textContent = r.message;
      return;
    }
    state.textContent = '';
    this.ctx.announce('Passkey added. Next time, sign in with it.');
    this.route();
  }
}

function readConfig(doc: Document): { turnstileSiteKey: string } {
  try {
    const raw = doc.querySelector('meta[name="opentill-config"]')?.getAttribute('content') ?? '{}';
    const c = JSON.parse(raw) as { turnstileSiteKey?: unknown };
    return { turnstileSiteKey: typeof c.turnstileSiteKey === 'string' ? c.turnstileSiteKey : '' };
  } catch {
    return { turnstileSiteKey: '' };
  }
}
