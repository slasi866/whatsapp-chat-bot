import { h } from '../core/dom.js';
import { icon } from './icon.js';
import { avatar } from './avatar.js';
import { button, badge, notice } from './ui.js';
import { BRAND, brandLockup } from './brand.js';
import { openPalette } from './palette.js';
import { infoDialog } from '../core/modal.js';
import { input } from './ui.js';
import { agentName, isAdmin, setAgentName, store } from '../core/store.js';
import { go, tenantPath } from '../core/router.js';
import { endpoints } from '../core/api.js';
import { applyTheme, onThemeChange, readTheme } from '../core/theme.js';
import { locale, switchLocale, onLocaleChange, t } from '../core/i18n.js';

const TENANT_NAV = [
  { view: 'setup', label: 'Mulai di sini', iconName: 'check' },
  { view: 'inbox', label: 'Pesan masuk', iconName: 'inbox' },
  { view: 'sandbox', label: 'Coba bot', iconName: 'sparkles' },
  { view: 'kb', label: 'Info & Asisten KB', iconName: 'book' },
  { view: 'leads', label: 'Calon pelanggan', iconName: 'target' },
  { view: 'settings', label: 'Pengaturan', iconName: 'settings' },
];

/** Accessible via Ctrl+K command palette, not shown in the sidebar. */
const TENANT_NAV_EXTRA = [
  { view: 'usage', label: 'Pemakaian bulan ini', iconName: 'chart' },
  { view: 'operations', label: 'Log aktivitas', iconName: 'alert' },
];

const RAIL_KEY = 'sapa.rail';

const THEME_OPTIONS = [
  { mode: 'light', iconName: 'sun', title: 'Tema terang (Putih)' },
  { mode: 'dark', iconName: 'moon', title: 'Tema gelap' },
];

function langSwitch() {
  const node = h('div', { class: 'theme-switch lang-switch', role: 'group', 'aria-label': 'Pilihan Bahasa / Language' });
  const btnId = h(
    'button',
    {
      type: 'button',
      title: 'Bahasa Indonesia',
      'aria-label': 'Bahasa Indonesia',
      style: { fontWeight: '700', fontSize: '11px', padding: '0 10px', letterSpacing: '0.04em', display: 'inline-flex', alignItems: 'center', gap: '4px' },
      onClick: () => switchLocale('id'),
    },
    'ID',
  );
  const btnEn = h(
    'button',
    {
      type: 'button',
      title: 'English',
      'aria-label': 'English',
      style: { fontWeight: '700', fontSize: '11px', padding: '0 10px', letterSpacing: '0.04em', display: 'inline-flex', alignItems: 'center', gap: '4px' },
      onClick: () => switchLocale('en'),
    },
    'EN',
  );
  const paint = (l) => {
    btnId.setAttribute('aria-pressed', String(l === 'id'));
    btnEn.setAttribute('aria-pressed', String(l === 'en'));
  };
  node.append(btnId, btnEn);
  paint(locale());
  onLocaleChange(paint);
  return node;
}

function navItem({ href, label, iconName, current }) {
  return h(
    'a',
    {
      class: 'nav-item',
      href,
      // Carries the label in rail mode, and uncovers it when truncated.
      title: label,
      'aria-current': current ? 'page' : null,
    },
    h('span', { class: 'nav-chip' }, icon(iconName, 15)),
    h('span', { class: 'nav-text truncate', text: label }),
  );
}

/** Segmented light / dark / system control. */
function themeSwitch() {
  const node = h('div', { class: 'theme-switch', role: 'group', 'aria-label': 'Tema tampilan' });
  const buttons = THEME_OPTIONS.map((option) =>
    h(
      'button',
      {
        type: 'button',
        title: option.title,
        'aria-label': option.title,
        'aria-pressed': false,
        onClick: () => applyTheme(option.mode),
      },
      icon(option.iconName, 14),
    ),
  );
  const paint = (mode) => {
    buttons.forEach((element, index) =>
      element.setAttribute('aria-pressed', String(THEME_OPTIONS[index].mode === mode)),
    );
  };
  node.append(...buttons);
  paint(readTheme());
  onThemeChange(paint);
  return node;
}

function readRail() {
  try {
    return localStorage.getItem(RAIL_KEY) === 'true';
  } catch {
    return false;
  }
}

/**
 * Builds the persistent application frame once. Views only ever replace the
 * content column, so the sidebar keeps its scroll position across navigation.
 */
export function buildShell({ onLogout }) {
  const sidebarScroll = h('div', { class: 'sidebar-scroll' });
  const content = h('main', { class: 'content', id: 'content' });
  /** Sits above every view, for states that make the whole tenant unusable. */
  const banner = h('div', { class: 'banner-slot', id: 'banner' });
  const crumbs = h('nav', { class: 'crumbs', 'aria-label': 'Lokasi' });
  let overlay = null;
  let route = { name: null, tenantId: null };
  /** Tenant list for the palette, fetched once per session for an admin. */
  let tenantCache = null;

  const closeDrawer = () => {
    sidebar.classList.remove('open');
    overlay?.remove();
    overlay = null;
  };

  const railToggle = h(
    'button',
    {
      class: 'rail-toggle',
      type: 'button',
      title: 'Perkecil navigasi',
      'aria-label': 'Perkecil navigasi',
      onClick: () => {
        const next = shell.dataset.rail !== 'true';
        shell.dataset.rail = String(next);
        try {
          localStorage.setItem(RAIL_KEY, String(next));
        } catch {
          /* The layout still toggles, it just is not remembered. */
        }
      },
    },
    icon('chevronLeft', 16),
  );

  const sidebar = h(
    'aside',
    { class: 'sidebar', id: 'sidebar', 'aria-label': 'Navigasi utama' },
    h(
      'div',
      { class: 'sidebar-head' },
      brandLockup({ href: '#/', sub: 'Dashboard' }),
      railToggle,
    ),
    sidebarScroll,
    h(
      'div',
      { class: 'sidebar-foot' },
      h(
        'div',
        { class: 'row rail-hide', style: { gap: '8px' } },
        badge(isAdmin() ? (locale() === 'en' ? 'Super Admin' : 'Admin Platform') : t('nav.company'), isAdmin() ? 'brand' : null, true),
      ),
      button({
        label: t('nav.logout'),
        iconName: 'logout',
        variant: 'ghost',
        block: true,
        onClick: onLogout,
      }),
    ),
  );

  const menuButton = button({
    iconName: 'menu',
    variant: 'ghost',
    title: t('common.actions'),
    onClick: () => {
      if (sidebar.classList.contains('open')) {
        closeDrawer();
        return;
      }
      sidebar.classList.add('open');
      overlay = h('div', { class: 'overlay', onClick: closeDrawer });
      document.body.appendChild(overlay);
    },
  });
  menuButton.classList.add('menu-btn');

  const paletteTrigger = h(
    'button',
    {
      class: 'palette-trigger',
      type: 'button',
      title: 'Quick Search (Ctrl K)',
      onClick: () => showPalette(),
    },
    icon('search', 15),
    h('span', { class: 'label', text: t('common.search') + '...' }),
    h('span', { class: 'kbd', text: 'Ctrl K' }),
  );

  /**
    * A tenant key is shared by a whole team, so the key cannot say who replied.
    * The console asks once, remembers locally, and stamps it on every reply.
    */
  const agentChip = h('button', {
    class: 'agent-chip',
    type: 'button',
    title: 'Nama agent yang tampil di transkrip',
    onClick: async () => {
      const field = input({ value: agentName(), placeholder: 'Nama Anda' });
      const saved = await infoDialog({
        title: 'Nama agent',
        description:
          'Ditulis di transkrip setiap balasan yang Anda kirim, supaya tim tahu siapa yang menangani percakapan. Disimpan di browser ini saja.',
        content: field,
        closeLabel: 'Simpan',
      });
      if (!saved) return;
      setAgentName(field.value);
      paintAgent();
    },
  });

  function paintAgent() {
    const name = agentName();
    agentChip.replaceChildren(
      icon('user', 14),
      h('span', { class: 'label', text: name || (isAdmin() ? 'Super Admin' : 'Agent CS') }),
    );
    agentChip.dataset.unset = name ? 'false' : 'true';
  }
  paintAgent();

  const topbar = h(
    'header',
    { class: 'topbar' },
    menuButton,
    crumbs,
    h(
      'div',
      { class: 'row push', style: { gap: '10px' } },
      agentChip,
      paletteTrigger,
      langSwitch(),
      themeSwitch(),
      h('span', {
        class: 'badge badge--success badge--pill',
        style: { fontSize: '11px', padding: '2px 8px', letterSpacing: '0.02em', fontWeight: '600' },
        title: `Versi server: ${store.version ?? '2.4.0'}`,
        text: 'v2.4 Live',
      }),
    ),
  );

  const shell = h(
    'div',
    { class: 'shell', dataset: { rail: String(readRail()) } },
    sidebar,
    h('div', { class: 'main' }, topbar, banner, content),
  );

  // --- Command palette ---------------------------------------------------

  function navCommands() {
    const commands = [];
    if (isAdmin()) {
      commands.push(
        { id: 'overview', section: 'Halaman', label: 'Ringkasan platform', sub: 'Kesehatan semua tenant', iconName: 'home', keywords: 'dashboard overview ringkasan', run: () => go('#/overview') },
        { id: 'tenants', section: 'Halaman', label: 'Daftar tenant', sub: 'Semua company', iconName: 'building', keywords: 'company client', run: () => go('#/tenants') },
        { id: 'tenant-new', section: 'Halaman', label: 'Tenant baru', sub: 'Onboarding company', iconName: 'plus', keywords: 'tambah buat baru', run: () => go('#/tenants/new') },
        { id: 'beta', section: 'Halaman', label: 'Permintaan beta', sub: 'Dari landing page', iconName: 'target', keywords: 'lead calon', run: () => go('#/beta-requests') },
        { id: 'platform', section: 'Halaman', label: 'Model & API key platform', sub: 'DeepSeek, Claude, OpenAI, custom', iconName: 'key', keywords: 'llm api key deepseek claude openai provider model', run: () => go('#/platform') },
        { id: 'audit', section: 'Halaman', label: 'Riwayat perubahan', sub: 'Siapa mengubah apa', iconName: 'shield', keywords: 'audit log riwayat hapus rotasi', run: () => go('#/audit') },
      );
    }

    const activeTenant = route.tenantId ?? store.ownTenant?.id ?? null;
    if (activeTenant) {
      for (const item of [...TENANT_NAV, ...TENANT_NAV_EXTRA]) {
        commands.push({
          id: `view-${item.view}`,
          section: store.tenant?.name ?? 'Company',
          label: item.label,
          iconName: item.iconName,
          run: () => go(tenantPath(activeTenant, item.view)),
        });
      }
    }

    commands.push(
      { id: 'theme-light', section: 'Aksi', label: 'Tema terang', iconName: 'sun', keywords: 'light mode terang', run: () => applyTheme('light') },
      { id: 'theme-dark', section: 'Aksi', label: 'Tema gelap', iconName: 'moon', keywords: 'dark mode gelap malam', run: () => applyTheme('dark') },
      { id: 'theme-system', section: 'Aksi', label: 'Tema ikut sistem', iconName: 'monitor', keywords: 'system otomatis', run: () => applyTheme('system') },
      { id: 'logout', section: 'Aksi', label: 'Keluar dari console', iconName: 'logout', keywords: 'sign out logout keluar', run: onLogout },
    );
    return commands;
  }

  /** Tenant jump targets, fetched once and then served from memory. */
  async function tenantCommands() {
    if (!isAdmin()) return [];
    if (!tenantCache) {
      const data = await endpoints.listTenants({ limit: 50 });
      tenantCache = data.tenants ?? [];
    }
    return tenantCache.map((tenant) => ({
      id: `tenant-${tenant.id}`,
      section: 'Pindah tenant',
      label: tenant.name,
      sub: `${tenant.slug} · paket ${tenant.plan}`,
      iconName: 'building',
      keywords: `${tenant.slug} ${tenant.plan} tenant company`,
      run: () => go(tenantPath(tenant.id, 'inbox')),
    }));
  }

  function showPalette() {
    openPalette({ commands: navCommands(), loadMore: tenantCommands });
  }

  const onKeydown = (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      showPalette();
    }
  };
  document.addEventListener('keydown', onKeydown);

  // --- Navigation --------------------------------------------------------

  let lastTitle = null;
  onLocaleChange(() => {
    if (route.name) setNav(route, lastTitle);
  });

  /** Redraws navigation and breadcrumbs for the current route. */
  function setNav(nextRoute, title = null) {
    route = nextRoute;
    lastTitle = title;
    const groups = [];

    if (isAdmin()) {
      groups.push(
        h(
          'div',
          { class: 'nav-group' },
          h('div', { class: 'nav-label', text: t('nav.platform') }),
          navItem({
            href: '#/overview',
            label: t('nav.overview'),
            iconName: 'home',
            current: nextRoute.name === 'overview',
          }),
          navItem({
            href: '#/tenants',
            label: t('nav.tenants'),
            iconName: 'building',
            current: nextRoute.name === 'tenants' || nextRoute.name === 'tenant-new',
          }),
          navItem({
            href: '#/devices',
            label: t('nav.devices'),
            iconName: 'inbox',
            current: nextRoute.name === 'devices',
          }),
          navItem({
            href: '#/ai-fixer',
            label: 'AI Fixer & Tiket',
            iconName: 'sparkles',
            current: nextRoute.name === 'ai-fixer',
          }),
        ),
      );
    }

    if (nextRoute.tenantId && store.tenant) {
      groups.push(
        h(
          'div',
          { class: 'nav-group' },
          h('div', { class: 'nav-label', text: t('nav.company') }),
          h(
            'div',
            { class: 'nav-tenant', title: store.tenant.name },
            avatar(store.tenant.name, store.tenant.id, true),
            h(
              'div',
              { class: 'truncate' },
              h('div', { class: 'truncate strong t-sm', text: store.tenant.name }),
              h('div', { class: 'truncate t-xs faint', text: store.tenant.slug }),
            ),
          ),
          TENANT_NAV.map((item) =>
            navItem({
              href: tenantPath(nextRoute.tenantId, item.view),
              label: t(`nav.${item.view}`) || item.label,
              iconName: item.iconName,
              current: nextRoute.name === item.view,
            }),
          ),
        ),
      );
    }

    sidebarScroll.replaceChildren(...groups);
    setCrumbs(nextRoute, title);
    closeDrawer();
  }

  function setCrumbs(nextRoute, title) {
    const trail = [];
    if (isAdmin()) {
      trail.push(h('a', { href: '#/overview', text: BRAND.console }));
    } else {
      trail.push(h('span', { text: BRAND.console }));
    }
    if (nextRoute.tenantId && store.tenant) {
      trail.push(h('span', { class: 'sep', text: '/' }));
      trail.push(
        h('a', { href: tenantPath(nextRoute.tenantId, 'inbox'), class: 'truncate', text: store.tenant.name }),
      );
    }
    if (title) {
      trail.push(h('span', { class: 'sep', text: '/' }));
      trail.push(h('span', { class: 'here truncate', text: title }));
    }
    crumbs.replaceChildren(...trail);
  }

  function destroy() {
    document.removeEventListener('keydown', onKeydown);
  }

  /**
   * A suspended or deleted tenant still renders a full inbox, so without this
   * an agent can work a whole shift on a bot that answers nobody.
   */
  function setTenantBanner(tenant) {
    banner.replaceChildren();
    if (!tenant) return;

    if (tenant.deleted_at) {
      banner.appendChild(
        notice(
          'Tenant ini sudah dihapus. Bot berhenti menjawab dan key client tidak berlaku. Data masih bisa dipulihkan dari Daftar tenant selama 30 hari.',
          'danger',
        ),
      );
      return;
    }
    if (tenant.status !== 'active') {
      banner.appendChild(
        notice(
          `Tenant ini berstatus ${tenant.status}. Bot tidak menjawab customer dan balasan agent tidak akan terkirim sampai status dikembalikan ke aktif di Pengaturan.`,
          'danger',
        ),
      );
    }
  }

  return { shell, node: shell, content, setNav, setTenantBanner, closeDrawer, showPalette, destroy };
}

/**
 * Standard page header: an eyebrow that names the section, the title, a lede,
 * and any actions pushed to the right.
 */
export function pageHead(title, subtitle = null, actions = [], eyebrow = null) {
  return h(
    'div',
    { class: 'page-head' },
    h(
      'div',
      { style: { minWidth: '0' } },
      eyebrow && h('span', { class: 'page-eyebrow' }, h('i'), h('span', { text: eyebrow })),
      h('h1', { text: title }),
      subtitle && h('p', { text: subtitle }),
    ),
    actions.length ? h('div', { class: 'actions' }, actions) : null,
  );
}
