import { h } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { fmtNumber, fmtRelative } from '../core/format.js';
import { pageHead } from '../components/shell.js';
import { avatar } from '../components/avatar.js';
import { badge, card, cardBody, cardHead, notice, quickAction, statTile } from '../components/ui.js';
import { emptyState, skeletonCards, skeletonTable } from '../components/feedback.js';
import { tenantPath } from '../core/router.js';
import { revealOnScroll, stagger } from '../core/motion.js';

/**
 * Platform overview.
 *
 * Everything here is derived from the two list endpoints an admin already has
 * access to, so the landing screen of the console costs the same two requests
 * the tenant list and beta queue would have cost anyway.
 */

export function skeleton() {
  return h(
    'div',
    {},
    pageHead('Ringkasan', 'Memuat...', [], 'Platform'),
    skeletonCards(4),
    h('div', { style: { height: '16px' } }),
    skeletonTable(5, 4),
  );
}

function greeting() {
  const hour = new Date().getHours();
  if (hour < 11) return 'Selamat pagi';
  if (hour < 15) return 'Selamat siang';
  if (hour < 19) return 'Selamat sore';
  return 'Selamat malam';
}

/** New tenants per week over the last eight weeks, for the headline tile. */
function signupSeries(tenants) {
  const week = 7 * 86400;
  const now = Date.now() / 1000;
  const buckets = new Array(8).fill(0);
  for (const tenant of tenants) {
    const age = now - Number(tenant.created_at ?? 0);
    const index = 7 - Math.floor(age / week);
    if (index >= 0 && index < 8) buckets[index] += 1;
  }
  // A flat line says nothing; only draw once there is something to see.
  return buckets.some((value) => value > 0) ? buckets : null;
}

function readiness(tenant) {
  if (tenant.wa_verified_at) return badge('delivery teruji', 'success', true);
  if (tenant.wa_phone_number_id && tenant.wa_token_set) return badge('perlu diuji', 'warn', true);
  return badge('belum lengkap', 'danger');
}

function tenantTile(tenant) {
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
        h('div', { class: 'k', text: 'Dibuat' }),
        h('div', { class: 'v t-sm', text: fmtRelative(tenant.created_at) || '-' }),
      ),
    ),
    h(
      'div',
      { class: 'tile-foot' },
      readiness(tenant),
      badge(tenant.status, tenant.status === 'active' ? 'success' : null),
    ),
  );
}

export async function render({ isCurrent = () => true } = {}) {
  const [tenantData, betaData, platform, billing] = await Promise.all([
    endpoints.listTenants({ limit: 50 }),
    // The beta queue is a nice-to-have on this screen, never a blocker.
    endpoints.betaRequests({ limit: 20 }).catch(() => ({ requests: [], total: 0 })),
    endpoints.platformLlm().catch(() => null),
    endpoints.outstandingBilling().catch(() => ({ invoices: [], total: 0 })),
  ]);
  if (!isCurrent()) return h('div');

  const tenants = tenantData.tenants ?? [];
  const requests = betaData.requests ?? [];
  const total = Number(tenantData.total ?? tenants.length);
  const active = Number(tenantData.active ?? 0);
  const verified = Number(tenantData.verified ?? 0);
  const quota = Number(tenantData.quota ?? 0);
  const pending = requests.filter((request) => request.status === 'new').length;
  const incomplete = tenants.filter((tenant) => !tenant.wa_verified_at).length;

  const kpis = h(
    'div',
    { class: 'grid cols stagger-lift' },
    statTile({
      label: 'Company terdaftar',
      value: fmtNumber(total),
      count: total,
      format: fmtNumber,
      iconName: 'building',
      sub: `${fmtNumber(active)} aktif`,
      series: signupSeries(tenants),
    }),
    statTile({
      label: 'Delivery teruji',
      value: fmtNumber(verified),
      count: verified,
      format: fmtNumber,
      iconName: 'shield',
      sub: total ? `${Math.round((verified / total) * 100)}% dari semua company` : 'belum ada company',
      meter: {
        percent: total ? (verified / total) * 100 : 0,
        state: total && verified / total < 0.5 ? 'warn' : 'ok',
      },
    }),
    statTile({
      label: 'Kuota pesan terjual',
      value: fmtNumber(quota),
      count: quota,
      format: fmtNumber,
      iconName: 'zap',
      sub: 'total kuota bulanan semua paket',
    }),
    statTile({
      label: 'Tagihan belum dibayar',
      value: `Rp ${fmtNumber(billing.total ?? 0)}`,
      iconName: 'wallet',
      sub: `${fmtNumber((billing.invoices ?? []).length)} tagihan terbuka`,
      trend: (billing.invoices ?? []).length ? { label: 'perlu ditagih', direction: 'up' } : null,
    }),
    statTile({
      label: 'Permintaan beta baru',
      value: fmtNumber(pending),
      count: pending,
      format: fmtNumber,
      iconName: 'target',
      sub: `${fmtNumber(requests.length)} permintaan dimuat`,
      trend: pending ? { label: 'perlu dihubungi', direction: 'up' } : null,
    }),
  );

  const actions = h(
    'div',
    { class: 'grid cards stagger-lift' },
    quickAction({
      href: '#/tenants/new',
      label: 'Onboarding company baru',
      sub: 'Nomor WhatsApp, paket, dan key',
      iconName: 'plus',
    }),
    quickAction({
      href: '#/tenants',
      label: 'Kelola semua tenant',
      sub: `${fmtNumber(total)} company`,
      iconName: 'building',
    }),
    quickAction({
      href: '#/beta-requests',
      label: 'Tindak lanjuti permintaan beta',
      sub: pending ? `${pending} belum dihubungi` : 'semua sudah ditangani',
      iconName: 'target',
    }),
    quickAction({
      href: '#/platform',
      label: 'Model & API key platform',
      sub: platform
        ? `${platform.provider} · ${platform.model || 'model belum diisi'} · key ${platform.source === 'console' ? 'dari console' : 'dari deployment'}`
        : 'Atur provider dan key yang dipakai semua tenant',
      iconName: 'key',
    }),
  );

  /**
    * A client is at risk when the bot is about to stop answering or was never
    * proven to deliver. Counting these is the difference between a dashboard
    * and a to-do list.
    */
  const atRisk = tenants
    .map((tenant) => {
      const quota = Number(tenant.monthly_quota ?? 0);
      const used = Number(tenant.used_this_month ?? 0);
      const share = quota ? used / quota : 0;
      const reasons = [];
      if (tenant.status !== 'active') reasons.push('tenant nonaktif');
      if (share >= 1) reasons.push('kuota habis');
      else if (share >= 0.8) reasons.push(`kuota ${Math.round(share * 100)}%`);
      if (!tenant.wa_verified_at) reasons.push('delivery belum teruji');
      return { tenant, reasons };
    })
    .filter((entry) => entry.reasons.length)
    .slice(0, 8);

  const riskCard = card(
    cardHead('Butuh perhatian', badge(`${atRisk.length}`, atRisk.length ? 'warn' : 'success')),
    cardBody(
      atRisk.length
        ? h(
            'div',
            { class: 'col stagger', style: { gap: '10px' } },
            atRisk.map(({ tenant, reasons }) =>
              h(
                'a',
                { class: 'row', style: { gap: '10px' }, href: tenantPath(tenant.id, 'settings') },
                avatar(tenant.name, tenant.id, true),
                h(
                  'div',
                  { class: 'truncate' },
                  h('div', { class: 'strong truncate', text: tenant.name }),
                  h('div', { class: 't-xs faint truncate', text: reasons.join(' · ') }),
                ),
                h('span', { class: 'push' }, badge(reasons[0], reasons[0] === 'delivery belum teruji' ? 'warn' : 'danger')),
              ),
            ),
          )
        : emptyState({
            iconName: 'check',
            title: 'Semua company sehat',
            message: 'Tidak ada kuota hampir habis, tenant nonaktif, atau delivery yang belum teruji.',
          }),
    ),
  );

  const recent = tenants.slice(0, 6);
  const tenantGrid = recent.length
    ? h('div', { class: 'grid cards stagger-lift' }, recent.map(tenantTile))
    : card(
        cardBody(
          emptyState({
            iconName: 'building',
            title: 'Belum ada company',
            message: 'Buat tenant pertama untuk mulai menghubungkan nomor WhatsApp.',
          }),
        ),
      );

  const betaCard = card(
    cardHead('Permintaan beta terbaru', badge(`${fmtNumber(betaData.total ?? requests.length)} total`)),
    cardBody(
      requests.length
        ? h(
            'div',
            { class: 'col stagger', style: { gap: '10px' } },
            requests.slice(0, 6).map((request) =>
              h(
                'div',
                { class: 'row', style: { gap: '10px' } },
                avatar(request.company ?? request.name ?? '?', request.id, true),
                h(
                  'div',
                  { class: 'truncate' },
                  h('div', { class: 'strong truncate', text: request.company ?? '-' }),
                  h('div', {
                    class: 't-xs faint truncate',
                    text: `${request.name ?? '-'} · ${request.contact ?? '-'}`,
                  }),
                ),
                h(
                  'span',
                  { class: 'push row', style: { gap: '8px' } },
                  request.created_at && h('span', { class: 't-xs faint', text: fmtRelative(request.created_at) }),
                  badge(request.status ?? 'new', request.status === 'new' ? 'warn' : null),
                ),
              ),
            ),
          )
        : emptyState({
            iconName: 'target',
            title: 'Belum ada permintaan',
            message: 'Formulir di landing page akan mengisi daftar ini.',
          }),
    ),
  );

  const healthCard = card(
    cardHead('Kesehatan platform'),
    cardBody(
      h(
        'div',
        { class: 'col', style: { gap: '12px' } },
        h(
          'div',
          { class: 'row' },
          h('span', { text: 'Company dengan delivery belum teruji' }),
          h('span', { class: 'push strong num', text: fmtNumber(incomplete) }),
        ),
        h(
          'div',
          { class: 'row' },
          h('span', { text: 'Company nonaktif' }),
          h('span', { class: 'push strong num', text: fmtNumber(Math.max(0, total - active)) }),
        ),
        h(
          'div',
          { class: 'row' },
          h('span', { text: 'Rata-rata kuota per company' }),
          h('span', {
            class: 'push strong num',
            text: total ? fmtNumber(Math.round(quota / total)) : '-',
          }),
        ),
        h('p', {
          class: 't-sm faint',
          text: 'Angka dihitung dari daftar tenant yang dimuat. Buka satu company untuk melihat pemakaian dan operasional detailnya.',
        }),
      ),
    ),
  );

  const node = h(
    'div',
    {},
    pageHead(
      `${greeting()}, admin`,
      'Ringkasan seluruh company yang berjalan di platform ini.',
      [],
      'Platform',
    ),
    platform && !platform.key_set
      ? h(
          'div',
          { style: { marginBottom: '16px' } },
          notice(
            'Platform belum punya API key model. Semua tenant yang tidak membawa key sendiri tidak akan bisa membalas. Buka Model & API key untuk mengisinya.',
            'danger',
          ),
        )
      : null,
    kpis,
    h('div', { class: 'section-title' }, h('h2', { text: 'Aksi cepat' })),
    actions,
    h(
      'div',
      { class: 'section-title' },
      h('h2', { text: 'Company terbaru' }),
      h('a', { class: 'btn btn--sm', href: '#/tenants' }, h('span', { class: 'btn-label', text: `Lihat semua (${fmtNumber(total)})` })),
    ),
    tenantGrid,
    h('div', { class: 'section-title' }, h('h2', { text: 'Antrean dan kesehatan' })),
    h('div', { class: 'grid split' }, betaCard, h('div', { class: 'col', style: { gap: '16px' } }, riskCard, healthCard)),
  );

  for (const group of node.querySelectorAll('.stagger-lift, .stagger')) stagger(group);
  revealOnScroll(node.querySelectorAll('.section-title'));
  return node;
}
