const STORAGE_KEY = 'pesat.lang';
const LOCALES = ['id', 'en'];
const listeners = new Set();
let dict = {};
let current = 'id';

export function locale() {
  return current;
}

export function setLocale(code) {
  const next = LOCALES.includes(code) ? code : 'id';
  current = next;
  try { localStorage.setItem(STORAGE_KEY, next); } catch {}
  for (const fn of listeners) fn(next);
  return next;
}

export function onLocaleChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function setDictionary(d) {
  dict = d;
}

export function t(key, params) {
  let val = dict[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      val = val.replaceAll(`{${k}}`, v);
    }
  }
  return val;
}

export async function initI18n() {
  let stored = 'id';
  try { stored = localStorage.getItem(STORAGE_KEY) || 'id'; } catch {}
  current = LOCALES.includes(stored) ? stored : 'id';
  await loadLocale(current);
  return current;
}

async function loadLocale(code) {
  const mod = await import(`../i18n/${code}.js`);
  dict = mod.default;
}

export async function switchLocale(code) {
  await loadLocale(code);
  setLocale(code);
}

export { LOCALES };
