import { h, mount } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { fmtDateTime, fmtRelative } from '../core/format.js';
import { pageHead } from '../components/shell.js';
import { pagedList } from '../components/paged-list.js';
import { avatar } from '../components/avatar.js';
import { badge, button, notice, select, setLoading, textarea } from '../components/ui.js';
import { infoDialog } from '../core/modal.js';
import { toast } from '../core/toast.js';
import { emptyCard } from '../components/feedback.js';
import { stagger } from '../core/motion.js';

/**
 * Beta queue.
 *
 * This is the sales pipeline, so it is built to be worked rather than read:
 * filter by stage, search by company or contact, see how long a request has
 * been waiting, and record what happened on the call.
 */

const STATUSES = [
  { value: 'new', label: 'baru' },
  { value: 'contacted', label: 'dihubungi' },
  { value: 'accepted', label: 'diterima' },
  { value: 'closed', label: 'ditutup' },
];

const STATUS_TONE = { new: 'warn', contacted: 'info', accepted: 'success', closed: null };

export function skeleton() {
  return h('div', {}, pageHead('Permintaan beta', 'Memuat...', [], 'Platform'));
}

/** Older untouched requests are the ones that quietly lose a deal. */
function ageBadge(request) {
  if (request.status !== 'new') return null;
  const days = Math.floor((Date.now() / 1000 - Number(request.created_at ?? 0)) / 86400);
  if (days >= 3) return badge(`menunggu ${days} hari`, 'danger', true);
  return null;
}

function requestCard(request, refresh) {
  const status = select({
    value: request.status ?? 'new',
    options: STATUSES,
    onChange: async (event) => {
      try {
        await endpoints.updateBetaRequest(request.id, { status: event.target.value });
        toast('Status diperbarui.', 'success');
        await refresh();
      } catch (error) {
        toast(error.message, 'error');
      }
    },
  });

  const notesButton = button({
    label: request.notes ? 'Catatan tersimpan' : 'Tambah catatan',
    iconName: 'book',
    size: 'sm',
    variant: request.notes ? 'soft' : 'default',
    onClick: async () => {
      const box = textarea({ value: request.notes ?? '', rows: 5, placeholder: 'Hasil telepon, kebutuhan, langkah berikutnya...' });
      const saved = await infoDialog({
        title: `Catatan · ${request.company ?? '-'}`,
        description: 'Tersimpan di permintaan ini supaya tim tahu apa yang sudah dibicarakan.',
        content: box,
        closeLabel: 'Simpan catatan',
      });
      if (!saved) return;
      try {
        await endpoints.updateBetaRequest(request.id, { notes: box.value });
        toast('Catatan disimpan.', 'success');
        await refresh();
      } catch (error) {
        toast(error.message, 'error');
      }
    },
  });

  return h(
    'div',
    { class: 'tile' },
    h(
      'div',
      { class: 'tile-top' },
      avatar(request.company ?? request.name ?? '?', request.id),
      h(
        'div',
        { class: 'truncate' },
        h('div', { class: 'tile-title truncate', text: request.company ?? '-' }),
        h('div', { class: 't-xs faint truncate', text: `${request.name ?? '-'} · ${request.contact ?? '-'}` }),
      ),
      h('span', { class: 'push' }, badge(request.plan || 'belum pilih paket', request.plan ? 'brand' : null)),
    ),
    request.message
      ? h('p', { class: 't-sm muted', style: { margin: '0', maxHeight: '72px', overflow: 'auto' }, text: request.message })
      : h('p', { class: 't-sm faint', style: { margin: '0' }, text: 'Tidak ada catatan kebutuhan dari form.' }),
    request.notes ? notice(request.notes, 'info') : null,
    h(
      'div',
      { class: 'tile-foot' },
      h('span', { class: 't-xs faint', title: fmtDateTime(request.created_at), text: `masuk ${fmtRelative(request.created_at)} lalu` }),
      ageBadge(request),
      h('span', { class: 'push row', style: { gap: '8px' } }, notesButton, status),
    ),
  );
}

export async function render({ isCurrent = () => true } = {}) {
  let status = '';
  let counts = {};
  let refreshList = () => {};

  const filter = select({
    value: '',
    options: [{ value: '', label: 'Semua status' }, ...STATUSES],
    onChange: (event) => {
      status = event.target.value;
      refreshList();
    },
  });

  const summary = h('div', { class: 'row wrap', style: { gap: '8px' } });
  const drawSummary = () => {
    summary.replaceChildren(
      ...STATUSES.map((entry) =>
        badge(`${entry.label}: ${counts[entry.value] ?? 0}`, STATUS_TONE[entry.value], entry.value === 'new'),
      ),
    );
  };

  const list = await pagedList({
    label: 'permintaan beta',
    isCurrent,
    load: async (paging) => {
      const data = await endpoints.betaRequests(paging, status);
      counts = data.by_status ?? {};
      drawSummary();
      return { ...data, items: data.requests };
    },
    renderRows: (rows, refresh) => {
      refreshList = refresh;
      if (!rows.length) {
        return emptyCard({
          iconName: 'target',
          title: 'Belum ada permintaan',
          message: status
            ? 'Tidak ada permintaan pada status ini.'
            : 'Formulir di landing page akan mengisi daftar ini.',
        });
      }
      const grid = h('div', { class: 'grid cards stagger-lift' }, rows.map((row) => requestCard(row, refresh)));
      stagger(grid);
      return grid;
    },
  });

  drawSummary();

  return h(
    'div',
    {},
    pageHead(
      'Permintaan beta',
      'Antrean calon client dari landing page. Hubungi lewat kontak yang mereka tinggalkan, lalu catat hasilnya.',
      [filter],
      'Platform',
    ),
    h('div', { style: { marginBottom: '12px' } }, summary),
    list.node,
  );
}
