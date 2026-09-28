import { h } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { fmtDateTime, fmtRelative } from '../core/format.js';
import { pageHead } from '../components/shell.js';
import { pagedList } from '../components/paged-list.js';
import { dataTable } from '../components/table.js';
import { badge, notice } from '../components/ui.js';
import { emptyCard } from '../components/feedback.js';

/**
 * Audit trail.
 *
 * Append-only history of the actions that destroy data or change what a client
 * pays. Nothing here can be edited from the console, which is the point.
 */

const ACTIONS = {
  'tenant.create': { label: 'tenant dibuat', tone: 'success' },
  'tenant.delete': { label: 'tenant dihapus', tone: 'danger' },
  'tenant.restore': { label: 'tenant dipulihkan', tone: 'success' },
  'tenant.purge': { label: 'tenant dibersihkan permanen', tone: 'danger' },
  'tenant.plan': { label: 'paket/kuota diubah', tone: 'warn' },
  'tenant.quota': { label: 'kuota diubah', tone: 'warn' },
  'tenant.status': { label: 'status diubah', tone: 'warn' },
  'tenant.key_rotate': { label: 'API key dirotasi', tone: 'warn' },
  'platform.llm': { label: 'kredensial platform diubah', tone: 'warn' },
};

const COLUMNS = [
  { label: 'Waktu' },
  { label: 'Aksi' },
  { label: 'Oleh' },
  { label: 'Target' },
  { label: 'Detail', wrap: true },
];

export function skeleton() {
  return h('div', {}, pageHead('Riwayat perubahan', 'Memuat...', [], 'Platform'));
}

/** Renders {field: [before, after]} as something a person can scan. */
function describe(detail) {
  if (!detail) return '-';
  let parsed;
  try {
    parsed = JSON.parse(detail);
  } catch {
    return String(detail).slice(0, 200);
  }
  if (Array.isArray(parsed)) return parsed.join(', ');
  if (parsed && typeof parsed === 'object') {
    return Object.entries(parsed)
      .map(([field, value]) =>
        Array.isArray(value) && value.length === 2 ? `${field}: ${value[0]} → ${value[1]}` : `${field}: ${value}`,
      )
      .join(' · ');
  }
  return String(parsed);
}

export async function render({ isCurrent = () => true } = {}) {
  const list = await pagedList({
    label: 'catatan',
    searchable: false,
    isCurrent,
    load: async (paging) => {
      const data = await endpoints.auditLog(paging);
      return { ...data, items: data.entries };
    },
    renderRows: (rows) =>
      rows.length
        ? dataTable(COLUMNS, rows, (entry) => {
            const action = ACTIONS[entry.action] ?? { label: entry.action, tone: null };
            return [
              h('span', { title: fmtDateTime(entry.created_at), text: `${fmtRelative(entry.created_at)} lalu` }),
              badge(action.label, action.tone),
              entry.actor === 'system' ? badge('otomatis', 'info') : badge(entry.actor ?? '-'),
              entry.target ?? entry.tenant_id ?? '-',
              describe(entry.detail),
            ];
          })
        : emptyCard({
            iconName: 'shield',
            title: 'Belum ada perubahan tercatat',
            message: 'Penghapusan tenant, rotasi key, dan perubahan paket akan muncul di sini.',
          }),
  });

  return h(
    'div',
    {},
    pageHead(
      'Riwayat perubahan',
      'Catatan aksi yang menghapus data atau mengubah komersial client.',
      [],
      'Platform',
    ),
    notice(
      'Catatan ini hanya bisa ditambah, tidak bisa diubah atau dihapus dari console. Retensi mengikuti database.',
      'info',
    ),
    h('div', { style: { marginTop: '16px' } }, list.node),
  );
}
