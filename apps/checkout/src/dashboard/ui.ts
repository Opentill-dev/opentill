// Small DOM helpers for the dashboard screens. Everything from the network goes in as text, never HTML.
import { el } from '../shared/dom';
import { encodeQr, qrPath } from '../shared/qr';
import type { SessionState } from './auth';
import { formatTime, type Tone } from './view';

const NS = 'http://www.w3.org/2000/svg';
const ICONS: Record<string, string[]> = {
  close: ['M6 6l12 12', 'M18 6L6 18'],
  copy: ['M9 9h11v11H9z', 'M5 15V5a1 1 0 011-1h10'],
  refresh: ['M20 11a8 8 0 10-2.3 5.7', 'M20 5v6h-6'],
  external: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5'],
  plus: ['M12 5v14', 'M5 12h14'],
  shield: ['M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6l8-3z'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  alert: ['M12 8v5', 'M12 16.5h.01', 'M10.3 3.9L2.4 18a2 2 0 001.7 3h15.8a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z'],
};

export function icon(doc: Document, name: keyof typeof ICONS | string): SVGSVGElement {
  const svg = doc.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of ICONS[name] ?? []) {
    const p = doc.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

export const pill = (doc: Document, label: string, tone: Tone): HTMLElement => el(doc, 'span', { class: `pill pill-${tone}`, text: label });

export function notice(doc: Document, tone: 'neutral' | 'progress' | 'success' | 'warning' | 'danger', title: string, body?: string): HTMLElement {
  const box = el(doc, 'div', { class: `notice notice-${tone}` }, el(doc, 'p', { class: 'notice-title', text: title }));
  if (body) box.append(el(doc, 'p', { class: 'notice-body', text: body }));
  return box;
}

/**
 * LOGINFIX-01: when the passkey or recovery-code set behind this session is younger than the hold, say what it cannot
 * do yet, why, and until when. `undefined` when nothing is held (or the age is not known yet: the server then asks the
 * user to confirm again, which records it).
 */
export function newFactorNotice(doc: Document, s: SessionState | undefined, now: number): HTMLElement | undefined {
  const until = s?.newFactorHoldUntil;
  if (typeof until !== 'number' || until <= now) return undefined;
  const hours = s?.newFactorHoldHours ?? 72;
  return notice(
    doc,
    'warning',
    `A new passkey or recovery code cannot do everything yet (until ${formatTime(until)})`,
    `The passkey or recovery codes you confirmed with are less than ${hours} hours old. In case someone else added them, they cannot yet ask for a wallet change, approve one by email, remove a passkey or replace an existing set of recovery codes. Signing in, webhooks, API keys, adding more passkeys, making a first set of recovery codes and cancelling a wallet change work now. Recovery codes made now are held in the same way. To do the rest sooner, confirm with an older passkey or recovery code; otherwise wait until ${formatTime(until)}. You can also confirm from another device that already has a passkey.`,
  );
}

/**
 * A button that needs two clicks: the first arms it (and says what will happen), the second acts.
 * Used for decisions that cannot be undone (marking an invoice, disabling a webhook).
 */
export function twoClick(
  doc: Document,
  o: { label: string; confirmLabel: string; warning: string; className: string; status: HTMLElement; onConfirm: (reset: () => void) => void },
): HTMLButtonElement {
  const b = el(doc, 'button', { class: o.className, text: o.label, attrs: { type: 'button' } });
  let armed = false;
  b.addEventListener('click', () => {
    if (!armed) {
      armed = true;
      b.textContent = o.confirmLabel;
      b.classList.add('is-armed');
      o.status.textContent = o.warning;
      return;
    }
    b.disabled = true;
    o.onConfirm(() => {
      armed = false;
      b.disabled = false;
      b.textContent = o.label;
      b.classList.remove('is-armed');
    });
  });
  return b;
}

/** A QR code for `text` as an inline SVG (white background and quiet zone, so any scanner reads it). */
export function qrSvg(doc: Document, text: string, label: string, className = 'ni-qr'): SVGSVGElement {
  const NS = 'http://www.w3.org/2000/svg';
  const code = encodeQr(text, 'M');
  const quiet = 4;
  const size = code.size + quiet * 2;
  const svg = doc.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('class', className);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  svg.setAttribute('shape-rendering', 'crispEdges');
  const bg = doc.createElementNS(NS, 'rect');
  bg.setAttribute('width', String(size));
  bg.setAttribute('height', String(size));
  bg.setAttribute('fill', '#ffffff');
  const path = doc.createElementNS(NS, 'path');
  path.setAttribute('d', qrPath(code, quiet));
  path.setAttribute('fill', '#000000');
  svg.append(bg, path);
  return svg;
}

/** A "Copy" button for a value, announcing the result in `live`. */
export function copyButton(doc: Document, value: () => string, label: string, live: HTMLElement, copy: (t: string) => Promise<boolean>): HTMLButtonElement {
  const b = el(doc, 'button', { class: 'btn btn-small', attrs: { type: 'button', 'aria-label': label } }, icon(doc, 'copy'), 'Copy');
  b.addEventListener('click', () => {
    void copy(value()).then((ok) => {
      live.textContent = ok ? 'Copied' : 'Could not copy. Select the text and copy it by hand.';
    });
  });
  return b;
}

/** `<dl>` of label/value rows; values are text. */
export function keyValues(doc: Document, rows: Array<{ label: string; value: string | Node; hint?: string; mono?: boolean }>): HTMLElement {
  const dl = el(doc, 'dl', { class: 'kv' });
  for (const r of rows) {
    const dd = el(doc, 'dd', { class: r.mono ? 'mono' : '' });
    dd.append(r.value);
    if (r.hint) dd.append(el(doc, 'span', { class: 'hint', text: r.hint }));
    dl.append(el(doc, 'div', {}, el(doc, 'dt', { text: r.label }), dd));
  }
  return dl;
}
