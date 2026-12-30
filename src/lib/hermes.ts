import type { Env, Tenant } from '../types';
import { complete, type ChatMessage } from './llm';
import { resolveLlmConfig } from './tenants';
import { deleteDocument, ingestDocument } from './rag';
import { recordEvent } from './operations';
import { nowSeconds } from './ids';

export interface HermesLearnItem {
  title: string;
  content: string;
  replaces_id?: string | null;
  reason: string;
}

export interface HermesLearnResult {
  analyzedConversations: number;
  learned: Array<{ documentId: string; title: string; reason: string; replaced: boolean }>;
  skippedReason?: string;
}

export interface KbChatAction {
  type: 'upsert_document' | 'delete_document' | 'update_persona';
  title?: string;
  content?: string;
  replaces_id?: string | null;
  document_id?: string;
  persona?: string;
}

export interface KbChatResult {
  reply: string;
  actions_applied: Array<{ type: string; detail: string }>;
  documents_changed: boolean;
}

async function completeWithFallback(env: Env, tenant: Tenant, messages: ChatMessage[], maxTokens = 1600) {
  const primary = await resolveLlmConfig(env, tenant);
  try {
    return await complete(primary, messages, false, { temperature: 0.3, maxTokens });
  } catch (err) {
    if (primary.provider === 'pesat') {
      const fallbackModel = primary.model === 'pesat-flash' ? 'pesat-lite' : 'pesat-flash';
      return await complete({ ...primary, model: fallbackModel }, messages, false, { temperature: 0.3, maxTokens });
    }
    throw err;
  }
}

function extractJsonObject<T>(raw: string): T | null {
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]) as T;
  } catch {
    return null;
  }
}

/**
 * Hermes Self-Learning KB Engine.
 *
 * Scans recent repeated unanswered questions, handovers, fallbacks, and
 * human agent corrections, then synthesizes concise Knowledge Base updates
 * so the bot avoids repeating the same mistakes.
 */
export async function runHermesLearning(env: Env, tenant: Tenant, lookbackDays = 7): Promise<HermesLearnResult> {
  const since = nowSeconds() - lookbackDays * 86400;

  const [gapEvents, agentFixes, existingDocs] = await Promise.all([
    env.DB.prepare(
      `SELECT m.conversation_id, m.role, m.content, m.created_at
       FROM messages m
       WHERE m.tenant_id = ? AND m.created_at >= ?
         AND (
           m.content LIKE '%belum memiliki informasi%'
           OR m.content LIKE '%bantuan agent%'
           OR m.content LIKE '%sedang sibuk sebentar%'
           OR m.role IN ('user', 'agent')
         )
       ORDER BY m.conversation_id, m.created_at DESC
       LIMIT 120`,
    ).bind(tenant.id, since).all<{ conversation_id: string; role: string; content: string; created_at: number }>(),
    env.DB.prepare(
      `SELECT kind, detail, created_at FROM operational_events
       WHERE tenant_id = ? AND created_at >= ? AND kind IN ('handover', 'provider_failed')
       ORDER BY created_at DESC LIMIT 25`,
    ).bind(tenant.id, since).all<{ kind: string; detail: string; created_at: number }>(),
    env.DB.prepare(
      `SELECT id, title, substr(content, 1, 350) AS snippet FROM documents
       WHERE tenant_id = ? AND status IN ('ready', 'indexing')
       ORDER BY updated_at DESC LIMIT 30`,
    ).bind(tenant.id).all<{ id: string; title: string; snippet: string }>(),
  ]);

  // Group snippets by conversation to spot repeated questions / agent answers
  const byConv = new Map<string, Array<{ role: string; content: string }>>();
  for (const row of gapEvents.results) {
    const list = byConv.get(row.conversation_id) ?? [];
    list.push({ role: row.role, content: row.content.slice(0, 300) });
    byConv.set(row.conversation_id, list);
  }

  // Keep conversations that either have an agent correction, handover/fallback, or multiple user turns
  const interesting = [...byConv.entries()]
    .filter(([, msgs]) =>
      msgs.some((m) => m.role === 'agent' || /belum memiliki informasi|bantuan agent|sedang sibuk/i.test(m.content))
      || msgs.filter((m) => m.role === 'user').length >= 2,
    )
    .slice(0, 12);

  if (interesting.length === 0 && agentFixes.results.length === 0) {
    return {
      analyzedConversations: byConv.size,
      learned: [],
      skippedReason: 'Belum ada pola kesalahan berulang atau koreksi agent baru dalam 7 hari terakhir.',
    };
  }

  const transcriptBlock = interesting
    .map(([cid, msgs]) => `[Conv ${cid.slice(-6)}]\n` + msgs.reverse().map((m) => `${m.role}: ${m.content}`).join('\n'))
    .join('\n\n');

  const docsBlock = existingDocs.results.length
    ? existingDocs.results.map((d) => `- ${d.id} | ${d.title}: ${d.snippet}`).join('\n')
    : '(Belum ada dokumen KB)';

  const eventsBlock = agentFixes.results.length
    ? agentFixes.results.map((e) => `- ${e.kind}: ${e.detail}`).join('\n')
    : '(Tidak ada event fallback)';

  const prompt = `Kamu adalah Hermes, sistem self-learning untuk Knowledge Base ${tenant.name}.
Tugasmu: analisa log percakapan & handover berikut, lalu temukan PERTANYAAN YANG BERULANG tidak terjawab, kesalahpahaman bot, atau jawaban koreksi dari agent manusia.

DOKUMEN KB SAAT INI:
${docsBlock}

LOG HANDOVER / GAGAL JAWAB:
${eventsBlock}

SAMPEL PERCAKAPAN TERBARU:
${transcriptBlock}

ATURAN KETAT:
1. HANYA buat/update dokumen jika benar-benar ada pola kesalahan berulang atau informasi penting yang dijawab oleh agent manusia namun belum ada di KB.
2. JANGAN mengarang harga, promo, atau fakta yang tidak ada di percakapan. Jika tidak ada fakta/jawaban baru yang valid, kembalikan array kosong "learnings": [].
3. Jika memperbarui dokumen lama yang topiknya sama, isi "replaces_id" dengan ID dokumen dari daftar di atas.
4. Keluarkan JSON murni:
{
  "learnings": [
    {
      "title": "Judul singkat jelas",
      "content": "Fakta/FAQ lengkap dan akurat untuk Knowledge Base",
      "replaces_id": null,
      "reason": "Alasan singkat kenapa perlu dipelajari"
    }
  ]
}`;

  const result = await completeWithFallback(env, tenant, [{ role: 'user', content: prompt }], 1800);
  const parsed = extractJsonObject<{ learnings?: HermesLearnItem[] }>(result.text);
  const items = Array.isArray(parsed?.learnings) ? parsed.learnings.slice(0, 3) : [];

  const validDocIds = new Set(existingDocs.results.map((d) => d.id));
  const learned: HermesLearnResult['learned'] = [];

  for (const item of items) {
    const title = String(item.title ?? '').trim().slice(0, 120);
    const content = String(item.content ?? '').trim();
    const reason = String(item.reason ?? 'Pola berulang terdeteksi Hermes').trim().slice(0, 200);
    if (!title || content.length < 20) continue;

    const replacesId = item.replaces_id && validDocIds.has(item.replaces_id) ? item.replaces_id : undefined;
    try {
      const ingest = await ingestDocument(env, tenant.id, title, content, 'hermes-auto-learn', replacesId ?? null);
      await recordEvent(env, tenant.id, 'hermes_learned', `${title}: ${reason}`, null, ingest.documentId);
      learned.push({
        documentId: ingest.documentId,
        title,
        reason,
        replaced: Boolean(replacesId),
      });
    } catch (err) {
      console.warn('Hermes ingest skipped', err);
    }
  }

  return {
    analyzedConversations: byConv.size,
    learned,
    ...(learned.length === 0 ? { skippedReason: 'Tidak ditemukan gap berulang baru yang cukup spesifik untuk ditambahkan.' } : {}),
  };
}

/**
 * Internal KB Assistant Chatbot.
 *
 * Allows backend admins/owners to add, update, or remove Knowledge Base entries
 * and bot persona rules simply by chatting in natural language.
 */
export async function runKbChatbot(
  env: Env,
  tenant: Tenant,
  message: string,
  history: Array<{ role: 'user' | 'assistant'; content: string }> = [],
): Promise<KbChatResult> {
  const docs = await env.DB.prepare(
    `SELECT id, title, status, chunk_count, substr(content, 1, 400) AS snippet
     FROM documents WHERE tenant_id = ? AND status != 'superseded'
     ORDER BY updated_at DESC LIMIT 30`,
  ).bind(tenant.id).all<{ id: string; title: string; status: string; chunk_count: number; snippet: string }>();

  const docsSummary = docs.results.length
    ? docs.results.map((d) => `- [${d.id}] ${d.title} (${d.status}, ${d.chunk_count} chunk): ${d.snippet}`).join('\n')
    : '(Belum ada dokumen di Knowledge Base)';

  const systemPrompt = `Kamu adalah Asisten KB Internal untuk tim ${tenant.name}.
Tugasmu membantu pemilik bisnis / admin mengelola Knowledge Base (info produk, harga, FAQ, SOP) dan persona bot semudah mengobrol biasa.

DOKUMEN KNOWLEDGE BASE SAAT INI:
${docsSummary}

PERSONA BOT SAAT INI:
${tenant.persona || '(Belum diisi)'}

CARA KERJA:
- Kalau user memberi info baru (misal: "tambahin promo...", "harga baru...", "jam buka sekarang..."), langsung buat action "upsert_document" dengan judul rapi & isi lengkap yang siap dipakai bot.
- Kalau user ingin mengubah/mengoreksi dokumen yang sudah ada di daftar atas, pakai action "upsert_document" dengan "replaces_id" diisi ID dokumen yang diganti.
- Kalau user meminta menghapus dokumen tertentu, pakai action "delete_document" dengan "document_id" yang valid.
- Kalau user meminta mengubah gaya bicara/aturan umum bot, pakai action "update_persona".
- Kalau user cuma bertanya daftar isi KB atau butuh klarifikasi dulu sebelum menyimpan, kembalikan "actions": [] dan jawab ramah.

KELUARKAN JSON MURNI (tanpa teks lain di luar JSON):
{
  "reply": "Jawaban singkat, ramah, dan jelas ke user dalam Bahasa Indonesia",
  "actions": [
    {
      "type": "upsert_document",
      "title": "Judul Dokumen",
      "content": "Isi lengkap dokumen",
      "replaces_id": null
    }
  ]
}`;

  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt },
    ...history.slice(-8).map((h): ChatMessage => ({ role: h.role, content: h.content })),
    { role: 'user', content: message },
  ];

  const completion = await completeWithFallback(env, tenant, messages, 1800);
  const parsed = extractJsonObject<{ reply?: string; actions?: KbChatAction[] }>(completion.text);

  if (!parsed) {
    return {
      reply: completion.text.trim() || 'Maaf, coba ulangi instruksinya dengan kalimat lebih spesifik ya.',
      actions_applied: [],
      documents_changed: false,
    };
  }

  const validIds = new Set(docs.results.map((d) => d.id));
  const actionsApplied: Array<{ type: string; detail: string }> = [];
  let documentsChanged = false;

  for (const action of (parsed.actions ?? []).slice(0, 5)) {
    if (action.type === 'upsert_document') {
      const title = String(action.title ?? '').trim().slice(0, 120);
      const content = String(action.content ?? '').trim();
      if (!title || !content) continue;
      const replacesId = action.replaces_id && validIds.has(action.replaces_id) ? action.replaces_id : undefined;
      await ingestDocument(env, tenant.id, title, content, 'kb-chatbot', replacesId ?? null);
      documentsChanged = true;
      actionsApplied.push({
        type: replacesId ? 'update_document' : 'add_document',
        detail: `${replacesId ? 'Perbarui' : 'Tambah'}: ${title}`,
      });
    } else if (action.type === 'delete_document' && action.document_id && validIds.has(action.document_id)) {
      await deleteDocument(env, tenant.id, action.document_id);
      documentsChanged = true;
      actionsApplied.push({ type: 'delete_document', detail: `Hapus: ${action.document_id}` });
    } else if (action.type === 'update_persona' && action.persona?.trim()) {
      await env.DB.prepare('UPDATE tenants SET persona = ?, updated_at = ? WHERE id = ?')
        .bind(action.persona.trim().slice(0, 4000), nowSeconds(), tenant.id).run();
      actionsApplied.push({ type: 'update_persona', detail: 'Persona bot diperbarui' });
    }
  }

  return {
    reply: parsed.reply?.trim() || 'Siap, sudah saya proses.',
    actions_applied: actionsApplied,
    documents_changed: documentsChanged,
  };
}
