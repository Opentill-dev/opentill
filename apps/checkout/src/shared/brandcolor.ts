// Turns a store's brand colour (`#rrggbb`) into the checkout's accent variables, readable in light and dark.

const HEX = /^#[0-9a-fA-F]{6}$/;
export const isHexColor = (v: unknown): v is string => typeof v === 'string' && HEX.test(v);

type Rgb = [number, number, number];
const parse = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const toHex = (c: Rgb) => `#${c.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('')}`;
const mix = (c: Rgb, to: Rgb, t: number): Rgb => [c[0] + (to[0] - c[0]) * t, c[1] + (to[1] - c[1]) * t, c[2] + (to[2] - c[2]) * t];

/** WCAG relative luminance, 0 (black) to 1 (white). */
export function luminance(c: Rgb): number {
  const [r, g, b] = c.map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export interface AccentVars {
  '--accent': string;
  '--accent-hover': string;
  '--accent-text': string;
  '--accent-ink': string;
}

/**
 * The accent for a button and link colour. A colour too dark for a dark page, or too light for a light page, is nudged
 * toward white or black so links stay readable; the text on a button is black or white, whichever reads better.
 */
export function accentVars(hex: string, dark: boolean): AccentVars {
  let c = parse(hex);
  const l = luminance(c);
  if (dark && l < 0.18) c = mix(c, [255, 255, 255], 0.4);
  if (!dark && l > 0.6) c = mix(c, [0, 0, 0], 0.35);
  const hover = dark ? mix(c, [255, 255, 255], 0.15) : mix(c, [0, 0, 0], 0.18);
  const text = luminance(c) > 0.35 ? '#04120f' : '#ffffff';
  return { '--accent': toHex(c), '--accent-hover': toHex(hover), '--accent-text': text, '--accent-ink': toHex(c) };
}
