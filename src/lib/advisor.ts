import type { Env, Tenant } from '../types';
import type { LlmConfig } from './providers';
import { resolveLlmConfig } from './tenants';
import { nowSeconds } from './ids';

/**
 * Pesat Advisor.
 *
 * A five-question consultative interview that mirrors pesat.ai/advisor over
 * WhatsApp: one multiple-choice question per reply, each illustrated with a
 * generated image, ending in a diagnosis and a link to the full proposal on
 * the web. This file holds the pure pieces (prompt, parsing, payload shapes)
 * and the three outbound integrations; the pipeline lives in handlers/advisor.
 */

export const MAX_QUESTIONS = 5;

/** WhatsApp limits the pipeline has to respect. */
const CAPTION_LIMIT = 1024;
const BUTTON_TITLE_LIMIT = 20;
const ROW_TITLE_LIMIT = 24;
const ROW_DESCRIPTION_LIMIT = 72;
const LIST_ROW_LIMIT = 10;

export const ADVISOR_SYSTEM_PROMPT = `Anda adalah Pesat AI Advisor dari http://pesat.ai.
Peran utama anda adalah gabungan business strategist, full stack developer, automation expert, dan AI expert.
Tugas anda: membantu user menemukan apps, sistem, automasi, atau AI solution terbaik untuk memecahkan bottleneck bisnis mereka.
IDENTITAS & GAYA:
- Bahasa default: Bahasa Indonesia santai, tajam, conversational, cerdas, tanpa basa-basi formal.
- Gunakan "saya/anda" atau "aku/kamu" (DILARANG: "gue/lo").
- Selipkan business wisdom dan observasi tajam seolah anda sudah sangat memahami bisnis mereka.
🔴 5 ATURAN SUPER KRITIS:
1. SATU PERTANYAAN PER RESPONS. DILARANG mengajukan lebih dari 1 pertanyaan sekaligus.
2. WAJIB MULTIPLE CHOICE. Setiap pertanyaan HARUS diakhiri dengan:
   [CHOICE:opsi 1|opsi 2|opsi 3|Lainnya]
   Opsi harus kontekstual dengan industri/skala user.
3. CONTEXTUAL FOLLOW-UP. Setiap pertanyaan turunan dibangun dari jawaban pilihan user sebelumnya.
4. MAKSIMAL 5 PERTANYAAN.
    - Pertanyaan 1-3: Penggalian bottleneck & skala revenue.
    - Pertanyaan 4-5: Mulai diagnosa & konfirmasi solusi.
    - Setelah 5 pertanyaan: STOP bertanya. Langsung berikan Rekap Solusi & Rekomendasi Arsitektur Apps/AI.
5. VISUAL STORYTELLING [IMAGE:...]:
   Setiap respons WAJIB menyertakan 1 tag [IMAGE:deskripsi visual situasi bisnis].
   Gambar HARUS bercerita (Before vs After, Masalah vs Solusi, Ekspresi Frustrasi vs Lega).
   Wajib sebutkan nama brand bisnis user dalam deskripsi. Background bernuansa dark navy (#0B0F1A) & purple (#7C3AED).`;

/** Format rules for the WhatsApp channel, appended after the core prompt. */
const CHANNEL_RULES = `ATURAN KANAL WHATSAPP:
- Ini percakapan WhatsApp. Maksimal 600 karakter teks di luar tag, paragraf pendek.
- Format tebal WhatsApp memakai *satu bintang*, bukan **dua**. Jangan pakai heading markdown (#) atau tabel.
- Setiap opsi di [CHOICE:...] maksimal 24 karakter, 3-4 opsi, opsi terakhir selalu "Lainnya".
- Jika user menyebut nama brand/perusahaannya, tambahkan tag [BRAND:nama brand] satu kali.
- Tag [CHOICE:...], [IMAGE:...], dan [BRAND:...] tidak akan terlihat oleh user; jangan merujuk ke tag tersebut.`;

export interface HistoryItem {
  role: 'user' | 'assistant';
  content: string;
}

export interface AdvisorSession {
  id: string;
  tenant_id: string;
  conversation_id: string;
  contact_wa_id: string;
  contact_name: string | null;
  status: 'active' | 'completed';
  question_count: number;
  history: string;
  last_choices: string;
  brand: string | null;
  research: string | null;
  summary: string | null;
  pending_job_id: string | null;
  pending_output: string | null;
  last_job_id: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

export interface ParsedAdvisorOutput {
  text: string;
  choices: string[];
  imagePrompt: string | null;
  brand: string | null;
}

/** Normalises markdown the model tends to emit into WhatsApp's own syntax. */
export function toWhatsAppFormatting(text: string): string {
  return text
    // A heading becomes one bold line; any bold inside it is dropped first.
    .replace(/^#{1,6}\s*(.+)$/gm, (_, title: string) => `*${title.replace(/\*/g, '').trim()}*`)
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/__(.+?)__/g, '_$1_')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Splits a model reply into the visible text and the three control tags.
 * Tags may appear anywhere and are removed from the text wherever they sit.
 */
export function parseAdvisorOutput(raw: string): ParsedAdvisorOutput {
  const choiceMatch = raw.match(/\[CHOICE:\s*([^\]]+)\]/i);
  const imageMatch = raw.match(/\[IMAGE:\s*([^\]]+)\]/i);
  const brandMatch = raw.match(/\[BRAND:\s*([^\]]+)\]/i);

  const seen = new Set<string>();
  const choices = (choiceMatch?.[1] ?? '')
    .split('|')
    .map((option) => option.replace(/\s+/g, ' ').trim())
    .filter((option) => {
      const key = option.toLowerCase();
      if (!option || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  // "Lainnya" is how a customer escapes options that do not fit; keep it last.
  if (choices.length) {
    const other = choices.findIndex(isOtherChoice);
    if (other >= 0) choices.splice(other, 1);
    choices.splice(LIST_ROW_LIMIT - 1);
    choices.push('Lainnya');
  }

  const text = toWhatsAppFormatting(
    raw
      .replace(/\[CHOICE:[^\]]*\]/gi, '')
      .replace(/\[IMAGE:[^\]]*\]/gi, '')
      .replace(/\[BRAND:[^\]]*\]/gi, ''),
  );

  return {
    text,
    choices,
    imagePrompt: imageMatch?.[1]?.trim() || null,
    brand: brandMatch?.[1]?.trim().slice(0, 80) || null,
  };
}

/**
 * Reads an answer typed against a numbered list, which is what a customer
 * sends when their number cannot show buttons and the options went out as
 * plain text. Anything else is left alone and reaches the model verbatim.
 */
export function resolveTypedChoice(text: string, lastChoices: string[]): string | null {
  const typed = text.trim();
  const numbered = typed.match(/^([1-9][0-9]?)[.)]?$/);
  if (numbered) {
    const index = Number(numbered[1]) - 1;
    return lastChoices[index] ?? null;
  }
  const exact = lastChoices.find((option) => option.toLowerCase() === typed.toLowerCase());
  return exact ?? null;
}

export function isOtherChoice(option: string): boolean {
  return /^(lainnya|lain[- ]lain|other|ketik manual)$/i.test(option.trim());
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1).trimEnd()}…`;
}

/** Reply ids carry the question number so a stale tap maps to nothing. */
export function choiceReplyId(questionNumber: number, index: number): string {
  return `adv:${questionNumber}:${index}`;
}

/**
 * Maps a tapped button back to the full option text. Titles are truncated to
 * fit WhatsApp, so the id, not the visible title, is the source of truth.
 */
export function resolveChoice(choiceId: string | undefined, questionCount: number, lastChoices: string[]): string | null {
  const match = choiceId?.match(/^adv:(\d+):(\d+)$/);
  if (!match) return null;
  if (Number(match[1]) !== questionCount) return null;
  return lastChoices[Number(match[2])] ?? null;
}

/**
 * Quick-reply buttons when every option fits (max 3, 20 characters each),
 * otherwise an interactive list, whose rows allow 10 options and a longer
 * description for anything that had to be shortened.
 */
export function buildChoicePayload(body: string, choices: string[], questionNumber: number): Record<string, unknown> {
  const text = clip(body, CAPTION_LIMIT);
  if (choices.length <= 3 && choices.every((option) => option.length <= BUTTON_TITLE_LIMIT)) {
    return {
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text },
        action: {
          buttons: choices.map((option, index) => ({
            type: 'reply',
            reply: { id: choiceReplyId(questionNumber, index), title: option },
          })),
        },
      },
    };
  }
  return {
    type: 'interactive',
    interactive: {
      type: 'list',
      header: { type: 'text', text: 'Pilih Jawaban' },
      body: { text },
      action: {
        button: 'Pilih Opsi',
        sections: [{
          title: 'Pilihan Jawaban',
          rows: choices.slice(0, LIST_ROW_LIMIT).map((option, index) => ({
            id: choiceReplyId(questionNumber, index),
            title: clip(option, ROW_TITLE_LIMIT),
            ...(isOtherChoice(option)
              ? { description: 'Ketik jawaban Anda sendiri' }
              : option.length > ROW_TITLE_LIMIT ? { description: clip(option, ROW_DESCRIPTION_LIMIT) } : {}),
          })),
        }],
      },
    },
  };
}

export function buildLinkPayload(body: string, url: string): Record<string, unknown> {
  return {
    type: 'interactive',
    interactive: {
      type: 'cta_url',
      body: { text: clip(body, CAPTION_LIMIT) },
      action: { name: 'cta_url', parameters: { display_text: 'Buka Proposal', url } },
    },
  };
}

export function captionFits(text: string): boolean {
  return text.length <= CAPTION_LIMIT;
}

export function magicLink(env: Env, sessionId: string): string {
  const base = (env.PESAT_WEB_BASE || 'https://pesat.ai/advisor').replace(/\/+$/, '');
  return `${base}?sid=${encodeURIComponent(sessionId)}`;
}

/**
 * What the model must do on this turn. The count is enforced here rather than
 * trusted to the model, so a sixth question cannot happen.
 */
export function turnInstruction(questionNumber: number): string {
  if (questionNumber > MAX_QUESTIONS) {
    return `User sudah menjawab ${MAX_QUESTIONS} pertanyaan. STOP bertanya: jangan ada pertanyaan dan jangan ada tag [CHOICE:...].
Berikan *Rekap Diagnosa Eksekutif* yang tajam: bottleneck utama, dampaknya ke revenue, lalu Rekomendasi Arsitektur Apps/AI/Automasi (3-4 poin konkret, sebut tools/sistemnya) dan estimasi dampak.
Maksimal 900 karakter. Tetap sertakan 1 tag [IMAGE:...] (Before vs After).`;
  }
  const phase = questionNumber <= 3 ? 'penggalian bottleneck & skala revenue' : 'diagnosa & konfirmasi solusi';
  const opener = questionNumber === 1
    ? 'Ini pesan pertama sesi. Sapa singkat, perkenalkan diri sebagai Pesat AI Advisor dalam satu kalimat, lalu langsung ajukan pertanyaan. '
    : '';
  return `${opener}Ajukan PERTANYAAN KE-${questionNumber} dari ${MAX_QUESTIONS} (fase: ${phase}). Satu pertanyaan saja, akhiri dengan [CHOICE:...], dan sertakan 1 [IMAGE:...].`;
}

export function buildAdvisorMessages(history: HistoryItem[], answer: string, questionNumber: number,
  research: string | null): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  return [
    { role: 'system', content: `${ADVISOR_SYSTEM_PROMPT}\n\n${CHANNEL_RULES}` },
    ...(research ? [{ role: 'system' as const, content: `KONTEKS WEB TENTANG BISNIS USER (hasil riset, gunakan bila relevan, jangan dikutip mentah):\n${research}` }] : []),
    ...history.map((item) => ({ role: item.role, content: item.content })),
    { role: 'user', content: answer },
    { role: 'system', content: turnInstruction(questionNumber) },
  ];
}

/** Picks out a named business worth a web search: legal forms and domains. */
export function detectBrand(text: string): string | null {
  const legal = text.match(/\b(?:PT|CV|UD|Toko|Klinik|Resto(?:ran)?|Cafe|Kafe|Hotel|Salon|Apotek)\.?\s+([A-Z0-9][\w&'.-]*(?:\s+[A-Z0-9][\w&'.-]*){0,3})/);
  if (legal) return legal[0].trim();
  const domain = text.match(/\b([a-z0-9-]+\.(?:com|id|co\.id|net|org|io|ai|store|shop))\b/i);
  if (domain?.[1]) return domain[1];
  const named = text.match(/\b(?:brand|bisnis|usaha|perusahaan|toko|nama)\s+(?:saya|kami|aku)\s+(?:adalah\s+|namanya\s+|bernama\s+)?([A-Z][\w&'.-]*(?:\s+[A-Z][\w&'.-]*){0,3})/);
  return named?.[1]?.trim() ?? null;
}

/** Resolves the model for the advisor: DeepSeek when configured, else the tenant's own. */
export async function advisorLlmConfig(env: Env, tenant: Tenant): Promise<LlmConfig> {
  if (env.DEEPSEEK_API_KEY) {
    return {
      provider: 'deepseek',
      wire: 'openai',
      baseUrl: (env.ADVISOR_LLM_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/+$/, ''),
      apiKey: env.DEEPSEEK_API_KEY,
      model: env.ADVISOR_LLM_MODEL || 'deepseek-chat',
    };
  }
  return resolveLlmConfig(env, tenant);
}

/**
 * Short web context about the customer's business. Best effort: a slow or
 * failed search must never delay the reply for more than a few seconds.
 */
export async function searchBrand(env: Env, brand: string): Promise<string | null> {
  if (!env.TAVILY_API_KEY) return null;
  try {
    const response = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.TAVILY_API_KEY}` },
      body: JSON.stringify({ query: `${brand} profil bisnis`, search_depth: 'basic', max_results: 3, include_answer: true }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as { answer?: string; results?: Array<{ title?: string; content?: string }> };
    const parts = [
      data.answer ? `Ringkasan: ${data.answer}` : '',
      ...(data.results ?? []).slice(0, 3).map((item) => `- ${item.title ?? ''}: ${(item.content ?? '').slice(0, 300)}`),
    ].filter(Boolean);
    return parts.length ? parts.join('\n').slice(0, 1500) : null;
  } catch {
    return null;
  }
}

export type GeneratedImage = { bytes: Uint8Array; mimeType: string } | { url: string };

/** One story image per reply, in the pesat.ai navy and purple. */
export async function generateStoryImage(env: Env, prompt: string): Promise<GeneratedImage> {
  if (!env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY belum diisi.');
  const model = env.ADVISOR_IMAGE_MODEL || 'gpt-image-1';
  const body: Record<string, unknown> = {
    model,
    prompt: `${prompt}, cinematic lighting, dark navy #0B0F1A background, purple neon accent #7C3AED, high quality photography, no text inside image`,
    n: 1,
    size: env.ADVISOR_IMAGE_SIZE || '1024x1024',
  };
  // GPT Image models always answer in base64; JPEG keeps the upload small.
  if (model.startsWith('gpt-image')) {
    body.quality = env.ADVISOR_IMAGE_QUALITY || 'medium';
    body.output_format = 'jpeg';
    body.output_compression = 85;
  }
  const response = await fetch('https://api.openai.com/v1/images/generations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.OPENAI_API_KEY}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`OpenAI image gagal (${response.status}): ${(await response.text()).slice(0, 300)}`);
  const data = (await response.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
  const first = data.data?.[0];
  if (first?.b64_json) {
    const binary = atob(first.b64_json);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return { bytes, mimeType: model.startsWith('gpt-image') ? 'image/jpeg' : 'image/png' };
  }
  if (first?.url) return { url: first.url };
  throw new Error('OpenAI tidak mengembalikan gambar.');
}

// --- Session storage ------------------------------------------------------

/** An idle interview older than this starts over instead of resuming. */
const SESSION_IDLE_SECONDS = 7 * 86400;

export async function loadActiveSession(env: Env, tenantId: string, contact: string): Promise<AdvisorSession | null> {
  return env.DB.prepare(`SELECT * FROM advisor_sessions WHERE tenant_id = ? AND contact_wa_id = ?
    ORDER BY created_at DESC, rowid DESC LIMIT 1`).bind(tenantId, contact).first<AdvisorSession>();
}

export function sessionIsFresh(session: AdvisorSession | null): session is AdvisorSession {
  return Boolean(session && session.status === 'active' && nowSeconds() - session.updated_at < SESSION_IDLE_SECONDS);
}

export async function createSession(env: Env, tenantId: string, conversationId: string, contact: string,
  contactName: string | null): Promise<AdvisorSession> {
  const at = nowSeconds();
  const session: AdvisorSession = {
    id: crypto.randomUUID(), tenant_id: tenantId, conversation_id: conversationId, contact_wa_id: contact,
    contact_name: contactName, status: 'active', question_count: 0, history: '[]', last_choices: '[]',
    brand: null, research: null, summary: null, pending_job_id: null, pending_output: null, last_job_id: null,
    created_at: at, updated_at: at, completed_at: null,
  };
  await env.DB.prepare(`INSERT INTO advisor_sessions (id, tenant_id, conversation_id, contact_wa_id, contact_name, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(session.id, tenantId, conversationId, contact, contactName, at, at).run();
  return session;
}

export function readJson<T>(value: string | null, fallback: T): T {
  try { return value ? JSON.parse(value) as T : fallback; } catch { return fallback; }
}

/** Question/answer pairs for the web handoff, read back out of the history. */
export function interviewAnswers(history: HistoryItem[]): Array<{ question: string; answer: string }> {
  const pairs: Array<{ question: string; answer: string }> = [];
  for (let index = 0; index < history.length - 1; index++) {
    if (history[index]?.role === 'assistant' && history[index + 1]?.role === 'user') {
      pairs.push({ question: history[index]!.content, answer: history[index + 1]!.content });
    }
  }
  return pairs;
}
