/**
 * Theme preference.
 *
 * Three states: light, dark, and system. Light and dark are written to
 * data-theme on <html>, which tokens.css keys off; system removes the
 * attribute so the media query takes over again. The choice is stored, and
 * app/index.html replays it inline before first paint so a reload never
 * flashes the wrong palette.
 */

const STORAGE_KEY = 'sapa.theme';
const MODES = ['light', 'dark', 'system'];

const listeners = new Set();

export function readTheme() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return MODES.includes(stored) ? stored : 'system';
  } catch {
    // Private browsing can throw on access rather than return null.
    return 'system';
  }
}

/** The palette actually on screen, with `system` resolved against the OS. */
export function resolvedTheme(mode = readTheme()) {
  if (mode !== 'system') return mode;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function applyTheme(mode) {
  const next = MODES.includes(mode) ? mode : 'system';
  if (next === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = next;

  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* The session continues, the choice just is not remembered. */
  }
  for (const listener of listeners) listener(next);
  return next;
}

export function onThemeChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Applies the stored choice and keeps `system` following the OS live. */
export function initTheme() {
  const mode = readTheme();
  applyTheme(mode);
  window
    .matchMedia('(prefers-color-scheme: dark)')
    .addEventListener('change', () => {
      if (readTheme() === 'system') for (const listener of listeners) listener('system');
    });
  return mode;
}

export { MODES as THEME_MODES };
