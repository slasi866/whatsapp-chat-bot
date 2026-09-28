/**
 * Session and view state. Deliberately a plain object rather than a reactive
 * store: the app re-renders a whole view on navigation, so there is nothing
 * for fine-grained reactivity to buy here.
 */

const STORAGE_KEY = 'sapa.apiKey';
/** Pre-rename key, read once so an open session survives the rebrand. */
const LEGACY_STORAGE_KEY = 'pesat.apiKey';

export const store = {
  key: null,
  /**
   * True only once /me has accepted the key. The global 401 handler keys off
   * this, so a rejected key at the login screen is reported by the form
   * instead of tearing the session down and wiping the field.
   */
  authenticated: false,
  role: null,
  /** The tenant behind the key when a tenant key is in use, else null. */
  ownTenant: null,
  /** Tenant currently being viewed, which for an admin can be any tenant. */
  tenantId: null,
  tenant: null,
  /** Inbox working state, kept across polls. */
  conversations: [],
  conversationFilter: '',
  conversationQuery: '',
  activeConversationId: null,
};

const AGENT_NAME_KEY = 'sapa.agentName';

/**
 * Who is at the keyboard.
 *
 * One API key serves a whole client team, so the key cannot identify the
 * person. The console asks once and stores the name locally, which is enough
 * for a transcript to say who replied without inventing a login system.
 */
export function agentName() {
  try {
    return localStorage.getItem(AGENT_NAME_KEY) || '';
  } catch {
    return '';
  }
}

export function setAgentName(name) {
  try {
    const clean = String(name ?? '').trim().slice(0, 60);
    if (clean) localStorage.setItem(AGENT_NAME_KEY, clean);
    else localStorage.removeItem(AGENT_NAME_KEY);
  } catch {
    /* The reply still sends, it just arrives unattributed. */
  }
}

export function isAdmin() {
  return store.role === 'admin';
}

export function loadStoredKey() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) return stored;

    const legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (legacy) {
      localStorage.setItem(STORAGE_KEY, legacy);
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    }
    return legacy;
  } catch {
    // Private browsing can throw on access rather than return null.
    return null;
  }
}

export function persistKey(key) {
  try {
    localStorage.setItem(STORAGE_KEY, key);
  } catch {
    /* Session continues without being remembered. */
  }
}

export function forgetKey() {
  try {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    /* Nothing to clean up. */
  }
}

export function resetSession() {
  store.key = null;
  store.authenticated = false;
  store.role = null;
  store.ownTenant = null;
  store.tenantId = null;
  store.tenant = null;
  store.conversations = [];
  store.activeConversationId = null;
  store.conversationFilter = '';
  store.conversationQuery = '';
  forgetKey();
}
