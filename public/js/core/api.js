import { agentName, store } from './store.js';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/** Fired when the server rejects the key, so the shell can drop to login. */
const unauthorizedHandlers = new Set();

export function onUnauthorized(handler) {
  unauthorizedHandlers.add(handler);
}

async function request(method, path, body) {
  let response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${store.key}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'Tidak bisa menghubungi server. Periksa koneksi.');
  }

  const text = await response.text();
  let payload = {};
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      throw new ApiError(response.status, 'Respons server tidak bisa dibaca.');
    }
  }

  if (!response.ok) {
    if (response.status === 401) {
      for (const handler of unauthorizedHandlers) handler();
    }
    throw new ApiError(response.status, payload.error ?? `Permintaan gagal (${response.status})`);
  }
  return payload;
}

export const api = {
  get: (path) => request('GET', path),
  post: (path, body) => request('POST', path, body),
  patch: (path, body) => request('PATCH', path, body),
  del: (path) => request('DELETE', path),
};

// --- Endpoint wrappers ---------------------------------------------------
// Named so a view never builds a URL by hand.

/** Builds a ?limit=&offset= suffix, omitting it entirely when unpaged. */
function pageQuery({ limit, offset, q, before, kind } = {}, extra = '') {
  const parts = [];
  if (extra) parts.push(extra);
  if (limit) parts.push(`limit=${limit}`);
  if (offset) parts.push(`offset=${offset}`);
  if (q) parts.push(`q=${encodeURIComponent(q)}`);
  if (before) parts.push(`before=${encodeURIComponent(before)}`);
  if (kind) parts.push(`kind=${encodeURIComponent(kind)}`);
  return parts.length ? `?${parts.join('&')}` : '';
}

export const endpoints = {
  me: () => api.get('/me'),
  loginEmail: (email, password) => api.post('/auth/login', { email, password }),
  registerBusiness: (body) => api.post('/auth/register', body),
  logout: () => api.post('/auth/logout', {}),
  onboardingStart: (id, websiteUrl) => api.post(`/tenants/${id}/onboarding/start`, { website_url: websiteUrl }),
  onboardingChat: (id, message, history = []) => api.post(`/tenants/${id}/onboarding/chat`, { message, history }),
  onboardTenantFromUrl: (body) => api.post('/tenants/onboard-from-url', body),

  listProviders: () => api.get('/providers'),
  platformLlm: () => api.get('/platform/llm'),
  platformSettings: () => api.get('/platform/settings'),
  updatePlatformSettings: (body) => api.patch('/platform/settings', body),
  metaConfig: () => api.get('/platform/meta-config'),
  simulate: (id, text, history) => api.post(`/tenants/${id}/simulate`, { text, history }),
  listTemplates: (id) => api.get(`/tenants/${id}/templates`),
  subscribeWhatsapp: (id) => api.post(`/tenants/${id}/whatsapp/subscribe`),
  embeddedSignup: (id, body) => api.post(`/tenants/${id}/whatsapp/embedded-signup`, body),
  disconnectWhatsapp: (id) => api.post(`/tenants/${id}/whatsapp/disconnect`),
  invoices: (id) => api.get(`/tenants/${id}/invoices`),
  createInvoice: (id, body) => api.post(`/tenants/${id}/invoices`, body),
  updateInvoice: (id, invoiceId, status) => api.patch(`/tenants/${id}/invoices/${invoiceId}`, { status }),
  outstandingBilling: () => api.get('/billing/outstanding'),
  updatePlatformLlm: (body) => api.patch('/platform/llm', body),
  diagnoseLlm: (model) => api.get(`/diagnostics/llm${model ? `?model=${encodeURIComponent(model)}` : ''}`),
  diagnoseTenantLlm: (id) => api.get(`/tenants/${id}/diagnostics/llm`),
  diagnoseWhatsApp: (id) => api.get(`/tenants/${id}/diagnostics/whatsapp`),

  listTenants: (paging, deleted = false) => api.get(`/tenants${pageQuery(paging, deleted ? 'deleted=1' : '')}`),
  createTenant: (body) => api.post('/tenants', body),
  getTenant: (id) => api.get(`/tenants/${id}`),
  updateTenant: (id, body) => api.patch(`/tenants/${id}`, body),
  rotateKey: (id) => api.post(`/tenants/${id}/rotate-key`),
  // The slug travels as a query parameter because DELETE bodies are dropped by
  // some intermediaries; the API accepts either.
  deleteTenant: (id, confirm) => api.del(`/tenants/${id}?confirm=${encodeURIComponent(confirm)}`),
  restoreTenant: (id) => api.post(`/tenants/${id}/restore`),
  auditLog: (paging) => api.get(`/audit${pageQuery(paging)}`),

  listDocuments: (id, paging) => api.get(`/tenants/${id}/documents${pageQuery(paging)}`),
  updateDocument: (id, doc, body) => api.patch(`/tenants/${id}/documents/${doc}`, body),
  retryDocument: (id, doc) => api.post(`/tenants/${id}/documents/${doc}/retry`),
  documentVersions: (id, doc) => api.get(`/tenants/${id}/documents/${doc}/versions`),
  getDocument: (id, documentId) => api.get(`/tenants/${id}/documents/${documentId}`),
  createDocument: (id, body) => api.post(`/tenants/${id}/documents`, body),
  autoResearchKnowledge: (id, body) => api.post(`/tenants/${id}/documents/auto-research`, body),
  kbChat: (id, message, history = []) => api.post(`/tenants/${id}/kb-chat`, { message, history }),
  hermesLearn: (id) => api.post(`/tenants/${id}/knowledge/hermes-learn`),
  deleteDocument: (id, documentId) => api.del(`/tenants/${id}/documents/${documentId}`),
  search: (id, query) => api.post(`/tenants/${id}/search`, { query }),

  listConversations: (id, status, paging) =>
    api.get(
      `/tenants/${id}/conversations${pageQuery(paging, status ? `status=${encodeURIComponent(status)}` : '')}`,
    ),
  listMessages: (id, conversationId, paging) =>
    api.get(`/tenants/${id}/conversations/${conversationId}/messages${pageQuery(paging)}`),
  getConversation: (id, conversationId) => api.get(`/tenants/${id}/conversations/${conversationId}`),
  closeConversation: (id, conversationId) => api.post(`/tenants/${id}/conversations/${conversationId}/close`),
  takeover: (id, conversationId) =>
    api.post(`/tenants/${id}/conversations/${conversationId}/takeover`),
  release: (id, conversationId) =>
    api.post(`/tenants/${id}/conversations/${conversationId}/release`),
  sendMessage: (id, conversationId, text, requestId, template = {}) =>
    api.post(`/tenants/${id}/conversations/${conversationId}/send`, {
      text,
      request_id: requestId,
      agent_name: agentName(),
      ...template,
    }),

  listLeads: (id, paging) => api.get(`/tenants/${id}/leads${pageQuery(paging)}`),
  usage: (id) => api.get(`/tenants/${id}/usage`),
  metrics: (id) => api.get(`/tenants/${id}/metrics`),
  readiness: (id) => api.get(`/tenants/${id}/readiness`),
  tenantsSetup: () => api.get('/tenants-setup'),
  diagnoseWhatsapp: (id) => api.post(`/tenants/${id}/diagnostics/whatsapp`),
  wahaDevices: () => api.get('/waha-devices'),
  wahaScanLink: (id) => api.post(`/tenants/${id}/whatsapp/scan-link`),
  wahaSession: (id) => api.get(`/tenants/${id}/whatsapp/session`),
  wahaQr: (id) => api.get(`/tenants/${id}/whatsapp/qr`),
  wahaStart: (id, action = 'start') => api.post(`/tenants/${id}/whatsapp/session`, { action }),
  operations: (id, paging) => api.get(`/tenants/${id}/operations${pageQuery(paging)}`),
  resolveEvent: (id, event) => api.post(`/tenants/${id}/operations/${encodeURIComponent(event)}/resolve`),
  retryJob: (id, job) => api.post(`/tenants/${id}/jobs/${encodeURIComponent(job)}/retry`),
  retryOutbound: (id, outbound) => api.post(`/tenants/${id}/outbound/${encodeURIComponent(outbound)}/retry`),
  updateLead: (id, lead, body) => api.patch(`/tenants/${id}/leads/${lead}`, body),
  betaRequests: (paging, status = '') =>
    api.get(`/beta-requests${pageQuery(paging, status ? `status=${encodeURIComponent(status)}` : '')}`),
  /** @param {{status?: string, notes?: string}} patch */
  updateBetaRequest: (id, patch) => api.patch(`/beta-requests/${id}`, patch),
  exportLeads: (id) => `/api/tenants/${id}/leads.csv`,
};
