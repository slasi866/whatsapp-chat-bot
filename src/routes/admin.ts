import { Hono } from 'hono';
import type { Env, Tenant } from '../types';
import { type AuthVars, authenticate, requireAdmin, requireTenantAccess } from '../middleware/auth';
import { encryptSecret, generateApiKey, sha256Hex } from '../lib/crypto';
import { newId, nowSeconds } from '../lib/ids';
import {
  RESTORE_WINDOW_DAYS,
  restoreTenant,
  softDeleteTenant,
  getTenantById,
  getTenantToken,
  invalidateTenantCache,
  publicTenant,
  resolveLlmConfig,
} from '../lib/tenants';
import { deleteDocument, finalizeDocuments, getDocument, ingestDocument, retrieve } from '../lib/rag';
import { getDailyUsage, getMonthlyUsage, recordTokens, recordPlatformDiagnostic } from '../lib/usage';
import { complete, parseToolArguments } from '../lib/llm';
import { type LlmConfig, PROVIDERS, PROVIDER_IDS } from '../lib/providers';
import { getMetaPlatformConfig, platformProviderId, publicPlatformLlm, publicPlatformSettings, resolvePlatformLlm, savePlatformLlm, savePlatformSettings } from '../lib/platform';
import { commercialChanges, recordAudit } from '../lib/audit';
import { simulateAdvisor, simulateReply } from '../lib/sandbox';
import { appendMessage, setConversationStatus } from '../lib/conversations';
import { createWhatsAppClient, isWithinServiceWindow } from '../lib/whatsapp';
import { channelReady } from '../lib/channel';
import type { Conversation } from '../types';
import { dispatchOutbound, queueReply, type Outbound } from '../lib/outbox';
import { recordEvent } from '../lib/operations';
import operations from './operations';
import { wahaConfig } from '../lib/waha';
import { runHermesLearning, runKbChatbot } from '../lib/hermes';
import { chatUrlOnboarding, onboardAdminFromUrl, startUrlOnboarding } from '../lib/onboarding';

const admin = new Hono<{ Bindings: Env; Variables: AuthVars }>();

/**
 * Auth is mounted on the paths that exist rather than on everything. Mounting
 * it on '*' meant a typo in a URL came back as 401, sending an integrator
 * hunting for a credential problem when the real fault was the path.
 */
admin.use('/me', authenticate);
admin.use('/tenants', authenticate);
admin.use('/tenants-setup', authenticate);
admin.use('/waha-devices', authenticate);
admin.use('/tenants/*', authenticate);
admin.use('/diagnostics/*', authenticate);
admin.use('/providers', authenticate);
admin.use('/platform/*', authenticate);
admin.use('/audit', authenticate);
admin.use('/billing/*', authenticate);
admin.use('/beta-requests', authenticate);
admin.use('/beta-requests/*', authenticate);

/** Clamped paging. Callers that send nothing keep the previous behaviour. */
function paging(c: { req: { query: (key: string) => string | undefined } }, fallback: number, max: number) {
  const limit = Math.floor(Math.min(max, Math.max(1, Number(c.req.query('limit')) || fallback)));
  const parsedOffset = Number(c.req.query('offset'));
  const offset = Number.isFinite(parsedOffset) ? Math.max(0, Math.floor(parsedOffset)) : 0;
  // One extra row is fetched so "is there more" needs no second count query.
  return { limit, offset, probe: limit + 1 };
}

function page<T>(rows: T[], limit: number, offset: number) {
  const hasMore = rows.length > limit;
  return {
    items: hasMore ? rows.slice(0, limit) : rows,
    has_more: hasMore,
    next_offset: hasMore ? offset + limit : null,
  };
}

const PLANS: Record<string, number> = { trial: 100, starter: 1000, pro: 5000, enterprise: 50000, growth: 5000, scale: 25000 };

/** Models the platform will actually route to. */
const MODELS = new Set(['pesat-flash', 'pesat-pro', 'pesat-lite']);

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const PHONE_PATTERN = /^[0-9]{8,20}$/;

/**
 * Field length ceilings. Without these a 5000-character company name reaches
 * both the system prompt on every reply and every table cell in the console.
 */
const MAX = {
  name: 120,
  slug: 48,
  persona: 4000,
  greeting: 600,
  fallback_message: 600,
  business_hours: 500,
  wa_phone_number_id: 64,
  wa_business_id: 64,
  model: 64,
  language: 8,
  llm_provider: 24,
  llm_base_url: 300,
} as const;

/** WhatsApp caps a free-form message at 4096 characters. */
const MAX_REPLY_CHARS = 4096;

const MAX_QUOTA = 10_000_000;

/**
 * Observed delay before a freshly upserted vector becomes queryable in
 * Vectorize. Measured at 26 to 41 seconds on the free plan.
 */
const INDEX_LAG_SECONDS = 45;

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * WhatsApp wants a bare international number. People type "+62 812-3456" or
 * "0812 3456", so accept those shapes and normalise rather than rejecting and
 * generating a support ticket. A leading zero is read as the Indonesian
 * trunk prefix.
 */
function normalizePhone(value: unknown): string | null {
  const raw = str(value);
  if (raw === null) return null;
  const digits = raw.replace(/[^0-9]/g, '');
  if (!digits) return '';
  return digits.startsWith('0') ? `62${digits.slice(1)}` : digits;
}

/**
 * Validates the fields a caller supplied. Returns a message naming the first
 * offending field, or null when everything checks out. Invalid values are
 * rejected outright rather than silently dropped, which previously made a
 * typo look like "no editable fields supplied".
 */
function validateTenantFields(
  body: Record<string, unknown>,
  platformProvider = 'pesat',
): string | null {
  if ('name' in body && !str(body.name)) return 'Nama company wajib diisi.';
  if ('language' in body && !['id', 'en', 'ms', 'jv'].includes(String(body.language))) return 'Pilih bahasa yang tersedia.';
  if ('persona' in body && typeof body.persona !== 'string') return 'Persona harus berupa teks.';
  const phoneId = str(body.wa_phone_number_id);
  if (phoneId && !/^\d{5,64}$/.test(phoneId)) return 'Phone number ID harus berupa angka dari Meta, bukan nomor telepon atau nama.';
  for (const field of ['monthly_revenue','input_cost_per_million','output_cost_per_million','embedding_cost_per_million']) {
    if (field in body && body[field] !== null && (typeof body[field] !== 'number' || !Number.isFinite(body[field]) || Number(body[field]) < 0)) return `${field} harus angka nol atau positif.`;
  }
  if (str(body.escalation_template) && !/^[a-z0-9_]{1,100}$/.test(String(body.escalation_template))) return 'Nama template hanya huruf kecil, angka, dan underscore.';
  for (const [field, limit] of Object.entries(MAX)) {
    const value = body[field];
    if (typeof value === 'string' && value.trim().length > limit) {
      return `${field} melebihi ${limit} karakter`;
    }
  }

  const slug = str(body.slug);
  if (slug && !SLUG_PATTERN.test(slug)) {
    return 'slug hanya boleh huruf kecil, angka, dan tanda hubung';
  }

  if ('plan' in body) {
    const plan = str(body.plan);
    if (!plan || !(plan in PLANS)) return `plan harus salah satu dari ${Object.keys(PLANS).join(', ')}`;
  }

  // Model names are only checked against a list for the platform's own
  // provider. Once a tenant points at OpenAI, DeepSeek or Anthropic, the valid
  // names are the vendor's and change without us, so a whitelist here would
  // only block working configurations.
  if ('model' in body) {
    const model = str(body.model);
    const provider = 'llm_provider' in body ? str(body.llm_provider) : null;
    // Only meaningful while the platform still runs on its own router; once an
    // admin points the platform at a vendor, that vendor names the models.
    const usesPlatformRouter = (!provider || provider === 'pesat') && platformProvider === 'pesat';
    if (model && usesPlatformRouter && !MODELS.has(model)) {
      return `untuk provider PesatRouter, model harus salah satu dari ${[...MODELS].join(', ')}`;
    }
    if (model && !/^[a-zA-Z0-9._:@/-]{1,64}$/.test(model)) {
      return 'model hanya boleh huruf, angka, dan tanda . _ : @ / -';
    }
  }

  if ('status' in body && body.status !== 'active' && body.status !== 'suspended') {
    return 'status harus active atau suspended';
  }

  if ('objective' in body && body.objective !== 'penjualan' && body.objective !== 'layanan') {
    return 'objective harus penjualan atau layanan';
  }

  if ('channel' in body && !['cloud', 'waha'].includes(String(body.channel))) {
    return 'channel harus cloud atau waha';
  }
  if (str(body.waha_base_url) && !/^https?:\/\/[^\s]+$/.test(str(body.waha_base_url) as string)) {
    return 'waha_base_url harus URL http atau https';
  }
  if ('bot_mode' in body && body.bot_mode !== 'knowledge' && body.bot_mode !== 'advisor') {
    return 'bot_mode harus knowledge atau advisor';
  }

  if ('llm_provider' in body) {
    const provider = str(body.llm_provider);
    if (provider && !PROVIDER_IDS.has(provider)) {
      return `llm_provider harus salah satu dari ${[...PROVIDER_IDS].join(', ')}`;
    }
    // A custom endpoint has no built-in URL, so one has to be supplied.
    if (provider === 'custom' && !str(body.llm_base_url)) {
      return 'provider custom butuh llm_base_url';
    }
  }

  const baseUrl = str(body.llm_base_url);
  if (baseUrl && !/^https:\/\/[^\s]+$/.test(baseUrl)) {
    return 'llm_base_url harus URL https';
  }

  if ('monthly_quota' in body) {
    const quota = body.monthly_quota;
    // A quota of zero reads like "unlimited" but means the bot answers nobody,
    // so the floor is one message rather than none.
    if (typeof quota !== 'number' || !Number.isInteger(quota) || quota < 1 || quota > MAX_QUOTA) {
      return `monthly_quota harus bilangan bulat antara 1 dan ${MAX_QUOTA}`;
    }
  }

  const escalation = normalizePhone(body.escalation_number);
  if (str(body.escalation_number) && (!escalation || !PHONE_PATTERN.test(escalation))) {
    return 'escalation_number harus berisi 8 sampai 20 digit angka';
  }

  if ('business_hours' in body && str(body.business_hours)) {
    try {
      JSON.parse(str(body.business_hours) as string);
    } catch {
      return 'business_hours harus JSON yang valid';
    }
  }

  return null;
}

/** Loads the tenant named in the path, after requireTenantAccess has run. */
async function loadTenant(env: Env, tenantId: string): Promise<Tenant | null> {
  return getTenantById(env, tenantId);
}

// --- Session -------------------------------------------------------------

/**
 * Tells the dashboard which panel to draw. A tenant key holder has no way to
 * learn its own tenant id otherwise, so this is what makes a single frontend
 * work for both the platform owner and a client.
 */
admin.get('/me', async (c) => {
  const role = c.get('role');
  if (role === 'admin') return c.json({ role, tenant: null, version: c.env.CF_VERSION_METADATA?.id ?? c.env.BUILD_VERSION ?? 'local-beta', schema: 5 });
  const tenant = c.get('tenant');
  return c.json({ role, tenant: tenant ? publicTenant(tenant) : null, version: c.env.CF_VERSION_METADATA?.id ?? c.env.BUILD_VERSION ?? 'local-beta', schema: 5 });
});

// --- Tenants -------------------------------------------------------------

admin.post('/tenants/onboard-from-url', requireAdmin, async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const websiteUrl = str(body.website_url);
  if (!websiteUrl) {
    return c.json({ error: 'Masukkan URL website bisnisnya terlebih dahulu.' }, 400);
  }
  try {
    const result = await onboardAdminFromUrl(c.env, websiteUrl, {
      name: str(body.name) ?? undefined,
      plan: str(body.plan) ?? undefined,
      channel: body.channel === 'cloud' ? 'cloud' : 'waha',
    });
    return c.json(result, 201);
  } catch (err) {
    console.error('onboard-from-url error:', err);
    return c.json({ error: `Gagal riset & buat bisnis: ${err instanceof Error ? err.message : String(err)}` }, 500);
  }
});

admin.post('/tenants', requireAdmin, async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const name = str(body.name);
  const slug = str(body.slug);
  if (!name || !slug) {
    return c.json({ error: 'Nama dan slug wajib diisi.' }, 400);
  }

  const invalid = validateTenantFields(body, await platformProviderId(c.env));
  if (invalid) return c.json({ error: invalid }, 400);

  if (str(body.llm_provider) && body.llm_provider !== 'pesat' &&
      (!str(body.llm_api_key) || !str(body.model))) {
    return c.json({ error: 'Provider eksternal membutuhkan API key sendiri dan nama model.' }, 400);
  }

  const plan = str(body.plan) ?? 'starter';
  const quota = typeof body.monthly_quota === 'number' ? body.monthly_quota : PLANS[plan] ?? 1000;

  const accessToken = str(body.wa_access_token);
  const tokenEnc = accessToken ? await encryptSecret(accessToken, c.env.ENCRYPTION_KEY) : null;

  // A tenant may bring its own model key, in which case it pays its own
  // inference bill. Encrypted with the same platform key as the WhatsApp token.
  const llmKey = str(body.llm_api_key);
  const llmKeyEnc = llmKey ? await encryptSecret(llmKey, c.env.ENCRYPTION_KEY) : null;

  // Returned once, never recoverable afterwards.
  const apiKey = generateApiKey();
  const id = newId('tnt');
  const at = nowSeconds();

  try {
    await c.env.DB.prepare(
      `INSERT INTO tenants (id, name, slug, wa_phone_number_id, wa_business_id, wa_token_enc,
         api_key_hash, status, plan, monthly_quota, model, persona, language, greeting,
         fallback_message, escalation_number, business_hours,
         llm_provider, llm_base_url, llm_key_enc, objective, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        name,
        slug,
        str(body.wa_phone_number_id),
        str(body.wa_business_id),
        tokenEnc,
        await sha256Hex(apiKey),
        plan,
        quota,
        str(body.model),
        str(body.persona) ?? '',
        str(body.language) ?? 'id',
        str(body.greeting),
        str(body.fallback_message),
        normalizePhone(body.escalation_number),
        str(body.business_hours),
        str(body.llm_provider),
        str(body.llm_base_url),
        llmKeyEnc,
        str(body.objective) ?? 'penjualan',
        at,
        at,
      )
      .run();
  } catch (error) {
    const message = String(error);
    if (message.includes('UNIQUE')) {
      return c.json({ error: 'Slug atau phone number ID sudah dipakai company lain.' }, 409);
    }
    throw error;
  }

  const tenant = await getTenantById(c.env, id);
  return c.json({ tenant: tenant && publicTenant(tenant), api_key: apiKey }, 201);
});

admin.get('/tenants', requireAdmin, async (c) => {
  const { limit, offset, probe } = paging(c, 50, 200);
  const query = `%${(c.req.query('q') ?? '').trim()}%`;
  // The trash is a separate view rather than a mixed list, so a restored
  // tenant is never confused with a live one.
  const trash = c.req.query('deleted') === '1';
  const scope = trash ? 'deleted_at IS NOT NULL' : 'deleted_at IS NULL';

  const result = await c.env.DB.prepare(
    `SELECT * FROM tenants WHERE ${scope} AND (name LIKE ? OR slug LIKE ?) ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
  )
    .bind(query, query, probe, offset)
    .all<Tenant>();
  const { items, has_more, next_offset } = page(result.results, limit, offset);

  // Messages used this calendar month, so the console can show which clients
  // are about to go silent rather than only what they bought.
  const month = new Date(); month.setUTCDate(1); month.setUTCHours(0, 0, 0, 0);
  const used = await c.env.DB.prepare(
    'SELECT tenant_id, COALESCE(SUM(messages), 0) AS used FROM usage_daily WHERE day >= ? GROUP BY tenant_id',
  ).bind(month.toISOString().slice(0, 10)).all<{ tenant_id: string; used: number }>();
  const usedBy = new Map((used.results ?? []).map((row) => [row.tenant_id, Number(row.used)]));

  const totals = await c.env.DB.prepare(`SELECT COUNT(*) AS total, SUM(status = 'active') AS active,
    SUM(wa_verified_at IS NOT NULL) AS verified, COALESCE(SUM(monthly_quota), 0) AS quota
    FROM tenants WHERE deleted_at IS NULL AND (name LIKE ? OR slug LIKE ?)`)
    .bind(query, query).first();
  const deleted = await c.env.DB.prepare('SELECT COUNT(*) AS deleted FROM tenants WHERE deleted_at IS NOT NULL')
    .first<{ deleted: number }>();

  return c.json({
    tenants: items.map((tenant) => ({
      ...publicTenant(tenant),
      used_this_month: usedBy.get(tenant.id) ?? 0,
      restore_window_days: RESTORE_WINDOW_DAYS,
    })),
    has_more,
    next_offset,
    ...totals,
    deleted_count: Number(deleted?.deleted ?? 0),
  });
});

admin.get('/tenants/:tenantId', requireTenantAccess, async (c) => {
  const tenant = await loadTenant(c.env, c.req.param('tenantId'));
  if (!tenant) return c.json({ error: 'Data tidak ditemukan.' }, 404);
  const usage = await getMonthlyUsage(c.env, tenant.id);
  return c.json({ tenant: publicTenant(tenant), usage_this_month: usage });
});

const EDITABLE = [
  'name',
  'model',
  'persona',
  'language',
  'greeting',
  'fallback_message',
  'escalation_number',
  'business_hours',
  'wa_phone_number_id',
  'wa_business_id',
  'llm_provider',
  'llm_base_url',
  'objective',
  'bot_mode',
  'channel',
  'waha_base_url',
  'waha_session',
  'escalation_template',
  'escalation_template_language',
] as const;

admin.patch('/tenants/:tenantId', requireTenantAccess, async (c) => {
  const tenant = await loadTenant(c.env, c.req.param('tenantId'));
  if (!tenant) return c.json({ error: 'Data tidak ditemukan.' }, 404);

  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));

  const invalid = validateTenantFields({
    ...body,
    llm_provider: 'llm_provider' in body ? body.llm_provider : tenant.llm_provider,
    llm_base_url: 'llm_base_url' in body ? body.llm_base_url : tenant.llm_base_url,
  }, await platformProviderId(c.env));
  if (invalid) return c.json({ error: invalid }, 400);

  if (['llm_provider', 'llm_api_key', 'model', 'llm_base_url'].some((key) => key in body)) {
    const provider = ('llm_provider' in body ? str(body.llm_provider) : tenant.llm_provider) ?? 'pesat';
    const model = 'model' in body ? str(body.model) : tenant.model;
    const hasKey = 'llm_api_key' in body ? Boolean(str(body.llm_api_key)) : Boolean(tenant.llm_key_enc);
    if (provider !== 'pesat' && (!model || !hasKey)) {
      return c.json({ error: 'Provider eksternal membutuhkan API key sendiri dan nama model.' }, 400);
    }
    if (provider !== 'pesat' && provider !== (tenant.llm_provider ?? 'pesat') && tenant.llm_key_enc && !str(body.llm_api_key)) {
      return c.json({ error: 'Saat mengganti provider, masukkan API key untuk provider yang baru.' }, 400);
    }
  }

  // Commercial fields are admin-only, so a tenant sending them gets told why
  // rather than the misleading "no editable fields supplied".
  //
  // The engine fields are admin-only for a sharper reason: the stored WAHA key
  // is sent as X-Api-Key to whatever base URL the tenant row names. A tenant
  // allowed to rewrite that address could point it at a host they control and
  // be handed the key that sends as every tenant on our server.
  if (c.get('role') !== 'admin') {
    const forbidden = ['plan', 'monthly_quota', 'status', 'monthly_revenue','input_cost_per_million','output_cost_per_million','embedding_cost_per_million','channel','waha_base_url','waha_session','waha_api_key'].filter((field) => field in body);
    if (forbidden.length) {
      return c.json(
        { error: `${forbidden.join(', ')} hanya bisa diubah oleh admin platform` },
        403,
      );
    }
  }

  const sets: string[] = [];
  const values: unknown[] = [];

  for (const field of EDITABLE) {
    if (field in body) {
      sets.push(`${field} = ?`);
      values.push(
        field === 'persona' ? String(body[field]).trim() : field === 'escalation_number' ? normalizePhone(body[field]) : str(body[field]),
      );
    }
  }
  if (str(body.wa_access_token)) {
    sets.push('wa_token_enc = ?');
    values.push(await encryptSecret(str(body.wa_access_token) as string, c.env.ENCRYPTION_KEY));
  }
  // WAHA needs its own key, and an unguessable path token for its webhook,
  // since WAHA signs nothing. The token is minted the first time the channel
  // is switched on and then left alone, so the URL a client pasted keeps working.
  if ('waha_api_key' in body) {
    const supplied = str(body.waha_api_key);
    sets.push('waha_key_enc = ?');
    values.push(supplied ? await encryptSecret(supplied, c.env.ENCRYPTION_KEY) : null);
  }
  if (str(body.channel) === 'waha' && !tenant.waha_hook_token) {
    sets.push('waha_hook_token = ?');
    values.push(crypto.randomUUID().replace(/-/g, ''));
  }
  // Only needed when the number lives in the client's own Meta app; an empty
  // string clears it and sends the tenant back to the platform App Secret.
  if ('wa_app_secret' in body) {
    const supplied = str(body.wa_app_secret);
    sets.push('wa_app_secret_enc = ?');
    values.push(supplied ? await encryptSecret(supplied, c.env.ENCRYPTION_KEY) : null);
  }
  if ('llm_api_key' in body) {
    const supplied = str(body.llm_api_key);
    sets.push('llm_key_enc = ?');
    // An explicitly empty value clears the key and returns the tenant to the
    // platform credentials, which is the only way to undo "bring your own key".
    values.push(supplied ? await encryptSecret(supplied, c.env.ENCRYPTION_KEY) : null);
  }
  // Plan, quota, and status are commercial settings, so tenants cannot edit them.
  if (c.get('role') === 'admin') {
    for (const field of ['monthly_revenue','input_cost_per_million','output_cost_per_million','embedding_cost_per_million']) {
      if (field in body) { sets.push(`${field} = ?`); values.push(body[field]); }
    }
    if (str(body.plan)) {
      sets.push('plan = ?');
      values.push(str(body.plan));
      if (!('monthly_quota' in body) && body.plan !== tenant.plan) {
        sets.push('monthly_quota = ?'); values.push(PLANS[String(body.plan)]);
      }
    }
    if (typeof body.monthly_quota === 'number') {
      sets.push('monthly_quota = ?');
      values.push(body.monthly_quota);
    }
    if (body.status === 'active' || body.status === 'suspended') {
      sets.push('status = ?');
      values.push(body.status);
    }
  }

  if (sets.length === 0) return c.json({ error: 'No editable fields supplied' }, 400);
  if (str(body.wa_access_token) || ('wa_phone_number_id' in body && str(body.wa_phone_number_id) !== tenant.wa_phone_number_id)) {
    sets.push('wa_verified_at = NULL', 'wa_test_received_at = NULL');
  }
  if (['llm_provider', 'model', 'llm_base_url'].some((key) => key in body && str(body[key]) !== (tenant as unknown as Record<string, unknown>)[key]) || 'llm_api_key' in body) {
    sets.push('provider_verified_at = NULL');
  }

  sets.push('updated_at = ?');
  values.push(nowSeconds(), tenant.id);

  try {
    await c.env.DB.prepare(`UPDATE tenants SET ${sets.join(', ')} WHERE id = ?`).bind(...values).run();
  } catch (error) {
    if (String(error).includes('UNIQUE')) return c.json({ error: 'Phone number ID sudah digunakan tenant lain.' }, 409);
    throw error;
  }
  await invalidateTenantCache(c.env, tenant);

  // Only the fields that decide what a client pays or whether the bot answers
  // are worth a history entry; ordinary copy edits are not.
  const changes = commercialChanges(tenant as unknown as Record<string, unknown>, body);
  if (Object.keys(changes).length) {
    await recordAudit(c.env, c.get('role'), 'tenant.plan', {
      tenantId: tenant.id, target: tenant.slug, detail: changes,
    });
  }

  const updated = await getTenantById(c.env, tenant.id);
  return c.json({ tenant: updated && publicTenant(updated) });
});

admin.post('/tenants/:tenantId/whatsapp/embedded-signup', requireTenantAccess, async (c) => {
  const tenant = await loadTenant(c.env, c.req.param('tenantId'));
  if (!tenant) return c.json({ error: 'Data tidak ditemukan.' }, 404);

  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const code = str(body.code);
  const directToken = str(body.access_token);
  const phoneNumberId = str(body.phone_number_id);
  const wabaId = str(body.waba_id);

  if (!phoneNumberId) {
    return c.json({ error: 'Phone number ID dari WhatsApp tidak ditemukan.' }, 400);
  }

  let finalAccessToken = directToken;

  if (code) {
    const metaConfig = await getMetaPlatformConfig(c.env);
    const appId = metaConfig.meta_app_id || c.env.META_APP_ID;
    const appSecret = c.env.META_APP_SECRET;

    if (!appId || !appSecret) {
      return c.json({ error: 'Meta App ID atau App Secret belum dikonfigurasi pada platform.' }, 400);
    }

    try {
      const graphVer = c.env.GRAPH_API_VERSION || 'v23.0';
      const tokenUrl = `https://graph.facebook.com/${graphVer}/oauth/access_token?client_id=${encodeURIComponent(appId)}&client_secret=${encodeURIComponent(appSecret)}&code=${encodeURIComponent(code)}`;
      const tokenResp = await fetch(tokenUrl);
      if (!tokenResp.ok) {
        const errText = await tokenResp.text();
        console.error('Meta OAuth code exchange error:', errText);
        return c.json({ error: `Gagal menukar kode otorisasi Meta: ${tokenResp.status}` }, 400);
      }
      const tokenData = await tokenResp.json<{ access_token?: string }>();
      if (!tokenData.access_token) {
        return c.json({ error: 'Respon Meta tidak memuat access token.' }, 400);
      }
      finalAccessToken = tokenData.access_token;
    } catch (err) {
      console.error('Meta OAuth request error:', err);
      return c.json({ error: `Koneksi ke Meta Graph API gagal: ${String(err)}` }, 502);
    }
  }

  if (!finalAccessToken) {
    return c.json({ error: 'Access token WhatsApp tidak tersedia dari hasil login.' }, 400);
  }

  if (wabaId && finalAccessToken) {
    try {
      const graphVer = c.env.GRAPH_API_VERSION || 'v23.0';
      const subUrl = `https://graph.facebook.com/${graphVer}/${encodeURIComponent(wabaId)}/subscribed_apps`;
      const subResp = await fetch(subUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${finalAccessToken}`,
          'Content-Type': 'application/json',
        },
      });
      if (!subResp.ok) {
        console.warn('WABA subscribed_apps warning:', await subResp.text());
      }
    } catch (err) {
      console.warn('WABA subscribed_apps fetch failed:', err);
    }
  }

  const tokenEnc = await encryptSecret(finalAccessToken, c.env.ENCRYPTION_KEY);
  const at = nowSeconds();

  try {
    await c.env.DB.prepare(
      `UPDATE tenants
       SET wa_phone_number_id = ?,
           wa_business_id = ?,
           wa_token_enc = ?,
           wa_config_checked_at = ?,
           updated_at = ?
       WHERE id = ?`
    )
      .bind(phoneNumberId, wabaId, tokenEnc, at, at, tenant.id)
      .run();
  } catch (err) {
    if (String(err).includes('UNIQUE')) {
      return c.json({ error: 'Phone number ID ini sudah terhubung ke tenant lain.' }, 409);
    }
    throw err;
  }

  await invalidateTenantCache(c.env, tenant);
  await recordAudit(c.env, c.get('role'), 'tenant.whatsapp_embedded', {
    tenantId: tenant.id,
    target: tenant.slug,
    detail: { phone_number_id: phoneNumberId, waba_id: wabaId },
  });

  const updated = await getTenantById(c.env, tenant.id);
  return c.json({
    ok: true,
    tenant: updated && publicTenant(updated),
    message: 'WhatsApp berhasil terhubung via Meta Embedded Signup.',
  });
});

admin.post('/tenants/:tenantId/whatsapp/disconnect', requireTenantAccess, async (c) => {
  const tenant = await loadTenant(c.env, c.req.param('tenantId'));
  if (!tenant) return c.json({ error: 'Data tidak ditemukan.' }, 404);

  const at = nowSeconds();
  await c.env.DB.prepare(
    `UPDATE tenants
     SET wa_phone_number_id = NULL,
         wa_business_id = NULL,
         wa_token_enc = NULL,
         wa_verified_at = NULL,
         wa_config_checked_at = NULL,
         updated_at = ?
     WHERE id = ?`
  )
    .bind(at, tenant.id)
    .run();

  await invalidateTenantCache(c.env, tenant);
  await recordAudit(c.env, c.get('role'), 'tenant.whatsapp_disconnect', {
    tenantId: tenant.id,
    target: tenant.slug,
  });

  const updated = await getTenantById(c.env, tenant.id);
  return c.json({
    ok: true,
    tenant: updated && publicTenant(updated),
    message: 'Sambungan WhatsApp berhasil diputuskan.',
  });
});

admin.post('/tenants/:tenantId/rotate-key', requireAdmin, async (c) => {
  const tenant = await loadTenant(c.env, c.req.param('tenantId'));
  if (!tenant) return c.json({ error: 'Data tidak ditemukan.' }, 404);

  const apiKey = generateApiKey();
  await c.env.DB.prepare('UPDATE tenants SET api_key_hash = ?, updated_at = ? WHERE id = ?')
    .bind(await sha256Hex(apiKey), nowSeconds(), tenant.id)
    .run();
  await invalidateTenantCache(c.env, tenant);
  await recordAudit(c.env, c.get('role'), 'tenant.key_rotate', { tenantId: tenant.id, target: tenant.slug });
  return c.json({ api_key: apiKey });
});

/**
 * Deletion is a tombstone, not a DELETE.
 *
 * The caller must type the slug back, which is the difference between a
 * misclick and an intention, and the row survives for the restore window so
 * even an intentional mistake is recoverable. The bot stops immediately:
 * webhook routing and API keys both filter on deleted_at.
 */
admin.delete('/tenants/:tenantId', requireAdmin, async (c) => {
  const tenant = await loadTenant(c.env, c.req.param('tenantId'));
  if (!tenant) return c.json({ error: 'Tenant tidak ditemukan.' }, 404);

  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const confirm = str(body.confirm) ?? c.req.query('confirm');
  if (confirm !== tenant.slug) {
    return c.json({ error: `Ketik slug tenant (${tenant.slug}) untuk mengonfirmasi penghapusan.` }, 400);
  }
  if (tenant.deleted_at) return c.json({ error: 'Tenant sudah dihapus.' }, 409);

  await softDeleteTenant(c.env, tenant);
  await recordAudit(c.env, c.get('role'), 'tenant.delete', {
    tenantId: tenant.id, target: tenant.slug, detail: { restore_until_days: RESTORE_WINDOW_DAYS },
  });
  return c.json({ deleted: true, restore_window_days: RESTORE_WINDOW_DAYS });
});

admin.post('/tenants/:tenantId/restore', requireAdmin, async (c) => {
  const tenant = await loadTenant(c.env, c.req.param('tenantId'));
  if (!tenant) return c.json({ error: 'Tenant tidak ditemukan.' }, 404);
  if (!tenant.deleted_at) return c.json({ error: 'Tenant ini tidak sedang terhapus.' }, 409);

  await restoreTenant(c.env, tenant);
  await recordAudit(c.env, c.get('role'), 'tenant.restore', { tenantId: tenant.id, target: tenant.slug });
  const updated = await getTenantById(c.env, tenant.id);
  return c.json({ tenant: updated && publicTenant(updated) });
});

/** Append-only history of destructive and commercial changes. */
admin.get('/audit', requireAdmin, async (c) => {
  const { limit, offset, probe } = paging(c, 50, 200);
  const tenantId = c.req.query('tenant_id');
  const rows = tenantId
    ? await c.env.DB.prepare('SELECT * FROM audit_log WHERE tenant_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?')
        .bind(tenantId, probe, offset).all()
    : await c.env.DB.prepare('SELECT * FROM audit_log ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?')
        .bind(probe, offset).all();
  const { items, has_more, next_offset } = page(rows.results, limit, offset);
  return c.json({ entries: items, has_more, next_offset });
});

// --- Knowledge base ------------------------------------------------------

/**
 * A knowledge base document is a reference passage, not an archive. Past this
 * size one document dominates retrieval for every question and its embedding
 * bill is charged on every re-index.
 */
const MAX_DOCUMENT_CHARS = 60_000;
const LARGE_DOCUMENT_CHARS = 20_000;

admin.post('/tenants/:tenantId/documents', requireTenantAccess, async (c) => {
  const tenantId = c.req.param('tenantId');
  if (!(await loadTenant(c.env, tenantId))) return c.json({ error: 'Data tidak ditemukan.' }, 404);

  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const title = str(body.title);
  const content = str(body.content);
  if (!title || !content) return c.json({ error: 'Judul dan isi dokumen wajib diisi.' }, 400);
  if (title.length > 200) return c.json({ error: 'Judul dokumen maksimal 200 karakter.' }, 400);
  if (content.length > MAX_DOCUMENT_CHARS) {
    return c.json({
      error: `Isi dokumen maksimal ${MAX_DOCUMENT_CHARS.toLocaleString('id-ID')} karakter, sekarang ${content.length.toLocaleString('id-ID')}. `
        + 'Pecah menjadi beberapa dokumen per topik supaya jawaban bot tetap tepat sasaran.',
    }, 400);
  }

  const result = await ingestDocument(c.env, tenantId, title, content, str(body.source));
  return c.json(
    {
      ...result,
      // A document this size still indexes, but it will crowd out shorter,
      // sharper passages, so the console is told to say so.
      oversized: content.length > LARGE_DOCUMENT_CHARS,
      // Vectorize processes upserts asynchronously, measured at roughly half
      // a minute. Without saying so, a client tests retrieval immediately,
      // sees nothing, and concludes the upload failed.
      searchable_after_seconds: result.status === 'ready' ? 0 : INDEX_LAG_SECONDS,
    },
    result.deduplicated ? 200 : 201,
  );
});

/**
 * AI Auto-Research: user supplies a brand name, URL, or brief notes,
 * and the AI researches/synthesizes structured knowledge base documents automatically.
 */
admin.post('/tenants/:tenantId/documents/auto-research', requireTenantAccess, async (c) => {
  const tenantId = c.req.param('tenantId');
  const tenant = await loadTenant(c.env, tenantId);
  if (!tenant) return c.json({ error: 'Tenant tidak ditemukan.' }, 404);

  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const query = str(body.query)?.trim();
  const rawUrl = str(body.url)?.trim();
  if (!query && !rawUrl) {
    return c.json({ error: 'Masukkan nama brand, URL website, atau deskripsi bisnis untuk diriset.' }, 400);
  }

  // Extract URL from explicit field or search inside query
  const urlMatch = rawUrl || query?.match(/https?:\/\/[^\s]+/i)?.[0];
  let webSnippet = '';
  if (urlMatch) {
    try {
      const resp = await fetch(urlMatch, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) PesatBot/1.0' },
        signal: AbortSignal.timeout(10_000),
      });
      if (resp.ok) {
        const html = await resp.text();
        const text = html
          .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
          .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        webSnippet = text.slice(0, 12_000);
      }
    } catch (err) {
      console.warn('Auto-research website scrape failed:', err);
    }
  }

  const prompt = [
    'Anda adalah Konsultan Riset Bisnis dan Knowledge Base Specialist untuk platform WhatsApp AI Bot resmi.',
    'Tugas Anda adalah meriset dan menyusun 4 dokumen Knowledge Base terstruktur, komprehensif, dan siap pakai untuk bisnis berikut:',
    `Nama / Input Bisnis: ${query || urlMatch}`,
    webSnippet ? `Konten Ekstrak dari Website:\n${webSnippet}` : '',
    '',
    'Susun 4 dokumen berikut dalam Bahasa Indonesia yang profesional, ramah, dan faktual:',
    '1. "Profil Bisnis & Tentang Kami": Visi, deskripsi bisnis, keunggulan, target pelanggan, dan nilai utama.',
    '2. "Daftar Produk / Layanan & Estimasi Harga": Rincian produk/layanan, estimasi harga (atau kisaran harga wajar bila UMKM), keunggulan masing-masing varian.',
    '3. "Jam Operasional, Alamat & Pemesanan": Jadwal buka, lokasi/area layanan, tata cara pesan via WhatsApp, opsi pengiriman/dine-in/takeaway.',
    '4. "Tanya Jawab (FAQ) & Kebijakan": Pertanyaan yang sering ditanyakan pelanggan, metode pembayaran (Tunai/QRIS/Transfer), kebijakan garansi/retur/komplain.',
    '',
    'FORMAT OUTPUT WAJIB BERUPA JSON VALID (tanpa teks pembuka atau penutup di luar objek JSON):',
    '{',
    '  "suggested_persona": "1-2 paragraf ringkasan persona bot ramah untuk bisnis ini",',
    '  "suggested_greeting": "Kalimat sapaan WhatsApp resmi pertama untuk pelanggan",',
    '  "documents": [',
    '    { "title": "Profil Bisnis & Tentang Kami", "content": "..." },',
    '    { "title": "Daftar Produk / Layanan & Estimasi Harga", "content": "..." },',
    '    { "title": "Jam Operasional, Alamat & Pemesanan", "content": "..." },',
    '    { "title": "Tanya Jawab (FAQ) & Kebijakan", "content": "..." }',
    '  ]',
    '}',
  ].filter(Boolean).join('\n\n');

  try {
    const config = await resolveLlmConfig(c.env, tenant);
    const result = await complete(config, [{ role: 'system', content: prompt }], false, {
      maxTokens: 3000,
      temperature: 0.3,
    });

    let cleaned = result.text.trim();
    if (cleaned.startsWith('```')) {
      cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    }
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('AI tidak menghasilkan struktur JSON yang valid.');
    const parsed = JSON.parse(match[0]) as {
      suggested_persona?: string;
      suggested_greeting?: string;
      documents?: Array<{ title: string; content: string }>;
    };

    if (!Array.isArray(parsed.documents) || parsed.documents.length === 0) {
      throw new Error('AI tidak menghasilkan dokumen pengetahuan.');
    }

    const autoSave = body.auto_save !== false;
    const ingestedList = [];
    if (autoSave) {
      for (const doc of parsed.documents) {
        if (doc.title && doc.content) {
          const res = await ingestDocument(c.env, tenant.id, doc.title, doc.content, 'ai_research');
          ingestedList.push({
            id: res.documentId,
            title: doc.title,
            content: doc.content,
            chunk_count: res.chunkCount,
            status: res.status,
          });
        }
      }

      if (parsed.suggested_persona && (!tenant.persona || tenant.persona.trim() === '')) {
        await c.env.DB.prepare('UPDATE tenants SET persona = ?, updated_at = ? WHERE id = ?')
          .bind(parsed.suggested_persona, nowSeconds(), tenant.id).run();
      }
      if (parsed.suggested_greeting && (!tenant.greeting || tenant.greeting.trim() === '')) {
        await c.env.DB.prepare('UPDATE tenants SET greeting = ?, updated_at = ? WHERE id = ?')
          .bind(parsed.suggested_greeting, nowSeconds(), tenant.id).run();
      }
    }

    return c.json({
      success: true,
      query: query || urlMatch,
      documents: autoSave ? ingestedList : parsed.documents,
      suggested_persona: parsed.suggested_persona ?? null,
      suggested_greeting: parsed.suggested_greeting ?? null,
      auto_saved: autoSave,
    });
  } catch (err) {
    console.error('auto-research error:', err);
    return c.json({ error: `Gagal melakukan riset AI: ${err instanceof Error ? err.message : String(err)}` }, 500);
  }
});

/** Internal KB Chatbot: lets admins/users manage Knowledge Base & persona via chat. */
admin.post('/tenants/:tenantId/kb-chat', requireTenantAccess, async (c) => {
  const tenantId = c.req.param('tenantId');
  const tenant = await getTenantById(c.env, tenantId);
  if (!tenant) return c.json({ error: 'Tenant tidak ditemukan.' }, 404);
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const message = str(body.message);
  if (!message) return c.json({ error: 'Pesan tidak boleh kosong.' }, 400);
  const history = Array.isArray(body.history)
    ? body.history
        .filter((h): h is { role: 'user' | 'assistant'; content: string } =>
          typeof h === 'object' && h !== null && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string')
    : [];
  try {
    const result = await runKbChatbot(c.env, tenant, message, history);
    if (result.documents_changed || result.actions_applied.length > 0) {
      await invalidateTenantCache(c.env, tenant).catch(() => {});
      await recordAudit(c.env, c.get('role') ?? 'tenant', 'kb.chatbot', {
        tenantId,
        detail: { source: 'kb_chatbot', actions: result.actions_applied },
      });
    }
    return c.json(result);
  } catch (err) {
    console.error('kb-chat error:', err);
    return c.json({ error: `Gagal memproses asisten KB: ${err instanceof Error ? err.message : String(err)}` }, 500);
  }
});

/** Hermes Auto-Learn: synthesizes KB updates from repeated unanswered/agent-corrected chats. */
admin.post('/tenants/:tenantId/knowledge/hermes-learn', requireTenantAccess, async (c) => {
  const tenantId = c.req.param('tenantId');
  const tenant = await getTenantById(c.env, tenantId);
  if (!tenant) return c.json({ error: 'Tenant tidak ditemukan.' }, 404);
  try {
    const result = await runHermesLearning(c.env, tenant);
    if (result.learned.length > 0) {
      await recordAudit(c.env, c.get('role') ?? 'tenant', 'kb.hermes_learn', {
        tenantId,
        detail: { source: 'hermes_auto_learn', learned: result.learned },
      });
    }
    return c.json(result);
  } catch (err) {
    console.error('hermes-learn error:', err);
    return c.json({ error: `Hermes gagal menganalisa: ${err instanceof Error ? err.message : String(err)}` }, 500);
  }
});

/** UX-Expert URL-first onboarding: user gives website URL, AI interviews until ready. */
admin.post('/tenants/:tenantId/onboarding/start', requireTenantAccess, async (c) => {
  const tenantId = c.req.param('tenantId');
  const tenant = await getTenantById(c.env, tenantId);
  if (!tenant) return c.json({ error: 'Tenant tidak ditemukan.' }, 404);
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const websiteUrl = typeof body.website_url === 'string' ? body.website_url.trim() : (tenant.website_url ?? '');
  if (!websiteUrl) return c.json({ error: 'Masukkan URL website bisnis Anda terlebih dahulu.' }, 400);
  try {
    const result = await startUrlOnboarding(c.env, tenant, websiteUrl);
    return c.json(result);
  } catch (err) {
    console.error('onboarding start error:', err);
    return c.json({ error: `Gagal memulai onboarding: ${err instanceof Error ? err.message : String(err)}` }, 500);
  }
});

admin.post('/tenants/:tenantId/onboarding/chat', requireTenantAccess, async (c) => {
  const tenantId = c.req.param('tenantId');
  const tenant = await getTenantById(c.env, tenantId);
  if (!tenant) return c.json({ error: 'Tenant tidak ditemukan.' }, 404);
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) return c.json({ error: 'Pesan wajib diisi.' }, 400);
  const history = Array.isArray(body.history)
    ? body.history.filter(
        (m): m is { role: 'user' | 'assistant'; content: string } =>
          Boolean(m && typeof m === 'object' && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string'),
      )
    : [];
  try {
    const result = await chatUrlOnboarding(c.env, tenant, message, history);
    return c.json(result);
  } catch (err) {
    console.error('onboarding chat error:', err);
    return c.json({ error: `Gagal memproses jawaban onboarding: ${err instanceof Error ? err.message : String(err)}` }, 500);
  }
});

admin.get('/tenants/:tenantId/documents', requireTenantAccess, async (c) => {
  const tenantId = c.req.param('tenantId');
  await finalizeDocuments(c.env, tenantId).catch((error) => console.error('Index status refresh deferred', error));
  const { limit, offset, probe } = paging(c, 50, 200);
  const query = `%${c.req.query('q') ?? ''}%`;
  const result = await c.env.DB.prepare(
    `SELECT id, title, source, chunk_count, created_at, status, error, version, reviewed_at, replaces_id FROM documents
     WHERE tenant_id = ? AND status != 'superseded' AND title LIKE ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
  )
    .bind(tenantId, query, probe, offset)
    .all();
  const { items, has_more, next_offset } = page(result.results, limit, offset);
  const total = await c.env.DB.prepare("SELECT COUNT(*) AS total FROM documents WHERE tenant_id = ? AND status != 'superseded' AND title LIKE ?")
    .bind(tenantId, query).first();
  return c.json({ documents: items, has_more, next_offset, ...total });
});

admin.patch('/tenants/:tenantId/documents/:documentId', requireTenantAccess, async (c) => {
  const body = await c.req.json<Record<string, unknown>>();
  const title = str(body.title); const content = str(body.content);
  if (!title || !content) return c.json({ error: 'Judul dan isi dokumen wajib diisi.' }, 400);
  const result = await ingestDocument(c.env, c.req.param('tenantId'), title, content, str(body.source), c.req.param('documentId'));
  return c.json({ ...result, searchable_after_seconds: result.status === 'ready' ? 0 : INDEX_LAG_SECONDS });
});

admin.post('/tenants/:tenantId/documents/:documentId/retry', requireTenantAccess, async (c) => {
  const doc = await c.env.DB.prepare('SELECT * FROM documents WHERE id = ? AND tenant_id = ?').bind(c.req.param('documentId'), c.req.param('tenantId'))
    .first<{ title: string; content: string; source: string | null; replaces_id: string | null; status: string }>();
  if (!doc) return c.json({ error: 'Dokumen tidak ditemukan.' }, 404);
  if (!['failed','pending'].includes(doc.status)) return c.json({ error: 'Dokumen sedang diproses atau sudah siap.' }, 409);
  return c.json(await ingestDocument(c.env, c.req.param('tenantId'), doc.title, doc.content, doc.source, doc.replaces_id));
});

admin.get('/tenants/:tenantId/documents/:documentId/versions', requireTenantAccess, async (c) => {
  const rows = await c.env.DB.prepare(`WITH RECURSIVE versions AS (
    SELECT id, title, content, version, reviewed_at, status, replaces_id FROM documents WHERE id = ? AND tenant_id = ?
    UNION ALL SELECT d.id, d.title, d.content, d.version, d.reviewed_at, d.status, d.replaces_id
    FROM documents d JOIN versions v ON d.id = v.replaces_id WHERE d.tenant_id = ?)
    SELECT * FROM versions ORDER BY version DESC LIMIT 50`)
    .bind(c.req.param('documentId'), c.req.param('tenantId'), c.req.param('tenantId')).all();
  return c.json({ versions: rows.results });
});

admin.delete('/tenants/:tenantId/documents/:documentId', requireTenantAccess, async (c) => {
  const removed = await deleteDocument(
    c.env,
    c.req.param('tenantId'),
    c.req.param('documentId'),
  );
  return removed ? c.json({ deleted: true }) : c.json({ error: 'Data tidak ditemukan.' }, 404);
});

/** Retrieval preview, so a tenant can see what the bot would read. */
admin.post('/tenants/:tenantId/search', requireTenantAccess, async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const query = str(body.query);
  if (!query) return c.json({ error: 'query is required' }, 400);
  const tenantId = c.req.param('tenantId');
  await finalizeDocuments(c.env, tenantId);
  const chunks = await retrieve(c.env, tenantId, query);

  // Distinguish "nothing matches this question" from "the index has not
  // caught up with a document uploaded moments ago". They look identical to
  // the caller but mean opposite things.
  let indexing = false;
  if (chunks.length === 0) {
    const newest = await c.env.DB.prepare(
      "SELECT COUNT(*) AS pending FROM documents WHERE tenant_id = ? AND status IN ('pending','indexing')",
    )
      .bind(tenantId)
      .first<{ pending: number }>();
    indexing = Boolean(newest?.pending);
  }

  return c.json({ chunks, indexing });
});

// --- Conversations and human handover ------------------------------------

admin.get('/tenants/:tenantId/conversations', requireTenantAccess, async (c) => {
  const status = c.req.query('status');
  if (status && !['bot','human','closed'].includes(status)) return c.json({ error: 'Status tidak valid.' }, 400);
  const { limit, offset, probe } = paging(c, 50, 200);
  const query = `%${(c.req.query('q') ?? '').trim()}%`;
  const base = `SELECT id, contact_wa_id, contact_name, status, last_inbound_at,
                       last_message_at, agent_read_at, created_at, owner_version, handover_at
                FROM conversations WHERE tenant_id = ? AND (COALESCE(contact_name, '') LIKE ? OR contact_wa_id LIKE ?)`;
  const filters: unknown[] = [c.req.param('tenantId'), query, query, ...(status ? [status] : [])];
  const statement = c.env.DB.prepare(`${base}${status ? ' AND status = ?' : ''} ORDER BY last_message_at DESC, id DESC LIMIT ? OFFSET ?`)
    .bind(...filters, probe, offset);
  const result = await statement.all();
  const { items, has_more, next_offset } = page(result.results, limit, offset);
  const count = await c.env.DB.prepare(`SELECT COUNT(*) AS total FROM conversations WHERE tenant_id = ?
    AND (COALESCE(contact_name, '') LIKE ? OR contact_wa_id LIKE ?)${status ? ' AND status = ?' : ''}`).bind(...filters).first();
  return c.json({ conversations: items, has_more, next_offset, ...count });
});

admin.get('/tenants/:tenantId/conversations/:conversationId', requireTenantAccess, async (c) => {
  const conversation = await loadConversation(c.env, c.req.param('tenantId'), c.req.param('conversationId'));
  return conversation ? c.json({ conversation }) : c.json({ error: 'Percakapan tidak ditemukan.' }, 404);
});

/** Full stored text of a document, so the console can show it without a re-upload. */
admin.get('/tenants/:tenantId/documents/:documentId', requireTenantAccess, async (c) => {
  const document = await getDocument(
    c.env,
    c.req.param('tenantId'),
    c.req.param('documentId'),
  );
  return document ? c.json({ document }) : c.json({ error: 'Data tidak ditemukan.' }, 404);
});

admin.get('/tenants/:tenantId/conversations/:conversationId/messages', requireTenantAccess, async (c) => {
  const tenantId = c.req.param('tenantId');
  const conversationId = c.req.param('conversationId');
  const { limit, offset, probe } = paging(c, 200, 500);
  const before = c.req.query('before')?.split(':').map(Number);
  if (before && (before.length !== 2 || before.some((n) => !Number.isSafeInteger(n) || n < 0))) return c.json({ error: 'Cursor tidak valid.' }, 400);
  const cursor = before ? ' AND (created_at < ? OR (created_at = ? AND rowid < ?))' : '';

  // Newest first so paging walks backwards through history, then reversed so
  // the caller still receives them in reading order.
  const result = await c.env.DB.prepare(
    `SELECT id, rowid AS cursor_id, role, content, wa_message_id, created_at, delivery_status, delivery_error, media_type FROM messages
     WHERE conversation_id = ? AND tenant_id = ?${cursor}
     ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
  )
    .bind(conversationId, tenantId, ...(before ? [before[0], before[0], before[1]] : []), probe, before ? 0 : offset)
    .all<{ created_at: number; cursor_id: number; role: string }>();

  const { items, has_more, next_offset } = page(result.results, limit, offset);

  // Opening a thread is what marks it read; this endpoint is the only way the
  // console reads one.
  await c.env.DB.prepare(
    'UPDATE conversations SET agent_read_at = MAX(COALESCE(agent_read_at, 0), ?) WHERE id = ? AND tenant_id = ?',
  )
    .bind(Math.max(0, ...items.filter((item) => item.role === 'user').map((item) => item.created_at)), conversationId, tenantId)
    .run();

  const oldest = items.at(-1);
  return c.json({ messages: items.reverse(), has_more, next_offset,
    next_before: has_more && oldest ? `${oldest.created_at}:${oldest.cursor_id}` : null });
});

async function loadConversation(
  env: Env,
  tenantId: string,
  conversationId: string,
): Promise<Conversation | null> {
  return env.DB.prepare('SELECT * FROM conversations WHERE id = ? AND tenant_id = ?')
    .bind(conversationId, tenantId)
    .first<Conversation>();
}

admin.post('/tenants/:tenantId/conversations/:conversationId/takeover', requireTenantAccess, async (c) => {
  const conversation = await loadConversation(
    c.env,
    c.req.param('tenantId'),
    c.req.param('conversationId'),
  );
  if (!conversation) return c.json({ error: 'Data tidak ditemukan.' }, 404);
  await setConversationStatus(c.env, conversation.id, 'human');
  await recordEvent(c.env, c.req.param('tenantId'), 'agent_takeover', 'Agent mengambil alih percakapan.', conversation.id);
  return c.json({ status: 'human' });
});

admin.post('/tenants/:tenantId/conversations/:conversationId/release', requireTenantAccess, async (c) => {
  const conversation = await loadConversation(
    c.env,
    c.req.param('tenantId'),
    c.req.param('conversationId'),
  );
  if (!conversation) return c.json({ error: 'Data tidak ditemukan.' }, 404);
  await setConversationStatus(c.env, conversation.id, 'bot');
  await recordEvent(c.env, c.req.param('tenantId'), 'agent_release', 'Agent mengembalikan percakapan ke bot.', conversation.id);
  return c.json({ status: 'bot' });
});

/** Lets a human agent reply from the dashboard through the tenant's number. */
admin.post('/tenants/:tenantId/conversations/:conversationId/send', requireTenantAccess, async (c) => {
  const tenantId = c.req.param('tenantId');
  const tenant = await loadTenant(c.env, tenantId);
  if (!tenant) return c.json({ error: 'Tenant tidak ditemukan.' }, 404);
  if (!channelReady(tenant)) return c.json({ error: 'Tenant ini belum punya nomor WhatsApp yang terhubung.' }, 400);

  const conversation = await loadConversation(c.env, tenantId, c.req.param('conversationId'));
  if (!conversation) return c.json({ error: 'Data tidak ditemukan.' }, 404);

  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const text = str(body.text);
  const template = str(body.template_name);
  const requestId = str(body.request_id);
  if (!requestId || !/^[a-zA-Z0-9_-]{8,100}$/.test(requestId)) return c.json({ error: 'request_id diperlukan untuk mencegah kirim ganda.' }, 400);
  if (!text && !template) return c.json({ error: 'Isi balasan atau pilih template.' }, 400);
  // Above this the client would receive one paste as a burst of messages, each
  // one billed and each one a separate notification.
  if (text && text.length > MAX_REPLY_CHARS) {
    return c.json({ error: `Balasan maksimal ${MAX_REPLY_CHARS} karakter, sekarang ${text.length}. Potong menjadi beberapa balasan.` }, 400);
  }
  if (template && !/^[a-z0-9_]{1,100}$/.test(template)) return c.json({ error: 'Nama template tidak valid.' }, 400);
  // Silently dropping non-string params produced templates with empty holes
  // that Meta rejects at delivery time, so they are refused up front.
  if ('template_params' in body) {
    const supplied = body.template_params;
    if (!Array.isArray(supplied) || !supplied.every((value) => typeof value === 'string')) {
      return c.json({ error: 'template_params harus berupa daftar teks.' }, 400);
    }
    if (supplied.some((value) => (value as string).length > 300)) {
      return c.json({ error: 'Setiap parameter template maksimal 300 karakter.' }, 400);
    }
  }
  const params = Array.isArray(body.template_params) ? body.template_params as string[] : [];
  const language = str(body.template_language) ?? 'id';
  if (!/^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(language)) return c.json({ error: 'Kode bahasa template tidak valid.' }, 400);
  const operation = `agent:${tenantId}:${requestId}`;
  const hash = await sha256Hex(JSON.stringify([conversation.id, text, template, params, language]));
  const prior = await c.env.DB.prepare('SELECT body_hash FROM send_requests WHERE id = ?').bind(operation).first<{ body_hash: string }>();
  if (prior && prior.body_hash !== hash) return c.json({ error: 'ID pengiriman sudah digunakan untuk isi berbeda.' }, 409);
  if (conversation.status !== 'human') return c.json({ error: 'Ambil alih percakapan sebelum mengirim balasan.' }, 409);

  if (!template && !isWithinServiceWindow(conversation.last_inbound_at)) {
    return c.json(
      {
        error:
          'Sudah lewat 24 jam sejak pesan terakhir customer. WhatsApp hanya mengizinkan template yang sudah disetujui Meta di luar jendela itu.',
      },
      409,
    );
  }

  await c.env.DB.prepare('INSERT OR IGNORE INTO send_requests (id, tenant_id, conversation_id, body_hash, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(operation, tenantId, conversation.id, hash, nowSeconds()).run();
  const winner = await c.env.DB.prepare('SELECT body_hash FROM send_requests WHERE id = ?').bind(operation).first<{ body_hash: string }>();
  if (winner?.body_hash !== hash) return c.json({ error: 'ID pengiriman sudah digunakan untuk isi berbeda.' }, 409);
  const agentName = (str(body.agent_name) ?? '').slice(0, 60) || null;
  await queueReply(c.env, tenant, conversation, operation, text ?? `[Template: ${template}] ${params.join(' · ')}`, {
    role: 'agent', template: template ?? undefined, templateParams: params, templateLanguage: language,
    agentName });
  const rows = await c.env.DB.prepare('SELECT * FROM outbound_messages WHERE id LIKE ? AND tenant_id = ? ORDER BY id')
    .bind(`${operation}:%`, tenantId).all<Outbound>();
  for (const row of rows.results) await dispatchOutbound(c.env, tenant, row);
  const states = await c.env.DB.prepare('SELECT id, status, error FROM outbound_messages WHERE id LIKE ? AND tenant_id = ? ORDER BY id')
    .bind(`${operation}:%`, tenantId).all<{ id: string; status: string; error: string | null }>();
  const sent = states.results.every((row) => ['accepted','sent','delivered','read'].includes(row.status));
  return c.json({ sent, deliveries: states.results, request_id: requestId }, sent ? 200 : 202);
});

// --- Leads and usage -----------------------------------------------------

admin.get('/tenants/:tenantId/leads', requireTenantAccess, async (c) => {
  const { limit, offset, probe } = paging(c, 50, 200);
  const query = `%${(c.req.query('q') ?? '').trim()}%`;
  const where = `tenant_id = ? AND (COALESCE(name,'') LIKE ? OR COALESCE(phone,'') LIKE ? OR COALESCE(email,'') LIKE ? OR COALESCE(interest,'') LIKE ?)`;
  const args = [c.req.param('tenantId'), query, query, query, query];
  const result = await c.env.DB.prepare(
    `SELECT * FROM leads WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
  )
    .bind(...args, probe, offset)
    .all();
  const { items, has_more, next_offset } = page(result.results, limit, offset);
  const count = await c.env.DB.prepare(`SELECT COUNT(*) AS total FROM leads WHERE ${where}`).bind(...args).first();
  return c.json({ leads: items, has_more, next_offset, ...count });
});

/**
 * Checks whether the configured model endpoint actually honours tool calling.
 * Escalation and lead capture both depend on it, and when a router silently
 * ignores tools they fail quietly, which is the worst way for them to fail.
 */
async function probeLlm(config: LlmConfig, meter: (input: number, output: number) => Promise<void>) {
  const started = Date.now();
  const base = { provider: config.provider, model: config.model, base_url: config.baseUrl };
  try {
    const [result, lead] = await Promise.all([
      complete(
        config,
        [
          {
            role: 'system',
            content:
              'You are a WhatsApp assistant. When a customer asks for a human, call escalate_to_human.',
          },
          { role: 'user', content: 'Saya mau bicara dengan orangnya saja, bukan bot.' },
        ],
        true,
      ),
      complete(
        config,
        [
          { role: 'system', content: 'Call capture_lead when the customer gives their name and purchase interest. Do not invent contact details.' },
          { role: 'user', content: 'Nama saya Budi. Saya ingin membeli Produk Alpha. Simpan minat saya.' },
        ],
        true,
      ),
    ]);
    await meter(result.inputTokens, result.outputTokens);
    await meter(lead.inputTokens, lead.outputTokens);
    const escalationOk = result.toolCalls.some((call) => call.function.name === 'escalate_to_human' && Boolean(parseToolArguments(call).reason));
    const leadOk = lead.toolCalls.some((call) => call.function.name === 'capture_lead' && Boolean(parseToolArguments(call).name) && Boolean(parseToolArguments(call).interest));
    return {
      ok: true as const,
      body: {
        ...base,
        reachable: true,
        tool_calling: escalationOk && leadOk,
        checks: { escalate_to_human: escalationOk, capture_lead: leadOk },
        scope: 'Usulan dan format tool dari model. Tidak mengirim WhatsApp atau membuat lead nyata.',
        tools_called: [...result.toolCalls, ...lead.toolCalls].map((call) => call.function.name),
        finish_reason: result.finishReason,
        reply_preview: result.text.slice(0, 200),
        input_tokens: result.inputTokens + lead.inputTokens,
        output_tokens: result.outputTokens + lead.outputTokens,
        elapsed_ms: Date.now() - started,
      },
    };
  } catch (error) {
    return {
      ok: false as const,
      body: {
        ...base,
        reachable: false,
        tool_calling: false,
        error: error instanceof Error ? error.message : String(error),
        elapsed_ms: Date.now() - started,
      },
    };
  }
}

/** What a tenant without its own key currently runs on. */
async function platformDefault(env: Env) {
  const platform = await resolvePlatformLlm(env);
  return {
    provider: platform.provider,
    model: platform.model,
    base_url: platform.baseUrl,
    source: platform.source,
  };
}

/**
 * Ask the bot a question without a customer. Nothing is stored and nothing is
 * sent, so this is both the demo surface and the way a knowledge base gets
 * corrected before it meets anyone.
 */
admin.post('/tenants/:tenantId/simulate', requireTenantAccess, async (c) => {
  const tenant = await loadTenant(c.env, c.req.param('tenantId'));
  if (!tenant) return c.json({ error: 'Tenant tidak ditemukan.' }, 404);

  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const text = str(body.text);
  if (!text) return c.json({ error: 'Tulis pertanyaan customer dulu.' }, 400);
  if (text.length > 1000) return c.json({ error: 'Pertanyaan simulasi maksimal 1000 karakter.' }, 400);

  const history = Array.isArray(body.history)
    ? (body.history as unknown[])
        .filter((turn): turn is { role: string; content: string } =>
          Boolean(turn) && typeof turn === 'object'
          && typeof (turn as { content?: unknown }).content === 'string'
          && ['user', 'assistant'].includes(String((turn as { role?: unknown }).role)))
        .map((turn) => ({ role: turn.role as 'user' | 'assistant', content: turn.content.slice(0, 2000) }))
    : [];

  try {
    return c.json(tenant.bot_mode === 'advisor'
      ? await simulateAdvisor(c.env, tenant, text, history)
      : await simulateReply(c.env, tenant, text, history));
  } catch (error) {
    return c.json({ error: `Provider gagal menjawab: ${String((error as Error).message).slice(0, 300)}` }, 502);
  }
});

/** Leads as a spreadsheet, because that is where sales teams actually work. */
admin.get('/tenants/:tenantId/leads.csv', requireTenantAccess, async (c) => {
  const tenantId = c.req.param('tenantId');
  const tenant = await loadTenant(c.env, tenantId);
  if (!tenant) return c.json({ error: 'Tenant tidak ditemukan.' }, 404);

  const rows = await c.env.DB.prepare(
    'SELECT name, phone, email, interest, notes, status, sale_value, created_at FROM leads WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 5000',
  ).bind(tenantId).all<Record<string, unknown>>();

  // Excel on an Indonesian locale reads a comma file as one column, so the
  // separator is declared on the first line and the BOM keeps accents intact.
  const cell = (value: unknown) => {
    const text = value === null || value === undefined ? '' : String(value);
    return `"${text.replace(/"/g, '""')}"`;
  };
  const header = ['nama', 'whatsapp', 'email', 'minat', 'catatan', 'status', 'nilai_penjualan', 'dibuat'];
  const lines = [header.join(';')];
  for (const row of rows.results ?? []) {
    lines.push([
      cell(row.name), cell(row.phone), cell(row.email), cell(row.interest), cell(row.notes),
      cell(row.status), cell(row.sale_value ?? ''),
      cell(row.created_at ? new Date(Number(row.created_at) * 1000).toISOString() : ''),
    ].join(';'));
  }

  return new Response(`\ufeffsep=;\n${lines.join('\n')}`, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="leads-${tenant.slug}-${new Date().toISOString().slice(0, 10)}.csv"`,
    },
  });
});

/**
 * Approved templates straight from the client's WhatsApp Business account, so
 * the escalation template is picked from a list instead of typed from memory.
 */
admin.get('/tenants/:tenantId/templates', requireTenantAccess, async (c) => {
  const tenant = await loadTenant(c.env, c.req.param('tenantId'));
  if (!tenant) return c.json({ error: 'Tenant tidak ditemukan.' }, 404);
  if (!tenant.wa_business_id) {
    return c.json({ error: 'Isi WhatsApp Business ID di Pengaturan supaya daftar template bisa diambil dari Meta.' }, 400);
  }
  if (!tenant.wa_token_enc) return c.json({ error: 'Token WhatsApp tenant belum diisi.' }, 400);

  const token = await getTenantToken(c.env, tenant);
  const url = `https://graph.facebook.com/${c.env.GRAPH_API_VERSION}/${tenant.wa_business_id}/message_templates?limit=100&fields=name,status,language,category,components`;
  try {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    const payload = await response.json<{ data?: unknown[]; error?: { message?: string } }>();
    if (!response.ok) {
      return c.json({ error: payload.error?.message ?? 'Meta menolak permintaan daftar template.' }, 502);
    }
    const templates = (payload.data ?? []).map((item) => {
      const entry = item as { name: string; status: string; language: string; category?: string; components?: { type: string; text?: string }[] };
      const body = entry.components?.find((component) => component.type === 'BODY');
      // Meta numbers body placeholders {{1}}, {{2}}; the console needs the count.
      const placeholders = body?.text ? (body.text.match(/\{\{\s*\d+\s*\}\}/g) ?? []).length : 0;
      return {
        name: entry.name,
        status: entry.status,
        language: entry.language,
        category: entry.category ?? null,
        body: body?.text ?? null,
        placeholders,
      };
    });
    return c.json({ templates });
  } catch (error) {
    return c.json({ error: `Tidak bisa menghubungi Meta: ${String((error as Error).message).slice(0, 200)}` }, 502);
  }
});

/** The provider list, so the console can offer them without hardcoding. */
admin.get('/providers', async (c) =>
  c.json({
    providers: PROVIDERS.map((provider) => ({
      id: provider.id,
      label: provider.label,
      wire: provider.wire,
      base_url: provider.baseUrl,
      example_models: provider.exampleModels,
    })),
    platform_default: await platformDefault(c.env),
  }),
);

/** Platform credentials, which is what a tenant without its own key uses. */
admin.get('/diagnostics/llm', requireAdmin, async (c) => {
  const platform = await resolvePlatformLlm(c.env);
  if (!platform.baseUrl) {
    return c.json({ error: 'Base URL model platform belum diisi.' }, 400);
  }
  const probe = await probeLlm({
    ...platform,
    model: c.req.query('model') || platform.model,
  }, (input, output) => recordPlatformDiagnostic(c.env, input, output));
  return c.json({ ...probe.body, source: platform.source }, probe.ok ? 200 : 502);
});

// --- Platform model credentials ------------------------------------------

/**
 * Lets the platform owner point the whole deployment at their own DeepSeek,
 * Claude or OpenAI account without a terminal. The key is write-only: it is
 * stored encrypted and this endpoint only ever reports that one exists.
 */
admin.get('/platform/llm', requireAdmin, async (c) => c.json(await publicPlatformLlm(c.env)));

/**
 * Platform defaults that are not credentials: where events are posted, and the
 * inference rates every tenant inherits until it sets its own.
 */
admin.get('/platform/settings', requireAdmin, async (c) => c.json(await publicPlatformSettings(c.env)));

admin.patch('/platform/settings', requireAdmin, async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const number = (value: unknown) => (value === '' || value === null ? null : Number(value));

  const result = await savePlatformSettings(c.env, {
    notifyWebhook: 'notify_webhook' in body ? str(body.notify_webhook) ?? '' : undefined,
    email: {
      key: str(body.email_key),
      from: 'email_from' in body ? str(body.email_from) ?? '' : undefined,
      to: 'email_to' in body ? str(body.email_to) ?? '' : undefined,
      clearKey: body.email_clear_key === true,
    },
    rates: {
      input: 'rate_input_per_million' in body ? number(body.rate_input_per_million) : undefined,
      output: 'rate_output_per_million' in body ? number(body.rate_output_per_million) : undefined,
      embedding: 'rate_embedding_per_million' in body ? number(body.rate_embedding_per_million) : undefined,
    },
    meta: {
      appId: 'meta_app_id' in body ? str(body.meta_app_id) ?? '' : undefined,
      configId: 'meta_config_id' in body ? str(body.meta_config_id) ?? '' : undefined,
    },
  });
  if ('error' in result) return c.json({ error: result.error }, 400);
  await recordAudit(c.env, c.get('role'), 'platform.llm', { target: 'settings', detail: Object.keys(body) });
  return c.json(await publicPlatformSettings(c.env));
});

admin.get('/meta-config', async (c) => c.json(await getMetaPlatformConfig(c.env)));
admin.get('/platform/meta-config', async (c) => c.json(await getMetaPlatformConfig(c.env)));

admin.patch('/platform/llm', requireAdmin, async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));

  const result = await savePlatformLlm(c.env, {
    provider: 'llm_provider' in body ? str(body.llm_provider) : undefined,
    model: 'model' in body ? str(body.model) ?? '' : undefined,
    baseUrl: 'llm_base_url' in body ? str(body.llm_base_url) ?? '' : undefined,
    apiKey: str(body.llm_api_key),
    clearKey: body.clear_key === true,
  });
  if ('error' in result) return c.json({ error: result.error }, 400);

  return c.json({ ...(await publicPlatformLlm(c.env)), models_cleared: result.modelsCleared });
});

/**
 * The same check against whatever one tenant is actually configured to use,
 * which is what matters once a client brings its own provider and key.
 */
/**
 * Why WhatsApp is not answering, in plain language.
 *
 * Three things have to be true for a message to get a reply: the number is
 * configured here, Meta accepts our token, and Meta actually delivers inbound
 * messages to this worker. Each failure looks identical from the outside — a
 * silent bot — so this checks them separately and names the one that is wrong,
 * which is what stops the owner having to ask an engineer.
 */
admin.get('/tenants/:tenantId/diagnostics/whatsapp', requireTenantAccess, async (c) => {
  const tenant = await loadTenant(c.env, c.req.param('tenantId'));
  if (!tenant) return c.json({ error: 'Data tidak ditemukan.' }, 404);

  const checks: Array<{ key: string; label: string; ok: boolean; detail: string; hint: string | null }> = [];
  const add = (key: string, label: string, ok: boolean, detail: string, hint: string | null = null) =>
    checks.push({ key, label, ok, detail, hint });

  const origin = new URL(c.req.url).origin;
  const inboundSeen = async () => c.env.DB.prepare(
    `SELECT MAX(m.created_at) AS last_at, COUNT(*) AS total FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE c.tenant_id = ? AND m.role = 'user'`).bind(tenant.id).first<{ last_at: number | null; total: number }>();

  // A WAHA tenant fails in different places than a Cloud API one: the server
  // may be unreachable, or reachable with a session that was never scanned.
  // Checking the Meta token for it would answer a question nobody asked.
  if (tenant.channel === 'waha') {
    const waha = await wahaConfig(c.env, tenant);
    add('konfigurasi', 'Alamat server WAHA tersimpan', Boolean(waha),
      waha ? `${waha.baseUrl} (sesi ${waha.session})` : 'Alamat server WAHA belum diisi.',
      waha ? null : 'Isi di Pengaturan, bagian Mesin WhatsApp.');

    let sessionOk = false;
    if (waha) {
      try {
        const response = await fetch(`${waha.baseUrl.replace(/\/+$/, '')}/api/sessions/${encodeURIComponent(waha.session)}`, {
          headers: waha.apiKey ? { 'X-Api-Key': waha.apiKey } : {},
          signal: AbortSignal.timeout(10_000),
        });
        const data = await response.json<{ status?: string; me?: { id?: string; pushName?: string } }>()
          .catch(() => null);
        const status = data?.status ?? `HTTP ${response.status}`;
        sessionOk = status === 'WORKING';
        add('sesi', 'Nomor WhatsApp tersambung', sessionOk,
          sessionOk ? `Sesi WORKING sebagai ${data?.me?.pushName ?? data?.me?.id ?? 'nomor tersambung'}` : `Status sesi: ${status}`,
          sessionOk ? null
            : status === 'SCAN_QR_CODE' ? 'Sesi menunggu QR discan. Buka dashboard WAHA dan scan dengan WhatsApp di HP.'
            : status === 'STOPPED' ? 'Sesi belum dijalankan. Klik Start pada sesi di dashboard WAHA.'
            : 'Periksa apakah server WAHA hidup dan API key-nya benar.');
      } catch (error) {
        add('sesi', 'Nomor WhatsApp tersambung', false,
          error instanceof Error ? error.message : String(error),
          'Server WAHA tidak bisa dihubungi. Periksa apakah servernya hidup dan port-nya terbuka.');
      }
    }

    const wahaInbound = await inboundSeen();
    const wahaTotal = wahaInbound?.total ?? 0;
    add('webhook', 'Pesan masuk pernah diterima', wahaTotal > 0,
      wahaTotal > 0 ? `${wahaTotal} pesan masuk, terakhir ${new Date((wahaInbound!.last_at ?? 0) * 1000).toISOString()}`
        : 'Belum pernah ada pesan masuk dari WAHA.',
      wahaTotal > 0 ? null
        : `Di WAHA, webhook sesi harus mengarah ke ${origin}/webhook/waha/${tenant.waha_hook_token ?? '<token>'} dengan event "message".`);

    const wahaEvents = await c.env.DB.prepare(
      `SELECT kind, detail, created_at FROM operational_events WHERE tenant_id = ?
       ORDER BY created_at DESC LIMIT 5`).bind(tenant.id)
      .all<{ kind: string; detail: string; created_at: number }>();

    return c.json({
      channel: 'waha',
      bot_mode: tenant.bot_mode,
      webhook_url: `${origin}/webhook/waha/${tenant.waha_hook_token ?? ''}`,
      ready: checks.every((check) => check.ok),
      checks,
      recent_errors: wahaEvents.results.map((event) => ({
        kind: event.kind, detail: event.detail.slice(0, 300), at: event.created_at,
      })),
    });
  }

  // 1. Configuration, which is ours to fix.
  const configured = Boolean(tenant.wa_phone_number_id) && Boolean(tenant.wa_token_enc);
  add('konfigurasi', 'Nomor dan token tersimpan', configured,
    configured ? `Phone number ID ${tenant.wa_phone_number_id}` : 'Phone number ID atau access token belum diisi.',
    configured ? null : 'Isi di Pengaturan, atau hubungkan lewat tombol Facebook.');

  // 2. Whether Meta still honours the token we hold.
  let tokenOk = false;
  if (configured) {
    try {
      const token = await getTenantToken(c.env, tenant);
      const version = c.env.GRAPH_API_VERSION || 'v22.0';
      const response = await fetch(
        `https://graph.facebook.com/${version}/${tenant.wa_phone_number_id}?fields=display_phone_number,verified_name,quality_rating`,
        { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
      const data = await response.json<{ display_phone_number?: string; verified_name?: string;
        quality_rating?: string; error?: { message?: string; code?: number } }>();
      tokenOk = response.ok && !data.error;
      if (tokenOk) {
        add('token', 'Token diterima Meta', true,
          `${data.verified_name ?? 'Nomor'} · ${data.display_phone_number ?? tenant.wa_phone_number_id}` +
          (data.quality_rating ? ` · kualitas ${data.quality_rating}` : ''));
      } else {
        const code = data.error?.code;
        const message = data.error?.message ?? `HTTP ${response.status}`;
        add('token', 'Token diterima Meta', false, message,
          code === 190 ? 'Token kedaluwarsa atau dicabut. Buat token permanen lewat System User, lalu pasang di Pengaturan.'
          : code === 200 ? 'Meta memblokir akses API untuk App atau Business Account ini. Cek peringatan di developers.facebook.com dan status verifikasi di business.facebook.com.'
          : 'Cek kembali Phone number ID dan token di Pengaturan.');
      }
    } catch (error) {
      add('token', 'Token diterima Meta', false, error instanceof Error ? error.message : String(error),
        'Gagal menghubungi Meta. Coba lagi sebentar.');
    }
  }

  // 3. Whether Meta ever delivers anything here. Nothing arriving means the
  // callback URL points elsewhere, however settled it looks in the dashboard.
  const inbound = await c.env.DB.prepare(
    `SELECT MAX(m.created_at) AS last_at, COUNT(*) AS total FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE c.tenant_id = ? AND m.role = 'user'`).bind(tenant.id).first<{ last_at: number | null; total: number }>();
  const total = inbound?.total ?? 0;
  add('webhook', 'Pesan masuk pernah diterima', total > 0,
    total > 0 ? `${total} pesan masuk, terakhir ${new Date((inbound!.last_at ?? 0) * 1000).toISOString()}`
      : 'Belum pernah ada satu pun pesan masuk dari Meta.',
    total > 0 ? null
      : `Di Meta App, WhatsApp > Configuration: Callback URL harus ${new URL(c.req.url).origin}/webhook/whatsapp, verify token harus sama dengan yang dipasang di server, dan field "messages" harus di-subscribe.`);

  // 4. The last things that actually went wrong, so a stale error is visible.
  const events = await c.env.DB.prepare(
    `SELECT kind, detail, created_at FROM operational_events WHERE tenant_id = ?
     ORDER BY created_at DESC LIMIT 5`).bind(tenant.id)
    .all<{ kind: string; detail: string; created_at: number }>();

  return c.json({
    phone_number_id: tenant.wa_phone_number_id,
    bot_mode: tenant.bot_mode,
    ready: checks.every((check) => check.ok),
    checks,
    recent_errors: events.results.map((event) => ({
      kind: event.kind, detail: event.detail.slice(0, 300), at: event.created_at,
    })),
  });
});

admin.get('/tenants/:tenantId/diagnostics/llm', requireTenantAccess, async (c) => {
  const tenant = await loadTenant(c.env, c.req.param('tenantId'));
  if (!tenant) return c.json({ error: 'Data tidak ditemukan.' }, 404);
  const config = await resolveLlmConfig(c.env, tenant);
  const probe = await probeLlm(config, (input, output) => recordTokens(c.env, tenant.id, input, output,
    { provider: config.provider, source: 'diagnostic', billing: tenant.llm_key_enc ? 'byok' : 'platform' }));
  await c.env.DB.prepare('UPDATE tenants SET provider_verified_at = ? WHERE id = ?')
    .bind(probe.body.tool_calling ? nowSeconds() : null, tenant.id).run();
  return c.json(probe.body, probe.ok ? 200 : 502);
});

admin.get('/tenants/:tenantId/usage', requireTenantAccess, async (c) => {
  const tenantId = c.req.param('tenantId');
  const tenant = await loadTenant(c.env, tenantId);
  if (!tenant) return c.json({ error: 'Data tidak ditemukan.' }, 404);

  const [month, daily] = await Promise.all([
    getMonthlyUsage(c.env, tenantId),
    getDailyUsage(c.env, tenantId, 30),
  ]);
  return c.json({
    plan: tenant.plan,
    monthly_quota: tenant.monthly_quota,
    quota_custom: publicTenant(tenant).quota_custom,
    this_month: month,
    remaining: Math.max(0, tenant.monthly_quota - month.messages),
    daily,
  });
});

admin.route('/', operations);
export default admin;
