import { describe, expect, it } from 'vitest';
import { accentVars, isHexColor, luminance } from '../src/shared/brandcolor';

describe('brand colour', () => {
  it('accepts only #rrggbb', () => {
    expect(isHexColor('#0b6b5c')).toBe(true);
    for (const bad of ['0b6b5c', '#fff', 'red', '#0b6b5cff', 'url(x)', '#0b6b5c;x']) expect(isHexColor(bad), bad).toBe(false);
  });
  it('keeps a mid colour, lightens a very dark one on a dark page, darkens a very light one on a light page', () => {
    expect(accentVars('#0b6b5c', false)['--accent']).toBe('#0b6b5c');
    const dark = accentVars('#101010', true)['--accent'];
    expect(luminance([parseInt(dark.slice(1, 3), 16), parseInt(dark.slice(3, 5), 16), parseInt(dark.slice(5, 7), 16)])).toBeGreaterThan(0.05);
    expect(accentVars('#f8f8f0', false)['--accent']).not.toBe('#f8f8f0');
  });
  it('picks readable button text', () => {
    expect(accentVars('#0b6b5c', false)['--accent-text']).toBe('#ffffff');
    expect(accentVars('#ffd400', true)['--accent-text']).toBe('#04120f');
  });
});
