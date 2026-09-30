import type { Env, Tenant } from '../types';
import { createWhatsAppClient, type WhatsAppClient } from './whatsapp';
import { createWahaClient, wahaConfig } from './waha';
import { getTenantToken } from './tenants';
import { createFonnteClient, fonnteToken } from './fonnte';

/**
 * Which transport a tenant's messages travel over.
 *
 * Three exist: the official Cloud API; WAHA, a server we run ourselves; and
 * Fonnte, which keeps the session on its own servers. The last two are
 * unofficial and can get a number banned, so they are chosen per tenant,
 * never by default. Everything above this —
 * the bot, the inbox, the advisor — speaks only WhatsAppClient, so switching
 * a tenant is a setting rather than a second codebase.
 */
export async function whatsappClientFor(env: Env, tenant: Tenant): Promise<WhatsAppClient> {
  const fonnte = await fonnteToken(env, tenant);
  if (fonnte) return createFonnteClient(fonnte);
  const waha = await wahaConfig(env, tenant);
  if (waha) return createWahaClient(waha);
  const token = await getTenantToken(env, tenant);
  return createWhatsAppClient(env, tenant.wa_phone_number_id as string, token);
}

/** True when the tenant is configured well enough to send anything at all. */
export function channelReady(tenant: Tenant): boolean {
  if (tenant.channel === 'fonnte') return Boolean(tenant.fonnte_token_enc);
  return tenant.channel === 'waha'
    ? Boolean(tenant.waha_base_url)
    : Boolean(tenant.wa_phone_number_id && tenant.wa_token_enc);
}
