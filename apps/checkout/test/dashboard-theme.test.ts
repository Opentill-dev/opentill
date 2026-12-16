// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { applyTheme, initThemeSwitch, readTheme, THEME_KEY } from '../src/dashboard/theme';

const html = `<div><button data-theme-choice="light" aria-pressed="false"></button><button data-theme-choice="dark" aria-pressed="false"></button><button data-theme-choice="system" aria-pressed="true"></button></div>`;

describe('dashboard theme', () => {
  beforeEach(() => {
    document.body.innerHTML = html;
    document.documentElement.removeAttribute('data-theme');
    localStorage.clear();
  });

  it('reads only light or dark, anything else is auto', () => {
    expect(readTheme(localStorage)).toBe('system');
    localStorage.setItem(THEME_KEY, 'dark');
    expect(readTheme(localStorage)).toBe('dark');
    localStorage.setItem(THEME_KEY, 'neon');
    expect(readTheme(localStorage)).toBe('system');
    expect(readTheme(undefined)).toBe('system');
  });

  it('applies and clears the attribute', () => {
    applyTheme(document, 'dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    applyTheme(document, 'system');
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
  });

  it('switch applies, remembers, and auto forgets', () => {
    initThemeSwitch(document, localStorage);
    const btn = (c: string) => document.querySelector<HTMLButtonElement>(`[data-theme-choice="${c}"]`)!;
    btn('dark').click();
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(localStorage.getItem(THEME_KEY)).toBe('dark');
    expect(btn('dark').getAttribute('aria-pressed')).toBe('true');
    expect(btn('system').getAttribute('aria-pressed')).toBe('false');
    btn('system').click();
    expect(localStorage.getItem(THEME_KEY)).toBeNull();
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
  });

  it('marks the saved choice on load', () => {
    localStorage.setItem(THEME_KEY, 'light');
    initThemeSwitch(document, localStorage);
    expect(document.querySelector('[data-theme-choice="light"]')!.getAttribute('aria-pressed')).toBe('true');
  });
});
