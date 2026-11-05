/**
 * Phone page theme: follows the system until the player uses the toggle, then keeps their choice.
 *
 * The colors live in index.html: its stylesheet applies the system theme by itself, and a
 * `data-theme` attribute on <html> overrides it. An inline script there sets the attribute from
 * localStorage before first paint; this module owns the toggle and the saved choice.
 */

import { loadTheme, saveTheme } from '../storage/persistence';

export type ThemeChoice = 'light' | 'dark';

export interface ThemeDeps {
  root: { dataset: Record<string, string | undefined> };
  button: Pick<HTMLElement, 'addEventListener' | 'setAttribute'> | null;
  /** The system's dark-mode query. */
  system: Pick<MediaQueryList, 'matches' | 'addEventListener'>;
  save: (theme: ThemeChoice) => Promise<void>;
  load: () => Promise<ThemeChoice | null>;
}

export interface ThemeController {
  /** Apply a choice saved in storage, unless the player has already used the toggle. */
  restore(): Promise<void>;
}

export function createThemeController(deps: ThemeDeps): ThemeController {
  const { root, button, system } = deps;
  let toggled = false;

  const choice = (): ThemeChoice | null => {
    const value = root.dataset.theme;
    return value === 'light' || value === 'dark' ? value : null;
  };
  const isDark = (): boolean => (choice() ?? (system.matches ? 'dark' : 'light')) === 'dark';
  const sync = (): void => button?.setAttribute('aria-checked', String(isDark()));

  button?.addEventListener('click', () => {
    toggled = true;
    const next: ThemeChoice = isDark() ? 'light' : 'dark';
    root.dataset.theme = next;
    sync();
    void deps.save(next);
  });
  system.addEventListener('change', sync); // the page itself follows through CSS
  sync();

  return {
    async restore() {
      const saved = await deps.load();
      if (saved && !toggled) {
        root.dataset.theme = saved;
        sync();
      }
    },
  };
}

export function initThemeToggle(): ThemeController {
  return createThemeController({
    root: document.documentElement,
    button: document.getElementById('theme-toggle'),
    system: window.matchMedia('(prefers-color-scheme: dark)'),
    save: saveTheme,
    load: loadTheme,
  });
}
