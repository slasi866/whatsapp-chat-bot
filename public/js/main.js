import { byId, h, mount } from './core/dom.js';
import { endpoints, onUnauthorized } from './core/api.js';
import {
  forgetKey,
  isAdmin,
  loadStoredKey,
  persistKey,
  resetSession,
  store,
} from './core/store.js';
import { go, parseRoute, runTeardowns, startRouter, tenantPath } from './core/router.js';
import { toast } from './core/toast.js';
import { transition } from './core/motion.js';
import { buildShell } from './components/shell.js';
import { BRAND } from './components/brand.js';
import { initTheme } from './core/theme.js';
import { initI18n, onLocaleChange, t } from './core/i18n.js';
import { button } from './components/ui.js';
import { errorCard, skeletonTable } from './components/feedback.js';
import { renderLogin } from './views/login.js';

import * as tenantsView from './views/tenants.js';
import * as tenantNewView from './views/tenant-new.js';
import * as inboxView from './views/inbox.js';
import * as knowledgeView from './views/knowledge.js';
import * as leadsView from './views/leads.js';
import * as usageView from './views/usage.js';
import * as settingsView from './views/settings.js';
import * as operationsView from './views/operations.js';
import * as betaRequestsView from './views/beta-requests.js';
import * as overviewView from './views/overview.js';
import * as platformView from './views/platform.js';
import * as auditView from './views/audit.js';
import * as devicesView from './views/devices.js';
import * as sandboxView from './views/sandbox.js';
import * as setupView from './views/setup.js';
import * as aiFixerView from './views/ai-fixer.js';
import { initAsistenChat, destroyAsistenChat } from './components/asisten-chat.js';

const VIEWS = {
  overview: { module: overviewView, title: 'Ringkasan', adminOnly: true },
  platform: { module: platformView, title: 'Pengaturan platform', adminOnly: true },
  audit: { module: auditView, title: 'Riwayat perubahan', adminOnly: true },
  devices: { module: devicesView, title: 'Perangkat WhatsApp', adminOnly: true },
  setup: { module: setupView, title: 'Mulai di sini' },
  sandbox: { module: sandboxView, title: 'Coba bot' },
  tenants: { module: tenantsView, title: 'Daftar tenant', adminOnly: true },
  'tenant-new': { module: tenantNewView, title: 'Tenant baru', adminOnly: true },
  inbox: { module: inboxView, title: 'Inbox' },
  kb: { module: knowledgeView, title: 'Knowledge base' },
  leads: { module: leadsView, title: 'Lead' },
  usage: { module: usageView, title: 'Pemakaian' },
  settings: { module: settingsView, title: 'Pengaturan' },
  operations: { module: operationsView, title: 'Operasional' },
  'beta-requests': { module: betaRequestsView, title: 'Permintaan beta', adminOnly: true },
  'ai-fixer': { module: aiFixerView, title: 'AI Fixer & Tiket', adminOnly: true },
};

const root = byId('root');
let shell = null;
let routeVersion = 0;

// --- Session -------------------------------------------------------------

function defaultRoute() {
  if (isAdmin()) return '#/overview';
  // A company that has not connected WhatsApp yet lands on the guide, not on
  // an empty Inbox that explains nothing.
  const tenant = store.ownTenant;
  const connected = Boolean(tenant.wa_phone_number_id) && Boolean(tenant.wa_token_set);
  return tenantPath(tenant.id, connected ? 'inbox' : 'setup');
}

async function signIn(key, remember) {
  store.key = key;
  let me;
  try {
    me = await endpoints.me();
  } catch (error) {
    store.key = null;
    throw error;
  }

  store.authenticated = true;
  store.role = me.role;
  store.ownTenant = me.tenant;
  store.version = me.version;
  if (remember) persistKey(key);
  else forgetKey();

  showShell();
  if (parseRoute()) handleRoute();
  else go(defaultRoute());
}

function signOut(message = null) {
  routeVersion++;
  runTeardowns();
  destroyAsistenChat();
  resetSession();
  shell?.destroy();
  shell = null;
  showLogin();
  if (message) toast(message, 'error');
}

function showLogin() {
  destroyAsistenChat();
  mount(root, renderLogin(signIn));
  document.title = `Masuk · ${BRAND.console}`;
}

function showShell() {
  shell = buildShell({ onLogout: () => signOut() });
  mount(root, shell.shell);
  initAsistenChat();
}

// A key revoked mid-session drops straight back to login.
onUnauthorized(() => {
  // Only an established session can expire. A 401 while signing in belongs to
  // the login form, which shows it next to the field the person is typing in.
  if (store.key && store.authenticated) signOut('Key tidak berlaku lagi. Silakan masuk kembali.');
});

// --- Routing -------------------------------------------------------------

async function handleRoute() {
  if (!store.key || !shell) return;
  const version = ++routeVersion;
  const current = () => version === routeVersion && Boolean(store.key && shell);

  const route = parseRoute();
  if (!route) {
    go(defaultRoute());
    return;
  }

  const entry = VIEWS[route.name];
  if (!entry) {
    go(defaultRoute());
    return;
  }
  if (entry.adminOnly && !isAdmin()) {
    go(defaultRoute());
    return;
  }
  // A tenant key may only ever address its own tenant.
  if (!isAdmin() && (!route.tenantId || route.tenantId !== store.ownTenant.id)) {
    go(defaultRoute());
    return;
  }
  if (!entry.adminOnly && !route.tenantId) {
    go(defaultRoute());
    return;
  }

  runTeardowns();

  if (route.tenantId !== store.tenantId) {
    store.tenantId = route.tenantId;
    store.tenant = null;
    store.activeConversationId = null;
    store.conversations = [];
  }

  const { content, setNav, setTenantBanner } = shell;
  content.classList.toggle('flush', Boolean(entry.module.flush));

  const skeleton = entry.module.skeleton ? entry.module.skeleton() : skeletonTable(6, 4);
  mount(content, skeleton);
  setNav(route, entry.title);
  setTenantBanner(route.tenantId ? store.tenant : null);

  try {
    // Refetched on every navigation rather than cached for the session: status,
    // plan and quota can change under an agent who never reloads, and a
    // suspended tenant that still looks active is how a shift gets wasted.
    if (route.tenantId) {
      const data = await endpoints.getTenant(route.tenantId);
      if (!current()) return;
      store.tenant = data.tenant;
      // The sidebar shows the tenant name, which only just became known.
      setNav(route, entry.title);
      setTenantBanner(store.tenant);
    }

    document.title = store.tenant
      ? `${entry.title} · ${store.tenant.name}`
      : `${entry.title} · ${BRAND.console}`;

    const node = await entry.module.render({ ...route, isCurrent: current });
    // Cross-fade the skeleton out and the real view in where supported.
    if (!current()) return;
    transition(() => { if (current()) mount(content, node); });
  } catch (error) {
    if (!current()) return;
    // 404 on a tenant route means the id in the URL is wrong or the tenant was
    // deleted, which is a dead end unless the way back is offered.
    const gone = error.status === 404 && route.tenantId;
    mount(
      content,
      errorCard(
        gone
          ? 'Tenant ini tidak ditemukan. Mungkin sudah dihapus, atau alamatnya salah ketik.'
          : error.message,
        gone
          ? h('a', { class: 'btn btn--primary', href: '#/tenants' }, h('span', { class: 'btn-label', text: 'Kembali ke daftar tenant' }))
          : button({ label: 'Coba lagi', iconName: 'refresh', onClick: () => handleRoute() }),
      ),
    );
  }
}

// --- Boot ----------------------------------------------------------------

initTheme();
startRouter(handleRoute);
onLocaleChange(() => {
  if (store.key && shell) {
    shell.destroy();
    shell = buildShell({
      onLogout: () => signOut(),
    });
    mount(root, shell.shell);
    handleRoute();
  }
});

/**
 * A one-click sign-in link, as #k=<api key>.
 *
 * Pasting a 64-character key into a phone browser is where people give up, so
 * a link carries it instead. The fragment never reaches the server, and it is
 * wiped from the address bar and from history the moment it is read, so the
 * key does not linger in a shared screen or a back button.
 */
function keyFromLink() {
  const hash = location.hash || '';
  const match = hash.match(/(?:^#|&)k=([^&]+)/);
  if (!match) return null;
  const rest = hash.replace(/(?:^#|&)k=[^&]+/, '').replace(/^&/, '#');
  history.replaceState(null, '', location.pathname + location.search + (rest.startsWith('#') ? rest : ''));
  try {
    return decodeURIComponent(match[1]).trim() || null;
  } catch {
    return match[1].trim() || null;
  }
}

(async function boot() {
  await initI18n();
  const stored = keyFromLink() ?? loadStoredKey();
  if (!stored) {
    showLogin();
    return;
  }

  // Hold the frame with a neutral shell until the stored key is validated.
  mount(root, h('div', { class: 'content' }, skeletonTable(5, 4)));

  try {
    await signIn(stored, true);
  } catch {
    forgetKey();
    store.key = null;
    showLogin();
  }
})();
