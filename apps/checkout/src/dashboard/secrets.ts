// One-time secrets on screen (recovery codes, API key, webhook signing secret). Switching views only hides a
// section, so each screen registers how to remove its secret (from the DOM and from its variables), and the shell
// calls `wipe` on sign-out, 401, sign-in, store switch, view change and pagehide.

/** The server ends an idle session after this long; a page that makes no request never hears of it. */
export const SECRET_LIFETIME_MS = 30 * 60_000;

export interface SecretTimers {
  set(fn: () => void, ms: number): unknown;
  clear(id: unknown): void;
}

export class OneTimeSecrets {
  private epoch = 0;
  private timer: unknown;
  private readonly held = new Set<() => void>();

  constructor(
    private readonly timers: SecretTimers,
    private readonly lifetime: () => number,
  ) {}

  /** Take before asking for a secret. False once `wipe` ran since: a late answer must not be shown. */
  ticket(): () => boolean {
    const at = this.epoch;
    return () => at === this.epoch;
  }

  /** Register a shown secret. Returns the function that removes just this one. */
  hold(remove: () => void): () => void {
    this.held.add(remove);
    this.timers.clear(this.timer);
    this.timer = this.timers.set(() => this.removeAll(), this.lifetime());
    return () => {
      if (this.held.delete(remove)) remove();
    };
  }

  /** Remove every shown secret and refuse answers still on their way. */
  wipe(): void {
    this.epoch++;
    this.removeAll();
  }

  private removeAll(): void {
    this.timers.clear(this.timer);
    for (const remove of this.held) remove();
    this.held.clear();
  }
}
