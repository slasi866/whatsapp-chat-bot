import { fastKeywordRetrieve, getOverviewChunks } from '../lib/rag';
import type { Conversation, Env, InboundJob, Tenant } from '../types';
import {
  type AdvisorSession, type HistoryItem, MAX_QUESTIONS, advisorLlmConfig, buildAdvisorMessages, buildChoicePayload,
  buildLinkPayload, buildPostDiagnosisMessages, captionFits, createSession, detectBrand, generateStoryImage, isOtherChoice, loadActiveSession,
  magicLink, parseAdvisorOutput, readJson, resolveChoice, resolveTypedChoice, searchBrand, sessionIsFresh,
} from '../lib/advisor';
import { appendMessage, reloadConversation } from '../lib/conversations';
import { complete } from '../lib/llm';
import { whatsappClientFor } from '../lib/channel';
import { recordTokens } from '../lib/usage';
import type { WhatsAppClient } from '../lib/whatsapp';
import { errorText, recordEvent } from '../lib/operations';
import { newId, nowSeconds } from '../lib/ids';

/** Words that start a fresh interview at any point. */
const RESTART = /^(mulai|mulai lagi|ulang|ulangi|reset|start|restart)[!.\s]*$/i;
const HOMEPAGE_OPENER = /^halo\s+pesat\b|\bbertumbuh\s+pesat\b/i;
const FRESH_GREETING = /^(?:selamat\s+)?(halo|hai|hi|hello|helo|pagi|siang|sore|malam|sugeng[\s\w]*|ass?alamualaikum|p|permisi|ping)(\s+(min|kak|gan|sis|om|admin|tim|cs|pesat|bot|bos|mas|mba))?[!.\s?]*$/i;

/**
 * One generated reply and how far its delivery got. Persisted before the first
 * send, so a retried queue job resumes where it stopped instead of paying for
 * a second answer or sending the same image twice.
 */
interface PendingOutput {
  answer: string;
  questionNumber: number;
  final: boolean;
  text: string;
  choices: string[];
  brand: string | null;
  research: string | null;
  imageMediaId: string | null;
  imageUrl: string | null;
  sent: { image?: boolean; main?: boolean; choices?: boolean; link?: boolean };
  lastWaId: string | null;
}

/**
 * Runs one turn of the Pesat Advisor interview for an inbound message. The
 * caller has already stored the message, taken the conversation lock and
 * claimed quota; this owns everything from the answer to the dispatch.
 */
export async function handleAdvisor(env: Env, tenant: Tenant, conversation: Conversation, job: InboundJob): Promise<'done' | 'failed'> {
  const wa = await whatsappClientFor(env, tenant);
  return await runTurn(env, tenant, conversation, job, wa);
}

async function runTurn(env: Env, tenant: Tenant, conversation: Conversation, job: InboundJob, wa: WhatsAppClient): Promise<'done' | 'failed'> {
  let session = await loadActiveSession(env, tenant.id, job.from);
  const ownsJob = session && (session.pending_job_id === job.waMessageId || session.last_job_id === job.waMessageId);
  if (ownsJob && session!.last_job_id === job.waMessageId) return 'done';
  const isRecentCompleted = session && session.status === 'completed'
    && (nowSeconds() - (session.completed_at ?? session.updated_at) < 86400)
    && !FRESH_GREETING.test(job.text.trim());
  if (!ownsJob && ((!sessionIsFresh(session) && !isRecentCompleted) || RESTART.test(job.text.trim()) || HOMEPAGE_OPENER.test(job.text.trim()))) {
    session = await createSession(env, tenant.id, conversation.id, job.from, job.contactName);
  }
  const current = session as AdvisorSession;

  let output = current.pending_job_id === job.waMessageId ? readJson<PendingOutput | null>(current.pending_output, null) : null;
  if (!output) {
    const lastChoices = readJson<string[]>(current.last_choices, []);
    const picked = resolveChoice(job.choiceId, current.question_count, lastChoices)
      ?? resolveTypedChoice(job.text, lastChoices);
    if (picked && isOtherChoice(picked)) {
      const id = await wa.sendText(job.from, 'Siap, silakan ketik jawaban anda sendiri ya 👇');
      await logReply(env, conversation, job, 'Siap, silakan ketik jawaban anda sendiri ya 👇', id);
      await env.DB.prepare('UPDATE advisor_sessions SET last_job_id = ?, updated_at = ? WHERE id = ?')
        .bind(job.waMessageId, nowSeconds(), current.id).run();
      return 'done';
    }
    try {
      output = await compose(env, tenant, current, picked ?? job.text, wa, conversation, job);
    } catch (error) {
      await recordEvent(env, tenant.id, 'provider_failed', `Advisor: ${errorText(error)}`, conversation.id, job.waMessageId);
      const sorry = 'Maaf, Advisor sedang sibuk sebentar. Coba kirim ulang jawaban anda dalam 1 menit ya 🙏';
      const id = await wa.sendText(job.from, sorry).catch(() => null);
      await logReply(env, conversation, job, sorry, id);
      return 'failed';
    }
    await env.DB.prepare('UPDATE advisor_sessions SET pending_job_id = ?, pending_output = ?, updated_at = ? WHERE id = ?')
      .bind(job.waMessageId, JSON.stringify(output), nowSeconds(), current.id).run();
  }

  // An agent may have taken the chat over while the model was thinking.
  const owner = await reloadConversation(env, conversation.id);
  if (owner.status !== 'bot' || owner.owner_version !== conversation.owner_version) return 'done';

  await deliver(env, tenant, current, output, job, wa);
  await commit(env, current, output, job);
  await logReply(env, conversation, job, transcriptText(env, current, output), output.lastWaId);
  return 'done';
}

async function compose(env: Env, tenant: Tenant, session: AdvisorSession, answer: string, wa: WhatsAppClient,
  conversation: Conversation, job: InboundJob): Promise<PendingOutput> {
  const history = readJson<HistoryItem[]>(session.history, []);
  const isFollowup = session.status === 'completed';
  const isSideQuestion = !isFollowup && session.question_count > 0
    && !/^[1-9][.)]?$/.test(job.text.trim())
    && /\b(founder|siapa|harga|biaya|paket|lokasi|alamat|bedanya|cara kerja|nell\s*vh)\b/i.test(job.text);
  const questionNumber = isFollowup ? MAX_QUESTIONS : (isSideQuestion ? session.question_count : session.question_count + 1);
  const final = !isFollowup && questionNumber > MAX_QUESTIONS;

  // Step 2a & 2b: Hybrid Knowledge Base retrieval + optional web context in parallel.
  let knowledgeContext: string | null = null;
  let research = session.research;
  const brandHint = detectBrand(answer, questionNumber === 2) ?? session.brand;

  const wantsReResearch = /\b(salah|cek\s*dulu|riset\s*(sendiri|ulang)|bukan\s*itu|tebak\s*bisnis)\b/i.test(answer);

  const [kbResult, brandResult] = await Promise.all([
    (async () => {
      try {
        const chunks = await fastKeywordRetrieve(env, tenant.id, answer, 2).catch(() => []);
        const overview = chunks.length < 1 ? await getOverviewChunks(env, tenant.id, 2).catch(() => []) : [];
        const allChunks = [...chunks, ...overview].slice(0, 2);
        return allChunks.length > 0 ? allChunks.map((c) => `[${c.title}]: ${c.text}`).join('\n\n') : null;
      } catch (err) {
        console.warn('advisor knowledge retrieval failed', err);
        return null;
      }
    })(),
    brandHint && (!research || wantsReResearch) ? searchBrand(env, brandHint) : Promise.resolve(research),
  ]);
  knowledgeContext = kbResult;
  if (brandResult && (!research || wantsReResearch)) research = brandResult;

  // Step 3: the advisor reply (use pesat-flash for clean Indonesian + fallback to pesat-lite on failure).
  let config = await advisorLlmConfig(env, tenant);
  const messages = isFollowup
    ? buildPostDiagnosisMessages(history, answer, knowledgeContext, tenant)
    : buildAdvisorMessages(history, answer, questionNumber, research, knowledgeContext, tenant);
  const runCompose = async (cfg: typeof config) => {
    const res = await complete(cfg, messages, false, { temperature: 0.7, maxTokens: 1600 });
    await recordTokens(env, tenant.id, res.inputTokens, res.outputTokens,
      { provider: cfg.provider, source: 'advisor', billing: 'platform' });
    if (res.finishReason === 'content_filter') throw new Error('Provider menahan jawaban.');
    const out = parseAdvisorOutput(res.text);
    if (!out.text) throw new Error('Model tidak menghasilkan teks jawaban.');
    return out;
  };
  let parsed;
  try {
    parsed = await runCompose(config);
  } catch (err) {
    if (config.provider === 'pesat') {
      const fallbackModel = config.model === 'pesat-flash' ? 'pesat-lite' : 'pesat-flash';
      console.warn(`advisor primary model ${config.model} failed, falling back to ${fallbackModel}`, err);
      config = { ...config, model: fallbackModel };
      parsed = await runCompose(config);
    } else {
      throw err;
    }
  }
  const brand = parsed.brand ?? brandHint ?? null;

  // Step 5: the story image. Optional by design: a failed image still leaves
  // a complete answer, it only loses the illustration.
  let imageMediaId: string | null = null;
  let imageUrl: string | null = null;

  return {
    answer, questionNumber, final, text: parsed.text,
    // The final diagnosis and post-diagnosis follow-ups never offer options.
    choices: (final || isFollowup) ? [] : parsed.choices,
    brand, research, imageMediaId, imageUrl, sent: {}, lastWaId: null,
  };
}

/** The options as plain text, for a number that cannot show buttons. */
function numberedChoices(body: string, choices: string[]): string {
  const list = choices.map((option, index) => `${index + 1}. ${option}`).join('\n');
  return `${body}

${list}

Balas dengan angka pilihan anda, atau tulis jawaban sendiri.`;
}

/** Step 6: image with caption, then the options or the proposal link. */
async function deliver(env: Env, tenant: Tenant, session: AdvisorSession, output: PendingOutput, job: InboundJob, wa: WhatsAppClient) {
  const to = job.from;
  const hasImage = Boolean(output.imageMediaId || output.imageUrl);
  const withChoices = output.choices.length > 0;
  // With an image the text rides as its caption; the options then follow in a
  // short interactive message. Without one the options carry the text itself.
  const textInCaption = hasImage && captionFits(output.text);
  const textInChoices = !textInCaption && withChoices && (tenant.channel === 'waha' || captionFits(output.text));

  const step = async (name: keyof PendingOutput['sent'], send: () => Promise<string | null>) => {
    if (output.sent[name]) return;
    const id = await send();
    output.sent[name] = true;
    output.lastWaId = id ?? output.lastWaId;
    await env.DB.prepare('UPDATE advisor_sessions SET pending_output = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(output), nowSeconds(), session.id).run();
  };

  if (hasImage) {
    await step('image', () => wa.sendPayload(to, {
      type: 'image',
      image: {
        ...(output.imageMediaId ? { id: output.imageMediaId } : { link: output.imageUrl }),
        ...(textInCaption ? { caption: output.text } : {}),
      },
    }));
  }
  // Multi-bubble human pacing: split paragraphs into short WA messages (up to 4, never drop trailing CTA)
  const parts = output.text
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);
  const bubbles = parts.length <= 4 ? parts : [...parts.slice(0, 3), parts.slice(3).join('\n\n')];

  await step('main', async () => {
    let lastId: string | null = null;
    for (let i = 0; i < bubbles.length; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 350));
      lastId = await wa.sendText(to, bubbles[i]!);
    }
    return lastId;
  });

  if (withChoices && tenant.channel !== 'waha') {
    const body = 'Pilih jawaban yang paling sesuai 👇 atau ketik jawaban anda sendiri.';
    await step('choices', async () => {
      try {
        return await wa.sendPayload(to, buildChoicePayload(body, output.choices, output.questionNumber));
      } catch (error) {
        await recordEvent(env, session.tenant_id, 'configuration',
          `Tombol interaktif ditolak WhatsApp, pilihan dikirim sebagai teks: ${errorText(error)}`,
          session.conversation_id, job.waMessageId);
        return wa.sendText(to, numberedChoices(body, output.choices));
      }
    });
  }
}

async function commit(env: Env, session: AdvisorSession, output: PendingOutput, job: InboundJob) {
  const history = readJson<HistoryItem[]>(session.history, []);
  history.push({ role: 'user', content: output.answer }, { role: 'assistant', content: output.text });
  const at = nowSeconds();
  const isCompleted = session.status === 'completed' || output.final;
  await env.DB.prepare(`UPDATE advisor_sessions SET history = ?, question_count = ?, last_choices = ?, brand = ?,
    research = ?, status = ?, summary = ?, completed_at = ?, pending_job_id = NULL, pending_output = NULL,
    last_job_id = ?, updated_at = ? WHERE id = ?`).bind(
    JSON.stringify(history.slice(-24)),
    Math.min(output.questionNumber, MAX_QUESTIONS),
    JSON.stringify(output.choices),
    output.brand,
    output.research,
    isCompleted ? 'completed' : 'active',
    output.final ? output.text : session.summary,
    output.final ? at : session.completed_at,
    job.waMessageId,
    at,
    session.id,
  ).run();

  if (output.final || session.status === 'completed') {
    const emailMatch = output.answer.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
    const email = emailMatch?.[0] ?? '';
    const leadName = session.contact_name || output.brand || 'Prospek Advisor';
    const notes = output.final ? output.text.slice(0, 400) : `Follow-up: ${output.answer.slice(0, 250)}`;
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO leads (id, tenant_id, conversation_id, phone, created_at, updated_at)
        SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM leads WHERE tenant_id = ? AND conversation_id = ?)`)
        .bind(newId('led'), session.tenant_id, session.conversation_id, session.contact_wa_id, at, at, session.tenant_id, session.conversation_id),
      env.DB.prepare(`UPDATE leads SET name = COALESCE(NULLIF(name, ''), ?),
        email = COALESCE(NULLIF(?, ''), email),
        interest = COALESCE(NULLIF(interest, ''), 'Sesi Diagnosa Advisor'),
        notes = ?, updated_at = ?
        WHERE id = (SELECT id FROM leads WHERE tenant_id = ? AND conversation_id = ? ORDER BY created_at, id LIMIT 1)`)
        .bind(leadName, email, notes, at, session.tenant_id, session.conversation_id),
    ]).catch(() => { });
  }
}

/** What the console inbox shows for this turn, since it cannot render images or buttons. */
function transcriptText(env: Env, session: AdvisorSession, output: PendingOutput): string {
  const lines = [output.text];
  if (output.choices.length) lines.push(`\nOpsi: ${output.choices.join(' | ')}`);
  if (output.imageMediaId || output.imageUrl) lines.push('[Gambar ilustrasi terkirim]');
  return lines.join('\n');
}

async function logReply(env: Env, conversation: Conversation, job: InboundJob, content: string, waId: string | null) {
  await appendMessage(env, conversation, {
    role: 'assistant', content, waMessageId: waId, deliveryStatus: 'accepted', operationKey: `${job.waMessageId}:advisor`,
  });
}
