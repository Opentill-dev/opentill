// Hosted checkout page logic. All side effects (network, timers, storage, clipboard,
// Turnstile) come in through `Deps`, so test/checkout-app.test.ts drives the real code
// in jsdom with fakes. Nothing from the network is ever inserted as HTML.
import { createApi, type Api, type ApiError, type Result, type RevealedPayment } from '../shared/api';
import { buildBip21, satsToBtc } from '../shared/bip21';
import { copyText } from '../shared/clipboard';
import { byId } from '../shared/dom';
import { brandName } from '../shared/brand';
import { messageForError, offersAnotherMethod, unavailableKind } from '../shared/errors';
import { formatCountdown, formatPrice, formatSats, isFiatCurrency } from '../shared/format';
import { setLocale, t, type MessageKey } from '../shared/i18n';
import { isAddressForNetwork, parseNetwork, type Network } from '../shared/network';
import { MAX_POLL_AGE_MS, nextDelay, STATUS_TIMEOUT_MS } from '../shared/poll';
import { accentVars, isHexColor } from '../shared/brandcolor';
import { encodeQr, qrPath } from '../shared/qr';
import { safeReturnTo, secondsLeft, stepsFor, viewFor, type ShopperStatus, type View } from '../shared/status';
import { isSiteKeyConfigured, loadTurnstile, renderTurnstile, type TurnstileApi } from '../shared/turnstile';

export interface CheckoutConfig {
  network: Network;
  turnstileSiteKey: string;
}

export interface Deps {
  doc: Document;
  api: Api;
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (id: unknown) => void;
  /** sessionStorage, or undefined if the browser refuses it. */
  storage: Storage | undefined;
  copy: (text: string) => Promise<boolean>;
  loadTurnstile: () => Promise<TurnstileApi>;
  random: () => number;
  /** Leave the page for `url` (a link the shopper did not click: only after settlement, only when the invoice asked for it). */
  navigate: (url: string) => void;
}

export function browserDeps(doc: Document = document): Deps {
  let storage: Storage | undefined;
  try {
    storage = doc.defaultView!.sessionStorage;
  } catch {
    storage = undefined;
  }
  const win = doc.defaultView!;
  return {
    doc,
    api: createApi((...a) => win.fetch(...a)),
    now: () => Date.now(),
    setTimeout: (fn, ms) => win.setTimeout(fn, ms),
    clearTimeout: (id) => win.clearTimeout(id as number),
    setInterval: (fn, ms) => win.setInterval(fn, ms),
    clearInterval: (id) => win.clearInterval(id as number),
    storage,
    copy: (text) => copyText(text, doc),
    loadTurnstile: () => loadTurnstile(doc),
    random: () => Math.random(),
    navigate: (url) => win.location.assign(url),
  };
}

/** Read the page config the worker put in <meta name="opentill-config">. */
export function readConfig(doc: Document): CheckoutConfig | undefined {
  try {
    const raw = doc.querySelector('meta[name="opentill-config"]')?.getAttribute('content');
    const c = JSON.parse(raw ?? '') as { network?: unknown; turnstileSiteKey?: unknown };
    const network = parseNetwork(c.network);
    if (!network || !isSiteKeyConfigured(c.turnstileSiteKey)) return undefined;
    return { network, turnstileSiteKey: c.turnstileSiteKey };
  } catch {
    return undefined;
  }
}

/** The invoice id in `/i/<id>`. Only a UUID-shaped id is accepted. */
export function invoiceIdFromPath(pathname: string): string | undefined {
  const m = /^\/i\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/.exec(pathname);
  return m?.[1];
}

/** Seconds the page waits after payment before it follows an automatic return. */
const RETURN_SECONDS = 5;

const STATIC_TEXT: Record<string, MessageKey> = {
  'page-title': 'page.title',
  'header-title': 'header.title',
  'amount-paid-label': 'amount.paid',
  'choose-title': 'choose.title',
  'choose-body': 'choose.body',
  'choose-point1': 'choose.point1',
  'choose-point2': 'choose.point2',
  'payment-title': 'pay.title',
  'countdown-label': 'pay.expiresIn',
  'address-label': 'pay.address',
  'copy-address-text': 'copy.button',
  'copy-amount-text': 'copy.button',
  'copy-link': 'copy.link',
  'open-wallet': 'pay.openWallet',
  'pay-hint': 'pay.hint',
  'rate-note': 'pay.rateNote',
  'step-waiting': 'steps.waiting',
  'step-mempool': 'steps.mempool',
  'step-confirming': 'steps.confirming',
  'step-paid': 'steps.paid',
  'paid-title': 'paid.title',
  'paid-body': 'paid.body',
  'paid-amount-label': 'paid.amount',
  'paid-sats-label': 'paid.paid',
  'paid-method-label': 'paid.method',
  'paid-ref-label': 'paid.ref',
  'paid-date-label': 'paid.date',
  'print-receipt': 'paid.print',
  'unavailable-title': 'unavailable.title',
  'unavailable-retry': 'unavailable.retry',
};

/** Accessible names for the icon-and-word copy buttons. */
const ARIA_LABELS: Record<string, MessageKey> = {
  'copy-address': 'copy.address',
  'copy-amount': 'copy.amount',
  'steps': 'a11y.progress',
};

interface StoredPayment {
  address: string;
}

export class CheckoutApp {
  private status: ShopperStatus | undefined;
  private receivedAt = 0;
  /** The revealed address; kept in memory and in sessionStorage so a reload does not repeat the bot check. */
  private payment: { address: string } | undefined;
  /** Set while the calm "payments unavailable" card replaces the choose step (kill switch, paused store, no address). */
  private unavailable: { retry: boolean } | undefined;
  private failures = 0;
  private pollTimer: unknown;
  /** One status request at a time (W-07): answers are applied in the order they were asked for. */
  private polling = false;
  /** A fresh answer was asked for while a request was in flight. */
  private pollAgain = false;
  private tickTimer: unknown;
  private startedAt = 0;
  private stopped = false;
  private revealing = false;
  private autoTried = false;
  private widget: { reset(): void; remove(): void } | undefined;
  private lastView: View['id'] | undefined;
  private lastAnnounced = '';
  /** The automatic return: its interval, the seconds left, and whether the shopper chose to stay. */
  private returnTimer: unknown;
  private returnLeft = 0;
  private returnStayed = false;

  constructor(
    private readonly deps: Deps,
    private readonly cfg: CheckoutConfig | undefined,
    private readonly invoiceId: string | undefined,
  ) {}

  private $<T extends HTMLElement = HTMLElement>(id: string): T {
    return byId<T>(this.deps.doc, id);
  }

  start(): void {
    const { doc } = this.deps;
    setLocale(doc.documentElement.lang || 'en');
    for (const [id, key] of Object.entries(STATIC_TEXT)) this.$(id).textContent = t(key);
    for (const [id, key] of Object.entries(ARIA_LABELS)) this.$(id).setAttribute('aria-label', t(key));
    this.$('footer-note').textContent = t('footer.note', { brand: brandName() });
    this.$('choose-button').textContent = t('choose.button');
    this.$('status-title').textContent = t('loading');
    if (this.invoiceId) this.$('header-sub').textContent = t('header.sub', { ref: this.invoiceId.slice(0, 8) });
    doc.title = t('page.title');
    this.startedAt = this.deps.now();

    if (!this.cfg) return this.fatal('configError.title', 'configError.body');
    if (!this.invoiceId) return this.fatal('noInvoiceId.title', 'notFound.body');
    if (this.cfg.network === 'testnet') {
      const b = this.$('network-banner');
      b.textContent = t('network.testnet');
      b.hidden = false;
    }
    this.$('choose-button').addEventListener('click', () => void this.onChoose());
    this.$('print-receipt').addEventListener('click', () => this.deps.doc.defaultView?.print());
    this.$('copy-address').addEventListener('click', () => void this.copy('address'));
    this.$('copy-amount').addEventListener('click', () => void this.copy('amount'));
    this.$('copy-link').addEventListener('click', () => void this.copy('link'));
    this.$('unavailable-retry').addEventListener('click', () => this.leaveUnavailable());
    doc.addEventListener('visibilitychange', () => {
      if (!doc.hidden && !this.stopped) this.pollNow();
    });
    this.restorePayment();
    void this.poll();
  }

  stop(): void {
    this.stopped = true;
    this.deps.clearTimeout(this.pollTimer);
    this.deps.clearInterval(this.tickTimer);
    this.widget?.remove();
  }

  // --- Polling -------------------------------------------------------------------
  private pollNow(): void {
    this.deps.clearTimeout(this.pollTimer);
    void this.poll();
  }

  private async poll(): Promise<void> {
    if (this.stopped || !this.invoiceId) return;
    if (this.polling) {
      this.pollAgain = true;
      return;
    }
    if (this.deps.now() - this.startedAt > MAX_POLL_AGE_MS) return this.goStale();
    this.polling = true;
    this.pollAgain = false;
    const r = await this.fetchStatus(this.invoiceId);
    this.polling = false;
    if (this.stopped) return;
    let retryAfterMs: number | undefined;
    if (r.ok) {
      this.failures = 0;
      this.status = r.value;
      this.applyBranding(r.value);
      this.receivedAt = this.deps.now();
      this.render();
    } else if (r.error.kind === 'not-found') {
      this.stopped = true;
      return this.fatal('notFound.title', 'notFound.body');
    } else {
      this.failures++;
      if (r.error.kind === 'rate-limited') retryAfterMs = r.error.retryAfterMs;
      if (!this.status) this.showStatus('neutral', 'loadError.title', 'loadError.body');
    }
    // The queued request. After a failure the backoff (and Retry-After) below applies instead.
    if (this.pollAgain && r.ok) return this.poll();
    this.pollTimer = this.deps.setTimeout(
      () => void this.poll(),
      nextDelay({ status: this.status?.status, held: this.status?.approval === 'pending', failures: this.failures, hidden: this.deps.doc.hidden, retryAfterMs, random: this.deps.random() }),
    );
  }

  /**
   * The status request with a deadline. After it, the request is aborted and its answer, should one
   * still arrive, is ignored: it can never overwrite what a later request said.
   */
  private fetchStatus(invoiceId: string): Promise<Result<ShopperStatus>> {
    const abort = new AbortController();
    return new Promise((resolve) => {
      const failed: Result<ShopperStatus> = { ok: false, error: { kind: 'network' } };
      const timer = this.deps.setTimeout(() => {
        abort.abort();
        resolve(failed);
      }, STATUS_TIMEOUT_MS);
      const done = (r: Result<ShopperStatus>) => {
        this.deps.clearTimeout(timer);
        resolve(r);
      };
      this.deps.api.status(invoiceId, abort.signal).then(done, () => done(failed));
    });
  }

  /**
   * The page has stopped asking the server (MAX_POLL_AGE_MS), but an invoice can live longer than that (audit W-09).
   * A QR code nobody checks any more could be paid after the invoice ended, so the payment details go and the
   * shopper is asked to reload, which starts a fresh page with the real state.
   */
  private goStale(): void {
    this.stopped = true;
    this.deps.clearTimeout(this.pollTimer);
    this.deps.clearInterval(this.tickTimer);
    this.stopReturnTimer();
    this.clearWidget();
    this.showStatus('neutral', 'status.stale.title', 'status.stale.body');
    this.setPanel('notice', 'neutral');
    for (const id of ['amounts', 'choose', 'payment', 'unavailable', 'progress', 'rate-note', 'countdown-row', 'return']) this.$(id).hidden = true;
  }

  // --- Rendering -------------------------------------------------------------------
  private fatal(title: MessageKey, body: MessageKey): void {
    this.showStatus('danger', title, body);
    this.setPanel('notice', 'danger');
    for (const id of ['amounts', 'choose', 'payment', 'paid', 'unavailable', 'progress', 'rate-note', 'countdown-row']) this.$(id).hidden = true;
  }

  /** The live region: dot, title and body. Only rewritten when the words change, so polls are not re-announced. */
  private showStatus(tone: View['tone'] | 'waiting', title: MessageKey, body: MessageKey, bodyParams: Record<string, string | number> = {}): void {
    const box = this.$('status');
    box.className = `co-status-live status-${tone}`;
    box.dataset.tone = tone;
    const titleText = t(title);
    const bodyText = t(body, bodyParams);
    if (this.lastAnnounced !== titleText + bodyText) {
      this.$('status-title').textContent = titleText;
      this.$('status-body').textContent = bodyText;
      this.lastAnnounced = titleText + bodyText;
    }
  }

  /** How the status panel looks: a quiet line with the step track, a tinted notice, or (paid) visually hidden. */
  private setPanel(kind: 'line' | 'notice' | 'quiet' | 'hidden', tone: View['tone']): void {
    const panel = this.$('status-panel');
    panel.className = `co-status${kind === 'notice' ? ` is-notice tone-${tone}` : ''}${kind === 'quiet' ? ' is-quiet' : ''}${kind === 'hidden' ? ' is-quiet is-silent' : ''}`;
  }

  private secondsLeft(): number {
    return this.status ? secondsLeft(this.status, this.receivedAt, this.deps.now()) : 0;
  }

  private render(): void {
    const s = this.status;
    if (!s) return;
    const view = viewFor(s, this.secondsLeft());
    this.deps.doc.title = t('page.titleStatus', { status: t(view.title) });
    const bodyKey: MessageKey = view.id === 'expired' && !s.addressAssigned && !this.payment ? 'status.expiredNoReveal.body' : view.body;
    this.showStatus(view.id === 'pay' ? 'waiting' : view.tone, view.title, bodyKey, { paid: formatSats(s.paidSats) });
    const steps = stepsFor(view.id);
    // Paid: the card says it. Payments unavailable: a "waiting" line would contradict the card. The live region still speaks.
    this.setPanel(view.id === 'settled' ? 'quiet' : view.showPayment && this.unavailable && !this.payment ? 'hidden' : steps ? 'line' : 'notice', view.tone);

    // The amount (hidden once paid: the paid card repeats it).
    this.$('amounts').hidden = view.id === 'settled' || view.id === 'held' || view.id === 'declined';
    const fiat = isFiatCurrency(s.currency);
    const showRemaining = view.showRemaining;
    const sats = showRemaining ? s.dueSats : s.amountSats;
    this.$('amount-fiat').textContent = fiat ? formatPrice(s.amount, s.currency) : `${showRemaining ? s.dueBtc : s.amountBtc} BTC`;
    this.$('amount-sats').textContent = t('amount.satsValue', { sats: formatSats(sats) });
    this.$('amount-btc').textContent = `${showRemaining ? s.dueBtc : s.amountBtc} BTC`;
    const label = this.$('amount-btc-label');
    label.hidden = !showRemaining;
    label.textContent = showRemaining ? t('amount.remaining') : '';
    this.$('paid-row').hidden = !(s.paidSats > 0 && (view.id === 'underpaid' || view.id === 'partial' || view.id === 'late'));
    this.$('amount-paid').textContent = `${satsToBtc(s.paidSats)} BTC`;

    // The four steps: Waiting, In mempool, Confirming n/m, Paid.
    this.$('progress').hidden = !steps;
    if (steps) this.renderSteps(s, steps);

    // Paid.
    this.$('paid').hidden = view.id !== 'settled';
    if (view.id === 'settled') this.renderPaid(s);

    // Choose or pay. While the "payments unavailable" card is up, it replaces the choose step.
    const wantsPayment = view.showPayment;
    const haveAddress = wantsPayment && this.payment !== undefined;
    if (!wantsPayment) this.unavailable = undefined;
    this.$('unavailable').hidden = !(wantsPayment && !haveAddress && this.unavailable);
    this.$('choose').hidden = !(wantsPayment && !haveAddress && !this.unavailable);
    this.$('payment').hidden = !haveAddress;
    if (this.status?.autoReveal && !this.$('choose').hidden && !this.autoTried && this.deps.doc.visibilityState === 'visible') {
      this.autoTried = true;
      this.$('choose-point1').parentElement!.hidden = true;
      void this.onChoose();
    }
    this.$('rate-note').hidden = !(wantsPayment && view.showCountdown) || !this.$('unavailable').hidden;
    if (!wantsPayment) this.clearWidget();
    if (haveAddress) this.renderPayment(s, view);
    this.tick(view);
    if (this.lastView !== view.id) {
      this.lastView = view.id;
      if (view.id !== 'pay' && view.id !== 'underpaid') this.setError(undefined);
    }
    this.updateTicker(view);
    this.renderReturn(s, view);
  }

  /**
   * "Return to <host>": the shop's own page, offered once there is nothing left to pay (never while the shopper may
   * still need to pay). The link names the host it opens. When the invoice asked for it, a paid invoice leads there by
   * itself after a short countdown that the shopper can stop; it never happens for any other state, so nobody is
   * moved away from a "payment late" or "expired" notice they have to read.
   */
  private renderReturn(s: ShopperStatus, view: View): void {
    // The api layer already checked it; the page checks again before it links or navigates anywhere.
    const r = safeReturnTo(s.returnTo);
    const show = r !== undefined && !view.payable;
    this.$('return').hidden = !show;
    const auto = show && r.automatically && view.id === 'settled' && !this.returnStayed;
    if (!show) {
      this.stopReturnTimer();
      return;
    }
    const link = this.$<HTMLAnchorElement>('return-link');
    if (link.href !== r.url) link.href = r.url;
    link.textContent = t('return.link', { host: r.host });
    this.$('return-note').textContent = auto ? t('return.auto', { host: r.host, seconds: Math.max(0, this.returnLeft || RETURN_SECONDS) }) : t('return.note', { host: r.host });
    const stay = this.$('return-stay');
    stay.textContent = t('return.stay');
    stay.hidden = !auto;
    if (!stay.dataset.wired) {
      stay.dataset.wired = '1';
      stay.addEventListener('click', () => {
        this.returnStayed = true;
        this.stopReturnTimer();
        if (this.status) this.render();
      });
    }
    if (!auto) {
      this.stopReturnTimer();
      return;
    }
    if (this.returnTimer !== undefined) return;
    this.returnLeft = RETURN_SECONDS;
    this.$('return-note').textContent = t('return.auto', { host: r.host, seconds: this.returnLeft });
    this.returnTimer = this.deps.setInterval(() => {
      const cur = safeReturnTo(this.status?.returnTo);
      if (!cur || this.returnStayed) return this.stopReturnTimer();
      this.returnLeft -= 1;
      if (this.returnLeft <= 0) {
        this.stopReturnTimer();
        this.deps.navigate(cur.url);
        return;
      }
      this.$('return-note').textContent = t('return.auto', { host: cur.host, seconds: this.returnLeft });
    }, 1000);
  }

  private stopReturnTimer(): void {
    if (this.returnTimer === undefined) return;
    this.deps.clearInterval(this.returnTimer);
    this.returnTimer = undefined;
    this.returnLeft = 0;
  }

  private renderSteps(s: ShopperStatus, steps: NonNullable<ReturnType<typeof stepsFor>>): void {
    const shown = Math.min(s.confirmations, s.requiredConfirmations);
    const ids = ['step-waiting', 'step-mempool', 'step-confirming', 'step-paid'];
    ids.forEach((id, i) => {
      const li = this.$(id);
      li.classList.toggle('is-done', i < steps.current || (steps.current === 3 && i === 3));
      if (i === steps.current) li.setAttribute('aria-current', 'step');
      else li.removeAttribute('aria-current');
    });
    const counting = steps.current >= 2;
    this.$('step-confirming').textContent = counting
      ? t('steps.confirmingCount', { confirmations: steps.current === 3 ? s.requiredConfirmations : shown, required: s.requiredConfirmations })
      : t('steps.confirming');
    this.$('progress-label').textContent = steps.current === 2 ? t('status.confirming.progress', { confirmations: shown, required: s.requiredConfirmations }) : '';
    const fill = steps.current === 3 ? 100 : steps.current === 2 ? 45 + Math.round((45 * shown) / Math.max(1, s.requiredConfirmations)) : steps.current === 1 ? 38 : 4;
    // CSSOM, not a style attribute: the CSP (style-src 'self') allows this.
    this.$('track-fill').style.width = `${fill}%`;
  }

  /** The store's name, logo and colour (plan item 10). Applied once: the status carries them on every poll. */
  private branded = false;
  private applyBranding(s: ShopperStatus): void {
    const b = s.branding;
    if (this.branded || !b) return;
    this.branded = true;
    const { doc } = this.deps;
    if (b.name.trim()) {
      this.$('header-title').textContent = b.name;
      doc.title = `${b.name} · ${t('page.title')}`;
    }
    if (b.logo && this.invoiceId) {
      const img = doc.createElement('img');
      img.className = 'co-logo';
      img.alt = '';
      img.src = `/i/${this.invoiceId}/logo`;
      img.addEventListener('error', () => img.remove()); // keep the default icon if it cannot load
      this.$('header-avatar').append(img);
    }
    if (b.color && isHexColor(b.color)) {
      const dark = doc.defaultView?.matchMedia?.('(prefers-color-scheme: dark)').matches === true;
      for (const [k, v] of Object.entries(accentVars(b.color, dark))) doc.documentElement.style.setProperty(k, v);
    }
  }

  private renderPaid(s: ShopperStatus): void {
    this.$('paid-amount').textContent = isFiatCurrency(s.currency) ? formatPrice(s.amount, s.currency) : `${s.amountBtc} BTC`;
    this.$('paid-sats').textContent = t('amount.satsValue', { sats: formatSats(s.paidSats) });
    const extra = s.paidSats - s.amountSats;
    const over = this.$('paid-over');
    over.hidden = extra <= 0;
    over.textContent = extra > 0 ? t('paid.over', { extra: formatSats(extra) }) : '';
    this.$('paid-ref').textContent = s.invoiceId;
    this.$('paid-date').textContent = new Date(s.now * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    this.$('paid-method').textContent =
      s.requiredConfirmations === 1 ? t('paid.methodValueOne') : t('paid.methodValue', { count: s.requiredConfirmations });
  }

  private renderPayment(s: ShopperStatus, view: View): void {
    const net = this.cfg!.network;
    const address = this.payment!.address;
    const amountSats = s.dueSats;
    // Wrong-network guard: never draw, link or copy an address of the wrong network.
    if (!isAddressForNetwork(address, net) || amountSats <= 0) {
      this.payment = undefined;
      this.forgetPayment();
      this.$('payment').hidden = true;
      this.$('choose').hidden = true;
      this.setError(t('error.wrongNetwork'));
      return;
    }
    const uri = buildBip21(address, amountSats);
    this.$('address').textContent = address;
    this.$('due').textContent = `${satsToBtc(amountSats)} BTC`;
    this.$('due-label').textContent = t(view.showRemaining ? 'amount.remaining' : 'pay.amount');
    const link = this.$<HTMLAnchorElement>('open-wallet');
    link.href = uri;
    const qrBox = this.$('qr');
    if (qrBox.dataset.uri !== uri) {
      qrBox.dataset.uri = uri;
      qrBox.replaceChildren(this.qrSvg(uri));
    }
  }

  private qrSvg(text: string): SVGSVGElement {
    const { doc } = this.deps;
    const code = encodeQr(text, 'M');
    const quiet = 4;
    const dim = code.size + quiet * 2;
    const NS = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${dim} ${dim}`);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', t('pay.qrLabel'));
    svg.setAttribute('shape-rendering', 'crispEdges');
    svg.setAttribute('class', 'qr-svg');
    const bg = doc.createElementNS(NS, 'rect');
    bg.setAttribute('width', String(dim));
    bg.setAttribute('height', String(dim));
    bg.setAttribute('fill', '#ffffff');
    const path = doc.createElementNS(NS, 'path');
    path.setAttribute('d', qrPath(code, quiet));
    path.setAttribute('fill', '#000000');
    svg.append(bg, path);
    return svg;
  }

  // --- Countdown ------------------------------------------------------------------
  private tick(view: View): void {
    const left = this.secondsLeft();
    this.$('countdown-row').hidden = !view.showCountdown;
    const c = this.$<HTMLTimeElement>('countdown');
    c.textContent = formatCountdown(left);
    c.dateTime = `PT${Math.max(0, Math.floor(left))}S`;
    c.classList.toggle('countdown-low', left < 120);
    const chip = this.$('amount-timer');
    chip.hidden = !view.showCountdown;
    chip.textContent = view.showCountdown ? t('timer.locked', { time: formatCountdown(left) }) : '';
    chip.classList.toggle('countdown-low', left < 120);
  }

  private updateTicker(view: View): void {
    this.deps.clearInterval(this.tickTimer);
    this.tickTimer = undefined;
    if (!view.showCountdown && view.id !== 'pay') return;
    this.tickTimer = this.deps.setInterval(() => {
      if (!this.status) return;
      const left = this.secondsLeft();
      const current = viewFor(this.status, left);
      if (current.id !== view.id) {
        // The clock ran out before the server said so: show it now, then confirm with the server.
        this.render();
        this.pollNow();
        return;
      }
      this.tick(current);
    }, 1000);
  }

  // --- Choosing on-chain: Turnstile, then reveal -----------------------------------------
  private clearWidget(): void {
    this.widget?.remove();
    this.widget = undefined;
    this.$('turnstile-box').hidden = true;
    this.$('choose-button').hidden = false;
  }

  private setError(message: string | undefined, error?: ApiError): void {
    const box = this.$('error');
    box.hidden = message === undefined;
    box.textContent = message ?? '';
    const more = this.$('another-method');
    more.hidden = !(error && offersAnotherMethod(error));
    more.textContent = more.hidden ? '' : t('error.anotherMethod');
  }

  private async onChoose(): Promise<void> {
    if (this.revealing || !this.cfg || !this.invoiceId) return;
    this.revealing = true;
    const button = this.$<HTMLButtonElement>('choose-button');
    button.disabled = true;
    button.textContent = t('choose.verifying');
    this.setError(undefined);
    try {
      const api = await this.deps.loadTurnstile();
      const box = this.$('turnstile-box');
      box.hidden = false;
      this.widget?.remove();
      this.widget = renderTurnstile(api, box, this.cfg.turnstileSiteKey, 'checkout-onchain', {
        onToken: (token) => void this.reveal(token),
        onError: () => this.resetChoose(t('choose.checkFailed')),
        onExpired: () => this.resetChoose(undefined),
      });
    } catch {
      this.resetChoose(t('error.turnstileUnavailable'));
    }
  }

  private resetChoose(message: string | undefined): void {
    this.revealing = false;
    const button = this.$<HTMLButtonElement>('choose-button');
    button.disabled = false;
    button.textContent = message ? t('choose.retry') : t('choose.button');
    // The automatic try did not finish: say what the button does and show the reassurance again.
    this.$('choose-body').textContent = t('choose.bodyManual');
    this.$('choose-point1').parentElement!.hidden = false;
    this.clearWidget();
    this.setError(message);
  }

  private async reveal(token: string): Promise<void> {
    if (!this.invoiceId || !this.cfg) return;
    const r = await this.deps.api.reveal(this.invoiceId, token);
    if (this.stopped) return;
    if (!r.ok) {
      if (r.error.kind === 'not-payable') this.pollNow(); // it expired or got paid meanwhile: show the real state
      const unavailable = unavailableKind(r.error);
      if (unavailable) {
        // Kill switch, paused store, no address can be issued, no wallet: one calm generic card (REV-24, REV-36).
        this.resetChoose(undefined);
        this.showUnavailable(unavailable);
        return;
      }
      this.resetChoose(t(messageForError(r.error)));
      this.setError(t(messageForError(r.error)), r.error);
      return;
    }
    if (!this.acceptReveal(r.value)) return;
    this.revealing = false;
    const button = this.$<HTMLButtonElement>('choose-button');
    button.disabled = false;
    button.textContent = t('choose.button');
    this.clearWidget();
    this.setError(undefined);
    this.render();
  }

  private showUnavailable(u: { retry: boolean }): void {
    this.unavailable = u;
    this.$('unavailable-body').textContent = t(u.retry ? 'unavailable.body' : 'unavailable.bodyFinal');
    this.$('unavailable-retry').hidden = !u.retry;
    this.render();
    this.$('unavailable-title').focus();
  }

  private leaveUnavailable(): void {
    this.unavailable = undefined;
    this.$('unavailable').hidden = true;
    this.render();
    this.$<HTMLButtonElement>('choose-button').focus();
  }

  /** The reveal answer must match this network and its own BIP21 link; otherwise nothing is shown. */
  private acceptReveal(p: RevealedPayment): boolean {
    const net = this.cfg!.network;
    let consistent = isAddressForNetwork(p.address, net) && p.dueSats > 0;
    if (consistent) consistent = p.bip21 === buildBip21(p.address, p.dueSats);
    if (!consistent) {
      this.resetChoose(undefined);
      this.setError(t('error.wrongNetwork'));
      return false;
    }
    this.payment = { address: p.address };
    this.rememberPayment();
    return true;
  }

  // --- Reload without a second bot check -----------------------------------------------
  private key(): string {
    return `opentill:revealed:${this.invoiceId}`;
  }

  private rememberPayment(): void {
    try {
      this.deps.storage?.setItem(this.key(), JSON.stringify({ address: this.payment!.address } satisfies StoredPayment));
    } catch {
      /* private mode: the shopper just repeats the check after a reload */
    }
  }

  private forgetPayment(): void {
    try {
      this.deps.storage?.removeItem(this.key());
    } catch {
      /* ignore */
    }
  }

  private restorePayment(): void {
    try {
      const raw = this.deps.storage?.getItem(this.key());
      if (!raw) return;
      const v = JSON.parse(raw) as Partial<StoredPayment>;
      // Same guard as a fresh reveal; renderPayment drops it again if the network is wrong.
      if (isAddressForNetwork(v.address, this.cfg!.network)) this.payment = { address: v.address };
    } catch {
      this.forgetPayment();
    }
  }

  // --- Copy ----------------------------------------------------------------------------
  private async copy(what: 'address' | 'amount' | 'link'): Promise<void> {
    const s = this.status;
    if (!s || !this.payment || !isAddressForNetwork(this.payment.address, this.cfg!.network)) return;
    const text =
      what === 'address' ? this.payment.address : what === 'amount' ? satsToBtc(s.dueSats) : buildBip21(this.payment.address, s.dueSats);
    const ok = await this.deps.copy(text);
    const live = this.$('copy-live');
    live.textContent = '';
    // Re-set on the next tick so the same message is announced again.
    this.deps.setTimeout(() => {
      live.textContent = ok ? t('copy.done') : t('copy.failed');
    }, 50);
    if (!ok) this.setError(t('copy.failed'));
  }
}
