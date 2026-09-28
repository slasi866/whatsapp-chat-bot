import { h } from './dom.js';
import { onTeardown } from './router.js';

/** Per-tab drafts omit credentials and survive route changes/reloads. */
export function bindDraft(form, key) {
  const storageKey = `sapa.draft.${key}`;
  const controls = () => [...form.querySelectorAll('input[id],textarea[id],select[id]')].filter((node) => node.type !== 'password');
  let saved;
  try { saved = JSON.parse(sessionStorage.getItem(storageKey) || 'null'); } catch { /* unavailable storage */ }
  if (saved) for (const node of controls()) if (Object.hasOwn(saved, node.id)) { node.value = saved[node.id]; node.dispatchEvent(new Event('change')); }
  let dirty = Boolean(saved);
  const indicator = h('p', { class: 'hint', role: 'status', text: dirty ? 'Draft dipulihkan. Perubahan belum disimpan ke server.' : '' });
  form.prepend(indicator);
  const persist = () => {
    dirty = true;
    indicator.textContent = 'Perubahan belum disimpan. Draft tersimpan di tab ini; API key/token tidak disimpan sebagai draft.';
    try { sessionStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(controls().map((node) => [node.id, node.value])))); } catch { indicator.textContent = 'Perubahan belum disimpan; penyimpanan draft tidak tersedia.'; }
  };
  form.addEventListener('input', persist);
  form.addEventListener('change', persist);
  const warn = (event) => { if (dirty) { event.preventDefault(); event.returnValue = ''; } };
  window.addEventListener('beforeunload', warn);
  onTeardown(() => window.removeEventListener('beforeunload', warn));
  return { clear() { dirty = false; indicator.textContent = ''; try { sessionStorage.removeItem(storageKey); } catch {} } };
}
