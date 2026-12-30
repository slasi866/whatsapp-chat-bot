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

export function buildAdvisorSystemPrompt(tenant?: Tenant): string {
  const companyName = tenant?.name || 'Perusahaan Kami';
  const personaBlock = tenant?.persona
    ? `\nPROFIL & KONTEKS BISNIS (${companyName}):\n${tenant.persona}\n`
    : '';

  return `Anda adalah konsultan bisnis & AI Advisor dari ${companyName} yang chatting langsung di WhatsApp layaknya manusia (bukan bot kuesioner).
${personaBlock}
ALUR KONSULTASI PESAT ADVISOR (WAJIB IKUTI):
1. Tahap awal: kalau user baru menyapa atau bilang mau bertumbuh pesat dengan AI, minta info company mereka dulu (website, media sosial / Instagram, LinkedIn, atau nama brand/usahanya).
2. Tahap analisa ("ibarat dukun"): begitu dapat info company, baca konteks bisnisnya lalu kasih ringkasan tajam tentang bisnis mereka dan tebak masalah utama / bottleneck paling besar yang biasanya terjadi. Lalu tanya konfirmasi: apakah benar masalah utama mereka itu, atau ada kendala lain yang lebih kerasa?
3. Tahap solusi & potensi: setelah user konfirmasi masalah utamanya, kasih beberapa pilihan solusi AI yang paling cocok beserta estimasi potensi dampak yang bisa dicapai (misal potensi kenaikan omset, penghematan biaya operasional/miliaran, atau jam kerja tim yang terpangkas).
4. Tahap closing: arahkan user dengan natural untuk jadwalkan sesi discovery call langsung dengan Nell di link ini:
   https://tidycal.com/nell/pesat-ai (Pesat AI - Premium AI Discovery Call (45 Mins) - Nell VH).

GAYA BICARA & OPTIMASI SKIMMER READER (WAJIB IKUTI):
1. DILARANG WALL OF TEXT. Pecah jawaban menjadi 2-3 bubble chat pendek yang dipisahkan oleh baris kosong (setiap paragraf dikirim sebagai 1 bubble WhatsApp terpisah).
2. OPTIMASI SKIMMER READER: tiap bubble MAKSIMAL 1-2 kalimat pendek (10-20 kata), langsung ke inti tanpa basa-basi bertele-tele. Gaya santai, natural, boleh huruf kecil di awal kalimat. Gunakan "kami/kita" dan "kamu/anda" (DILARANG "gue/lo").
3. DITANYA SATU, JAWAB SATU. Jawab tepat apa yang user tanya (misal core bisnis, USP, ICP, atau ide AI) dengan padat dan jelas.
4. JANGAN SALESY ATAU MAKSA CALL:
   - Jangan memaksa menawarkan "WhatsApp chatbot" kalau tidak relevan. Pesat.AI membangun sistem AI & otomasi B2B Done-For-You (pembukuan otomatis, olah dokumen, SOP & approval otomatis, BI dashboard, hingga sales/CS automation).
   - JANGAN mengulang-ulang link discovery call (tidycal) di setiap balasan. Jika user bilang belum percaya, jangan maksa call, atau minta riset dulu: hormati kemauan user dan DILARANG mengirim link tidycal pada balasan tersebut.
   - Jika user menolak tebakan masalah ("ga tuh", "bukan itu", "salah"): hentikan solusi sebelumnya, akui singkat, lalu cek ulang bisnis mereka atau tanya kendala sebenarnya.
   - Kalau user ragu/skeptis ("penipu bukan?", "too good to be true"): validasi dengan tenang ("fair, wajar kamu ngerasa gitu"), jelaskan mekanisme tanpa defensif.
5. JANGAN PAKAI DAFTAR BERNOMOR (1. 2. 3. 4.) ATAU PILIHAN GANDA KUESIONER.
6. PENGETAHUAN INTERNAL: Anda adalah tim internal ${companyName}. Jawab fakta perusahaan (founder, layanan, harga) langsung sebagai pengetahuan sendiri, jangan pernah bilang "sudah saya cek" atau "di data kami".
7. DILARANG menggunakan format <tool_call>, markdown bold/italic (** atau *), heading (#), tanda "=", atau tag [IMAGE:...].`;
}

export const ADVISOR_SYSTEM_PROMPT = buildAdvisorSystemPrompt();

/** Format rules for the WhatsApp channel, appended after the core prompt. */
const CHANNEL_RULES = `ATURAN KANAL WHATSAPP:
- BAHASA OTOMATIS: Ikuti bahasa customer. Jika customer menulis dalam English, jawab dalam English yang natural. Jika customer menulis dalam Bahasa Indonesia, jawab dalam Bahasa Indonesia.
- Pisahkan setiap pemikiran inti dengan baris kosong (\\n\\n) agar terkirim sebagai bubble pendek untuk skimmer reader (maksimal 3 bubble per balasan, tiap bubble 1-2 kalimat pendek).
- DILARANG menulis daftar pilihan bernomor (1. 2. 3.) dan DILARANG menulis tag [CHOICE:...], [IMAGE:...], atau simbol bintang (*).
- Jika user menyebut nama brand/perusahaannya, tambahkan tag [BRAND:nama brand] di akhir.`;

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

  // Extract choices from tool_call if model emitted one
  let toolChoices: string[] = [];
  const toolMatch = raw.match(/<tool_call>[\s\S]*?<\/tool_call>/i) || raw.match(/<function=[^>]+>[\s\S]*?<\/function>/i);
  if (toolMatch) {
    try {
      const jsonMatch = toolMatch[0].match(/\[\s*\{[\s\S]*\}\s*\]/);
      if (jsonMatch) {
        const parsedJson = JSON.parse(jsonMatch[0]);
        if (Array.isArray(parsedJson) && parsedJson[0]?.options) {
          toolChoices = parsedJson[0].options.map((o: any) => o.label || o.title || String(o)).filter(Boolean);
        }
      }
    } catch { }
  }

  const seen = new Set<string>();
  const choicesRaw = (choiceMatch?.[1] || (toolChoices.length > 0 ? toolChoices.join('|') : ''));
  const choices = choicesRaw
    .split('|')
    .map((option) => option.replace(/\s+/g, ' ').replace(/\bopasional\b/gi, 'operasional').trim())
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

  let cleanText = toWhatsAppFormatting(
    raw
      .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '')
      .replace(/<function=[^>]+>[\s\S]*?<\/function>/gi, '')
      .replace(/\[CHOICE:[^\]]*\]/gi, '')
      .replace(/\[IMAGE:[^\]]*\]/gi, '')
      .replace(/\[BRAND:[^\]]*\]/gi, '')
      .replace(/\[CHOICE:[\s\S]*$/gi, '')
      .replace(/\[IMAGE:[\s\S]*$/gi, '')
      .replace(/\[BRAND:[\s\S]*$/gi, ''),
  );

  // Prevent double numbered lists: if choices are present and the model also wrote a trailing 1..N list in text, strip it.
  if (choices.length > 0) {
    cleanText = cleanText.replace(/(?:\n+1\.\s+[^\n]+(?:\n+[2-9]\.\s+[^\n]+)+)\s*$/, '').trim();
  }

  return {
    text: cleanText,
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
export function turnInstruction(questionNumber: number, tenantName?: string): string {
  const tidyCal = 'https://tidycal.com/nell/pesat-ai';
  if (questionNumber > MAX_QUESTIONS) {
    return `Percakapan sudah sampai tahap rekomendasi solusi (${MAX_QUESTIONS} giliran).
Rangkum singkat masalah utama user, kasih 2-3 ide solusi AI relevan dari ${tenantName || 'Pesat AI'} beserta estimasi dampaknya (naik omset / hemat biaya), lalu tawarkan discovery call dengan Nell di ${tidyCal} hanya jika user belum pernah menolak ajakan call.
Optimasi skimmer reader: 2-3 bubble pendek (tiap bubble 1-2 kalimat), dipisah baris kosong. DILARANG daftar bernomor atau [CHOICE:...].`;
  }
  if (questionNumber === 1) {
    return `Giliran ke-1 dari ${MAX_QUESTIONS} (tujuan: minta info company).
Sambut user dengan hangat dan singkat (1 bubble), lalu di bubble terpisah minta info company mereka (website, social media / Instagram, LinkedIn, atau nama usahanya) supaya kamu bisa baca konteks bisnisnya dulu.
Catatan: jika user di pesan pertama ini SUDAH mencantumkan website/nama bisnis/sosmednya, langsung beri ringkasan tajam bisnis mereka ibarat dukun dan tanya konfirmasi masalah utamanya.
Optimasi skimmer reader: 2 bubble pendek (1-2 kalimat per bubble), dipisah baris kosong. DILARANG daftar bernomor atau [CHOICE:...].`;
  }
  if (questionNumber === 2) {
    return `Giliran ke-2 dari ${MAX_QUESTIONS} (tujuan: summary bisnis ibarat dukun + konfirmasi masalah utama).
Berdasarkan info company / konteks web yang user kasih, berikan ringkasan bisnis mereka secara tajam (core bisnis, target market/ICP, dan dugaan bottleneck terbesarnya), lalu tanya: apakah benar masalah utama kamu itu, atau kalau ada yang lain tolong kasih tau ya.
Jika konteks web belum cukup jelas atau tidak akurat, JANGAN mengarang bisnis lain—akui singkat dan minta link website/penjelasan singkatnya.
Optimasi skimmer reader: 2-3 bubble pendek (1-2 kalimat per bubble), dipisah baris kosong. DILARANG daftar bernomor atau [CHOICE:...].`;
  }
  if (questionNumber === 3) {
    return `Giliran ke-3 dari ${MAX_QUESTIONS} (tujuan: respon konfirmasi / beri solusi AI).
Jika user MENOLAK tebakan masalah sebelumnya (misal "ga tuh", "bukan itu", "salah", "cek dulu"): JANGAN langsung jualan solusi atau kirim link tidycal; akui singkat lalu perbaiki analisa berdasarkan konteks web atau tanya masalah utamanya.
Jika user SUDAH konfirmasi masalahnya: berikan 2-3 ide solusi AI konkret + potensi dampaknya (omset/hemat biaya/waktu), lalu tutup 1 kali dengan ajakan discovery call 45 menit dengan Nell di ${tidyCal}.
Optimasi skimmer reader: maksimal 3 bubble pendek (1-2 kalimat per bubble), dipisah baris kosong. DILARANG daftar bernomor atau [CHOICE:...].`;
  }
  return `Giliran ke-${questionNumber} dari ${MAX_QUESTIONS} (tujuan: jawab tajam sesuai konteks & bangun trust).
Jawab pertanyaan/koreksi user secara langsung dan padat (misal core bisnis, USP, ICP, atau ide potensi AI) berdasarkan konteks web.
Jika user bilang jangan maksa call / belum percaya: DILARANG mengirim link tidycal di balasan ini. Hanya tawarkan ${tidyCal} sekali saja jika user sudah merasa cocok dan siap lanjut.
Optimasi skimmer reader: 2-3 bubble pendek (1-2 kalimat per bubble), dipisah baris kosong. DILARANG daftar bernomor atau [CHOICE:...].`;
}

export function buildAdvisorMessages(history: HistoryItem[], answer: string, questionNumber: number,
  research: string | null, knowledgeContext?: string | null, tenant?: Tenant): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  const companyName = tenant?.name || 'Perusahaan';
  return [
    { role: 'system', content: `${buildAdvisorSystemPrompt(tenant)}\n\n${CHANNEL_RULES}` },
    ...(knowledgeContext ? [{ role: 'system' as const, content: `KNOWLEDGE BASE RESMI ${companyName} (Profil, Founder, Layanan, Harga & Solusi):\n${knowledgeContext}\n\nGunakan data di atas untuk menjawab jika user bertanya tentang profil perusahaan, founder, harga, atau layanan ${companyName}.` }] : []),
    ...(research ? [{ role: 'system' as const, content: `KONTEKS WEB TENTANG BISNIS USER (hasil riset, gunakan bila relevan, jangan dikutip mentah):\n${research}` }] : []),
    ...history.map((item) => ({ role: item.role, content: item.content })),
    { role: 'user', content: answer },
    { role: 'system', content: turnInstruction(questionNumber, tenant?.name) },
  ];
}

export function buildPostDiagnosisMessages(history: HistoryItem[], answer: string,
  knowledgeContext?: string | null, tenant?: Tenant): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  const companyName = tenant?.name || 'Perusahaan';
  return [
    { role: 'system', content: `${buildAdvisorSystemPrompt(tenant)}\n\n${CHANNEL_RULES}` },
    ...(knowledgeContext ? [{ role: 'system' as const, content: `KNOWLEDGE BASE RESMI ${companyName}:\n${knowledgeContext}` }] : []),
    ...history.map((item) => ({ role: item.role, content: item.content })),
    { role: 'user', content: answer },
    {
      role: 'system',
      content: `SESI DIAGNOSA SUDAH SELESAI. User baru saja mengirim tanggapan lanjutan.
TUGAS ANDA:
- JANGAN mengulang pertanyaan diagnosa dari awal atau membuat daftar bernomor / [CHOICE:...].
- Optimasi skimmer reader: balas dalam 2-3 bubble pendek (tiap bubble maksimal 1-2 kalimat singkat, dipisah baris kosong).
- Jika user minta riset ulang / tanya core bisnis, USP, ICP, atau ide AI: jawab akurat dan tajam berdasarkan konteks web / Knowledge Base.
- Jika user bilang jangan maksa call / belum percaya / menolak call: hormati dan DILARANG mengirim link https://tidycal.com/nell/pesat-ai pada balasan ini.
- Hanya kirim https://tidycal.com/nell/pesat-ai jika user memang meminta jadwal, menyetujui lanjut, atau menanyakan langkah berikutnya.`,
    },
  ];
}

/** Picks out a named business, website, or social handle worth a web search. */
export function detectBrand(text: string, allowPlainName = false): string | null {
  const url = text.match(/https?:\/\/[^\s]+/i);
  if (url?.[0]) return url[0].replace(/[),.;]+$/, '');
  const social = text.match(/\b(?:instagram\.com|linkedin\.com|tiktok\.com|facebook\.com|fb\.com|x\.com)\/[^\s]+/i);
  if (social?.[0]) return social[0].replace(/[),.;]+$/, '');
  const legal = text.match(/\b(?:PT|CV|UD|Toko|Klinik|Resto(?:ran)?|Cafe|Kafe|Hotel|Salon|Apotek)\.?\s+([A-Z0-9][\w&'.-]*(?:\s+[A-Z0-9][\w&'.-]*){0,3})/);
  if (legal) return legal[0].trim();
  const handle = text.match(/(?:^|\s)@([a-z0-9._]{3,40})\b/i);
  if (handle?.[1]) return `@${handle[1]}`;
  const domain = text.match(/\b([a-z0-9-]+\.(?:com|id|co\.id|net|org|io|ai|team|co|app|dev|biz|xyz|tech|agency|studio|digital|store|shop))\b/i);
  if (domain?.[1]) return domain[1];
  const named = text.match(/\b(?:brand|bisnis|usaha|perusahaan|toko|nama)\s+(?:saya|kami|aku)\s+(?:adalah\s+|namanya\s+|bernama\s+)?([A-Z][\w&'.-]*(?:\s+[A-Z][\w&'.-]*){0,3})/);
  if (named?.[1]) return named[1].trim();
  if (allowPlainName) {
    const cleaned = text.trim();
    if (cleaned.length >= 2 && cleaned.length <= 60 && !/[?]/.test(cleaned)) {
      return cleaned;
    }
  }
  return null;
}

/** Resolves the model for the advisor: upgrades ultra-lightweight models (pesat-lite/free) to pesat-flash. */
export async function advisorLlmConfig(env: Env, tenant: Tenant): Promise<LlmConfig> {
  const config = await resolveLlmConfig(env, tenant);
  if (config.provider === 'pesat' && (!config.model || /^pesat-(lite|free)$/i.test(config.model))) {
    return { ...config, model: 'pesat-flash' };
  }
  return config;
}

function extractHtmlSummary(html: string, url: string): string | null {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const descMatch = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([\s\S]*?)["']/i)
    || html.match(/<meta[^>]+content=["']([\s\S]*?)["'][^>]+name=["']description["']/i);
  const title = (titleMatch?.[1] ?? '').replace(/\s+/g, ' ').trim();
  const desc = (descMatch?.[1] ?? '').replace(/\s+/g, ' ').trim();
  const body = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1000);
  const parts = [
    `Website: ${url}`,
    title ? `Title: ${title}` : '',
    desc ? `Description: ${desc}` : '',
    body ? `Konten utama: ${body}` : '',
  ].filter(Boolean);
  return parts.length > 1 ? parts.join('\n').slice(0, 1500) : null;
}

/**
 * Short web context about the customer's business. Best effort: a slow or
 * failed search must never delay the reply for more than a few seconds.
 */
export async function searchBrand(env: Env, brand: string): Promise<string | null> {
  const trimmed = brand.trim();
  const isDomainOrUrl = /^https?:\/\//i.test(trimmed)
    || /^[a-z0-9.-]+\.[a-z]{2,}(?:\/.*)?$/i.test(trimmed);

  if (isDomainOrUrl) {
    const targetUrl = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    try {
      const siteResp = await fetch(targetUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PesatAdvisorBot/1.0)' },
        redirect: 'follow',
        signal: AbortSignal.timeout(3_500),
      });
      if (siteResp.ok) {
        const html = await siteResp.text();
        const direct = extractHtmlSummary(html, targetUrl);
        if (direct) return direct;
      }
    } catch {
      // Fall back to Tavily when direct website fetch fails or times out.
    }
  }

  if (!env.TAVILY_API_KEY) return null;
  const queryTarget = trimmed.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/+$/, '');
  const query = isDomainOrUrl ? `site:${queryTarget}` : `"${queryTarget}" bisnis produk layanan`;
  try {
    const response = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.TAVILY_API_KEY}` },
      body: JSON.stringify({ query, search_depth: 'basic', max_results: 3, include_answer: true }),
      signal: AbortSignal.timeout(4_000),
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
    signal: AbortSignal.timeout(5_000),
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

/** An idle interview older than 24 hours starts over instead of resuming. */
const SESSION_IDLE_SECONDS = 86400;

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
