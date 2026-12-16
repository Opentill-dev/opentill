// Store branding for the hosted checkout (plan item 10): validation of the colour and the logo upload.

export const MAX_LOGO_BYTES = 32 * 1024;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const DATA_URL = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

export const isBrandColor = (v: unknown): v is string => typeof v === 'string' && COLOR.test(v);

function startsWith(bytes: Uint8Array, magic: number[], at = 0): boolean {
  return magic.every((b, i) => bytes[at + i] === b);
}

/** True when the bytes really are the image type claimed (so a renamed script or SVG is never served as an image). */
export function matchesImageType(mime: string, bytes: Uint8Array): boolean {
  if (mime === 'image/png') return startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (mime === 'image/jpeg') return startsWith(bytes, [0xff, 0xd8, 0xff]);
  if (mime === 'image/webp') return startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8);
  return false;
}

export type LogoParse = { ok: true; mime: string; b64: string } | { ok: false; message: string };

/** A `data:image/png|jpeg|webp;base64,...` URL of at most MAX_LOGO_BYTES, whose bytes match its type. */
export function parseLogoDataUrl(v: unknown): LogoParse {
  if (typeof v !== 'string' || v.length > Math.ceil((MAX_LOGO_BYTES * 4) / 3) + 64) return { ok: false, message: `logo must be a PNG, JPEG or WebP image of at most ${MAX_LOGO_BYTES / 1024} KB` };
  const m = DATA_URL.exec(v);
  if (!m) return { ok: false, message: 'logo must be a base64 data URL of a PNG, JPEG or WebP image' };
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(m[2]!), (ch) => ch.charCodeAt(0));
  } catch {
    return { ok: false, message: 'logo is not valid base64' };
  }
  if (bytes.length === 0 || bytes.length > MAX_LOGO_BYTES) return { ok: false, message: `logo must be at most ${MAX_LOGO_BYTES / 1024} KB` };
  if (!matchesImageType(m[1]!, bytes)) return { ok: false, message: 'the file is not really that kind of image' };
  return { ok: true, mime: m[1]!, b64: m[2]! };
}
