// Cloudflare Turnstile, rendered explicitly (only when the shopper chooses to pay, so a
// page view alone costs nothing). The script is the only third-party code the CSP allows.

export interface TurnstileApi {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  reset(widgetId?: string): void;
  remove(widgetId?: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

export const TURNSTILE_SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const LOAD_TIMEOUT_MS = 15_000;

/** Resolve with the Turnstile API, loading its script once. A page that already has `window.turnstile` (tests) skips the load. */
export function loadTurnstile(doc: Document = document): Promise<TurnstileApi> {
  const win = doc.defaultView!;
  if (win.turnstile) return Promise.resolve(win.turnstile);
  return new Promise((resolve, reject) => {
    const script = doc.createElement('script');
    const timer = win.setTimeout(() => reject(new Error('turnstile load timeout')), LOAD_TIMEOUT_MS);
    script.src = TURNSTILE_SCRIPT;
    script.async = true;
    script.onload = () => {
      win.clearTimeout(timer);
      if (win.turnstile) resolve(win.turnstile);
      else reject(new Error('turnstile missing after load'));
    };
    script.onerror = () => {
      win.clearTimeout(timer);
      script.remove(); // allow a retry to add it again
      reject(new Error('turnstile load failed'));
    };
    doc.head.append(script);
  });
}

export interface WidgetHandlers {
  onToken(token: string): void;
  onError(): void;
  onExpired(): void;
}

/** Render a widget for `action` into `container`; returns a handle to reset or remove it. */
export function renderTurnstile(api: TurnstileApi, container: HTMLElement, sitekey: string, action: string, h: WidgetHandlers) {
  const id = api.render(container, {
    sitekey,
    action,
    theme: 'auto',
    callback: (token: string) => h.onToken(token),
    'error-callback': () => h.onError(),
    'expired-callback': () => h.onExpired(),
  });
  return { reset: () => api.reset(id), remove: () => api.remove(id) };
}

/** A configured site key is a real one, not the wrangler.toml placeholder. */
export const isSiteKeyConfigured = (key: unknown): key is string => typeof key === 'string' && key.length > 0 && !key.startsWith('REPLACE_');
