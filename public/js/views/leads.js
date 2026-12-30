import { pagedList } from '../components/paged-list.js';
import { icon } from '../components/icon.js';
import { input, select } from '../components/ui.js';
import { h, mount } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { store } from '../core/store.js';
import { fmtDateTime } from '../core/format.js';
import { pageHead } from '../components/shell.js';
import { toast } from '../core/toast.js';
import { dataTable } from '../components/table.js';
import { avatar } from '../components/avatar.js';
import { button, searchInput, setLoading } from '../components/ui.js';
import { emptyCard, emptyState, skeletonTable } from '../components/feedback.js';

const COLUMNS = [
  { label: 'Nama' },
  { label: 'WhatsApp' },
  { label: 'Email' },
  { label: 'Minat', wrap: true },
  { label: 'Catatan', wrap: true },
  { label: 'Waktu' },
];

export function skeleton() {
  return h('div', {}, pageHead('Lead', 'Memuat...'), skeletonTable(6, 5));
}

const PAGE_SIZE = 50;

export async function render({ isCurrent = () => true } = {}) {
  const id = store.tenantId;
  const list = await pagedList({ label: 'lead', isCurrent,
    load: async (paging) => { const data = await endpoints.listLeads(id, paging); return { ...data, items: data.leads }; },
    renderRows: (rows) => rows.length ? dataTable([...COLUMNS, { label: 'Status' }, { label: 'Nilai penjualan' }], rows, (lead) => {
      const state = select({
        value: lead.status ?? 'new',
        options: [
          { value: 'new', label: 'Baru (New)' },
          { value: 'qualified', label: 'Prospek (Qualified)' },
          { value: 'won', label: 'Closing (Won)' },
          { value: 'lost', label: 'Batal (Lost)' },
        ],
        onChange: async () => {
          try {
            await endpoints.updateLead(id, lead.id, {
              status: state.value,
              sale_value: value.value === '' ? null : Number(value.value),
            });
            toast(`Status lead diperbarui ke ${state.value}.`, 'success');
          } catch (error) {
            toast(error.message, 'error');
          }
        },
      });
      const value = input({ type: 'number', min: '0', value: lead.sale_value ?? '', placeholder: 'Rupiah' }); value.step = 'any';
      const save = button({ label: 'Simpan', size: 'sm', onClick: async () => {
        setLoading(save, true);
        try { await endpoints.updateLead(id, lead.id, { status: state.value, sale_value: value.value === '' ? null : Number(value.value) }); toast('Lead diperbarui.', 'success'); }
        catch (error) { toast(error.message, 'error'); } finally { setLoading(save, false); }
      } });
      const displayPhone = lead.phone
        ? (lead.phone.endsWith('@lid') ? `WA ID (${lead.phone.replace('@lid', '')})` : lead.phone)
        : '-';
      return [lead.name || '-', displayPhone, lead.email || '-', lead.interest || '-', lead.notes || '-', fmtDateTime(lead.created_at), state, h('div', { class: 'col' }, value, save)];
    }) : emptyCard({ iconName: 'target', title: 'Tidak ada lead', message: 'Ubah pencarian atau tunggu lead dari percakapan.' }),
  });
  const exportButton = h(
    'a',
    { class: 'btn', href: endpoints.exportLeads(id), download: '' },
    icon('chart', 16),
    h('span', { class: 'btn-label', text: 'Ekspor CSV' }),
  );

  return h(
    'div',
    {},
    pageHead('Lead', 'Tinjau lead, tandai qualified/won, dan catat nilai penjualan.', [exportButton], 'Company'),
    list.node,
  );
}
