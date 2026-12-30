import type { Env, Tenant } from '../types';
import { decryptSecret } from './crypto';
import { nowSeconds } from './ids';
import { type LlmConfig, findProvider } from './providers';
import { resolvePlatformLlm } from './platform';

const CACHE_TTL_SECONDS = 60;

/**
 * Every inbound webhook needs the tenant row, so it is cached in KV for a
 * minute. Config edits become visible within that minute.
 */
export async function getTenantByPhoneNumberId(
  env: Env,
  phoneNumberId: string,
): Promise<Tenant | null> {
  const cacheKey = `tenant:phone:${phoneNumberId}`;
  const cached = await env.CACHE.get<Tenant>(cacheKey, 'json');
  if (cached) return cached;

  // A deleted tenant must stop answering immediately, even while its row is
  // still held for the 30-day restore window.
  const tenant = await env.DB.prepare(
    'SELECT * FROM tenants WHERE wa_phone_number_id = ? AND deleted_at IS NULL',
  )
    .bind(phoneNumberId)
    .first<Tenant>();
  if (!tenant) return null;

  await env.CACHE.put(cacheKey, JSON.stringify(tenant), { expirationTtl: CACHE_TTL_SECONDS });
  return tenant;
}

export async function getTenantById(env: Env, id: string): Promise<Tenant | null> {
  return env.DB.prepare('SELECT * FROM tenants WHERE id = ?').bind(id).first<Tenant>();
}

export async function getTenantByApiKeyHash(env: Env, hash: string): Promise<Tenant | null> {
  return env.DB.prepare('SELECT * FROM tenants WHERE api_key_hash = ? AND deleted_at IS NULL')
    .bind(hash)
    .first<Tenant>();
}

/**
 * Tombstones a tenant instead of deleting it.
 *
 * The row, its conversations and its documents all survive until the nightly
 * sweep purges them 30 days later, so a misclick on a paying client can be
 * undone. Everything that serves customers -- webhook routing and API keys --
 * already filters on deleted_at, so the bot stops the moment this runs.
 */
export async function softDeleteTenant(env: Env, tenant: Tenant): Promise<void> {
  await env.DB.prepare('UPDATE tenants SET deleted_at = ?, updated_at = ? WHERE id = ?')
    .bind(nowSeconds(), nowSeconds(), tenant.id)
    .run();
  await invalidateTenantCache(env, tenant);
}

export async function restoreTenant(env: Env, tenant: Tenant): Promise<void> {
  await env.DB.prepare('UPDATE tenants SET deleted_at = NULL, updated_at = ? WHERE id = ?')
    .bind(nowSeconds(), tenant.id)
    .run();
  await invalidateTenantCache(env, tenant);
}

/** Days a deleted tenant can still be restored before the sweep removes it. */
export const RESTORE_WINDOW_DAYS = 30;

/**
 * Hard-deletes tenants tombstoned longer than the restore window. Foreign keys
 * cascade, so removing the row removes its conversations, documents and usage.
 */
export async function purgeDeletedTenants(env: Env): Promise<string[]> {
  const cutoff = nowSeconds() - RESTORE_WINDOW_DAYS * 86400;
  const due = await env.DB.prepare('SELECT id FROM tenants WHERE deleted_at IS NOT NULL AND deleted_at < ?')
    .bind(cutoff)
    .all<{ id: string }>();
  for (const row of due.results ?? []) {
    await env.DB.prepare('DELETE FROM tenants WHERE id = ?').bind(row.id).run();
  }
  return (due.results ?? []).map((row) => row.id);
}

export async function invalidateTenantCache(env: Env, tenant: Tenant): Promise<void> {
  if (tenant.wa_phone_number_id) {
    await env.CACHE.delete(`tenant:phone:${tenant.wa_phone_number_id}`);
  }
}

export async function getTenantToken(env: Env, tenant: Tenant): Promise<string> {
  if (!tenant.wa_token_enc) {
    throw new Error(`Tenant ${tenant.id} has no WhatsApp access token configured`);
  }
  return decryptSecret(tenant.wa_token_enc, env.ENCRYPTION_KEY);
}

/**
 * Resolves which model endpoint to call for a tenant.
 *
 * A tenant that supplied its own key is billed by its own vendor and uses its
 * own provider. One that did not falls back to the platform credentials, so
 * every existing tenant keeps working untouched.
 */
export async function resolveLlmConfig(env: Env, tenant: Tenant): Promise<LlmConfig> {
  const spec = findProvider(tenant.llm_provider) ?? findProvider('pesat');
  const own = tenant.llm_key_enc ? await decryptSecret(tenant.llm_key_enc, env.ENCRYPTION_KEY) : null;

  /**
   * A tenant left on the platform provider runs on whatever the platform is
   * currently pointed at, which an admin can change from the console. Its own
   * model name still wins, so a client pinned to a bigger model keeps it.
   */
  if (spec?.id === 'pesat') {
    const platform = await resolvePlatformLlm(env);
    if (!platform.baseUrl) {
      throw new Error('Platform belum punya base URL model. Isi di Pengaturan platform.');
    }
    const mappedModel =
      tenant.model && /^pesat-/i.test(tenant.model) && !platform.baseUrl.includes('pesatrouter.com')
        ? platform.model
        : tenant.model || platform.model;
    return {
      provider: platform.provider,
      wire: platform.wire,
      baseUrl: platform.baseUrl,
      apiKey: platform.apiKey,
      model: mappedModel,
    };
  }

  // A tenant that brought its own provider is billed by its own vendor, so it
  // must have supplied both halves of the credential.
  if (!own) {
    throw new Error('Provider eksternal membutuhkan API key sendiri di Pengaturan.');
  }
  if (!tenant.model) {
    throw new Error('Isi nama model provider di Pengaturan.');
  }

  // A custom endpoint has no built-in URL, so the tenant must have given one.
  const baseUrl = spec?.id === 'custom' ? tenant.llm_base_url : spec?.baseUrl;
  if (!baseUrl) {
    throw new Error(`tenant ${tenant.id} uses a custom provider with no base URL configured`);
  }

  return {
    provider: spec?.id ?? 'pesat',
    wire: spec?.wire ?? 'openai',
    baseUrl: baseUrl.replace(/\/+$/, ''),
    apiKey: own,
    model: tenant.model,
  };
}

/** Strips secret columns before a tenant object crosses the API boundary. */
export function publicTenant(
  tenant: Tenant,
): Omit<Tenant, 'wa_token_enc' | 'api_key_hash' | 'llm_key_enc' | 'wa_app_secret_enc' | 'waha_key_enc' | 'fonnte_token_enc'>
  & { llm_key_set: boolean; wa_token_set: boolean; wa_app_secret_set: boolean; waha_key_set: boolean; quota_custom: boolean } {
  const { wa_token_enc: _token, api_key_hash: _key, llm_key_enc: llmKey, wa_app_secret_enc: appSecret,
    waha_key_enc: wahaKey, fonnte_token_enc: _fonnte, ...rest } = tenant;
  // The key itself never leaves, but the console needs to know one is stored.
  const planDefaults: Record<string, number> = { trial: 100, starter: 1000, growth: 5000, scale: 25000 };
  return { ...rest, llm_key_set: Boolean(llmKey), wa_token_set: Boolean(_token), wa_app_secret_set: Boolean(appSecret),
    waha_key_set: Boolean(wahaKey),
    quota_custom: planDefaults[tenant.plan] !== tenant.monthly_quota };
}
