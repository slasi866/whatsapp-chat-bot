import type { Conversation, Env } from '../types';
import { newId, nowSeconds } from './ids';

export async function getOrCreateConversation(
  env: Env,
  tenantId: string,
  contactWaId: string,
  contactName: string | null,
): Promise<Conversation> {
  const existing = await env.DB.prepare(
    'SELECT * FROM conversations WHERE tenant_id = ? AND contact_wa_id = ?',
  )
    .bind(tenantId, contactWaId)
    .first<Conversation>();
  if (existing) {
    if (contactName && contactName !== existing.contact_name) {
      await env.DB.prepare('UPDATE conversations SET contact_name = ? WHERE id = ?').bind(contactName, existing.id).run();
      existing.contact_name = contactName;
    }
    return existing;
  }

  const conversation: Conversation = {
    id: newId('cnv'),
    tenant_id: tenantId,
    contact_wa_id: contactWaId,
    contact_name: contactName,
    status: 'bot',
    last_inbound_at: null,
    last_message_at: null,
    created_at: nowSeconds(),
  };

  await env.DB.prepare(
    `INSERT INTO conversations (id, tenant_id, contact_wa_id, contact_name, status, created_at)
     VALUES (?, ?, ?, ?, 'bot', ?)
     ON CONFLICT (tenant_id, contact_wa_id) DO NOTHING`,
  )
    .bind(
      conversation.id,
      tenantId,
      contactWaId,
      contactName,
      conversation.created_at,
    )
    .run();

  // A concurrent webhook may have won the insert; re-read to get the winner.
  const stored = await env.DB.prepare(
    'SELECT * FROM conversations WHERE tenant_id = ? AND contact_wa_id = ?',
  )
    .bind(tenantId, contactWaId)
    .first<Conversation>();
  return stored ?? conversation;
}

export async function setConversationStatus(
  env: Env,
  conversationId: string,
  status: Conversation['status'],
): Promise<void> {
  await env.DB.prepare(`UPDATE conversations SET status = ?, owner_version = owner_version + 1,
    handover_at = CASE WHEN ? = 'human' THEN COALESCE(handover_at, ?) ELSE NULL END,
    resolved_at = CASE WHEN ? = 'closed' THEN ? ELSE NULL END WHERE id = ?`)
    .bind(status, status, nowSeconds(), status, nowSeconds(), conversationId)
    .run();
}

export async function reloadConversation(env: Env, id: string): Promise<Conversation> {
  const row = await env.DB.prepare('SELECT * FROM conversations WHERE id = ?').bind(id).first<Conversation>();
  if (!row) throw new Error('Conversation no longer exists');
  return row;
}

export interface StoredMessage {
  role: 'user' | 'assistant' | 'agent' | 'system';
  content: string;
  waMessageId?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  occurredAt?: number;
  mediaType?: string;
  deliveryStatus?: string;
  operationKey?: string;
}

export async function appendMessage(
  env: Env,
  conversation: Conversation,
  message: StoredMessage,
): Promise<void> {
  const at = message.occurredAt && message.occurredAt > 0
    ? Math.min(nowSeconds(), Math.floor(message.occurredAt)) : nowSeconds();
  const statements = [
    // OR IGNORE against the unique index on wa_message_id, so a retried queue
    // job re-storing the same inbound message is a no-op rather than a
    // duplicate turn in the transcript.
    env.DB.prepare(
      `INSERT OR IGNORE INTO messages
         (id, conversation_id, tenant_id, role, content, wa_message_id, input_tokens, output_tokens, created_at,
          media_type, delivery_status, operation_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      newId('msg'),
      conversation.id,
      conversation.tenant_id,
      message.role,
      message.content,
      message.waMessageId ?? null,
      message.inputTokens ?? 0,
      message.outputTokens ?? 0,
      at,
      message.mediaType ?? null,
      message.deliveryStatus ?? null,
      message.operationKey ?? null,
    ),
  ];

  if (message.role === 'user') {
    statements.push(
      env.DB.prepare(
        `UPDATE conversations SET last_message_at = MAX(COALESCE(last_message_at, 0), ?),
         last_inbound_at = MAX(COALESCE(last_inbound_at, 0), ?) WHERE id = ? AND changes() > 0`,
      ).bind(at, at, conversation.id),
    );
  } else {
    statements.push(
      env.DB.prepare('UPDATE conversations SET last_message_at = MAX(COALESCE(last_message_at, 0), ?) WHERE id = ? AND changes() > 0').bind(
        at,
        conversation.id,
      ),
    );
  }

  await env.DB.batch(statements);
}

export interface HistoryTurn {
  role: 'user' | 'assistant' | 'agent';
  content: string;
}

/** Most recent turns, oldest first, for replay into the Messages API. */
export async function getRecentHistory(
  env: Env,
  conversationId: string,
  limit = 20,
): Promise<HistoryTurn[]> {
  const result = await env.DB.prepare(
    `SELECT role, content FROM messages
     WHERE conversation_id = ? AND role IN ('user', 'assistant', 'agent')
       AND (role = 'user' OR delivery_status IS NULL OR delivery_status IN ('accepted','sent','delivered','read'))
       AND created_at >= COALESCE((SELECT resolved_at FROM conversations WHERE id = ? AND resolution = 'reset'), 0)
     ORDER BY created_at DESC, rowid DESC LIMIT ?`,
  )
    .bind(conversationId, conversationId, limit)
    .all<HistoryTurn>();
  return result.results.reverse();
}

/**
 * Marks an inbound WhatsApp message id as seen. Returns false when it was
 * already recorded, which is how duplicate Meta webhook deliveries are
 * dropped before they cost an API call.
 */
export async function claimMessage(
  env: Env,
  waMessageId: string,
  tenantId: string,
): Promise<boolean> {
  // RETURNING yields a row only when the insert actually happened, which is
  // the exact signal needed. meta.changes was not: it reported a write for an
  // ignored conflict too, so every Meta retry looked like a fresh message and
  // the customer was answered twice.
  const inserted = await env.DB.prepare(
    `INSERT OR IGNORE INTO processed_messages (wa_message_id, tenant_id, created_at)
     VALUES (?, ?, ?) RETURNING wa_message_id`,
  )
    .bind(waMessageId, tenantId, nowSeconds())
    .first<{ wa_message_id: string }>();
  return inserted !== null;
}
