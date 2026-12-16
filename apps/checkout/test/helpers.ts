import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import type { Api, ApiError, Result, RevealedPayment } from '../src/shared/api';
import { buildBip21, satsToBtc } from '../src/shared/bip21';
import type { ShopperStatus } from '../src/shared/status';
import type { Deps } from '../src/checkout/app';

export const INVOICE = '11111111-1111-4111-8111-111111111111';
export const MAIN_ADDR = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';
export const TEST_ADDR = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';

export const publicFile = (name: string): string => readFileSync(join(import.meta.dirname, '..', 'public', name), 'utf8');

export function page(name: 'checkout.html' | 'dashboard.html' | 'shop.html' | 'pay.html', config: unknown, url = `https://pay.example.com/i/${INVOICE}`): JSDOM {
  const html = publicFile(name).replace('__OPENTILL_CONFIG__', JSON.stringify(config).replace(/&/g, '&amp;').replace(/"/g, '&quot;'));
  return new JSDOM(html, { url, pretendToBeVisual: true });
}

/** Deterministic timers: nothing runs until `advance`. */
export class FakeClock {
  t = 1_700_000_000_000;
  private id = 0;
  private timers = new Map<number, { at: number; fn: () => void; every?: number }>();
  delays: number[] = [];
  now = () => this.t;
  setTimeout = (fn: () => void, ms: number): number => {
    this.delays.push(ms);
    this.timers.set(++this.id, { at: this.t + ms, fn });
    return this.id;
  };
  clearTimeout = (id: unknown): void => void this.timers.delete(id as number);
  setInterval = (fn: () => void, ms: number): number => {
    this.timers.set(++this.id, { at: this.t + ms, fn, every: ms });
    return this.id;
  };
  clearInterval = this.clearTimeout;
  /** Advance time, running due timers in order, letting promises settle between them. */
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      await settle();
      const due = [...this.timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, v] = due;
      this.t = Math.max(this.t, v.at);
      if (v.every) v.at += v.every;
      else this.timers.delete(id);
      v.fn();
    }
    this.t = end;
    await settle();
  }
}

export const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

export const baseStatus = (clock: FakeClock, o: Partial<ShopperStatus> = {}): ShopperStatus => {
  const s: ShopperStatus = {
    invoiceId: INVOICE, status: 'New', amount: '12.50', currency: 'USD', amountSats: 150_000, amountBtc: '0.00150000',
    paidSats: 0, dueSats: 150_000, dueBtc: '0.00150000', confirmations: 0, requiredConfirmations: 3,
    expiresAt: Math.floor(clock.t / 1000) + 1000, now: Math.floor(clock.t / 1000), addressAssigned: false,
    paidLate: false, paidPartial: false, paymentReorged: false, ...o,
  };
  return { ...s, dueBtc: satsToBtc(s.dueSats), amountBtc: satsToBtc(s.amountSats) };
};

export class FakeApi implements Api {
  statusResults: Array<Result<ShopperStatus>> = [];
  statusCalls = 0;
  revealResults: Array<Result<RevealedPayment>> = [];
  revealTokens: string[] = [];
  async status(): Promise<Result<ShopperStatus>> {
    this.statusCalls++;
    return this.statusResults.length > 1 ? this.statusResults.shift()! : this.statusResults[0]!;
  }
  async reveal(_id: string, token: string): Promise<Result<RevealedPayment>> {
    this.revealTokens.push(token);
    return this.revealResults.length > 1 ? this.revealResults.shift()! : this.revealResults[0]!;
  }
}

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const fail = (error: ApiError): Result<never> => ({ ok: false, error });
export const revealed = (address = MAIN_ADDR, sats = 150_000, expiresAt = 0): Result<RevealedPayment> =>
  ok({ address, amountSats: sats, dueSats: sats, bip21: buildBip21(address, sats), expiresAt });

export class FakeTurnstile {
  renders: Array<{ container: HTMLElement; options: Record<string, unknown> }> = [];
  removed = 0;
  api = {
    render: (container: HTMLElement, options: Record<string, unknown>) => {
      this.renders.push({ container, options });
      return `w${this.renders.length}`;
    },
    reset: () => undefined,
    remove: () => void this.removed++,
  };
  solve(token = 'tok'): void {
    (this.renders.at(-1)!.options.callback as (t: string) => void)(token);
  }
  error(): void {
    (this.renders.at(-1)!.options['error-callback'] as () => void)();
  }
}

export function makeDeps(dom: JSDOM, clock: FakeClock, api: Api, turnstile: FakeTurnstile, extra: Partial<Deps> = {}): Deps & { copied: string[]; navigated: string[] } {
  const copied: string[] = [];
  const navigated: string[] = [];
  return {
    doc: dom.window.document,
    api,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    storage: dom.window.sessionStorage,
    copy: async (text) => {
      copied.push(text);
      return true;
    },
    loadTurnstile: async () => turnstile.api,
    random: () => 0,
    navigate: (url) => void navigated.push(url),
    copied,
    navigated,
    ...extra,
  };
}
