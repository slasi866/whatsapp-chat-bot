import { pagedList } from '../components/paged-list.js';
import { h, mount } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { fmtDateTime, fmtNumber, fmtRelative } from '../core/format.js';
import { pageHead } from '../components/shell.js';
import { avatar } from '../components/avatar.js';
import { icon } from '../components/icon.js';
import { dataTable } from '../components/table.js';
import { badge, button, kvList, notice, setLoading } from '../components/ui.js';
import { toast as notify } from '../core/toast.js';
import { confirmDialog, infoDialog } from '../core/modal.js';
import { openClientAccess } from '../components/client-access.js';
import { toast } from '../core/toast.js';
import { emptyCard, skeletonCards, skeletonTable } from '../components/feedback.js';
import { tenantPath } from '../core/router.js';
import { stagger } from '../core/motion.js';

const COLUMNS = [
  { label: '' },
  { label: 'Company', wrap: true },
  { label: 'Paket' },
  { label: 'Kuota/bulan', align: 'right' },
  { label: 'WhatsApp' },
  { label: 'Onboarding' },
  { label: 'Status' },
  { label: 'Dibuat' },
  { label: '', actions: true },
];

/**
 * How far a client got through the five setup steps, and what is blocking it.
 * Fetched once for the whole list, because a stalled onboarding is invisible
 * otherwise: an idle client and one that never connected WhatsApp look alike.
 */
const setupState = new Map();

function setupBadge(tenantId) {
  const slot = h('span', { class: 'hint', text: '...' });
  const fill = () => {
    const item = setupState.get(tenantId);
    if (!item) return;
    const complete = item.steps_done >= item.steps_total;
    mount(
      slot,
      complete
        ? badge('siap melayani', 'success', true)
        : h(
            'div',
            { class: 'col', style: { gap: '2px' } },
            badge(`${item.steps_done}/${item.steps_total} langkah`, item.steps_done === 0 ? 'danger' : 'warn'),
            h('span', { class: 'hint', text: `berikutnya: ${item.next_step}` }),
          ),
    );
  };
  if (setupState.size) fill();
  else setupPending.push(fill);
  return slot;
}

const setupPending = [];

async function loadSetup() {
  try {
    const data = await endpoints.tenantsSetup();
    for (const item of data.tenants) setupState.set(item.id, item);
  } catch {
    // The list is still useful without it; nothing here is load-bearing.
    return;
  }
  for (const fill of setupPending.splice(0)) fill();
}

/** Cards or table, remembered for the session so a habit is not undone. */
let layout = 'cards';

export function skeleton() {
  return h(
    'div',
    {},
    pageHead('Daftar tenant', 'Memuat...', [], 'Platform'),
    skeletonCards(4),
    h('div', { style: { height: '16px' } }),
    skeletonTable(6, 5),
  );
}

/**
 * How close the client is to going silent. The list endpoint reports messages
 * used this month, so this is the one place an admin can see a bot that is
 * about to stop answering before the client calls to complain.
 */
function quotaBadge(tenant) {
  const quota = Number(tenant.monthly_quota ?? 0);
  const used = Number(tenant.used_this_month ?? 0);
  if (!quota) return null;
  const share = used / quota;
  if (share >= 1) return badge('kuota habis', 'danger', true);
  if (share >= 0.8) return badge(`kuota ${Math.round(share * 100)}%`, 'warn', true);
  return null;
}

/**
 * Whether this tenant's WhatsApp is actually wired up. What counts as wired up
 * depends on the engine: Meta proves it with a delivery receipt, WAHA only
 * ever proves it by an inbound message arriving, so it is judged on its own
 * fields instead of Meta's.
 */
function waBadge(tenant) {
  const channel = tenant.channel ?? 'cloud';
  if (channel === 'waha') {
    if (!(tenant.waha_base_url && tenant.waha_session && tenant.waha_key_set)) return badge('WAHA belum diisi', 'danger');
    return tenant.wa_test_received_at ? badge('WAHA aktif', 'success', true) : badge('WAHA perlu diuji', 'warn', true);
  }
  if (tenant.wa_verified_at) return badge('delivery teruji', 'success', true);
  if (tenant.wa_phone_number_id && tenant.wa_token_set) return badge('perlu diuji', 'warn', true);
  return badge('belum lengkap', 'danger');
}

function tenantCard(tenant) {
  return h(
    'a',
    { class: 'tile', href: tenantPath(tenant.id, 'inbox') },
    h(
      'div',
      { class: 'tile-top' },
      avatar(tenant.name, tenant.id),
      h(
        'div',
        { class: 'truncate' },
        h('div', { class: 'tile-title truncate', text: tenant.name }),
        h('div', { class: 't-xs faint truncate', text: tenant.slug }),
      ),
      h('span', { class: 'push' }, badge(tenant.plan, 'brand')),
    ),
    h(
      'div',
      { class: 'tile-metrics' },
      h(
        'div',
        { class: 'tile-metric' },
        h('div', { class: 'k', text: 'Kuota bulan ini' }),
        h(
          'div',
          { class: 'v' },
          `${fmtNumber(tenant.used_this_month ?? 0)} / ${fmtNumber(tenant.monthly_quota)}`,
          tenant.quota_custom ? h('span', { class: 't-xs faint', text: ' custom' }) : null,
        ),
      ),
      h(
        'div',
        { class: 'tile-metric' },
        h('div', { class: 'k', text: 'Dibuat' }),
        h('div', { class: 'v t-sm', text: fmtRelative(tenant.created_at) || '-' }),
      ),
    ),
    h(
      'div',
      { class: 'tile-foot' },
      waBadge(tenant),
      badge(tenant.status, tenant.status === 'active' ? 'success' : null),
      quotaBadge(tenant),
      h(
        'span',
        { class: 'push t-sm strong row', style: { color: 'var(--c-brand)', gap: '4px' } },
        h('span', { text: 'Buka' }),
        icon('arrowRight', 12),
      ),
    ),
  );
}

/**
 * Runs a live tool-calling check against the model endpoint. Escalation and
 * lead capture both depend on tool calling, and a router that ignores tools
 * breaks them silently, so this makes the answer visible on demand.
 */
function diagnosticsButton() {
  const node = button({
    label: 'Cek provider',
    iconName: 'zap',
    onClick: async () => {
      setLoading(node, true);
      try {
        const result = await endpoints.diagnoseLlm();
        const rows = [
          ['Model', result.model],
          ['Endpoint terjangkau', result.reachable ? 'ya' : 'tidak'],
          ['Tool calling didukung', result.tool_calling ? 'ya' : 'TIDAK'],
          ['Tool yang dipanggil', (result.tools_called ?? []).join(', ') || '-'],
          ['Alasan berhenti', result.finish_reason ?? '-'],
          ['Waktu respons', `${result.elapsed_ms} ms`],
          ['Token input/output', `${result.input_tokens} / ${result.output_tokens}`],
        ];
        await infoDialog({
          title: 'Diagnosa provider model',
          description: result.tool_calling
            ? 'Model mengusulkan kedua tool. Pengiriman WhatsApp dan persist lead perlu diuji terpisah.'
            : 'Tool calling TIDAK berfungsi. Bot tetap membalas, tetapi eskalasi ke agent dan penangkapan lead akan mati diam-diam.',
          wide: true,
          content: h(
            'div',
            { class: 'col', style: { gap: '12px' } },
            kvList(rows.map(([label, value]) => [label, String(value)])),
            result.reply_preview && h('div', { class: 'passage-text', text: result.reply_preview }),
            result.error && notice(result.error, 'danger'),
          ),
        });
      } catch (error) {
        toast(error.message, 'error');
      } finally {
        setLoading(node, false);
      }
    },
  });
  return node;
}

/** A tombstoned tenant, with the days left before the sweep takes it. */
function deletedCard(tenant, onRestore) {
  const days = Math.max(
    0,
    (tenant.restore_window_days ?? 30) - Math.floor((Date.now() / 1000 - Number(tenant.deleted_at ?? 0)) / 86400),
  );
  const restore = button({
    label: 'Pulihkan',
    iconName: 'refresh',
    size: 'sm',
    onClick: async () => {
      setLoading(restore, true);
      try {
        await endpoints.restoreTenant(tenant.id);
        notify(`${tenant.name} dipulihkan.`, 'success');
        await onRestore();
      } catch (error) {
        notify(error.message, 'error');
      } finally {
        setLoading(restore, false);
      }
    },
  });

  return h(
    'div',
    { class: 'tile', style: { opacity: '0.85' } },
    h(
      'div',
      { class: 'tile-top' },
      avatar(tenant.name, tenant.id),
      h(
        'div',
        { class: 'truncate' },
        h('div', { class: 'tile-title truncate', text: tenant.name }),
        h('div', { class: 't-xs faint truncate', text: tenant.slug }),
      ),
      h('span', { class: 'push' }, badge('terhapus', 'danger')),
    ),
    h('div', {
      class: 't-sm muted',
      text: `Dihapus ${fmtRelative(tenant.deleted_at)} lalu. Dibersihkan permanen dalam ${days} hari.`,
    }),
    h('div', { class: 'tile-foot' }, restore),
  );
}

export async function render({ isCurrent = () => true } = {}) {
  let redraw = () => {};
  let trash = false;
  let deletedCount = 0;
  /** Tenants ticked in the table view, for actions taken on several at once. */
  const selected = new Set();

  const bulkBar = h('div', { class: 'bulk-bar', hidden: true });

  async function applyBulk(status, label) {
    const ids = [...selected];
    const confirmed = await confirmDialog({
      title: `${label} ${ids.length} tenant?`,
      description: status === 'suspended'
        ? 'Bot berhenti menjawab customer pada semua tenant yang dipilih sampai diaktifkan lagi.'
        : 'Semua tenant yang dipilih kembali melayani customer.',
      confirmLabel: label,
      danger: status === 'suspended',
    });
    if (!confirmed) return;

    let failed = 0;
    for (const id of ids) {
      try {
        await endpoints.updateTenant(id, { status });
      } catch {
        failed += 1;
      }
    }
    selected.clear();
    notify(failed ? `${ids.length - failed} berhasil, ${failed} gagal.` : `${ids.length} tenant diperbarui.`,
      failed ? 'error' : 'success');
    await redraw();
  }

  function drawBulk() {
    bulkBar.hidden = selected.size === 0;
    if (!selected.size) return;
    bulkBar.replaceChildren(
      h('span', { class: 'strong', text: `${selected.size} tenant dipilih` }),
      h(
        'span',
        { class: 'push row', style: { gap: '8px' } },
        button({ label: 'Aktifkan', size: 'sm', onClick: () => applyBulk('active', 'Aktifkan') }),
        button({ label: 'Nonaktifkan', size: 'sm', variant: 'danger', onClick: () => applyBulk('suspended', 'Nonaktifkan') }),
        button({ label: 'Batal pilih', size: 'sm', variant: 'ghost', onClick: () => { selected.clear(); redraw(); } }),
      ),
    );
  }

  const layoutToggle = h('div', { class: 'theme-switch' });
  const drawToggle = () => {
    const make = (mode, iconName, title) =>
      h(
        'button',
        {
          type: 'button',
          title,
          'aria-label': title,
          'aria-pressed': layout === mode,
          onClick: () => {
            if (layout === mode) return;
            layout = mode;
            // Onboarding status for the whole list, filled in as soon as it lands.
  loadSetup();

  drawToggle();
            redraw();
          },
        },
        iconName,
      );
    layoutToggle.replaceChildren(
      make('cards', icon('grid', 14), 'Tampilan kartu'),
      make('table', icon('layers', 14), 'Tampilan tabel'),
    );
  };

  const trashButton = button({
    label: 'Terhapus',
    iconName: 'trash',
    onClick: () => {
      trash = !trash;
      trashButton.classList.toggle('btn--soft', trash);
      redraw();
    },
  });

  const list = await pagedList({
    label: 'tenant',
    isCurrent,
    load: async (paging) => {
      const data = await endpoints.listTenants(paging, trash);
      deletedCount = Number(data.deleted_count ?? 0);
      const label = trashButton.querySelector('.btn-label');
      if (label) label.textContent = deletedCount ? `Terhapus (${deletedCount})` : 'Terhapus';
      return { ...data, items: data.tenants };
    },
    renderRows: (rows, refresh) => {
      redraw = refresh;
      if (!rows.length) {
        return emptyCard({
          iconName: 'building',
          title: trash ? 'Tidak ada company yang dihapus' : 'Belum ada company',
          message: trash
            ? 'Company yang dihapus muncul di sini selama 30 hari sebelum dihapus permanen.'
            : 'Tambahkan company baru atau ubah pencarian.',
        });
      }
      if (trash) {
        const grid = h('div', { class: 'grid cards stagger-lift' }, rows.map((tenant) => deletedCard(tenant, refresh)));
        stagger(grid);
        return grid;
      }
      if (layout === 'cards') {
        const grid = h('div', { class: 'grid cards stagger-lift' }, rows.map(tenantCard));
        stagger(grid);
        return grid;
      }
      drawBulk();
      return dataTable(COLUMNS, rows, (tenant) => [
        h('input', {
          type: 'checkbox',
          'aria-label': `Pilih ${tenant.name}`,
          checked: selected.has(tenant.id),
          onChange: (event) => {
            if (event.target.checked) selected.add(tenant.id);
            else selected.delete(tenant.id);
            drawBulk();
          },
        }),
        h(
          'div',
          { class: 'row' },
          avatar(tenant.name, tenant.id, true),
          h(
            'div',
            {},
            h('strong', { text: tenant.name }),
            h('div', { class: 'hint', text: tenant.slug }),
          ),
        ),
        badge(tenant.plan, 'brand'),
        h(
          'div',
          {},
          `${fmtNumber(tenant.used_this_month ?? 0)} / ${fmtNumber(tenant.monthly_quota)}`,
          quotaBadge(tenant),
          tenant.quota_custom && h('div', { class: 'hint', text: 'custom' }),
        ),
        waBadge(tenant),
        setupBadge(tenant.id),
        badge(tenant.status, tenant.status === 'active' ? 'success' : null),
        fmtDateTime(tenant.created_at),
        h(
          'div',
          { class: 'row', style: { gap: '6px' } },
          button({
            label: 'Akses client',
            size: 'sm',
            iconName: 'key',
            onClick: () => openClientAccess(tenant),
          }),
          h('a', { class: 'btn btn--sm', href: tenantPath(tenant.id, 'inbox'), text: 'Buka' }),
        ),
      ]);
    },
  });

  drawToggle();

  return h(
    'div',
    {},
    pageHead(
      'Daftar Company',
      'Semua bisnis yang menggunakan bot WhatsApp, beserta statusnya.',
      [layoutToggle, trashButton, diagnosticsButton(), h('a', { class: 'btn btn--primary', href: '#/tenants/new', text: '+ Company baru' })],
      'Platform',
    ),
    bulkBar,
    list.node,
  );
}
