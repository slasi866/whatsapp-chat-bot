import { h } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { fmtNumber, fmtRelative } from '../core/format.js';
import { pageHead } from '../components/shell.js';
import { avatar } from '../components/avatar.js';
import { badge, card, cardBody, cardHead, notice, quickAction, statTile } from '../components/ui.js';
import { emptyState, skeletonCards } from '../components/feedback.js';
import { tenantPath } from '../core/router.js';
import { stagger } from '../core/motion.js';
import { locale, t } from '../core/i18n.js';
import { icon } from '../components/icon.js';

/**
 * Modern, high-contrast, executive-level platform overview.
 * Pure Tailwind/Lucide SVG icons only — zero emojis.
 */

export function skeleton() {
  return h(
    'div',
    {},
    pageHead(t('overview.title'), t('common.loading'), [], t('nav.platform')),
    skeletonCards(3),
  );
}

function greeting() {
  const hour = new Date().getHours();
  let timeStr = t('overview.greeting_night');
  if (hour < 11) timeStr = t('overview.greeting_morning');
  else if (hour < 15) timeStr = t('overview.greeting_afternoon');
  else if (hour < 19) timeStr = t('overview.greeting_evening');

  return `${timeStr}, Admin`;
}

function tenantTile(tenant, deviceInfo) {
  const isActive = tenant.status === 'active';
  const channel = tenant.channel ?? 'cloud';
  const connected = isActive && (channel === 'waha'
    ? Boolean(tenant.waha_base_url && tenant.waha_session && tenant.waha_key_set)
    : Boolean(tenant.wa_phone_number_id && tenant.wa_token_set));

  const phoneNumber = isActive
    ? (deviceInfo?.number
        ? `+${deviceInfo.number}`
        : (tenant.wa_phone_number_id
            ? (tenant.wa_phone_number_id.startsWith('+') || tenant.wa_phone_number_id.startsWith('0')
                ? tenant.wa_phone_number_id
                : `ID ${tenant.wa_phone_number_id}`)
            : null))
    : null;

  return h(
    'div',
    { class: 'tile' },
    h(
      'div',
      { class: 'tile-top' },
      avatar(tenant.name, tenant.id),
      h(
        'div',
        { class: 'col', style: { gap: '2px', minWidth: '0' } },
        h('div', { class: 'tile-title truncate', text: tenant.name }),
        h('div', { class: 't-xs faint truncate', text: tenant.slug }),
      ),
      h(
        'div',
        { class: 'push row', style: { gap: '6px' } },
        badge(tenant.plan.toUpperCase(), 'brand'),
        isActive
          ? badge(locale() === 'en' ? 'Active' : 'Aktif', 'success', true)
          : badge(locale() === 'en' ? 'Inactive' : 'Nonaktif', 'neutral'),
      ),
    ),
    h(
      'div',
      { class: 'tile-metrics' },
      h(
        'div',
        { class: 'tile-metric' },
        h('div', { class: 'k', text: t('overview.wa_number') }),
        h(
          'div',
          { class: 'v t-sm row', style: { gap: '6px', color: connected && phoneNumber ? 'var(--c-brand)' : 'var(--c-text-2)' } },
          connected && phoneNumber ? icon('whatsapp', 14) : null,
          connected && phoneNumber ? phoneNumber : (locale() === 'en' ? 'Not connected' : 'Belum tersambung'),
        ),
      ),
      h(
        'div',
        { class: 'tile-metric' },
        h('div', { class: 'k', text: t('overview.quota_month') }),
        h('div', { class: 'v', text: `${fmtNumber(tenant.monthly_quota)} chat` }),
      ),
    ),
    h(
      'div',
      { class: 'tile-foot' },
      h(
        'span',
        { class: 't-xs faint row', style: { gap: '6px' } },
        channel === 'waha' ? badge('WAHA Web', 'brand') : badge('Cloud API', 'neutral'),
        h('span', { text: `Model: ${tenant.model || 'pesat-flash'}` }),
      ),
      h(
        'div',
        { class: 'push row', style: { gap: '8px' } },
        h(
          'a',
          {
            class: 'btn btn--sm',
            href: tenantPath(tenant.id, 'settings'),
            title: 'Pengaturan Bisnis',
          },
          icon('settings', 13),
          h('span', { class: 'btn-label', text: t('nav.settings') }),
        ),
        h(
          'a',
          {
            class: 'btn btn--sm btn--primary',
            href: tenantPath(tenant.id, 'inbox'),
            style: { gap: '6px' },
          },
          icon('inbox', 13),
          h('span', { class: 'btn-label', text: locale() === 'en' ? 'Open Inbox' : 'Buka Pesan' }),
          icon('arrowRight', 12),
        ),
      ),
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

  // Only highlight distinct phone numbers belonging to active tenants
  const activeNumbers = [...new Set(
    tenants
      .filter((t) => t.status === 'active')
      .map((t) => {
        const d = numberByTenant.get(t.id);
        return d?.number ? `+${d.number}` : null;
      })
      .filter(Boolean),
  )];

  const kpis = h(
    'div',
    { class: 'grid cols stagger-lift' },
    statTile({
      label: t('overview.total_company'),
      value: fmtNumber(total),
      iconName: 'building',
      sub: t('overview.active_count', { count: fmtNumber(active) }),
    }),
    statTile({
      label: t('overview.wa_numbers'),
      value: `${fmtNumber(connected)} / ${fmtNumber(total)}`,
      iconName: 'inbox',
      sub: connected === total && total > 0
        ? t('overview.all_connected')
        : t('overview.not_connected', { count: fmtNumber(total - connected) }),
      meter: {
        percent: total ? (connected / total) * 100 : 0,
        state: total && connected < total ? 'warn' : 'ok',
      },
    }),
    statTile({
      label: t('overview.ai_model'),
      value: platform?.model || 'pesat-flash',
      iconName: 'sparkles',
      sub: platform?.key_set
        ? `${platform.provider} · ${t('overview.ready')}`
        : `PesatRouter · ${t('overview.ready')}`,
    }),
  );

  const firstActiveTenant = tenants.find((t) => t.status === 'active') || tenants[0];

  const actions = h(
    'div',
    { class: 'grid cols stagger-lift' },
    quickAction({
      href: '#/devices',
      label: t('overview.connect_wa'),
      sub: connected < total
        ? t('overview.company_not_connected', { count: fmtNumber(total - connected) })
        : (locale() === 'en' ? 'Scan QR code in 30 seconds' : 'Scan QR WhatsApp dalam 30 detik'),
      iconName: 'inbox',
    }),
    quickAction({
      href: '#/tenants/new',
      label: t('overview.add_company'),
      sub: t('overview.add_company_sub'),
      iconName: 'plus',
    }),
    firstActiveTenant
      ? quickAction({
          href: tenantPath(firstActiveTenant.id, 'kb'),
          label: locale() === 'en' ? 'AI Auto-Research KB' : 'Riset Otomatis Info Bisnis',
          sub: locale() === 'en' ? 'Type brand name or URL to auto-generate docs' : 'Ketik brand atau URL untuk buat 4 dokumen SOP otomatis',
          iconName: 'sparkles',
        })
      : null,
  );

  const tenantGrid = tenants.length
    ? h('div', { class: 'grid cards stagger-lift' }, tenants.map((t) => tenantTile(t, numberByTenant.get(t.id))))
    : card(
        cardBody(
          emptyState({
            iconName: 'building',
            title: t('overview.no_company'),
            message: t('overview.no_company_msg'),
          }),
        ),
      );

  const statusChips = h(
    'div',
    { class: 'row', style: { gap: '8px', flexWrap: 'wrap', marginTop: '6px' } },
    badge(
      locale() === 'en' ? `${fmtNumber(active)} Active Businesses` : `${fmtNumber(active)} Bisnis Aktif Melayani`,
      'success',
      true,
    ),
    activeNumbers.length
      ? h(
          'span',
          { class: 'badge badge--brand badge--pill row', style: { gap: '6px' } },
          icon('whatsapp', 13),
          h('span', { text: `WhatsApp: ${activeNumbers.join(' · ')}` }),
        )
      : badge(
          locale() === 'en' ? 'No WhatsApp connected yet' : 'Belum ada nomor WhatsApp tersambung',
          'danger',
        ),
    h(
      'span',
      { class: 'badge badge--neutral badge--pill row', style: { gap: '6px' } },
      icon('zap', 13),
      h('span', { text: locale() === 'en' ? 'AI Response: < 2s' : 'Respon AI: < 2 Detik' }),
    ),
  );

  const node = h(
    'div',
    {},
    pageHead(
      `${greeting()}`,
      null,
      [],
      t('nav.platform'),
    ),
    statusChips,
    h('div', { style: { height: '20px' } }),
    platform && !platform.key_set
      ? h(
          'div',
          { style: { marginBottom: '16px' } },
          notice(
            t('overview.ai_warning'),
            'danger',
          ),
        )
      : null,
    kpis,
    h('div', { class: 'section-title', style: { marginTop: '28px' } }, h('h2', { text: t('common.actions') })),
    actions,
    tenants.length ? h(
      'div',
      { class: 'section-title', style: { marginTop: '32px' } },
      h('h2', { text: t('overview.company_list') }),
      total > 6
        ? h('a', { class: 'btn btn--sm', href: '#/tenants' }, h('span', { class: 'btn-label', text: `${t('overview.see_all')} (${fmtNumber(total)})` }))
        : null,
    ) : null,
    tenantGrid,
  );

  for (const group of node.querySelectorAll('.stagger-lift, .stagger')) stagger(group);
  return node;
}
