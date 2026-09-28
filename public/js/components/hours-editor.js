import { h } from '../core/dom.js';
import { input } from './ui.js';

/**
 * Opening hours, as seven rows instead of raw JSON.
 *
 * The field existed in the API but nothing in the console could fill it, so in
 * practice no tenant had hours and the bot could not answer "jam berapa buka?".
 * A client should not have to write JSON to say they close on Sunday, so this
 * reads and writes the same stored shape behind a checkbox and two clocks.
 */
const DAYS = [
  { key: 'mon', label: 'Senin' },
  { key: 'tue', label: 'Selasa' },
  { key: 'wed', label: 'Rabu' },
  { key: 'thu', label: 'Kamis' },
  { key: 'fri', label: 'Jumat' },
  { key: 'sat', label: 'Sabtu' },
  { key: 'sun', label: 'Minggu' },
];

const ZONES = [
  { value: 'Asia/Jakarta', label: 'WIB (Jakarta)' },
  { value: 'Asia/Makassar', label: 'WITA (Makassar)' },
  { value: 'Asia/Jayapura', label: 'WIT (Jayapura)' },
];

/** Accepts what the API already stores, however loosely it was written. */
function readStored(raw) {
  const result = { tz: 'Asia/Jakarta', days: {} };
  if (!raw) return result;
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return result;
  }
  if (!value || typeof value !== 'object') return result;
  result.tz = value.tz || value.timezone || 'Asia/Jakarta';
  const source = value.days && typeof value.days === 'object' ? value.days : value;
  for (const day of DAYS) {
    const entry = source[day.key];
    const text = Array.isArray(entry) ? entry[0] : entry;
    const match = typeof text === 'string' && text.match(/^\s*(\d{1,2})[.:](\d{2})\s*-\s*(\d{1,2})[.:](\d{2})\s*$/);
    if (match) {
      result.days[day.key] = {
        from: `${match[1].padStart(2, '0')}:${match[2]}`,
        to: `${match[3].padStart(2, '0')}:${match[4]}`,
      };
    }
  }
  return result;
}

/**
 * Returns the editor element plus a value() that produces the stored JSON, or
 * an empty string when every day is closed, which is how "not configured" is
 * expressed.
 */
export function hoursEditor(raw) {
  const stored = readStored(raw);

  const zone = h(
    'select',
    { class: 'select', id: 's-hours-tz' },
    ZONES.map((option) =>
      h('option', { value: option.value, text: option.label, selected: option.value === stored.tz ? '' : null }),
    ),
  );

  const rows = DAYS.map((day) => {
    const saved = stored.days[day.key];
    const open = h('input', { type: 'checkbox', checked: saved ? '' : null });
    const from = input({ type: 'time', value: saved?.from ?? '09:00' });
    const to = input({ type: 'time', value: saved?.to ?? '17:00' });
    const sync = () => {
      from.disabled = !open.checked;
      to.disabled = !open.checked;
    };
    open.addEventListener('change', sync);
    sync();
    return {
      key: day.key,
      open,
      from,
      to,
      node: h(
        'div',
        { class: 'row hours-row', style: { gap: '10px', alignItems: 'center' } },
        h('label', { class: 'check', style: { minWidth: '108px' } }, open, h('span', { text: day.label })),
        from,
        h('span', { class: 'muted t-sm', text: 'sampai' }),
        to,
      ),
    };
  });

  const element = h(
    'div',
    { class: 'col', style: { gap: '10px' } },
    h(
      'div',
      { class: 'row', style: { gap: '10px', alignItems: 'center' } },
      h('span', { class: 'muted t-sm', text: 'Zona waktu' }),
      zone,
    ),
    ...rows.map((row) => row.node),
    h('p', {
      class: 'hint',
      text: 'Bot memakai jam ini untuk menjawab pertanyaan "buka jam berapa", dan untuk memberi tahu customer kapan tim akan membalas bila pesan masuk di luar jam kerja.',
    }),
  );

  return {
    element,
    value() {
      const days = {};
      for (const row of rows) {
        if (row.open.checked && row.from.value && row.to.value) days[row.key] = `${row.from.value}-${row.to.value}`;
      }
      return Object.keys(days).length ? JSON.stringify({ tz: zone.value, ...days }) : '';
    },
  };
}
