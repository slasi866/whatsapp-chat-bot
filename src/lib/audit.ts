import type { Env } from '../types';
import { newId, nowSeconds } from './ids';

/**
 * Audit trail for the actions that destroy data or change what a client pays.
 *
 * Deliberately append-only and best effort: an audit write must never be the
 * reason a legitimate action fails, so every call swallows its own errors and
 * reports the failure to the log instead.
 */

export type AuditAction =
  | 'tenant.create'
  | 'tenant.delete'
  | 'tenant.restore'
  | 'tenant.purge'
  | 'tenant.plan'
  | 'tenant.quota'
  | 'tenant.status'
  | 'tenant.key_rotate'
  | 'tenant.provider'
  | 'tenant.whatsapp_embedded'
  | 'tenant.whatsapp_disconnect'
  | 'tenant.waha_session'
  | 'platform.llm'
  | 'lead.update'
  | 'beta.update'
  | 'kb.chatbot'
  | 'kb.hermes_learn'
  | 'onboarding.completed';

export async function recordAudit(
  env: Env,
  actor: string,
  action: AuditAction,
  options: { tenantId?: string | null; target?: string | null; detail?: unknown } = {},
): Promise<void> {
  try {
    await env.DB.prepare(
      'INSERT INTO audit_log (id, actor, action, tenant_id, target, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
      .bind(
        newId('aud'),
        actor,
        action,
        options.tenantId ?? null,
        options.target ?? null,
        options.detail === undefined ? null : JSON.stringify(options.detail).slice(0, 2000),
        nowSeconds(),
      )
      .run();
  } catch (error) {
    console.error('audit write failed', action, error);
  }
}

/**
 * Compares a patch against the row it will replace and records only the fields
 * that actually change, so the log reads as a history rather than a list of
 * every save.
 */
export function commercialChanges(
  before: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, [unknown, unknown]> {
  const watched = ['plan', 'monthly_quota', 'status', 'monthly_revenue', 'llm_provider', 'model'];
  const changes: Record<string, [unknown, unknown]> = {};
  for (const field of watched) {
    if (!(field in patch)) continue;
    if (before[field] === patch[field]) continue;
    changes[field] = [before[field] ?? null, patch[field] ?? null];
  }
  return changes;
}
