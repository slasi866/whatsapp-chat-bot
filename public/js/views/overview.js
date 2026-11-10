import { h } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { fmtNumber, fmtRelative } from '../core/format.js';
import { pageHead } from '../components/shell.js';
import { avatar } from '../components/avatar.js';
import { badge, card, cardBody, cardHead, notice, quickAction, statTile } from '../components/ui.js';
import { emptyState, skeletonCards } from '../components/feedback.js';
import { tenantPath } from '../core/router.js';
import { stagger } from '../core/motion.js';

/**
 * Platform overview — kept lean.
 *
 * The previous version showed five KPI tiles, four quick actions, beta
 * requests, billing, and a health card. With one tenant and zero connected
 * numbers that was a wall of zeroes. This version shows the three numbers
 * that matter right now and the two things the owner actually needs to do.
 */

export function skeleton() {
  return h(
    'div',
    {},
    pageHead('Ringkasan', 'Memuat...', [], 'Platform'),
    skeletonCards(3),
  );
}

function greeting() {
  const hour = new Date().getHours();
  if (hour < 11) return 'Selamat pagi';
  if (hour < 15) return 'Selamat siang';
  if (hour < 19) return 'Selamat sore';
  return 'Selamat malam';
}

function tenantTile(tenant, deviceInfo) {
  const channel = tenant.channel ?? 'cloud';
  const connected = channel === 'waha'
    ? Boolean(tenant.waha_base_url && tenant.waha_session && tenant.waha_key_set)
    : Boolean(tenant.wa_phone_number_id && tenant.wa_token_set);
  const phoneNumber = deviceInfo?.number
    ? `+${deviceInfo.number}`
    : tenant.wa_phone_number_id
      ? `ID ${tenant.wa_phone_number_id}`
      : null;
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
        h('div', { class: 'k', text: 'Kuota/bulan' }),
        h('div', { class: 'v', text: fmtNumber(tenant.monthly_quota) }),
      ),
      h(
        'div',
        { class: 'tile-metric' },
        h('div', { class: 'k', text: connected && phoneNumber ? 'Nomor WA' : 'Dibuat' }),
        h('div', { class: 'v t-sm', text: connected && phoneNumber ? phoneNumber : fmtRelative(tenant.created_at) || '-' }),
      ),
    ),
    h(
      'div',
      { class: 'tile-foot' },
      connected
        ? badge(channel === 'waha' ? 'WAHA' : 'Cloud API', 'success', true)
        : badge('belum tersambung', 'danger'),
      badge(tenant.status, tenant.status === 'active' ? 'success' : null),
    ),
  );
}

export async function render({ isCurrent = () => true } = {}) {
  const [tenantData, platform, deviceData] = await Promise.all([
    endpoints.listTenants({ limit: 50 }),
    endpoints.platformLlm().catch(() => null),
    endpoints.wahaDevices().catch(() => ({ devices: [] })),
  ]);
  if (!isCurrent()) return h('div');

  const numberByTenant = new Map(
    (deviceData.devices ?? [])
      .filter((d) => d.number)
      .map((d) => [d.id, { number: d.number, pushName: d.push_name }]),
  );

  const tenants = tenantData.tenants ?? [];
  const total = Number(tenantData.total ?? tenants.length);
  const active = Number(tenantData.active ?? 0);

  const connected = tenants.filter((t) => {
    const ch = t.channel ?? 'cloud';
    return ch === 'waha'
      ? Boolean(t.waha_base_url && t.waha_session && t.waha_key_set)
      : Boolean(t.wa_phone_number_id && t.wa_token_set);
  }).length;

  const kpis = h(
    'div',
    { class: 'grid cols stagger-lift' },
    statTile({
      label: 'Total company',
      value: fmtNumber(total),
      count: total,
      format: fmtNumber,
      iconName: 'building',
      sub: `${fmtNumber(active)} sedang aktif`,
    }),
    statTile({
      label: 'Nomor WhatsApp',
      value: `${fmtNumber(connected)} / ${fmtNumber(total)}`,
      iconName: 'inbox',
      sub: connected === total && total > 0
        ? 'Semua nomor sudah terhubung'
        : `${fmtNumber(total - connected)} belum terhubung`,
      meter: {
        percent: total ? (connected / total) * 100 : 0,
        state: total && connected < total ? 'warn' : 'ok',
      },
    }),
    statTile({
      label: 'Model AI',
      value: platform?.model || 'belum diatur',
      iconName: 'sparkles',
      sub: platform?.key_set
        ? `${platform.provider} · siap dipakai`
        : 'API key belum diisi',
    }),
  );

  const actions = h(
    'div',
    { class: 'grid cards stagger-lift' },
    quickAction({
      href: '#/devices',
      label: 'Hubungkan nomor WhatsApp',
      sub: connected < total ? `${total - connected} company belum terhubung` : 'Semua nomor sudah terhubung',
      iconName: 'inbox',
    }),
    quickAction({
      href: '#/tenants/new',
      label: 'Tambah company baru',
      sub: 'Daftarkan bisnis baru dan aktifkan bot-nya',
      iconName: 'plus',
    }),
  );

  const tenantGrid = tenants.length
    ? h('div', { class: 'grid cards stagger-lift' }, tenants.slice(0, 6).map((t) => tenantTile(t, numberByTenant.get(t.id))))
    : card(
        cardBody(
          emptyState({
            iconName: 'building',
            title: 'Belum ada company',
            message: 'Tambahkan company pertama untuk mulai menggunakan bot WhatsApp.',
          }),
        ),
      );

  const node = h(
    'div',
    {},
    pageHead(
      `${greeting()}`,
      connected > 0 && numberByTenant.size > 0
        ? `${fmtNumber(total)} company · ${[...numberByTenant.values()].map((d) => `+${d.number}`).join(', ')} tersambung`
        : `${fmtNumber(total)} company, ${fmtNumber(connected)} tersambung.`,
      [],
      'Platform',
    ),
    platform && !platform.key_set
      ? h(
          'div',
          { style: { marginBottom: '16px' } },
          notice(
            'API key AI belum diisi — bot belum bisa membalas pesan. Silakan atur di menu Pengaturan.',
            'danger',
          ),
        )
      : null,
    kpis,
    h('div', { class: 'section-title' }, h('h2', { text: 'Aksi' })),
    actions,
    tenants.length ? h(
      'div',
      { class: 'section-title' },
      h('h2', { text: 'Daftar Company' }),
      total > 6
        ? h('a', { class: 'btn btn--sm', href: '#/tenants' }, h('span', { class: 'btn-label', text: `Lihat semua (${fmtNumber(total)})` }))
        : null,
    ) : null,
    tenantGrid,
  );

  for (const group of node.querySelectorAll('.stagger-lift, .stagger')) stagger(group);
  return node;
}
