import { h } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { fmtNumber, fmtRelative } from '../core/format.js';
import { pageHead } from '../components/shell.js';
import { avatar } from '../components/avatar.js';
import { badge, card, cardBody, cardHead, notice, quickAction, statTile } from '../components/ui.js';
import { emptyState, skeletonCards } from '../components/feedback.js';
import { tenantPath } from '../core/router.js';
import { stagger } from '../core/motion.js';
import { t } from '../core/i18n.js';

/**
 * Platform overview — clean, responsive, and fully multilingual (ID / EN).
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
  if (hour < 11) return t('overview.greeting_morning');
  if (hour < 15) return t('overview.greeting_afternoon');
  if (hour < 19) return t('overview.greeting_evening');
  return t('overview.greeting_night');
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
        h('div', { class: 'k', text: t('overview.quota_month') }),
        h('div', { class: 'v', text: fmtNumber(tenant.monthly_quota) }),
      ),
      h(
        'div',
        { class: 'tile-metric' },
        h('div', { class: 'k', text: connected && phoneNumber ? t('overview.wa_number') : t('overview.created') }),
        h('div', { class: 'v t-sm', text: connected && phoneNumber ? phoneNumber : fmtRelative(tenant.created_at) || '-' }),
      ),
    ),
    h(
      'div',
      { class: 'tile-foot' },
      connected
        ? badge(channel === 'waha' ? 'WAHA' : 'Cloud API', 'success', true)
        : badge(t('overview.not_connected_badge'), 'danger'),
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
      label: t('overview.total_company'),
      value: fmtNumber(total),
      count: total,
      format: fmtNumber,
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

  const actions = h(
    'div',
    { class: 'grid cards stagger-lift' },
    quickAction({
      href: '#/devices',
      label: t('overview.connect_wa'),
      sub: connected < total
        ? t('overview.company_not_connected', { count: fmtNumber(total - connected) })
        : t('overview.all_connected'),
      iconName: 'inbox',
    }),
    quickAction({
      href: '#/tenants/new',
      label: t('overview.add_company'),
      sub: t('overview.add_company_sub'),
      iconName: 'plus',
    }),
  );

  const tenantGrid = tenants.length
    ? h('div', { class: 'grid cards stagger-lift' }, tenants.slice(0, 6).map((t) => tenantTile(t, numberByTenant.get(t.id))))
    : card(
        cardBody(
          emptyState({
            iconName: 'building',
            title: t('overview.no_company'),
            message: t('overview.no_company_msg'),
          }),
        ),
      );

  const uniqueNumberDetails = [...new Set(
    tenants
      .map((t) => {
        const d = numberByTenant.get(t.id);
        return d?.number ? `+${d.number} (${t.name})` : null;
      })
      .filter(Boolean),
  )];

  const subtitle = connected > 0
    ? t('overview.subtitle_detail', { total: fmtNumber(total), numbers: uniqueNumberDetails.join(', ') })
    : t('overview.subtitle', { total: fmtNumber(total), connected: 0 });

  const node = h(
    'div',
    {},
    pageHead(
      `${greeting()}`,
      subtitle,
      [],
      t('nav.platform'),
    ),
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
    h('div', { class: 'section-title' }, h('h2', { text: t('common.actions') })),
    actions,
    tenants.length ? h(
      'div',
      { class: 'section-title' },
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
