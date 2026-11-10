/**
 * Theme preference.
 *
 * Three states: light, dark, and system. Light and dark are written to
 * data-theme on <html>, which tokens.css keys off; system removes the
 * attribute so the media query takes over again. The choice is stored, and
 * app/index.html replays it inline before first paint so a reload never
 * flashes the wrong palette.
 */

const STORAGE_KEY = 'pesat.theme';
const LEGACY_KEY = 'sapa.theme';
const MODES = ['light', 'dark'];

const listeners = new Set();

export function readTheme() {
  try {
    if (localStorage.getItem(LEGACY_KEY) === 'dark' && !localStorage.getItem('pesat.theme_explicit_dark')) {
      localStorage.setItem(STORAGE_KEY, 'light');
      localStorage.setItem(LEGACY_KEY, 'light');
      return 'light';
    }
    const stored = localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_KEY);
    return stored === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

/** The palette actually on screen. Default is clean white. */
export function resolvedTheme(mode = readTheme()) {
  return mode === 'dark' ? 'dark' : 'light';
}

export function applyTheme(mode) {
  const next = mode === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;

  try {
    localStorage.setItem(STORAGE_KEY, next);
    localStorage.setItem(LEGACY_KEY, next);
    if (next === 'dark') {
      localStorage.setItem('pesat.theme_explicit_dark', '1');
    } else {
      localStorage.removeItem('pesat.theme_explicit_dark');
    }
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

/** Applies the stored choice; defaults to crisp white. */
export function initTheme() {
  const mode = readTheme();
  applyTheme(mode);
  return mode;
}

export { MODES as THEME_MODES };
