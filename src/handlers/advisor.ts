import type { Conversation, Env, InboundJob, Tenant } from '../types';
import {
  type AdvisorSession, type HistoryItem, MAX_QUESTIONS, advisorLlmConfig, buildAdvisorMessages, buildChoicePayload,
  buildLinkPayload, captionFits, createSession, detectBrand, generateStoryImage, isOtherChoice, loadActiveSession,
  magicLink, parseAdvisorOutput, readJson, resolveChoice, resolveTypedChoice, searchBrand, sessionIsFresh,
} from '../lib/advisor';
import { appendMessage, reloadConversation } from '../lib/conversations';
import { complete } from '../lib/llm';
import { getTenantToken } from '../lib/tenants';
import { recordTokens } from '../lib/usage';
import { createWhatsAppClient, type WhatsAppClient } from '../lib/whatsapp';
import { errorText, recordEvent } from '../lib/operations';
import { nowSeconds } from '../lib/ids';

/** Words that start a fresh interview at any point. */
const RESTART = /^(mulai|mulai lagi|ulang|ulangi|reset|start|restart)[!.\s]*$/i;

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
  const token = await getTenantToken(env, tenant);
  const wa = createWhatsAppClient(env, tenant.wa_phone_number_id as string, token);
  try {
    return await runTurn(env, tenant, conversation, job, wa);
  } finally {
    // Clears the ⏳ the webhook added, whatever the outcome.
    await wa.react(job.from, job.waMessageId, '');
  }
}

async function runTurn(env: Env, tenant: Tenant, conversation: Conversation, job: InboundJob, wa: WhatsAppClient): Promise<'done' | 'failed'> {
  let session = await loadActiveSession(env, tenant.id, job.from);
  const ownsJob = session && (session.pending_job_id === job.waMessageId || session.last_job_id === job.waMessageId);
  if (ownsJob && session!.last_job_id === job.waMessageId) return 'done';
  if (!ownsJob && (!sessionIsFresh(session) || RESTART.test(job.text.trim()))) {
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

  await deliver(env, current, output, job, wa);
  await commit(env, current, output, job);
  await logReply(env, conversation, job, transcriptText(env, current, output), output.lastWaId);
  return 'done';
}

async function compose(env: Env, tenant: Tenant, session: AdvisorSession, answer: string, wa: WhatsAppClient,
  conversation: Conversation, job: InboundJob): Promise<PendingOutput> {
  const history = readJson<HistoryItem[]>(session.history, []);
  const questionNumber = session.question_count + 1;
  const final = questionNumber > MAX_QUESTIONS;

  // Step 2: web context, once per session, only when a business is named.
  let research = session.research;
  const brandHint = detectBrand(answer) ?? session.brand;
  if (!research && brandHint) research = await searchBrand(env, brandHint);

  // Step 3: the advisor reply.
  const config = await advisorLlmConfig(env, tenant);
  const result = await complete(config, buildAdvisorMessages(history, answer, questionNumber, research), false,
    { temperature: 0.7, maxTokens: 900 });
  await recordTokens(env, tenant.id, result.inputTokens, result.outputTokens,
    { provider: config.provider, source: 'advisor', billing: 'platform' });
  if (result.finishReason === 'content_filter') throw new Error('Provider menahan jawaban.');

  // Step 4: split the reply from its control tags.
  const parsed = parseAdvisorOutput(result.text);
  if (!parsed.text) throw new Error('Model tidak menghasilkan teks jawaban.');
  const brand = parsed.brand ?? brandHint ?? null;

  // Step 5: the story image. Optional by design: a failed image still leaves
  // a complete answer, it only loses the illustration.
  let imageMediaId: string | null = null;
  let imageUrl: string | null = null;
  if (parsed.imagePrompt && env.OPENAI_API_KEY) {
    try {
      const prompt = brand && !parsed.imagePrompt.toLowerCase().includes(brand.toLowerCase())
        ? `${parsed.imagePrompt} (brand: ${brand})` : parsed.imagePrompt;
      const image = await generateStoryImage(env, prompt);
      if ('url' in image) imageUrl = image.url;
      else imageMediaId = await wa.uploadMedia(image.bytes, image.mimeType);
    } catch (error) {
      await recordEvent(env, tenant.id, 'advisor_image_failed', errorText(error), conversation.id, job.waMessageId);
    }
  }

  return {
    answer, questionNumber, final, text: parsed.text,
    // The final diagnosis never offers options, whatever the model wrote.
    choices: final ? [] : parsed.choices,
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
async function deliver(env: Env, session: AdvisorSession, output: PendingOutput, job: InboundJob, wa: WhatsAppClient) {
  const to = job.from;
  const hasImage = Boolean(output.imageMediaId || output.imageUrl);
  const withChoices = output.choices.length > 0;
  // With an image the text rides as its caption; the options then follow in a
  // short interactive message. Without one the options carry the text itself.
  const textInCaption = hasImage && captionFits(output.text);
  const textInChoices = !textInCaption && withChoices && captionFits(output.text);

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
  if (!textInCaption && !textInChoices) await step('main', () => wa.sendText(to, output.text));

  if (withChoices) {
    const body = textInChoices ? output.text : 'Pilih jawaban yang paling sesuai 👇 atau ketik jawaban anda sendiri.';
    await step('choices', async () => {
      try {
        return await wa.sendPayload(to, buildChoicePayload(body, output.choices, output.questionNumber));
      } catch (error) {
        // Not every number may send interactive messages: Meta's free test
        // numbers refuse them outright (#131005). Losing the buttons must not
        // lose the question, so the options go out as a numbered list, which
        // resolveTypedChoice reads back when the customer answers "2".
        await recordEvent(env, session.tenant_id, 'configuration',
          `Tombol interaktif ditolak WhatsApp, pilihan dikirim sebagai teks: ${errorText(error)}`,
          session.conversation_id, job.waMessageId);
        return wa.sendText(to, numberedChoices(body, output.choices));
      }
    });
  } else if (output.final) {
    const url = magicLink(env, session.id);
    const body = '👉 Buka Proposal & Arsitektur Lengkap di Web, lengkap dengan estimasi ROI dan dokumen yang bisa diunduh.';
    await step('link', async () => {
      try {
        return await wa.sendPayload(to, buildLinkPayload(body, url));
      } catch {
        // Older clients or a rejected CTA still get a tappable link.
        return wa.sendText(to, `${body}\n${url}`);
      }
    });
  }
}

async function commit(env: Env, session: AdvisorSession, output: PendingOutput, job: InboundJob) {
  const history = readJson<HistoryItem[]>(session.history, []);
  history.push({ role: 'user', content: output.answer }, { role: 'assistant', content: output.text });
  const at = nowSeconds();
  await env.DB.prepare(`UPDATE advisor_sessions SET history = ?, question_count = ?, last_choices = ?, brand = ?,
    research = ?, status = ?, summary = ?, completed_at = ?, pending_job_id = NULL, pending_output = NULL,
    last_job_id = ?, updated_at = ? WHERE id = ?`).bind(
    JSON.stringify(history.slice(-24)),
    Math.min(output.questionNumber, MAX_QUESTIONS),
    JSON.stringify(output.choices),
    output.brand,
    output.research,
    output.final ? 'completed' : 'active',
    output.final ? output.text : null,
    output.final ? at : null,
    job.waMessageId,
    at,
    session.id,
  ).run();
}

/** What the console inbox shows for this turn, since it cannot render images or buttons. */
function transcriptText(env: Env, session: AdvisorSession, output: PendingOutput): string {
  const lines = [output.text];
  if (output.choices.length) lines.push(`\nOpsi: ${output.choices.join(' | ')}`);
  if (output.imageMediaId || output.imageUrl) lines.push('[Gambar ilustrasi terkirim]');
  if (output.final) lines.push(`Link proposal: ${magicLink(env, session.id)}`);
  return lines.join('\n');
}

async function logReply(env: Env, conversation: Conversation, job: InboundJob, content: string, waId: string | null) {
  await appendMessage(env, conversation, {
    role: 'assistant', content, waMessageId: waId, deliveryStatus: 'accepted', operationKey: `${job.waMessageId}:advisor`,
  });
}
