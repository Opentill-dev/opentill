// Light / dark / auto choice for the dashboard, remembered in this browser only.
export type ThemeChoice = 'light' | 'dark' | 'system';
export const THEME_KEY = 'opentill-theme';

export function readTheme(storage?: Pick<Storage, 'getItem'>): ThemeChoice {
  try {
    const v = storage?.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

export function applyTheme(doc: Document, choice: ThemeChoice): void {
  if (choice === 'system') doc.documentElement.removeAttribute('data-theme');
  else doc.documentElement.setAttribute('data-theme', choice);
}

export function initThemeSwitch(doc: Document, storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>): void {
  const buttons = Array.from(doc.querySelectorAll<HTMLButtonElement>('[data-theme-choice]'));
  const mark = (c: ThemeChoice) => buttons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.themeChoice === c)));
  mark(readTheme(storage));
  for (const b of buttons) {
    b.addEventListener('click', () => {
      const c = b.dataset.themeChoice as ThemeChoice;
      applyTheme(doc, c);
      mark(c);
      try {
        if (c === 'system') storage?.removeItem(THEME_KEY);
        else storage?.setItem(THEME_KEY, c);
      } catch { /* storage blocked: the choice lasts for this page only */ }
    });
  }
}
