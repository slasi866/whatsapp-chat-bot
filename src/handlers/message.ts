import type { Conversation, Env, InboundJob, RetrievedChunk, Tenant } from '../types';
import { appendMessage, getOrCreateConversation, getRecentHistory, reloadConversation, setConversationStatus, type HistoryTurn } from '../lib/conversations';
import { type ChatMessage, type ToolCall, complete, parseToolArguments } from '../lib/llm';
import { buildSystemMessage } from '../lib/prompt';
import { fastKeywordRetrieve, getOverviewChunks, retrieve } from '../lib/rag';
import { getTenantById, resolveLlmConfig } from '../lib/tenants';
import { checkGrounding } from '../lib/guardrail';
import { checkRateLimit } from '../lib/ratelimit';
import { claimMessageQuota, recordTokens } from '../lib/usage';
import { channelReady, whatsappClientFor } from '../lib/channel';
import { newId, nowSeconds } from '../lib/ids';
import { queueReply, dispatchJobOutbox } from '../lib/outbox';
import { errorText, recordEvent } from '../lib/operations';
import { localMessage } from '../lib/locale';
import { notifyPlatform } from '../lib/notify';
import { handleAdvisor } from './advisor';
import { handoverTiming } from '../lib/hours';
import { loadActiveSession, sessionIsFresh } from '../lib/advisor';

/**
 * In advisor mode customers describe their business, and "admin" or "CS" turn
 * up in ordinary answers ("admin kewalahan balas chat"). Only an explicit
 * request to talk to a person hands the chat over there.
 */
const EXPLICIT_HUMAN = /^(agent|agen|admin|cs|operator|human|manusia)[!.\s?]*$|\b(bicara|ngobrol|chat|hubungi|sambungkan|minta|mau|oper|panggil)\s+(dengan|ke|sama)?\s*(agent|agen|admin|manusia|cs|orang|tim|petugas)\b/i;

const EXPLICIT_TOPIC = /\b(pesat|nell\s*vh|ai\s*revenue|done[\s-]for[\s-]you|dfy|discovery\s*session|discovery\s*call|tidycal|demo\s*mvp|automasi|otomasi|chatbot|pembukuan\s*otomatis|ai\s*advisor|business\s*coach|bottleneck|solusi\s*ai|jasa\s*ai|usp|icp|riset\s*sendiri|potensi\s*ai|omset|omzet|bisnis\s*core|bertumbuh)\b/i;

/**
 * Relevance Gate: when a conversation (new chat OR follow-up) is NOT about
 * the tenant's business/offer, the bot stays completely silent.
 */
async function isRelevantConversation(
  env: Env,
  tenant: Tenant,
  conversation: Conversation,
  job: InboundJob,
): Promise<boolean> {
  if (job.choiceId) return true;

  const session = await loadActiveSession(env, tenant.id, job.from).catch(() => null);
  const hasActiveSession = sessionIsFresh(session);

  if (job.mediaType) return hasActiveSession;
  if (hasActiveSession) return true;

  const trimmed = job.text.trim();
  if (EXPLICIT_TOPIC.test(trimmed)) return true;

  try {
    const recent = await getRecentHistory(env, conversation.id, 4);
    const historyText = recent.length
      ? recent.map((t) => `${t.role === 'user' ? 'User' : 'Bot'}: ${t.content.slice(0, 200)}`).join('\n')
      : '(Belum ada riwayat)';

    const config = await resolveLlmConfig(env, tenant);
    const gatePrompt = `Kamu adalah gatekeeper untuk WhatsApp bot resmi ${tenant.name}.
Aturan mutlak dari owner:
"Kalau bukan percakapan mengenai ${tenant.name} atau penawaran/layanan ${tenant.name} — bot TIDAK BOLEH nyala. Berlaku untuk chat baru DAN follow-up."

Tentang ${tenant.name}:
${tenant.persona || `${tenant.name} menyediakan solusi AI & otomasi bisnis B2B Done-For-You (mulai Rp 6 juta, demo MVP gratis, discovery session 20 menit, founder Nell VH).`}

Tugasmu: Putuskan apakah pesan TERBARU user harus dibalas oleh bot ${tenant.name} atau TIDAK.
Jawab "YES" HANYA jika pesan terbaru user:
1. Membahas atau bertanya tentang ${tenant.name}, penawaran/offer-nya, layanan AI/otomasi bisnis, harga, founder, atau diagnosa masalah operasional/bisnis.
2. Merupakan jawaban langsung atas pertanyaan diagnosa atau tawaran penjadwalan discovery session/demo yang baru diajukan Bot di riwayat chat.

Jawab "NO" jika pesan terbaru user:
1. Chat pribadi, sapaan biasa tanpa konteks penawaran (misal "halo", "pagi", "selamat malam", "lagi dimana?", "apa kabar?", "bro", "tes", "p"), atau obrolan santai antar teman/keluarga/rekan.
2. Basa-basi penutup (misal "ok makasih", "siap", "noted", "sip") atau follow-up yang melenceng keluar dari topik penawaran ${tenant.name}.
3. Urusan lain di luar ${tenant.name} (kurir, paket, tagihan, makanan, urusan pribadi).

Riwayat singkat:
${historyText}

Pesan terbaru user: "${trimmed}"
Jawab TEPAT satu kata: YES atau NO.`;

    const res = await complete(config, [{ role: 'user', content: gatePrompt }], false, { maxTokens: 5, temperature: 0 });
    return /\bYES\b/i.test(res.text);
  } catch (err) {
    console.warn('relevance gate check failed, staying silent', err);
    return false;
  }
}

function triggerWahaTyping(tenant: Tenant, to: string): void {
  if (tenant.channel !== 'waha' || !tenant.waha_base_url) return;
  const wahaBase = tenant.waha_base_url.replace(/\/+$/, '');
  const chatId = to.includes('@') ? to : `${to.replace(/\D/g, '')}@c.us`;
  fetch(`${wahaBase}/api/startTyping`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(tenant.waha_key_enc ? { 'X-Api-Key': tenant.waha_key_enc } : {}),
    },
    body: JSON.stringify({ session: tenant.waha_session || 'default', chatId }),
  }).catch(() => {});
}

/** Follow-up retrieval includes prior customer context without inventing a product name. */
export function contextualQuery(text: string, history: HistoryTurn[]): string {
  const followUp = /\b(itu|tadi|tersebut|yang ini|berapa|warnanya|harganya|stoknya|it|that|those|how much|which color)\b/i.test(text)
    || text.trim().split(/\s+/).length <= 5;
  if (!followUp) return text;
  const prior = history.filter((turn) => turn.role === 'user' && turn.content !== text && !turn.content.startsWith('[')).slice(-3);
  return [...prior.map((turn) => turn.content.slice(0, 350)), text].join('\n');
}

export async function handover(env: Env, tenant: Tenant, conversation: Conversation, jobId: string, reason: string,
  customerReply = localMessage(tenant.language, 'handover'), executionKey = jobId): Promise<boolean> {
  // Outside opening hours, "an agent will reply" is a promise with no time on
  // it. Saying when turns a customer who leaves into one who waits.
  const timing = handoverTiming(tenant.business_hours);
  if (timing && !customerReply.includes(timing)) customerReply = `${customerReply}

${timing}`;
  await env.DB.batch([
    env.DB.prepare(`UPDATE conversations SET status = 'human', owner_version = owner_version + 1,
      handover_at = ?, resolved_at = NULL WHERE id = ? AND owner_version = ? AND status = 'bot'`)
      .bind(nowSeconds(), conversation.id, conversation.owner_version ?? 0),
    env.DB.prepare(`INSERT OR IGNORE INTO handover_intents
      (id, tenant_id, conversation_id, job_id, owner_version, reason, reply, created_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() > 0`)
      .bind(executionKey, tenant.id, conversation.id, jobId, (conversation.owner_version ?? 0) + 1, reason, customerReply, nowSeconds()),
  ]);
  const intent = await env.DB.prepare('SELECT owner_version FROM handover_intents WHERE id = ?').bind(executionKey).first<{ owner_version: number }>();
  Object.assign(conversation, await reloadConversation(env, conversation.id));
  if (!intent || intent.owner_version !== conversation.owner_version || conversation.status !== 'human') return false;
  await finishHandover(env, tenant, conversation, jobId, reason, customerReply, executionKey);
  return true;
}

async function finishHandover(env: Env, tenant: Tenant, conversation: Conversation, jobId: string, reason: string, customerReply: string, executionKey: string) {
  await queueReply(env, tenant, conversation, `${executionKey}:reply`, customerReply, { jobId });
  await recordEvent(env, tenant.id, 'handover', reason, conversation.id, jobId);
  // Best effort, off the critical path: the handover already happened.
  await notifyPlatform(env, 'handover', {
    company: tenant.name, contact: conversation.contact_name ?? conversation.contact_wa_id, reason: reason.slice(0, 200),
  });
  if (tenant.escalation_number) {
    if (tenant.escalation_template) {
      await queueReply(env, tenant, conversation, `${jobId}:alert`, reason, { jobId, notification: true,
        recipient: tenant.escalation_number, template: tenant.escalation_template,
        templateParams: [tenant.name, conversation.contact_wa_id, reason.slice(0, 500)] });
    } else {
      const agent = await env.DB.prepare('SELECT last_inbound_at FROM conversations WHERE tenant_id = ? AND contact_wa_id = ?')
        .bind(tenant.id, tenant.escalation_number).first<{ last_inbound_at: number | null }>();
      if (agent?.last_inbound_at && nowSeconds() - agent.last_inbound_at < 86400) {
        await queueReply(env, tenant, conversation, `${jobId}:alert`, `${tenant.name}\n${conversation.contact_wa_id}\n${reason}`, {
          jobId, notification: true, recipient: tenant.escalation_number });
      } else {
        await recordEvent(env, tenant.id, 'notification_failed', 'Notifikasi WhatsApp belum dikirim: atur template eskalasi yang disetujui. Handover tersedia di inbox.', conversation.id, jobId);
      }
    }
  }
}

export async function handleInbound(env: Env, job: InboundJob): Promise<'done' | 'failed'> {
  const executionKey = job.replayId ?? job.waMessageId;
  const tenant = await getTenantById(env, job.tenantId);
  if (!tenant) return 'done';
  let conversation = await getOrCreateConversation(env, tenant.id, job.from, job.contactName);
  const firstContact = conversation.last_inbound_at === null;
  await appendMessage(env, conversation, { role: 'user', content: job.text, waMessageId: job.waMessageId,
    occurredAt: job.timestamp, mediaType: job.mediaType });
  if (tenant.status !== 'active') return 'done';
  if (!channelReady(tenant)) {
    await recordEvent(env, tenant.id, 'configuration', 'Pesan tersimpan; lengkapi sambungan WhatsApp.', conversation.id, job.waMessageId);
    return 'failed';
  }
  // Deliver an already generated reply on replay, including a handover reply.
  const savedReply = await env.DB.prepare('SELECT id FROM outbound_messages WHERE job_id = ? AND id LIKE ? AND notification = 0 LIMIT 1')
    .bind(job.waMessageId, `${executionKey}:reply:%`).first();
  conversation = await reloadConversation(env, conversation.id);
  if (conversation.status === 'human') {
    if (/^\/(bot|reset|start)$/i.test(job.text.trim())) {
      await setConversationStatus(env, conversation.id, 'bot');
      conversation = await reloadConversation(env, conversation.id);
    } else {
      const hasAgentReply = await env.DB.prepare(
        "SELECT 1 FROM messages WHERE conversation_id = ? AND role = 'agent' AND created_at >= ? LIMIT 1"
      ).bind(conversation.id, conversation.handover_at ?? 0).first();
      const handoverAge = nowSeconds() - (conversation.handover_at ?? conversation.last_inbound_at ?? 0);
      if (!hasAgentReply && handoverAge >= 1800) {
        await setConversationStatus(env, conversation.id, 'bot');
        conversation = await reloadConversation(env, conversation.id);
      } else {
        const intent = await env.DB.prepare('SELECT owner_version, reason, reply FROM handover_intents WHERE id = ? AND conversation_id = ?')
          .bind(executionKey, conversation.id).first<{ owner_version: number; reason: string; reply: string }>();
        if (intent && intent.owner_version === conversation.owner_version) {
          await finishHandover(env, tenant, conversation, job.waMessageId, intent.reason, intent.reply, executionKey);
          await dispatchJobOutbox(env, tenant, job.waMessageId);
        }
        return 'done';
      }
    }
  }
  if (savedReply) { await dispatchJobOutbox(env, tenant, job.waMessageId); return 'done'; }
  if (conversation.status === 'closed') {
    await setConversationStatus(env, conversation.id, 'bot');
    conversation = await reloadConversation(env, conversation.id);
  }
  const lock = await env.DB.prepare(`UPDATE conversations SET processing_job_id = ?, processing_until = ?
    WHERE id = ? AND (processing_until < ? OR processing_job_id = ?) RETURNING id`)
    .bind(job.waMessageId, nowSeconds() + 30, conversation.id, nowSeconds(), job.waMessageId).first();
  if (!lock) throw new Error('Percakapan sedang diproses; job akan dicoba kembali.');
  let outcome: 'done' | 'failed' = 'done';
  try {
    const reply = async (text: string) => {
      const current = await reloadConversation(env, conversation.id);
      if (current.owner_version !== conversation.owner_version || current.status !== conversation.status) return;
      await queueReply(env, tenant, conversation, `${executionKey}:reply`, text, { jobId: job.waMessageId });
      await dispatchJobOutbox(env, tenant, job.waMessageId);
    };
    const msg = (key: Parameters<typeof localMessage>[1]) => localMessage(tenant.language, key);
    if (job.text.trim().toLowerCase() === '/reset' && job.from === tenant.escalation_number) {
      await env.DB.prepare("UPDATE conversations SET resolution = 'reset', resolved_at = ? WHERE id = ?")
        .bind(nowSeconds(), conversation.id).run();
      await recordEvent(env, tenant.id, 'agent_reset', 'Konteks bot direset oleh nomor agent; riwayat tetap tersedia.', conversation.id, job.waMessageId);
      await reply(msg('greeting')); return 'done';
    }
    const advisor = tenant.bot_mode === 'advisor';
    // Enforce relevance gate for both new chats and follow-ups before any bot action.
    if (advisor && !(await isRelevantConversation(env, tenant, conversation, job))) {
      return 'done';
    }
    if (job.mediaType && advisor) {
      await reply('Untuk sesi Advisor, jawab dengan teks atau pilih tombol ya 🙏'); return 'done';
    }
    if (job.mediaType) {
      if (await handover(env, tenant, conversation, job.waMessageId, `Lampiran ${job.mediaType} memerlukan peninjauan agent.`, msg('media'), executionKey)) await reply(msg('media'));
      return 'done';
    }
    const wantsHuman = !job.choiceId && EXPLICIT_HUMAN.test(job.text);
    if (wantsHuman) {
      if (await handover(env, tenant, conversation, job.waMessageId, 'Customer meminta agent.', msg('handover'), executionKey)) await reply(msg('handover'));
      return 'done';
    }
    const allowed = await checkRateLimit(env, `contact:${tenant.id}:${job.from}`, 15, 60);
    if (!allowed) { await reply(msg('rate')); return 'done'; }
    const quota = await claimMessageQuota(env, tenant, job.waMessageId);
    if (!quota.allowed) {
      if (await handover(env, tenant, conversation, job.waMessageId, 'Kuota balasan otomatis habis.', tenant.fallback_message || msg('quota'), executionKey)) await reply(tenant.fallback_message || msg('quota'));
      return 'done';
    }
    triggerWahaTyping(tenant, job.from);
    if (advisor) return await handleAdvisor(env, tenant, conversation, job);
    if (/^(halo|hai|hi|hello|helo|pagi|siang|sore|malam|sugeng[\s\w]*|ass?alamualaikum|p|permisi|ping)(\s+(min|kak|gan|sis|om|admin|tim|cs|pesat|bot|bos|mas|mba))?[!.\s?]*$/i.test(job.text.trim())) {
      if (firstContact && tenant.greeting) {
        await reply(tenant.greeting);
        return 'done';
      }
    }
    try {
      const text = await generateReply(env, tenant, conversation, job);
      if (text) {
        const needsGreeting = firstContact && tenant.greeting &&
          !text.toLowerCase().startsWith('halo') &&
          !text.toLowerCase().startsWith('hai') &&
          !text.toLowerCase().startsWith('selamat');
        await reply(needsGreeting ? `${tenant.greeting}\n\n${text}` : text);
      }
    } catch (error) {
      outcome = 'failed';
      await recordEvent(env, tenant.id, 'provider_failed', errorText(error), conversation.id, job.waMessageId);
      if (await handover(env, tenant, conversation, job.waMessageId, 'Balasan otomatis gagal; perlu bantuan agent.', tenant.fallback_message || msg('fallback'), executionKey)) {
        await reply(tenant.fallback_message || msg('fallback'));
      }
    }
    return outcome;
  } finally {
    await env.DB.prepare('UPDATE conversations SET processing_job_id = NULL, processing_until = 0 WHERE id = ? AND processing_job_id = ?')
      .bind(conversation.id, job.waMessageId).run();
  }
}

function isBroadOrGreeting(text: string): boolean {
  const t = text.trim().toLowerCase();
  return (
    /^(halo|hai|hi|pagi|siang|sore|malam|assalamu|permisi|info|tanya|tertarik|mau tanya|info dong|price list|pricelist|paket|bisa bantu)\b/i.test(t) ||
    t.includes('tertarik') ||
    t.includes('apa itu') ||
    t.includes('tentang') ||
    t.includes('jelaskan') ||
    t.includes('rekomendasi') ||
    t.includes('kuota') ||
    t.includes('kouta') ||
    t.split(/\s+/).length <= 4
  );
}

async function generateReply(env: Env, tenant: Tenant, conversation: Conversation, job: InboundJob): Promise<string> {
  const history = await getRecentHistory(env, conversation.id);
  const isBroad = isBroadOrGreeting(job.text);

  let chunks: RetrievedChunk[] = [];
  // Fast path: sub-millisecond keyword retrieval directly from D1 (skips 2-3s Workers AI embedding)
  try {
    chunks = await fastKeywordRetrieve(env, tenant.id, job.text, 4);
  } catch (err) {
    console.error('Fast keyword retrieve error:', err);
  }

  // Fallback to overview or vector embedding only if no direct keyword matches were found
  if (chunks.length === 0) {
    if (isBroad) {
      chunks = await getOverviewChunks(env, tenant.id, 4);
    } else {
      try {
        const timeout = new Promise<RetrievedChunk[]>((_, reject) =>
          setTimeout(() => reject(new Error('Vector retrieval timeout')), 1000)
        );
        chunks = await Promise.race([
          retrieve(env, tenant.id, contextualQuery(job.text, history)),
          timeout,
        ]);
      } catch (err) {
        chunks = await getOverviewChunks(env, tenant.id, 4);
      }
      if (chunks.length === 0) {
        chunks = await getOverviewChunks(env, tenant.id, 4);
      }
    }
  }

  if (chunks.length === 0 && tenant.persona) {
    chunks.push({ text: tenant.persona, title: 'Profil Bisnis', score: 1.0 });
  }

  if (chunks.length === 0) {
    const pending = await env.DB.prepare("SELECT id FROM documents WHERE tenant_id = ? AND status IN ('pending','indexing') LIMIT 1")
      .bind(tenant.id).first();
    return localMessage(tenant.language, pending ? 'indexing' : 'noReference');
  }
  const messages: ChatMessage[] = [
    { role: 'system', content: buildSystemMessage(tenant, chunks) },
    ...history.map((turn): ChatMessage => ({ role: turn.role === 'user' ? 'user' : 'assistant', content: turn.content })),
  ];
  if (messages.at(-1)?.role !== 'user' || messages.at(-1)?.content !== job.text) messages.push({ role: 'user', content: job.text });
  const config = await resolveLlmConfig(env, tenant);
  let text = '';
  for (let round = 0; round < 3; round++) {
    const owner = await reloadConversation(env, conversation.id);
    if (owner.owner_version !== conversation.owner_version || owner.status !== 'bot') return '';
    const result = await complete(config, messages, true, { maxTokens: 800 });
    await recordTokens(env, tenant.id, result.inputTokens, result.outputTokens, {
      provider: config.provider, source: 'generation', billing: tenant.llm_key_enc ? 'byok' : 'platform' });
    const after = await reloadConversation(env, conversation.id);
    if (after.owner_version !== conversation.owner_version || after.status !== 'bot') return '';
    if (result.finishReason === 'content_filter') throw new Error('Provider menahan jawaban.');
    text = result.text;
    if (!result.toolCalls.length) break;
    messages.push({ role: 'assistant', content: result.text || null, tool_calls: result.toolCalls });
    for (const call of result.toolCalls) {
      if (call.function.name === 'escalate_to_human') {
        const args = parseToolArguments(call);
        const replyText = result.text?.trim() || localMessage(tenant.language, 'handover');
        const changed = await handover(env, tenant, conversation, job.waMessageId, String(args.reason ?? 'Customer memerlukan bantuan agent.').slice(0, 500), replyText, job.replayId ?? job.waMessageId);
        return changed ? replyText : '';
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: await captureLead(env, tenant, conversation, call) });
    }
  }
  if (!text) throw new Error('Provider tidak menghasilkan jawaban setelah pemanggilan tool.');
  // Numbers the customer supplied are fair to repeat back, so the message
  // being answered counts as a source alongside the passages.
  const verdict = checkGrounding(text, chunks, job.text);
  if (!verdict.ok) {
    const changed = await handover(env, tenant, conversation, job.waMessageId, `Jawaban memuat angka yang tidak didukung sumber: ${verdict.unsupported.join(', ')}`, localMessage(tenant.language, 'money'), job.replayId ?? job.waMessageId);
    return changed ? localMessage(tenant.language, 'money') : '';
  }
  return text;
}

export async function captureLead(env: Env, tenant: Tenant, conversation: Conversation, call: ToolCall): Promise<string> {
  if (call.function.name !== 'capture_lead') return 'Unknown tool';
  const input = parseToolArguments(call);
  const name = String(input.name ?? '').trim().slice(0, 120);
  const interest = String(input.interest ?? '').trim().slice(0, 1000);
  if (!name || !interest) return 'Lead not saved: ask for name and product interest first.';
  const email = String(input.email ?? '').trim().slice(0, 200);
  const notes = String(input.notes ?? '').trim().slice(0, 2000);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO leads (id, tenant_id, conversation_id, phone, created_at, updated_at)
      SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM leads WHERE tenant_id = ? AND conversation_id = ?)`)
      .bind(newId('led'), tenant.id, conversation.id, conversation.contact_wa_id, nowSeconds(), nowSeconds(), tenant.id, conversation.id),
    env.DB.prepare(`UPDATE leads SET name = ?, email = COALESCE(NULLIF(?, ''), email), interest = ?,
      notes = COALESCE(NULLIF(?, ''), notes), updated_at = ?
      WHERE id = (SELECT id FROM leads WHERE tenant_id = ? AND conversation_id = ? ORDER BY created_at, id LIMIT 1)`)
      .bind(name, email, interest, notes, nowSeconds(), tenant.id, conversation.id),
  ]);
  return 'Lead saved or updated in this conversation.';
}
