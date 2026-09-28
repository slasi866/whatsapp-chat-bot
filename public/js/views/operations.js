import { h } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { store } from '../core/store.js';
import { pageHead } from '../components/shell.js';
import { button, notice, select } from '../components/ui.js';
import { pagedList } from '../components/paged-list.js';
import { dataTable } from '../components/table.js';
import { confirmDialog } from '../core/modal.js';
import { toast } from '../core/toast.js';
import { fmtDateTime } from '../core/format.js';

export async function render({ isCurrent = () => true } = {}) {
  const id = store.tenantId;
  let kind = 'events', list;
  const choices = select({ value: kind, options: [
    { value: 'events', label: 'Peringatan belum ditinjau' }, { value: 'jobs', label: 'Antrean proses' },
    { value: 'outbound', label: 'Pengiriman bermasalah' }, { value: 'handover', label: 'Menunggu agent' }, { value: 'activity', label: 'Aktivitas agent' },
  ], onChange: (event) => { kind = event.target.value; list.refresh(); } });
  const act = async (run, refresh) => { try { await run(); await refresh(); } catch (error) { toast(error.message, 'error'); } };
  list = await pagedList({ label: 'catatan', searchable: false, isCurrent,
    load: async (paging) => endpoints.operations(id, { ...paging, kind }),
    renderRows: (rows, refresh) => rows.length ? dataTable([{ label: 'Waktu' }, { label: 'Status' }, { label: 'Detail', wrap: true }, { label: 'Tindakan' }], rows, (row) => [
      fmtDateTime(row.updated_at ?? row.created_at), row.status ?? row.kind,
      row.error ?? row.detail ?? row.contact_name ?? row.contact_wa_id ?? row.body ?? row.id,
      h('div', { class: 'row wrap' },
        row.conversation_id && h('a', { href: `#/t/${id}/inbox`, text: 'Buka inbox', onClick: () => { store.activeConversationId = row.conversation_id; } }),
        kind === 'handover' && h('a', { href: `#/t/${id}/inbox`, text: 'Tangani', onClick: () => { store.activeConversationId = row.id; } }),
        kind === 'events' && button({ label: 'Sudah ditinjau', size: 'sm', onClick: () => act(() => endpoints.resolveEvent(id, row.id), refresh) }),
        ['jobs','outbound'].includes(kind) && row.status === 'failed' && button({ label: 'Coba ulang', size: 'sm', onClick: async () => {
          if (await confirmDialog({ title: 'Coba ulang?', description: 'Tinjau percakapan terlebih dahulu. Job generation memerlukan ownership bot; pengiriman hanya diulang bila pasti gagal.', confirmLabel: 'Coba ulang' }))
            act(() => kind === 'jobs' ? endpoints.retryJob(id, row.id) : endpoints.retryOutbound(id, row.id), refresh);
        } }),
        row.status === 'unknown' && h('span', { class: 'hint', text: 'Periksa receipt/WhatsApp; tidak diulang otomatis.' }),
      ),
    ]) : notice('Tidak ada catatan pada kategori ini.', 'info'),
  });
  return h('div', {}, pageHead('Operasional', 'Antrean gagal, handover, dan hasil pengiriman.'),
    notice('Status accepted berarti API menerima permintaan. Delivered/read memastikan pesan sampai. Unknown perlu diperiksa sebelum mengirim ulang.', 'info'), choices, list.node);
}
