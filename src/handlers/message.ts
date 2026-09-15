import type { Conversation, Env, InboundJob, Tenant } from '../types';
import {
  appendMessage,
  getOrCreateConversation,
  getRecentHistory,
  setConversationStatus,
} from '../lib/conversations';
import {
  type ChatMessage,
  type ToolCall,
  complete,
  parseToolArguments,
} from '../lib/llm';
import { buildSystemMessage } from '../lib/prompt';
import { retrieve } from '../lib/rag';
import { getTenantById, getTenantToken, resolveLlmConfig } from '../lib/tenants';
import { checkMoneyClaims } from '../lib/guardrail';
import { createWhatsAppClient } from '../lib/whatsapp';
import { checkRateLimit } from '../lib/ratelimit';
import { claimMessageQuota, recordTokens } from '../lib/usage';
import { newId, nowSeconds } from '../lib/ids';

const MAX_TOOL_ROUNDS = 3;
const CONTACT_RATE_LIMIT = 15;
const CONTACT_RATE_WINDOW = 60;

const DEFAULT_FALLBACK =
  'Maaf, saat ini kami belum bisa memproses pesan Anda. Tim kami akan segera menghubungi Anda.';

export async function handleInbound(env: Env, job: InboundJob): Promise<void> {
  const tenant = await getTenantById(env, job.tenantId);
  if (!tenant || tenant.status !== 'active') return;

  // No credential means every attempt fails identically. Stopping here keeps
  // the message out of the retry-then-dead-letter loop it used to enter, and
  // says plainly what is missing.
  if (!tenant.wa_token_enc) {
    console.error(
      `tenant=${tenant.id} (${tenant.slug}) has no WhatsApp access token; dropping inbound message`,
    );
    return;
  }

  const allowed = await checkRateLimit(
    env,
    `contact:${tenant.id}:${job.from}`,
    CONTACT_RATE_LIMIT,
    CONTACT_RATE_WINDOW,
  );
  if (!allowed) {
    console.warn(`rate limit hit tenant=${tenant.id} contact=${job.from}`);
    return;
  }

  const conversation = await getOrCreateConversation(env, tenant.id, job.from, job.contactName);
  const isFirstContact = conversation.last_inbound_at === null;
  await appendMessage(env, conversation, {
    role: 'user',
    content: job.text,
    waMessageId: job.waMessageId,
  });

  const token = await getTenantToken(env, tenant);
  const whatsapp = createWhatsAppClient(env, job.phoneNumberId, token);
  await whatsapp.markRead(job.waMessageId);

  // A human agent owns this thread; the bot must stay quiet.
  if (conversation.status === 'human') return;

  // A destructive command anyone could type is not something to expose to
  // customers, so it is limited to the tenant's own agent number.
  if (job.text.trim().toLowerCase() === '/reset') {
    if (tenant.escalation_number && job.from === tenant.escalation_number) {
      await env.DB.prepare('DELETE FROM messages WHERE conversation_id = ?')
        .bind(conversation.id)
        .run();
      await whatsapp.sendText(job.from, 'Percakapan direset. Ada yang bisa kami bantu?');
      return;
    }
    console.info(`ignoring /reset from non-agent number tenant=${tenant.id}`);
  }

  // The slot is claimed before any spend, so two messages arriving together at
  // the limit cannot both slip through.
  const quota = await claimMessageQuota(env, tenant);
  if (!quota.allowed) {
    console.warn(`quota exceeded tenant=${tenant.id} used=${quota.used}/${tenant.monthly_quota}`);
    await whatsapp.sendText(job.from, tenant.fallback_message ?? DEFAULT_FALLBACK);
    return;
  }

  // A greeting is a courtesy. Letting it throw here aborted the turn before the
  // customer's actual question was ever answered, so its failure is logged and
  // the reply carries on.
  if (isFirstContact && tenant.greeting) {
    try {
      await whatsapp.sendText(job.from, tenant.greeting);
      await appendMessage(env, conversation, { role: 'assistant', content: tenant.greeting });
    } catch (error) {
      console.error(`greeting failed tenant=${tenant.id} contact=${job.from}`, error);
    }
  }

  try {
    const reply = await generateReply(env, tenant, conversation, job.text, whatsapp);
    if (reply) {
      const waId = await whatsapp.sendText(job.from, reply);
      await appendMessage(env, conversation, {
        role: 'assistant',
        content: reply,
        waMessageId: waId,
      });
    }
  } catch (error) {
    console.error(`reply failed tenant=${tenant.id} conversation=${conversation.id}`, error);
    await whatsapp.sendText(job.from, tenant.fallback_message ?? DEFAULT_FALLBACK);
    // Rethrow so the queue retries; the customer already has an acknowledgement.
    throw error;
  }
}

async function generateReply(
  env: Env,
  tenant: Tenant,
  conversation: Conversation,
  userText: string,
  whatsapp: ReturnType<typeof createWhatsAppClient>,
): Promise<string> {
  const chunks = await retrieve(env, tenant.id, userText);

  const history = await getRecentHistory(env, conversation.id);
  const messages: ChatMessage[] = [
    { role: 'system', content: buildSystemMessage(tenant, chunks) },
    ...history.map(
      (turn): ChatMessage => ({
        // An agent's manual reply reads as the assistant to the model.
        role: turn.role === 'user' ? 'user' : 'assistant',
        content: turn.content,
      }),
    ),
  ];

  // getRecentHistory already contains this turn's inbound message, but if the
  // window trimmed it away the question would be lost.
  if (messages[messages.length - 1]?.role !== 'user') {
    messages.push({ role: 'user', content: userText });
  }

  const config = await resolveLlmConfig(env, tenant);

  let inputTokens = 0;
  let outputTokens = 0;
  let text = '';

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const result = await complete(config, messages, true);
    inputTokens += result.inputTokens;
    outputTokens += result.outputTokens;

    if (result.text) text = result.text;

    if (result.finishReason === 'content_filter') {
      console.warn(`content filtered tenant=${tenant.id} conversation=${conversation.id}`);
      text = text || (tenant.fallback_message ?? DEFAULT_FALLBACK);
      break;
    }

    if (result.toolCalls.length === 0) break;

    messages.push({
      role: 'assistant',
      content: result.text || null,
      tool_calls: result.toolCalls,
    });

    for (const call of result.toolCalls) {
      const output = await runTool(env, tenant, conversation, whatsapp, call);
      messages.push({ role: 'tool', tool_call_id: call.id, content: output });
    }
  }

  await recordTokens(env, tenant.id, inputTokens, outputTokens);

  // Last gate before the customer sees it. A price the passages do not support
  // is a commitment the business would have to honour or retract, so the reply
  // is withheld and a person takes over instead.
  const verdict = checkMoneyClaims(text, chunks);
  if (!verdict.ok) {
    console.error(
      `blocked unsupported money claim tenant=${tenant.id} conversation=${conversation.id} ` +
        `amounts=${verdict.unsupported.join(',')}`,
    );
    await setConversationStatus(env, conversation.id, 'human');
    await notifyAgent(
      env,
      tenant,
      conversation,
      whatsapp,
      'high',
      `Bot hendak menyebut angka yang tidak ada di knowledge base (${verdict.unsupported.join(', ')}). Balasan ditahan, mohon dijawab manual.`,
    );
    return 'Untuk angka pastinya saya cek dulu ke tim kami ya, sebentar akan dibalas.';
  }

  return text || (tenant.fallback_message ?? DEFAULT_FALLBACK);
}

/** Sends the escalation alert to the tenant's agent number, if they set one. */
async function notifyAgent(
  env: Env,
  tenant: Tenant,
  conversation: Conversation,
  whatsapp: ReturnType<typeof createWhatsAppClient>,
  urgency: string,
  reason: string,
): Promise<void> {
  if (!tenant.escalation_number) return;

  const alert = [
    `[${urgency.toUpperCase()}] Eskalasi WhatsApp - ${tenant.name}`,
    `Kontak: ${conversation.contact_name ?? conversation.contact_wa_id} (${conversation.contact_wa_id})`,
    `Alasan: ${reason}`,
  ].join('\n');

  // A failed agent alert must not fail the customer's reply.
  await whatsapp.sendText(tenant.escalation_number, alert).catch((error) => {
    console.error(`escalation alert failed tenant=${tenant.id}`, error);
  });
}

async function runTool(
  env: Env,
  tenant: Tenant,
  conversation: Conversation,
  whatsapp: ReturnType<typeof createWhatsAppClient>,
  call: ToolCall,
): Promise<string> {
  const input = parseToolArguments(call);
  const name = call.function.name;

  if (name === 'escalate_to_human') {
    const reason = String(input.reason ?? 'Customer requested a human agent');
    const urgency = String(input.urgency ?? 'normal');
    await setConversationStatus(env, conversation.id, 'human');
    await notifyAgent(env, tenant, conversation, whatsapp, urgency, reason);
    return 'Escalated. A human agent has been notified and now owns this conversation.';
  }

  if (name === 'capture_lead') {
    const email = String(input.email ?? '').trim();
    await env.DB.prepare(
      `INSERT INTO leads (id, tenant_id, conversation_id, name, phone, email, interest, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        newId('led'),
        tenant.id,
        conversation.id,
        String(input.name ?? ''),
        conversation.contact_wa_id,
        email || null,
        String(input.interest ?? ''),
        String(input.notes ?? ''),
        nowSeconds(),
      )
      .run();
    return 'Lead saved.';
  }

  return `Unknown tool: ${name}`;
}
