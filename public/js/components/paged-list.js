import { h, mount } from '../core/dom.js';
import { button, searchInput, setLoading } from './ui.js';
import { onTeardown } from '../core/router.js';
import { notice } from './ui.js';

export async function pagedList({ load, renderRows, label = 'data', searchable = true, isCurrent = () => true }) {
  let rows = [], offset = 0, query = '', sequence = 0, alive = true, timer;
  const slot = h('div'); const count = h('p', { class: 'muted' });
  const more = button({ label: 'Muat lebih banyak', onClick: () => refresh(true) });
  const search = searchInput({ placeholder: `Cari ${label}...`, onInput: (event) => {
    query = event.target.value; clearTimeout(timer); timer = setTimeout(() => refresh(), 250);
  } });
  onTeardown(() => { alive = false; clearTimeout(timer); });
  async function refresh(append = false) {
    const version = ++sequence;
    setLoading(more, true);
    try {
      const data = await load({ limit: 50, offset: append ? offset : 0, q: query });
      if (!alive || !isCurrent() || version !== sequence) return;
      rows = append ? [...rows, ...data.items] : data.items;
      offset = data.next_offset;
      count.textContent = `${rows.length} dari ${data.total ?? rows.length} ${label} dimuat.`;
      mount(slot, renderRows(rows, () => refresh()));
      more.hidden = !data.has_more;
    } catch (error) { if (alive && version === sequence) mount(slot, notice(error.message, 'danger')); }
    finally { if (version === sequence) setLoading(more, false); }
  }
  const node = h('div', { class: 'col', style: { gap: '12px' } }, searchable && search, count, slot,
    h('div', { class: 'row', style: { justifyContent: 'center' } }, more));
  await refresh();
  return { node, refresh };
}
