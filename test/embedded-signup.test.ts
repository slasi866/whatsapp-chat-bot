import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error Test-only Node SQLite bridge
import { createDatabase } from './db-harness.mjs';
import type { Env, Tenant } from '../src/types';
import worker from '../src/index';
import { getTenantById } from '../src/lib/tenants';

let db: ReturnType<typeof createDatabase>;
let env: Env;
let tenant: Tenant;

async function request(path: string, method = 'GET', body?: unknown) {
  return worker.fetch(
    new Request(`https://qa.test${path}`, {
      method,
      headers: {
        Authorization: 'Bearer admin',
        'Content-Type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    env,
    {} as ExecutionContext,
  );
}

beforeEach(async () => {
  db = createDatabase();
  const kv = new Map<string, string>();
  env = {
    DB: db,
    ENCRYPTION_KEY: btoa('a'.repeat(32)),
    ADMIN_API_KEY: 'admin',
    META_APP_SECRET: 'test-secret',
    META_VERIFY_TOKEN: 'test',
    META_APP_ID: 'env-app-id-123',
    META_CONFIG_ID: 'env-config-id-456',
    GRAPH_API_VERSION: 'v23.0',
    LLM_BASE_URL: 'https://model.test',
    DEFAULT_MODEL: 'pesat-flash',
    LLM_API_KEY: 'fixture',
    EMBEDDING_MODEL: 'fixture',
    CACHE: {
      get: async (key: string, type: string) =>
        type === 'json' ? JSON.parse(kv.get(key) ?? 'null') : kv.get(key),
      put: async (key: string, value: string) => {
        kv.set(key, value);
      },
      delete: async (key: string) => {
        kv.delete(key);
      },
    },
    AI: { run: vi.fn() },
    VECTORIZE: { upsert: vi.fn(), query: vi.fn(), deleteByIds: vi.fn() },
    INBOUND: { send: vi.fn() },
  } as unknown as Env;

  const result = await request('/api/tenants', 'POST', {
    name: 'Embedded Test',
    slug: 'embedded-test',
    persona: '',
  });
  expect(result.status).toBe(201);
  tenant = (await result.json() as { tenant: Tenant }).tenant;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  db.sqlite.close();
});

describe('Meta Embedded Signup and WhatsApp Connection Flow', () => {
  it('reads default meta config from environment', async () => {
    const res = await request('/api/meta-config');
    expect(res.status).toBe(200);
    const data = await res.json() as { meta_app_id: string; meta_config_id: string; embedded_signup_ready: boolean };
    expect(data.meta_app_id).toBe('env-app-id-123');
    expect(data.meta_config_id).toBe('env-config-id-456');
    expect(data.embedded_signup_ready).toBe(true);
  });

  it('updates meta configuration from platform settings', async () => {
    const patchRes = await request('/api/platform/settings', 'PATCH', {
      meta_app_id: 'custom-app-789',
      meta_config_id: 'custom-config-012',
    });
    expect(patchRes.status).toBe(200);

    const configRes = await request('/api/platform/meta-config');
    expect(configRes.status).toBe(200);
    const config = await configRes.json() as { meta_app_id: string; meta_config_id: string; embedded_signup_ready: boolean };
    expect(config.meta_app_id).toBe('custom-app-789');
    expect(config.meta_config_id).toBe('custom-config-012');
  });

  it('connects WhatsApp directly with access token, phone_number_id, and waba_id', async () => {
    const connectRes = await request(`/api/tenants/${tenant.id}/whatsapp/embedded-signup`, 'POST', {
      access_token: 'EAAG_direct_token_test',
      phone_number_id: '9988776655',
      waba_id: 'waba_112233',
    });
    expect(connectRes.status).toBe(200);
    const data = await connectRes.json() as { ok: boolean; tenant: Tenant; message: string };
    expect(data.ok).toBe(true);
    expect(data.tenant.wa_phone_number_id).toBe('9988776655');
    expect(data.tenant.wa_business_id).toBe('waba_112233');

    // Verify in DB directly
    const stored = await getTenantById(env, tenant.id);
    expect(stored?.wa_phone_number_id).toBe('9988776655');
    expect(stored?.wa_business_id).toBe('waba_112233');
    expect(stored?.wa_token_enc).toBeTruthy();
  });

  it('exchanges authorization code via Meta Graph API and subscribes webhook', async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const urlStr = String(url);
      if (urlStr.includes('/oauth/access_token')) {
        return Response.json({ access_token: 'EAA_exchanged_token_from_meta' });
      }
      if (urlStr.includes('/subscribed_apps')) {
        return Response.json({ success: true });
      }
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);

    const connectRes = await request(`/api/tenants/${tenant.id}/whatsapp/embedded-signup`, 'POST', {
      code: 'auth_code_from_facebook_popup',
      phone_number_id: '8877665544',
      waba_id: 'waba_998877',
    });

    expect(connectRes.status).toBe(200);
    const data = await connectRes.json() as { ok: boolean; tenant: Tenant };
    expect(data.ok).toBe(true);
    expect(data.tenant.wa_phone_number_id).toBe('8877665544');
    expect(data.tenant.wa_business_id).toBe('waba_998877');

    // Verify Graph API was called to exchange code
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/oauth/access_token'));
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/waba_998877/subscribed_apps'), expect.any(Object));
  });

  it('disconnects WhatsApp connection and resets credentials', async () => {
    // First connect
    await request(`/api/tenants/${tenant.id}/whatsapp/embedded-signup`, 'POST', {
      access_token: 'EAAG_temp_token',
      phone_number_id: '5544332211',
      waba_id: 'waba_5544',
    });

    // Then disconnect
    const disRes = await request(`/api/tenants/${tenant.id}/whatsapp/disconnect`, 'POST');
    expect(disRes.status).toBe(200);
    const data = await disRes.json() as { ok: boolean; tenant: Tenant };
    expect(data.ok).toBe(true);
    expect(data.tenant.wa_phone_number_id).toBeNull();
    expect(data.tenant.wa_business_id).toBeNull();

    const stored = await getTenantById(env, tenant.id);
    expect(stored?.wa_phone_number_id).toBeNull();
    expect(stored?.wa_token_enc).toBeNull();
  });
});
