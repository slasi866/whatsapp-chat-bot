import type { Conversation, Env, Tenant } from '../types';
import { reloadConversation } from './conversations';
import { newId, nowSeconds } from './ids';
import { getTenantToken } from './tenants';
import { createWhatsAppClient, isWithinServiceWindow, splitForWhatsApp, WhatsAppSendError } from './whatsapp';
import { errorText, recordEvent } from './operations';
import { whatsappClientFor } from './channel';

export interface Outbound {
  id: string; tenant_id: string; conversation_id: string | null; job_id: string | null;
  recipient: string; body: string; role: 'assistant' | 'agent'; status: string;
  wa_message_id: string | null; error: string | null; owner_version: number | null;
  expected_status: string | null; notification: number; template_name: string | null;
  template_language: string | null; template_params: string | null;
}

export async function queueReply(env: Env, tenant: Tenant, conversation: Conversation,
  operation: string, text: string, options: { role?: 'assistant' | 'agent'; jobId?: string;
    recipient?: string; notification?: boolean; template?: string; templateParams?: string[]; templateLanguage?: string;
    /** Who pressed send. A tenant key is shared, so the row has to say. */
    agentName?: string | null } = {}): Promise<void> {
  const at = nowSeconds();
  const pieces = options.template ? [text] : splitForWhatsApp(text);
  const statements: D1PreparedStatement[] = [];
  for (const [index, body] of pieces.entries()) {
    const id = `${operation}:${String(index).padStart(4, '0')}`;
    statements.push(env.DB.prepare(`INSERT OR IGNORE INTO outbound_messages
      (id, tenant_id, conversation_id, job_id, recipient, body, role, owner_version, expected_status,
       notification, template_name, template_language, template_params, agent_name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, tenant.id, conversation.id, options.jobId ?? null, options.recipient ?? conversation.contact_wa_id, body,
        options.role ?? 'assistant', options.notification ? null : conversation.owner_version ?? 0,
        options.notification ? null : conversation.status, options.notification ? 1 : 0,
        options.template ?? null, options.template ? options.templateLanguage ?? tenant.escalation_template_language ?? 'id' : null,
        options.template ? JSON.stringify(options.templateParams ?? []) : null,
        options.agentName ?? null, at, at));
    if (!options.notification) {
      statements.push(env.DB.prepare(`INSERT OR IGNORE INTO messages
        (id, conversation_id, tenant_id, role, content, created_at, operation_key, delivery_status, agent_name)
        SELECT ?, conversation_id, tenant_id, role, body, created_at, id, status, agent_name FROM outbound_messages WHERE id = ?`)
        .bind(newId('msg'), id));
      statements.push(env.DB.prepare(`UPDATE conversations SET last_message_at = MAX(COALESCE(last_message_at, 0), ?)
        WHERE id = ? AND changes() > 0`).bind(at, conversation.id));
    }
  }
  if (statements.length) await env.DB.batch(statements);
}

async function updateDelivery(env: Env, id: string, status: string, error: string | null, waId: string | null = null) {
  await env.DB.batch([
    env.DB.prepare(`UPDATE outbound_messages SET status = ?, error = ?, wa_message_id = COALESCE(?, wa_message_id),
      locked_until = 0, updated_at = ? WHERE id = ?`).bind(status, error, waId, nowSeconds(), id),
    env.DB.prepare(`UPDATE messages SET delivery_status = ?, delivery_error = ?, wa_message_id = COALESCE(?, wa_message_id)
      WHERE operation_key = ?`).bind(status, error, waId, id),
  ]);
}

/** Deliberately retries only durable pending messages, never an ambiguous send. */
export async function dispatchOutbound(env: Env, tenant: Tenant, row: Outbound): Promise<string> {
  const claimed = await env.DB.prepare(`UPDATE outbound_messages SET status = 'sending',
    locked_until = ?, attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'pending' RETURNING id`)
    .bind(nowSeconds() + 90, nowSeconds(), row.id).first();
  if (!claimed) return row.status;
  let waId: string | null = null;
  let accepted = false;
  try {
    if (!tenant.wa_phone_number_id || !tenant.wa_token_enc) {
      throw new WhatsAppSendError('Konfigurasi WhatsApp belum lengkap.', false);
    }
    const token = await getTenantToken(env, tenant);
    if (row.conversation_id && !row.notification) {
      const current = await reloadConversation(env, row.conversation_id);
      if (current.owner_version !== row.owner_version || current.status !== row.expected_status || tenant.status !== 'active') {
        await updateDelivery(env, row.id, 'cancelled', 'Ownership berubah; pesan dibatalkan.');
        return 'cancelled';
      }
      if (!row.template_name && !isWithinServiceWindow(current.last_inbound_at)) {
        throw new WhatsAppSendError('Jendela balasan sudah berakhir. Gunakan template yang disetujui.', false);
      }
    }
    const client = await whatsappClientFor(env, tenant);
    waId = row.template_name
      ? await client.sendTemplate(row.recipient, row.template_name, row.template_language ?? 'id', JSON.parse(row.template_params ?? '[]'))
      : await client.sendText(row.recipient, row.body);
    accepted = true;
    if (!waId) throw new WhatsAppSendError('Meta tidak mengembalikan ID pesan; perlu pemeriksaan manual.', true);
    const receipt = await env.DB.prepare('SELECT status, error FROM delivery_receipts WHERE wa_message_id = ? AND tenant_id = ?')
      .bind(waId, tenant.id).first<{ status: string; error: string | null }>();
    await updateDelivery(env, row.id, receipt?.status ?? 'accepted', receipt?.error ?? null, waId);
    if (!row.notification && receipt && ['delivered', 'read'].includes(receipt.status)) {
      await env.DB.prepare('UPDATE tenants SET wa_verified_at = ? WHERE id = ?').bind(nowSeconds(), tenant.id).run();
    }
    return receipt?.status ?? 'accepted';
  } catch (error) {
    const status = accepted || !(error instanceof WhatsAppSendError) || error.ambiguous ? 'unknown' : 'failed';
    await updateDelivery(env, row.id, status, errorText(error), waId);
    await recordEvent(env, tenant.id, row.notification ? 'notification_failed' : 'delivery_failed', errorText(error), row.conversation_id, row.job_id);
    return status;
  }
}

export async function dispatchJobOutbox(env: Env, tenant: Tenant, jobId: string): Promise<void> {
  const rows = await env.DB.prepare("SELECT * FROM outbound_messages WHERE job_id = ? AND tenant_id = ? AND status = 'pending' ORDER BY created_at, id")
    .bind(jobId, tenant.id).all<Outbound>();
  for (const row of rows.results) await dispatchOutbound(env, tenant, row);
}

export async function recordReceipt(env: Env, tenantId: string, waId: string, status: string, timestamp: number, error: string | null) {
  if (!['sent', 'delivered', 'read', 'failed'].includes(status)) return;
  await env.DB.prepare(`INSERT INTO delivery_receipts (wa_message_id, tenant_id, status, occurred_at, error) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(wa_message_id) DO UPDATE SET status = excluded.status, occurred_at = excluded.occurred_at, error = excluded.error
    WHERE excluded.occurred_at >= delivery_receipts.occurred_at
    AND (excluded.status = 'failed' AND delivery_receipts.status NOT IN ('delivered','read') OR
      CASE excluded.status WHEN 'read' THEN 3 WHEN 'delivered' THEN 2 WHEN 'sent' THEN 1 ELSE 0 END >=
      CASE delivery_receipts.status WHEN 'read' THEN 3 WHEN 'delivered' THEN 2 WHEN 'sent' THEN 1 ELSE 0 END)`)
    .bind(waId, tenantId, status, timestamp || nowSeconds(), error).run();
  const row = await env.DB.prepare('SELECT id, notification FROM outbound_messages WHERE wa_message_id = ? AND tenant_id = ?')
    .bind(waId, tenantId).first<{ id: string; notification: number }>();
  const receipt = await env.DB.prepare('SELECT status, error FROM delivery_receipts WHERE wa_message_id = ? AND tenant_id = ?')
    .bind(waId, tenantId).first<{ status: string; error: string | null }>();
  if (row && receipt) await updateDelivery(env, row.id, receipt.status, receipt.error, waId);
  if (row && !row.notification && (status === 'delivered' || status === 'read')) {
    await env.DB.prepare(`UPDATE tenants SET wa_verified_at = ? WHERE id = ?`).bind(nowSeconds(), tenantId).run();
  }
}
