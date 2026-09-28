import type { Env } from '../types';
import { decryptSecret, encryptSecret } from './crypto';
import { type LlmConfig, PROVIDER_IDS, findProvider } from './providers';
import { nowSeconds } from './ids';

/**
 * Platform-wide model credentials.
 *
 * The deployment ships with `LLM_BASE_URL`, `DEFAULT_MODEL` and `LLM_API_KEY`
 * as Worker configuration, which can only be changed from a terminal. The
 * rows written here override those three, so the platform owner can point the
 * whole product at their own DeepSeek, Claude or OpenAI account from the
 * console. Nothing is stored unless an admin saves it, so an untouched
 * deployment keeps behaving exactly as its environment says.
 *
 * The API key is encrypted with the same platform key that protects tenant
 * secrets, and never leaves the Worker.
 */

const CACHE_KEY = 'platform:llm';
/** Matches the tenant cache: an edit becomes visible within a minute. */
const CACHE_TTL_SECONDS = 60;

const PROVIDER = 'llm_provider';
const BASE_URL = 'llm_base_url';
const MODEL = 'llm_model';
const KEY_ENC = 'llm_key_enc';

interface StoredLlm {
  provider: string | null;
  baseUrl: string | null;
  model: string | null;
  keyEnc: string | null;
  updatedAt: number | null;
}

const EMPTY: StoredLlm = { provider: null, baseUrl: null, model: null, keyEnc: null, updatedAt: null };

/** Reads the saved rows, cached in KV because every reply resolves a config. */
async function readStored(env: Env): Promise<StoredLlm> {
  // Unit tests and the queue consumer both build cut-down envs; without a
  // database there is simply nothing saved, and the environment wins.
  if (!env.DB) return EMPTY;

  const cached = env.CACHE ? await env.CACHE.get<StoredLlm>(CACHE_KEY, 'json') : null;
  if (cached) return cached;

  const result = await env.DB.prepare(
    `SELECT key, value, updated_at FROM platform_settings WHERE key IN (?, ?, ?, ?)`,
  )
    .bind(PROVIDER, BASE_URL, MODEL, KEY_ENC)
    .all<{ key: string; value: string | null; updated_at: number }>();

  const rows = result.results ?? [];
  const valueOf = (key: string) => rows.find((row) => row.key === key)?.value || null;
  const stored: StoredLlm = {
    provider: valueOf(PROVIDER),
    baseUrl: valueOf(BASE_URL),
    model: valueOf(MODEL),
    keyEnc: valueOf(KEY_ENC),
    updatedAt: rows.length ? Math.max(...rows.map((row) => row.updated_at)) : null,
  };

  if (env.CACHE) {
    await env.CACHE.put(CACHE_KEY, JSON.stringify(stored), { expirationTtl: CACHE_TTL_SECONDS });
  }
  return stored;
}

async function invalidate(env: Env): Promise<void> {
  if (env.CACHE) await env.CACHE.delete(CACHE_KEY);
}

export interface PlatformLlm extends LlmConfig {
  /** Where the credential came from, which is what the console reports. */
  source: 'console' | 'env';
  keySet: boolean;
  updatedAt: number | null;
}

/**
 * The configuration a tenant without its own key actually runs on: whatever
 * an admin saved, falling back field by field to the deployment's own vars.
 */
export async function resolvePlatformLlm(env: Env): Promise<PlatformLlm> {
  const stored = await readStored(env);
  const spec = findProvider(stored.provider) ?? findProvider('pesat');
  const provider = spec?.id ?? 'pesat';

  // Only the platform's own router and a custom endpoint take their URL from
  // configuration; every other vendor has exactly one address.
  const baseUrl =
    provider === 'pesat'
      ? stored.baseUrl || env.LLM_BASE_URL
      : provider === 'custom'
        ? stored.baseUrl
        : spec?.baseUrl;

  const apiKey = stored.keyEnc
    ? await decryptSecret(stored.keyEnc, env.ENCRYPTION_KEY)
    : env.LLM_API_KEY;

  return {
    provider,
    wire: spec?.wire ?? 'openai',
    baseUrl: (baseUrl ?? '').replace(/\/+$/, ''),
    apiKey,
    model: stored.model || env.DEFAULT_MODEL,
    source: stored.keyEnc ? 'console' : 'env',
    keySet: Boolean(stored.keyEnc || env.LLM_API_KEY),
    updatedAt: stored.updatedAt,
  };
}

/** Which provider the platform is on, used to validate tenant model names. */
export async function platformProviderId(env: Env): Promise<string> {
  const stored = await readStored(env);
  return findProvider(stored.provider)?.id ?? 'pesat';
}

/** Everything the console may see. The key itself never crosses this line. */
export async function publicPlatformLlm(env: Env): Promise<Record<string, unknown>> {
  const stored = await readStored(env);
  const resolved = await resolvePlatformLlm(env);
  return {
    provider: resolved.provider,
    model: resolved.model,
    base_url: resolved.baseUrl,
    key_set: resolved.keySet,
    /** True once a key has been saved from the console rather than deployed. */
    key_from_console: Boolean(stored.keyEnc),
    source: resolved.source,
    updated_at: stored.updatedAt,
    /** What the deployment falls back to, so the console can explain itself. */
    env_default: { model: env.DEFAULT_MODEL, base_url: env.LLM_BASE_URL, key_set: Boolean(env.LLM_API_KEY) },
  };
}

export interface PlatformLlmPatch {
  provider?: string | null;
  model?: string | null;
  baseUrl?: string | null;
  apiKey?: string | null;
  /** Drops the stored key so the deployment's own secret takes over again. */
  clearKey?: boolean;
}

export interface SaveResult {
  ok: true;
  /** Tenants whose pinned model was cleared because the provider changed. */
  modelsCleared: number;
}

const MODEL_PATTERN = /^[a-zA-Z0-9._:@/-]{1,64}$/;

/**
 * Validates and stores the platform credentials.
 *
 * Returns an error string rather than throwing, so the route can answer 400
 * with a message a person can act on.
 */
export async function savePlatformLlm(
  env: Env,
  patch: PlatformLlmPatch,
): Promise<SaveResult | { error: string }> {
  const stored = await readStored(env);
  const previousProvider = findProvider(stored.provider)?.id ?? 'pesat';

  const provider = patch.provider ?? previousProvider;
  if (!PROVIDER_IDS.has(provider)) return { error: 'provider tidak dikenal' };

  const spec = findProvider(provider);
  const model = (patch.model ?? stored.model ?? '').trim();
  const baseUrl = (patch.baseUrl ?? stored.baseUrl ?? '').trim();

  if (model && !MODEL_PATTERN.test(model)) {
    return { error: 'model hanya boleh huruf, angka, dan tanda . _ : @ / -' };
  }

  if (provider === 'custom') {
    if (!baseUrl) return { error: 'provider custom membutuhkan base URL' };
    if (!/^https:\/\//i.test(baseUrl)) return { error: 'base URL harus diawali https://' };
  }
  if (provider === 'pesat' && baseUrl && !/^https:\/\//i.test(baseUrl)) {
    return { error: 'base URL harus diawali https://' };
  }

  // A vendor other than the platform's own router has no deployment secret to
  // fall back to, so it needs both a key and an explicit model name.
  const willHaveKey = patch.clearKey ? false : Boolean(patch.apiKey || stored.keyEnc);
  if (provider !== 'pesat') {
    if (!willHaveKey) return { error: `provider ${spec?.label ?? provider} membutuhkan API key` };
    if (!model) return { error: `provider ${spec?.label ?? provider} membutuhkan nama model` };
  }

  const keyEnc = patch.clearKey
    ? null
    : patch.apiKey
      ? await encryptSecret(patch.apiKey, env.ENCRYPTION_KEY)
      : stored.keyEnc;

  const at = nowSeconds();
  const upsert = (key: string, value: string | null) =>
    env.DB.prepare(
      `INSERT INTO platform_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).bind(key, value, at);

  await env.DB.batch([
    upsert(PROVIDER, provider),
    upsert(BASE_URL, baseUrl || null),
    upsert(MODEL, model || null),
    upsert(KEY_ENC, keyEnc),
  ]);

  /**
   * A model name belongs to one vendor. When the platform moves to another
   * one, a tenant still pinned to the old vendor's model would break on its
   * next reply, so those pins are dropped and the tenants follow the new
   * platform model until an admin pins a valid one.
   */
  let modelsCleared = 0;
  if (provider !== previousProvider) {
    const result = await env.DB.prepare(
      `UPDATE tenants SET model = NULL, updated_at = ?
         WHERE model IS NOT NULL AND (llm_provider IS NULL OR llm_provider = '' OR llm_provider = 'pesat')`,
    )
      .bind(at)
      .run();
    modelsCleared = Number(result.meta?.changes ?? 0);
  }

  await invalidate(env);
  return { ok: true, modelsCleared };
}

/* ------------------------------------------------------------------------ *
 * Platform-wide defaults that are not credentials: where events are posted,
 * and the inference rates used when a tenant has none of its own. Stored in
 * the same table, read rarely, so they are not cached.
 * ------------------------------------------------------------------------ */

const RATE_KEYS = {
  input: 'rate_input_per_million',
  output: 'rate_output_per_million',
  embedding: 'rate_embedding_per_million',
} as const;

export const NOTIFY_KEY = 'notify_webhook';
const EMAIL_KEYS = {
  key: 'notify_email_key',
  from: 'notify_email_from',
  to: 'notify_email_to',
} as const;

export const META_KEYS = {
  appId: 'meta_app_id',
  configId: 'meta_config_id',
} as const;

export interface MetaPlatformConfig {
  meta_app_id: string;
  meta_config_id: string;
  embedded_signup_ready: boolean;
}

export async function getMetaPlatformConfig(env: Env): Promise<MetaPlatformConfig> {
  const values = await readAll(env, Object.values(META_KEYS));
  const appId = (values.get(META_KEYS.appId) || env.META_APP_ID || '').trim();
  const configId = (values.get(META_KEYS.configId) || env.META_CONFIG_ID || '').trim();
  return {
    meta_app_id: appId,
    meta_config_id: configId,
    embedded_signup_ready: Boolean(appId && configId),
  };
}

export interface PlatformRates {
  input: number | null;
  output: number | null;
  embedding: number | null;
}

async function readAll(env: Env, keys: string[]): Promise<Map<string, string>> {
  if (!env.DB) return new Map();
  const marks = keys.map(() => '?').join(', ');
  const rows = await env.DB.prepare(`SELECT key, value FROM platform_settings WHERE key IN (${marks})`)
    .bind(...keys)
    .all<{ key: string; value: string | null }>();
  return new Map((rows.results ?? []).filter((row) => row.value != null).map((row) => [row.key, row.value as string]));
}

/**
 * Default inference rates. Without these every new tenant reports "Belum
 * tersedia" for cost and margin until someone types three numbers, which is
 * how a platform ends up with no idea what it earns.
 */
export async function getPlatformRates(env: Env): Promise<PlatformRates> {
  const values = await readAll(env, Object.values(RATE_KEYS));
  const num = (key: string) => {
    const raw = values.get(key);
    const parsed = raw == null ? NaN : Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  };
  return { input: num(RATE_KEYS.input), output: num(RATE_KEYS.output), embedding: num(RATE_KEYS.embedding) };
}

export async function publicPlatformSettings(env: Env): Promise<Record<string, unknown>> {
  const values = await readAll(env, [NOTIFY_KEY, ...Object.values(EMAIL_KEYS)]);
  const rates = await getPlatformRates(env);
  const meta = await getMetaPlatformConfig(env);
  return {
    notify_webhook: values.get(NOTIFY_KEY) ?? '',
    rates,
    email: {
      // The provider key is write-only, like every other secret here.
      key_set: Boolean(values.get(EMAIL_KEYS.key)),
      from: values.get(EMAIL_KEYS.from) ?? '',
      to: values.get(EMAIL_KEYS.to) ?? '',
      ready: Boolean(values.get(EMAIL_KEYS.key) && values.get(EMAIL_KEYS.from) && values.get(EMAIL_KEYS.to)),
    },
    meta,
  };
}

export interface PlatformSettingsPatch {
  notifyWebhook?: string | null;
  rates?: Partial<PlatformRates>;
  email?: { key?: string | null; from?: string | null; to?: string | null; clearKey?: boolean };
  meta?: { appId?: string | null; configId?: string | null };
}

export async function savePlatformSettings(
  env: Env,
  patch: PlatformSettingsPatch,
): Promise<{ ok: true } | { error: string }> {
  const writes: D1PreparedStatement[] = [];
  const at = nowSeconds();
  const upsert = (key: string, value: string | null) =>
    env.DB.prepare(
      `INSERT INTO platform_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).bind(key, value, at);

  if (patch.notifyWebhook !== undefined) {
    const url = (patch.notifyWebhook ?? '').trim();
    if (url && !/^https:\/\/[^\s]+$/i.test(url)) return { error: 'URL notifikasi harus diawali https://' };
    writes.push(upsert(NOTIFY_KEY, url || null));
  }

  for (const [field, key] of Object.entries(RATE_KEYS)) {
    const value = patch.rates?.[field as keyof PlatformRates];
    if (value === undefined) continue;
    if (value === null || value === ('' as unknown)) {
      writes.push(upsert(key, null));
      continue;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      return { error: `Tarif ${field} harus angka nol atau positif.` };
    }
    writes.push(upsert(key, String(value)));
  }

  if (patch.email) {
    const { key, from, to, clearKey } = patch.email;
    if (from !== undefined) {
      const sender = (from ?? '').trim();
      if (sender && !/^[^\s<@]+@[^\s@]+\.[^\s@]+$|^[^<]+<[^\s@]+@[^\s@]+\.[^\s@]+>$/.test(sender)) {
        return { error: 'Alamat pengirim harus email yang valid, boleh format Nama <email@domain>.' };
      }
      writes.push(upsert(EMAIL_KEYS.from, sender || null));
    }
    if (to !== undefined) {
      const recipients = (to ?? '').trim();
      if (recipients && !recipients.split(',').every((address) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address.trim()))) {
        return { error: 'Penerima harus satu atau beberapa email dipisah koma.' };
      }
      writes.push(upsert(EMAIL_KEYS.to, recipients || null));
    }
    if (clearKey) writes.push(upsert(EMAIL_KEYS.key, null));
    else if (key) writes.push(upsert(EMAIL_KEYS.key, key.trim()));
  }

  if (patch.meta) {
    if (patch.meta.appId !== undefined) {
      const aid = (patch.meta.appId ?? '').trim();
      writes.push(upsert(META_KEYS.appId, aid || null));
    }
    if (patch.meta.configId !== undefined) {
      const cid = (patch.meta.configId ?? '').trim();
      writes.push(upsert(META_KEYS.configId, cid || null));
    }
  }

  if (writes.length) await env.DB.batch(writes);
  return { ok: true };
}
