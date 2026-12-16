// Wallet screen (ADR 0011, ADDR-01). On-chain only.
//
// - No wallet yet: paste an xpub / zpub / descriptor -> preview -> "does this match the first receive address
//   in your wallet?" -> connect. The server needs a fresh step-up (the dialog opens by itself) and the confirmed
//   first address.
// - A wallet: its first address and fingerprint, and "Change wallet": the same preview, then a change REQUEST.
// - A request waiting for approval: the exact challenge to sign with the CURRENT wallet's first address (with
//   instructions for Sparrow, Electrum and hardware wallets), a field for the signature, the email fallback, and
//   Cancel.
// - An approved request: the cooldown banner (when it takes effect, the old and new first address) and Cancel.
//   Until then new invoices keep using the current wallet.
// Viewers see the same states without any button. Below: the wallet gap limit, as before.
import { byId, el } from '../shared/dom';
import { t } from '../shared/i18n';
import type { MerchantError, WalletChange, WalletPreview, WalletState } from './api';
import type { Ctx, Screen } from './app';
import { copyButton, newFactorNotice, notice, twoClick } from './ui';
import { addressParts, describeError, formatTime, gapLimitView, parseGapLimitInput, scriptTypeName } from './view';

/** Time left until `at`, in words ("2 days 5 hours", "40 minutes"). */
export function timeLeft(at: number, now: number): string {
  const m = Math.max(0, Math.round((at - now) / 60_000));
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'}`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return `${d} days${rh ? ` ${rh} hour${rh === 1 ? '' : 's'}` : ''}`;
}

/**
 * "Which wallet do you use?": what to pre-fill in the gap-limit field. Never more than the wallet scans out of
 * the box, except Sparrow, whose instruction says to raise it there first. No number for "other".
 */
const GAP_WALLETS = {
  sparrow: { limit: 100, hint: 'gapWallet.sparrow' },
  electrum: { limit: 20, hint: 'gapWallet.electrum' },
  nunchuk: { limit: 20, hint: 'gapWallet.nunchuk' },
  bluewallet: { limit: 20, hint: 'gapWallet.bluewallet' },
  exodus: { limit: 20, hint: 'gapWallet.exodus' },
  other: { limit: undefined, hint: 'gapWallet.other' },
} as const;

export class WalletScreen implements Screen {
  private wired = false;
  private state: WalletState | undefined;
  /** The saved gap limit, and the number the wallet picker last put in the field (if any). */
  private savedGap = '';
  private pickedGap: string | undefined;
  /** What the form is for: connecting the first wallet or requesting a change. */
  private mode: 'connect' | 'change' = 'connect';
  /** Bumped by `reset`: an answer asked for before it belongs to another store and is dropped. */
  private generation = 0;

  constructor(private readonly ctx: Ctx) {}

  private $<T extends HTMLElement = HTMLElement>(id: string): T {
    return byId<T>(this.ctx.doc, id);
  }

  reset(): void {
    this.generation++;
    this.state = undefined;
    this.$<HTMLTextAreaElement>('wallet-input').value = '';
    this.$('wallet-entry').hidden = true;
    this.$('wallet-detected').hidden = true;
    for (const id of ['wallet-status', 'wallet-result', 'wallet-detected', 'gap-result', 'gap-wallet-hint', 'gap-save-state']) this.$(id).replaceChildren();
    this.$('gap-form').hidden = true;
    this.$<HTMLInputElement>('gap-input').value = '';
    this.savedGap = '';
    this.pickedGap = undefined;
  }

  show(): void {
    if (!this.wired) {
      this.wired = true;
      this.$('wallet-form').addEventListener('submit', (e) => {
        e.preventDefault();
        void this.preview(this.$<HTMLTextAreaElement>('wallet-input').value.trim());
      });
      this.$('gap-load').addEventListener('click', () => void this.loadGap());
      this.$('gap-wallet').addEventListener('change', () => this.pickWallet());
      this.$('gap-form').addEventListener('submit', (e) => {
        e.preventDefault();
        void this.saveGap();
      });
    }
    void this.load();
    void this.loadGap();
  }

  async load(): Promise<void> {
    const asked = this.generation;
    const r = await this.ctx.api.wallet();
    if (asked !== this.generation) return;
    const status = this.$('wallet-status');
    if (!r.ok) return this.ctx.fail(status, r);
    this.state = r.value;
    this.render();
  }

  private render(): void {
    const s = this.state!;
    const { doc } = this.ctx;
    const owner = this.ctx.role() === 'owner';
    const status = this.$('wallet-status');
    status.replaceChildren();
    this.$('wallet-entry').hidden = true;
    this.$('wallet-result').replaceChildren();
    this.$('wallet-detected').hidden = true;

    const hold = owner ? newFactorNotice(doc, this.ctx.session(), this.ctx.now()) : undefined;
    if (hold) status.append(hold);
    status.append(this.stateBanner(s));
    if (s.problem) return;
    if (s.change) {
      status.append(this.changePanel(s.change, owner));
    } else if (s.wallet) {
      status.append(this.currentCard());
      if (owner) {
        if (!s.features.change) {
          status.append(notice(doc, 'neutral', 'Changing the wallet is turned off on this service', s.features.connect ? 'A wallet change sends alerts by email to every owner, and email is not configured here. Ask your operator.' : 'Your operator turned wallet changes off.'));
        } else {
          const btn = el(doc, 'button', { class: 'btn', text: 'Change wallet', attrs: { type: 'button', id: 'wallet-change-start' } });
          btn.addEventListener('click', () => this.openEntry('change'));
          status.append(el(doc, 'div', { class: 'row' }, btn));
        }
      }
    } else if (!owner) {
      status.append(notice(doc, 'neutral', 'No wallet is connected yet', 'An owner of this store connects it.'));
    } else if (!s.features.connect) {
      status.append(notice(doc, 'neutral', 'Connecting a wallet from the dashboard is turned off', 'Ask your operator to connect it (scripts/provision.mjs).'));
    } else {
      this.openEntry('connect');
    }
  }

  /** The explicit state at the top: no wallet, wallet connected, or a stored wallet the server cannot read. */
  private stateBanner(s: WalletState): HTMLElement {
    const { doc } = this.ctx;
    if (s.problem) return notice(doc, 'danger', 'Wallet cannot be read', 'A wallet is saved for this store but the server could not decrypt it. Ask your operator to check WALLET_ENC_KEY.');
    const connected = !!s.wallet;
    const banner = el(doc, 'div', { class: 'panel-head', attrs: { id: 'wallet-state' } }, el(doc, 'p', { class: 'save-title', text: connected ? 'Wallet connected' : 'No wallet connected' }), el(doc, 'span', { class: `pill ${connected ? 'pill-success' : 'pill-neutral'}`, text: connected ? 'Connected' : 'Not connected' }));
    return banner;
  }

  private currentCard(): HTMLElement {
    const { doc } = this.ctx;
    const w = this.state!.wallet!;
    const card = el(doc, 'div', { class: 'wallet-current', attrs: { id: 'wallet-current' } });
    card.append(
      el(doc, 'div', { class: 'panel-head' }, el(doc, 'p', { class: 'save-title', text: 'Connected wallet' }), el(doc, 'span', { class: 'pill pill-success', text: 'Receiving payments' })),
      el(doc, 'span', { class: 'compare-label', text: 'First receive address' }),
      this.address(w.firstAddress),
      el(doc, 'p', { class: 'muted small', text: `${scriptTypeName(w.scriptType)} · wallet ${fingerprint(w.fingerprint)} · connected ${formatTime(w.createdAt)}` }),
      el(doc, 'p', { class: 'muted small', attrs: { id: 'wallet-gap-line' }, text: this.savedGap ? `Gap limit ${this.savedGap}` : '' }),
    );
    return card;
  }

  private openEntry(mode: 'connect' | 'change'): void {
    this.mode = mode;
    this.$('wallet-entry').hidden = false;
    this.$('wallet-entry-title').textContent = mode === 'connect' ? 'Paste your xpub or descriptor' : 'New wallet: paste its xpub or descriptor';
    this.$('wallet-entry-note').textContent =
      mode === 'connect'
        ? 'Read-only public key. You confirm its first address before anything is saved.'
        : `The change has to be approved with a signature by your CURRENT wallet, then waits ${this.state?.cooldownHours ?? 72} hours. If that wallet cannot sign, you can approve by email instead (after a passkey or recovery code): it then waits ${this.state?.emailCooldownHours ?? 168} hours. Every owner is alerted and can cancel it.`;
    this.$<HTMLTextAreaElement>('wallet-input').focus();
  }

  // --- Preview and confirm -------------------------------------------------------------------------------
  async preview(descriptor: string, scriptType?: string): Promise<void> {
    const out = this.$('wallet-result');
    this.$('wallet-detected').hidden = true;
    if (!descriptor) return this.ctx.message(out, 'warning', 'Paste your extended public key or descriptor first.');
    // A private key is never wanted here: refuse it before it leaves the page.
    if (/^(xprv|yprv|zprv|tprv|uprv|vprv)/i.test(descriptor) || /\b[xyztuv]prv[1-9A-HJ-NP-Za-km-z]{20,}/.test(descriptor)) {
      return this.ctx.message(out, 'danger', 'That is a private key. Never paste a private key anywhere. Use the public key (xpub, zpub) or a descriptor made from it.');
    }
    const asked = this.generation;
    const r = await this.ctx.api.walletPreview(descriptor, scriptType);
    if (asked !== this.generation) return;
    if (!r.ok) return this.ctx.fail(out, r);
    this.renderPreview(r.value, descriptor);
  }

  private renderPreview(p: WalletPreview, descriptor: string): void {
    const { doc } = this.ctx;
    const out = this.$('wallet-result');
    const detected = this.$('wallet-detected');
    if (p.status === 'ready') {
      detected.textContent = `Detected: ${scriptTypeName(p.scriptType)}, ${p.network}`;
      detected.hidden = false;
      const box = el(doc, 'div', { class: 'compare' });
      box.append(el(doc, 'span', { class: 'compare-label', text: 'First receive address we derived' }), this.address(p.firstAddress));
      box.append(el(doc, 'p', { class: 'compare-question', text: 'Does this match the first receive address in your wallet?' }));
      const yes = el(doc, 'button', { class: 'btn btn-primary', text: this.mode === 'connect' ? 'Yes, it matches: connect' : 'Yes, it matches: request the change', attrs: { type: 'button', id: 'wallet-confirm' } });
      const no = el(doc, 'button', { class: 'btn', text: 'No, it doesn’t', attrs: { type: 'button' } });
      yes.addEventListener('click', () => void this.save(descriptor, p.scriptType, p.firstAddress));
      no.addEventListener('click', () => this.mismatch());
      box.append(el(doc, 'div', { class: 'row' }, yes, no), el(doc, 'p', { class: 'small', attrs: { id: 'wallet-save-state', role: 'status' } }), this.whereToFind());
      out.replaceChildren(box);
      return;
    }
    detected.textContent = `A bare extended public key does not say its address type (${p.network}). Pick the one your wallet shows.`;
    detected.hidden = false;
    const form = el(doc, 'form', { class: 'compare' });
    const fieldset = el(doc, 'fieldset', { class: 'fieldset' }, el(doc, 'legend', { class: 'compare-question', text: 'Which of these is the first receive address in your wallet?' }));
    p.choices.forEach((c, i) => {
      const id = `wallet-choice-${i}`;
      const input = el(doc, 'input', { attrs: { type: 'radio', name: 'script-type', id, value: c.scriptType } });
      fieldset.append(el(doc, 'label', { class: 'choice', attrs: { for: id } }, input, el(doc, 'span', { class: 'choice-text' }, el(doc, 'strong', { text: c.label }), this.address(c.firstAddress))));
    });
    const state = el(doc, 'p', { class: 'small', attrs: { role: 'status', 'aria-live': 'polite', id: 'wallet-save-state' } });
    const yes = el(doc, 'button', { class: 'btn btn-primary', text: 'This one matches', attrs: { type: 'submit' } });
    const none = el(doc, 'button', { class: 'btn', text: 'None of these match', attrs: { type: 'button' } });
    none.addEventListener('click', () => this.mismatch());
    form.append(fieldset, el(doc, 'div', { class: 'row' }, yes, none), state, this.whereToFind());
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const picked = form.querySelector<HTMLInputElement>('input[name="script-type"]:checked')?.value;
      if (!picked) {
        state.textContent = 'Choose the address your wallet shows first. Nothing is saved without a choice.';
        return;
      }
      const first = p.choices.find((c) => c.scriptType === picked)!.firstAddress;
      void this.save(descriptor, picked, first);
    });
    out.replaceChildren(form);
  }

  private async save(descriptor: string, scriptType: string, firstAddress: string): Promise<void> {
    const state = this.ctx.doc.getElementById('wallet-save-state');
    if (state) state.textContent = 'Saving…';
    const r = this.mode === 'connect' ? await this.ctx.api.walletConnect(descriptor, scriptType, firstAddress) : await this.ctx.api.walletChange(descriptor, scriptType, firstAddress);
    if (!r.ok) {
      if (state) state.textContent = describeError(r);
      return;
    }
    this.$<HTMLTextAreaElement>('wallet-input').value = '';
    this.ctx.announce(this.mode === 'connect' ? 'Wallet connected.' : 'Wallet change requested. Approve it with your current wallet.');
    await this.load();
    void this.loadGap();
  }

  /** The address with its first and last four characters emphasised (what people actually compare). */
  private address(a: string | null): HTMLElement {
    const { doc } = this.ctx;
    if (!a) return el(doc, 'span', { class: 'muted', text: 'unknown' });
    const parts = addressParts(a);
    return el(doc, 'span', { class: 'address-big mono' }, el(doc, 'strong', { text: parts.head }), parts.middle, el(doc, 'strong', { text: parts.tail }));
  }

  private whereToFind(): HTMLElement {
    const { doc } = this.ctx;
    return el(
      doc,
      'details',
      { class: 'help' },
      el(doc, 'summary', { text: 'Where do I find this?' }),
      el(doc, 'p', {
        class: 'muted small',
        text: 'In your wallet, open Receive for the account you exported the key from. The first address it ever showed (index 0) is the one to compare. Some wallets list it under Addresses.',
      }),
    );
  }

  private mismatch(): void {
    this.ctx.message(
      this.$('wallet-result'),
      'warning',
      'Do not use this key. Check that you copied the public key of the account you receive to (not another account or wallet), and that the wallet is on the same network. Then paste it again.',
    );
  }

  // --- An open change ---------------------------------------------------------------------------------------
  private changePanel(ch: WalletChange, owner: boolean): HTMLElement {
    const { doc } = this.ctx;
    const now = this.ctx.now();
    const box = el(doc, 'div', { class: 'change', attrs: { id: 'wallet-change' } });
    if (ch.status === 'approved') {
      const banner = el(doc, 'div', { class: 'notice notice-warning cooldown', attrs: { id: 'wallet-cooldown', role: 'status' } });
      banner.append(
        el(doc, 'p', { class: 'notice-title', text: `Wallet change takes effect in ${timeLeft(ch.effectiveAt ?? now, now)}` }),
        el(doc, 'p', { class: 'notice-body', text: `On ${formatTime(ch.effectiveAt)}. Approved ${ch.approvalMethod === 'signature' ? 'with a signature by the current wallet' : 'by email'}${ch.requestedBy ? `, requested by ${ch.requestedBy}` : ''}. Until then new invoices keep using the current wallet. ${ch.alertsPending ? '' : 'Every owner was alerted; '}${ch.alertsPending ? 'A' : 'a'}ny owner can cancel.` }),
      );
      box.append(banner);
    } else {
      box.append(notice(doc, 'progress', 'Wallet change waiting for approval', `Requested ${formatTime(ch.requestedAt)}${ch.requestedBy ? ` by ${ch.requestedBy}` : ''}. Approve it by ${formatTime(ch.approveBy)} or it expires. Nothing changes until it is approved and the cooldown (${this.state?.cooldownHours ?? 72} hours) is over.`));
    }
    if (ch.alertsPending) {
      box.append(
        notice(
          doc,
          'danger',
          'No owner has been alerted by email yet',
          'This change is on hold and will not take effect until an alert email has been delivered to at least one owner. We retry every few minutes. Check that the email service works (ask your operator), or cancel the change.',
        ),
      );
    }
    const compare = el(doc, 'div', { class: 'compare-pair' });
    compare.append(
      el(doc, 'div', { class: 'compare' }, el(doc, 'span', { class: 'compare-label', text: 'Current wallet, first address' }), this.address(ch.oldFirstAddress)),
      el(doc, 'div', { class: 'compare' }, el(doc, 'span', { class: 'compare-label', text: `New wallet, first address (${ch.newFingerprint ? fingerprint(ch.newFingerprint) : ''})` }), this.address(ch.newFirstAddress)),
    );
    box.append(compare);
    if (owner && ch.status === 'pending' && ch.challenge) box.append(this.signPanel(ch));
    if (owner) {
      const status = el(doc, 'p', { class: 'small', attrs: { role: 'status', 'aria-live': 'polite' } });
      const cancel = twoClick(doc, {
        label: 'Cancel this change',
        confirmLabel: 'Yes, cancel the change',
        warning: 'The current wallet stays. Every owner is told.',
        className: 'btn btn-danger',
        status,
        onConfirm: (reset) =>
          void this.ctx.api.walletCancel(ch.id).then(async (r) => {
            reset();
            if (!r.ok) return void (status.textContent = describeError(r));
            this.ctx.announce('Wallet change cancelled.');
            await this.load();
          }),
      });
      cancel.id = 'wallet-cancel';
      box.append(el(doc, 'div', { class: 'row' }, cancel), status);
    }
    return box;
  }

  private signPanel(ch: WalletChange): HTMLElement {
    const { doc } = this.ctx;
    const panel = el(doc, 'div', { class: 'sign-panel', attrs: { id: 'wallet-sign' } });
    panel.append(
      el(doc, 'p', { class: 'save-title', text: 'Approve: sign this text with your CURRENT wallet' }),
      el(doc, 'p', { class: 'small', text: `Sign it with the first receive address of the wallet you use now (${ch.oldFirstAddress ?? 'shown above'}), not the new one. That proves the change comes from whoever holds the current wallet.` }),
      el(doc, 'pre', { class: 'code-block challenge', text: ch.challenge!, attrs: { id: 'wallet-challenge' } }),
      el(doc, 'div', { class: 'row' }, copyButton(doc, () => ch.challenge!, 'Copy the text to sign', this.$('live'), this.ctx.copy)),
      el(
        doc,
        'details',
        { class: 'help' },
        el(doc, 'summary', { text: 'How to sign it in your wallet' }),
        el(
          doc,
          'ul',
          { class: 'muted small list' },
          el(doc, 'li', { text: 'Sparrow: Tools → Sign/Verify Message. Address: the first receive address. Paste the text exactly, choose BIP322 (or Standard/Electrum for a SegWit address), Sign, copy the signature.' }),
          el(doc, 'li', { text: 'Electrum: Addresses tab → right-click the first receive address → Sign/verify message. Paste the text, Sign, copy the signature.' }),
          el(doc, 'li', { text: 'Bitcoin Core: signmessage only works for legacy addresses; use the wallet that made this account, or the email option below.' }),
          el(doc, 'li', { text: 'Hardware wallets (Trezor Suite, Coldcard, BitBox, Ledger through Sparrow): use "Sign message" with the first receive address (path …/0/0). Check the text on the device screen.' }),
          el(doc, 'li', { text: 'Taproot (bc1p) addresses need a BIP-322 signature; native SegWit (bc1q) and nested SegWit (3…) also accept the classic signature.' }),
        ),
      ),
    );
    const form = el(doc, 'form', { class: 'form', attrs: { id: 'wallet-sign-form' } });
    const area = el(doc, 'textarea', { attrs: { id: 'wallet-signature', rows: '3', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', required: '' } });
    const state = el(doc, 'p', { class: 'small', attrs: { role: 'status', 'aria-live': 'polite', id: 'wallet-sign-state' } });
    form.append(
      el(doc, 'label', { text: 'Signature (base64)', attrs: { for: 'wallet-signature' } }),
      area,
      el(doc, 'div', { class: 'row' }, el(doc, 'button', { class: 'btn btn-primary', text: 'Approve with signature', attrs: { type: 'submit' } })),
      state,
    );
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.ctx.api.walletSign(ch.id, area.value.trim()).then(async (r) => {
        if (!r.ok) return void (state.textContent = describeError(r));
        this.ctx.announce('Wallet change approved. The cooldown has started.');
        await this.load();
      });
    });
    panel.append(form);
    if (this.state?.features.email) {
      const emailState = el(doc, 'p', { class: 'small', attrs: { role: 'status', 'aria-live': 'polite' } });
      const btn = el(doc, 'button', { class: 'btn-text', text: `My current wallet cannot sign: approve by email instead (waits ${this.state?.emailCooldownHours ?? 168} hours)`, attrs: { type: 'button', id: 'wallet-email' } });
      btn.addEventListener('click', () =>
        void this.ctx.api.walletEmail(ch.id).then((r: { ok: true; value: { message: string } } | ({ ok: false } & MerchantError)) => {
          emailState.textContent = r.ok ? r.value.message : describeError(r);
        }),
      );
      panel.append(el(doc, 'div', { class: 'row' }, btn), emailState);
    }
    return panel;
  }

  // --- Gap limit -----------------------------------------------------------------------------------------------
  async loadGap(): Promise<void> {
    const out = this.$('gap-result');
    const asked = this.generation;
    const r = await this.ctx.api.gapLimit();
    if (asked !== this.generation) return;
    if (!r.ok) return this.ctx.fail(out, r);
    const { doc } = this.ctx;
    const v = gapLimitView(r.value);
    const meter = el(doc, 'div', { class: `meter meter-${v.tone}`, attrs: { role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(v.percent), 'aria-label': 'Wallet gap limit in use' } });
    const fill = el(doc, 'div', { class: 'meter-fill' });
    fill.style.width = `${v.percent}%`; // CSSOM: allowed by the CSP (no style attribute)
    meter.append(fill);
    const head = el(doc, 'div', { class: 'gap-head' }, el(doc, 'p', { class: 'gap-headline', text: v.headline }), el(doc, 'span', { class: 'gap-percent mono', text: `${v.percent}%` }));
    out.replaceChildren(head, meter);
    const stats = el(doc, 'dl', { class: 'stats' });
    for (const s of v.stats) stats.append(el(doc, 'div', { class: 'stat' }, el(doc, 'dt', { text: s.label }), el(doc, 'dd', { class: 'mono', text: s.value }), el(doc, 'span', { class: 'hint', text: s.hint })));
    out.append(stats);
    if (v.warning) out.append(notice(doc, 'danger', 'New addresses are paused', v.warning));
    if (v.advice) out.append(notice(doc, v.tone === 'danger' || v.tone === 'warning' ? 'warning' : 'neutral', 'Advice', v.advice));
    this.$('gap-form').hidden = this.ctx.role() !== 'owner';
    this.$<HTMLInputElement>('gap-input').value = String(r.value.wallet && r.value.level !== 'ok' ? r.value.suggestedLimit : r.value.walletGapLimit);
    // The field was just reset, so a wallet choice and its instruction would no longer match it.
    this.savedGap = String(r.value.walletGapLimit);
    const line = this.ctx.doc.getElementById('wallet-gap-line');
    if (line) line.textContent = `Gap limit ${this.savedGap}`;
    this.pickedGap = undefined;
    this.$<HTMLSelectElement>('gap-wallet').value = '';
    this.$('gap-wallet-hint').textContent = '';
  }

  /** Pre-fills the field and explains. Saves nothing: that stays with the Save button and its step-up. */
  private pickWallet(): void {
    const key = this.$<HTMLSelectElement>('gap-wallet').value as keyof typeof GAP_WALLETS | '';
    const choice = key ? GAP_WALLETS[key] : undefined;
    const input = this.$<HTMLInputElement>('gap-input');
    const limit = choice?.limit === undefined ? undefined : String(choice.limit);
    if (limit !== undefined) input.value = limit;
    // A number filled in for another wallet must not stay behind (100 for Sparrow, then "Other").
    else if (this.pickedGap !== undefined && input.value === this.pickedGap) input.value = this.savedGap;
    this.pickedGap = limit;
    this.$('gap-wallet-hint').textContent = choice ? t(choice.hint) : '';
    this.$('gap-save-state').textContent = '';
  }

  private async saveGap(): Promise<void> {
    const state = this.$('gap-save-state');
    const n = parseGapLimitInput(this.$<HTMLInputElement>('gap-input').value);
    if (n === undefined) {
      state.textContent = 'Enter a whole number from 1 to 1000.';
      return;
    }
    const r = await this.ctx.api.setGapLimit(n);
    if (!r.ok) {
      state.textContent = describeError(r);
      return;
    }
    state.textContent = `Saved: the wallet gap limit is now ${r.value.walletGapLimit}. Make sure your wallet is set to the same value.`;
    await this.loadGap();
  }
}

/** 1a2b3c4d5e6f7a8b -> 1a2b 3c4d 5e6f 7a8b (easier to compare). */
export const fingerprint = (fp: string): string => fp.replace(/(.{4})(?=.)/g, '$1 ');
