import { describe, it, expect, vi } from 'vitest';
import { createThemeController, type ThemeChoice } from '../../src/app/theme';

function setup(opts: { systemDark?: boolean; attr?: ThemeChoice; stored?: ThemeChoice | null } = {}) {
  const root = { dataset: { theme: opts.attr } as Record<string, string | undefined> };
  const attrs: Record<string, string> = {};
  let click = (): void => {};
  let systemChange = (): void => {};
  const button = {
    addEventListener: (_: string, fn: () => void) => { click = fn; },
    setAttribute: (name: string, value: string) => { attrs[name] = value; },
  };
  const system = {
    matches: opts.systemDark ?? false,
    addEventListener: (_: string, fn: () => void) => { systemChange = fn; },
  };
  const save = vi.fn(async (_: ThemeChoice) => {});
  const load = vi.fn(async () => opts.stored ?? null);
  const controller = createThemeController({
    root,
    button: button as never,
    system: system as never,
    save,
    load,
  });
  return { root, attrs, system, save, controller, click: () => click(), systemChange: () => systemChange() };
}

describe('theme', () => {
  it('follows the system until the toggle is used, with nothing saved', () => {
    const { root, attrs, system, save, systemChange } = setup({ systemDark: true });
    expect(root.dataset.theme).toBeUndefined();
    expect(attrs['aria-checked']).toBe('true');
    system.matches = false;
    systemChange();
    expect(attrs['aria-checked']).toBe('false');
    expect(root.dataset.theme).toBeUndefined();
    expect(save).not.toHaveBeenCalled();
  });

  it('the toggle flips the theme on screen and saves it', () => {
    const { root, attrs, save, click } = setup({ systemDark: true });
    click();
    expect(root.dataset.theme).toBe('light');
    expect(attrs['aria-checked']).toBe('false');
    expect(save).toHaveBeenLastCalledWith('light');
    click();
    expect(root.dataset.theme).toBe('dark');
    expect(attrs['aria-checked']).toBe('true');
    expect(save).toHaveBeenLastCalledWith('dark');
  });

  it('a manual choice stays when the system theme changes', () => {
    const { root, attrs, system, click, systemChange } = setup({ systemDark: false });
    click();
    system.matches = false;
    systemChange();
    expect(root.dataset.theme).toBe('dark');
    expect(attrs['aria-checked']).toBe('true');
  });

  it('the switch reflects a theme the page already applied before loading', () => {
    expect(setup({ systemDark: false, attr: 'dark' }).attrs['aria-checked']).toBe('true');
    expect(setup({ systemDark: true, attr: 'light' }).attrs['aria-checked']).toBe('false');
  });

  it('restores a stored theme, unless the player has already used the toggle', async () => {
    const quiet = setup({ stored: 'dark' });
    await quiet.controller.restore();
    expect(quiet.root.dataset.theme).toBe('dark');
    expect(quiet.attrs['aria-checked']).toBe('true');

    const toggled = setup({ systemDark: false, stored: 'light' });
    toggled.click();
    await toggled.controller.restore();
    expect(toggled.root.dataset.theme).toBe('dark');
  });

  it('with nothing stored, restoring leaves the page on the system theme', async () => {
    const { root, controller } = setup({ systemDark: true });
    await controller.restore();
    expect(root.dataset.theme).toBeUndefined();
  });
});
