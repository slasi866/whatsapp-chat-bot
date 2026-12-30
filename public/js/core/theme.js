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
    if (!localStorage.getItem('pesat.theme_v2')) {
      localStorage.setItem(STORAGE_KEY, 'dark');
      localStorage.setItem(LEGACY_KEY, 'dark');
      localStorage.setItem('pesat.theme_v2', '1');
      return 'dark';
    }
    const stored = localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_KEY);
    return stored === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

/** The palette actually on screen. Default is dark to match the landing & dashboard. */
export function resolvedTheme(mode = readTheme()) {
  return mode === 'light' ? 'light' : 'dark';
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
