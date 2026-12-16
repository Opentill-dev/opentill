import jsQR from 'jsqr';
import QRCode from 'qrcode';
import { describe, expect, it } from 'vitest';
import { byteCapacity, encodeQr, qrPath, type Ecc, type QrCode } from '../src/shared/qr';

/** Draw the matrix as RGBA pixels (with the quiet zone) and decode it with jsQR, an independent decoder. */
function decode(code: QrCode, scale = 4): string | undefined {
  const quiet = 4;
  const dim = (code.size + quiet * 2) * scale;
  const data = new Uint8ClampedArray(dim * dim * 4).fill(255);
  for (let y = 0; y < code.size; y++) {
    for (let x = 0; x < code.size; x++) {
      if (!code.modules[y]![x]) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const i = (((y + quiet) * scale + dy) * dim + (x + quiet) * scale + dx) * 4;
          data[i] = data[i + 1] = data[i + 2] = 0;
        }
      }
    }
  }
  return jsQR(data, dim, dim)?.data;
}

const ECCS: Ecc[] = ['L', 'M', 'Q', 'H'];

describe('QR capacity tables', () => {
  // Byte-mode capacities from ISO/IEC 18004 Table 7 (checked at the ends and a few versions in between).
  const table: Record<Ecc, Record<number, number>> = {
    L: { 1: 17, 2: 32, 3: 53, 4: 78, 5: 106, 7: 154, 10: 271, 40: 2953 },
    M: { 1: 14, 2: 26, 3: 42, 4: 62, 5: 84, 7: 122, 10: 213, 40: 2331 },
    Q: { 1: 11, 2: 20, 3: 32, 4: 46, 5: 60, 7: 86, 10: 151, 40: 1663 },
    H: { 1: 7, 2: 14, 3: 24, 4: 34, 5: 44, 7: 64, 10: 119, 40: 1273 },
  };
  for (const ecc of ECCS) {
    it(`byte capacity at level ${ecc} matches the standard`, () => {
      for (const [v, cap] of Object.entries(table[ecc])) expect(byteCapacity(Number(v), ecc), `v${v}`).toBe(cap);
    });
  }
});

describe('QR encoding', () => {
  it('picks the smallest version and the standard size', () => {
    expect(encodeQr('A', 'M').version).toBe(1);
    expect(encodeQr('A', 'M').size).toBe(21);
    expect(encodeQr('x'.repeat(14), 'M').version).toBe(1);
    expect(encodeQr('x'.repeat(15), 'M').version).toBe(2);
    expect(encodeQr('x'.repeat(2331), 'M').version).toBe(40);
    expect(() => encodeQr('x'.repeat(2332), 'M')).toThrow(RangeError);
  });

  it('has the fixed patterns in place: finders, timing, dark module', () => {
    const c = encodeQr('HELLO', 'M');
    const m = c.modules;
    for (const [ox, oy] of [[0, 0], [c.size - 7, 0], [0, c.size - 7]] as const) {
      for (let i = 0; i < 7; i++) {
        expect(m[oy]![ox + i]).toBe(true);
        expect(m[oy + 6]![ox + i]).toBe(true);
        expect(m[oy + i]![ox]).toBe(true);
        expect(m[oy + i]![ox + 6]).toBe(true);
      }
      expect(m[oy + 3]![ox + 3]).toBe(true);
      expect(m[oy + 1]![ox + 1]).toBe(false);
    }
    for (let i = 8; i < c.size - 8; i++) expect(m[6]![i]).toBe(i % 2 === 0);
    expect(m[c.size - 8]![8]).toBe(true);
  });

  it('is deterministic', () => {
    expect(qrPath(encodeQr('bitcoin:x?amount=1'))).toBe(qrPath(encodeQr('bitcoin:x?amount=1')));
  });

  it('decodes a bitcoin payment URI (the real use) at every address type', () => {
    for (const uri of [
      'bitcoin:bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu?amount=0.0015',
      'bitcoin:bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr?amount=0.00012345',
      'bitcoin:3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy?amount=1',
      'bitcoin:1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2',
    ]) {
      expect(decode(encodeQr(uri, 'M'))).toBe(uri);
    }
  });

  it('decodes non-ASCII text as UTF-8', () => {
    expect(decode(encodeQr('prix: 12 €', 'M'))).toBe('prix: 12 €');
  });

  // Every version at every level, at full capacity (block splitting, interleaving, alignment patterns,
  // version info, mask choice). Checked against `qrcode` (a widely used encoder): the modules must be
  // identical. In the rare case the two pick different masks (equal-penalty ties), both are valid codes,
  // so the output must decode with an independent decoder (jsQR) instead.
  for (const ecc of ECCS) {
    it(`matches a reference encoder for every version 1..40 at level ${ecc}`, () => {
      for (let v = 1; v <= 40; v++) {
        const len = byteCapacity(v, ecc);
        // Printable, varied text so different masks win across versions.
        const text = Array.from({ length: len }, (_, i) => String.fromCharCode(33 + ((i * 7 + v * 13) % 90))).join('');
        const code = encodeQr(text, ecc);
        expect(code.version, `version for ${len} bytes`).toBe(v);
        const ref = QRCode.create(text, { errorCorrectionLevel: ecc, version: v });
        let same = ref.modules.size === code.size;
        for (let y = 0; same && y < code.size; y++) for (let x = 0; x < code.size; x++) if (code.modules[y]![x] !== Boolean(ref.modules.data[y * code.size + x])) same = false;
        if (!same) expect(ref.maskPattern, `v${v} ${ecc} differs from the reference with the same mask`).not.toBe(code.mask);
        if (!same) expect(decode(code, v > 20 ? 3 : 4), `v${v} ${ecc} decodes`).toBe(text);
      }
    }, 120_000);
  }
});

describe('qrPath', () => {
  it('draws one rectangle per run, offset by the quiet zone', () => {
    const code: QrCode = { version: 1, size: 3, mask: 0, modules: [[true, true, false], [false, false, false], [true, false, true]] };
    expect(qrPath(code, 4)).toBe('M4 4h2v1h-2zM4 6h1v1h-1zM6 6h1v1h-1z');
    expect(qrPath(code, 0)).toBe('M0 0h2v1h-2zM0 2h1v1h-1zM2 2h1v1h-1z');
  });
});
