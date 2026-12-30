import type { Env, Tenant } from '../types';
import { type ChatMessage, complete, parseToolArguments } from './llm';
import { buildSystemMessage } from './prompt';
import { finalizeDocuments, getOverviewChunks, retrieve } from './rag';
import { checkGrounding } from './guardrail';
import { localMessage } from './locale';
import { resolveLlmConfig } from './tenants';
import { recordTokens } from './usage';
import { MAX_QUESTIONS, advisorLlmConfig, buildAdvisorMessages, parseAdvisorOutput } from './advisor';

/**
 * Try the bot without a customer.
 *
 * Runs the same retrieval, prompt, model call and money guardrail the live
 * pipeline runs, but nothing is persisted and nothing is sent: no
 * conversation, no lead, no handover, no WhatsApp call. That makes it safe to
 * demo to a prospective client and, more usefully, lets a knowledge base be
 * corrected before a real customer meets it.
 *
 * Token usage is real, so it is recorded against the tenant under its own
 * source, keeping the cost reporting honest.
 */

export interface SandboxTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface SandboxResult {
  reply: string;
  /** What the bot would do next, which is the part a demo needs to show. */
  outcome: 'answered' | 'handover' | 'no_reference' | 'indexing' | 'blocked_price' | 'advisor_question' | 'advisor_final';
  passages: { title: string; score: number; text: string }[];
  lead: Record<string, unknown> | null;
  handoverReason: string | null;
  inputTokens: number;
  outputTokens: number;
  elapsedMs: number;
  /** Present only in advisor mode: what the customer would see under the text. */
  advisor?: {
    questionNumber: number;
    maxQuestions: number;
    final: boolean;
    choices: string[];
    imagePrompt: string | null;
    brand: string | null;
  };
}

const MAX_TURNS = 12;

export async function simulateReply(
  env: Env,
  tenant: Tenant,
  text: string,
  history: SandboxTurn[] = [],
): Promise<SandboxResult> {
  const started = Date.now();
  const trimmed = history.slice(-MAX_TURNS);
  await finalizeDocuments(env, tenant.id).catch(() => {});

  let chunks = await retrieve(env, tenant.id, text);
  if (chunks.length === 0) {
    const overview = await getOverviewChunks(env, tenant.id, 4);
    if (overview.length > 0) chunks = overview;
  }
  if (tenant.persona && !chunks.some((c) => c.text === tenant.persona)) {
    chunks.unshift({ text: tenant.persona, title: 'Profil Bisnis', score: 1.0 });
  }

  const passages = chunks.map((chunk) => ({
    title: chunk.title,
    score: chunk.score,
    text: chunk.text.slice(0, 600),
  }));

  if (chunks.length === 0) {
    const pending = await env.DB.prepare(
      "SELECT id FROM documents WHERE tenant_id = ? AND status IN ('pending','indexing') LIMIT 1",
    ).bind(tenant.id).first();
    return {
      reply: localMessage(tenant.language, pending ? 'indexing' : 'noReference'),
      outcome: pending ? 'indexing' : 'no_reference',
      passages,
      lead: null,
      handoverReason: null,
      inputTokens: 0,
      outputTokens: 0,
      elapsedMs: Date.now() - started,
    };
  }

  const messages: ChatMessage[] = [
    { role: 'system', content: buildSystemMessage(tenant, chunks) },
    ...trimmed.map((turn): ChatMessage => ({ role: turn.role, content: turn.content })),
    { role: 'user', content: text },
  ];

  const config = await resolveLlmConfig(env, tenant);
  let inputTokens = 0;
  let outputTokens = 0;
  let lead: Record<string, unknown> | null = null;
  let reply = '';

  // Two rounds is enough to see a tool call and the answer that follows it.
  for (let round = 0; round < 2; round++) {
    const result = await complete(config, messages, true);
    inputTokens += result.inputTokens;
    outputTokens += result.outputTokens;
    reply = result.text;

    if (!result.toolCalls.length) break;

    const escalation = result.toolCalls.find((call) => call.function.name === 'escalate_to_human');
    if (escalation) {
      const args = parseToolArguments(escalation);
      await recordTokens(env, tenant.id, inputTokens, outputTokens, {
        provider: config.provider, source: 'simulation', billing: tenant.llm_key_enc ? 'byok' : 'platform' });
      return {
        reply: localMessage(tenant.language, 'handover'),
        outcome: 'handover',
        passages,
        lead: null,
        handoverReason: String(args.reason ?? 'Bot menilai pertanyaan ini perlu agent.').slice(0, 500),
        inputTokens,
        outputTokens,
        elapsedMs: Date.now() - started,
      };
    }

    messages.push({ role: 'assistant', content: result.text || null, tool_calls: result.toolCalls });
    for (const call of result.toolCalls) {
      // The lead is reported, never written: a rehearsal must not populate the
      // client's pipeline with fictional contacts.
      if (call.function.name === 'capture_lead') lead = parseToolArguments(call);
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: 'Simulasi: data dicatat. Lanjutkan menjawab customer.',
      });
    }
  }

  await recordTokens(env, tenant.id, inputTokens, outputTokens, {
    provider: config.provider, source: 'simulation', billing: tenant.llm_key_enc ? 'byok' : 'platform' });

  if (!reply) {
    return {
      reply: localMessage(tenant.language, 'noReference'),
      outcome: 'no_reference',
      passages, lead, handoverReason: null, inputTokens, outputTokens, elapsedMs: Date.now() - started,
    };
  }

  // The same price guard the live bot uses: an unsupported number is exactly
  // what a rehearsal should catch.
  const verdict = checkGrounding(reply, chunks, text);
  if (!verdict.ok) {
    return {
      reply: localMessage(tenant.language, 'money'),
      outcome: 'blocked_price',
      passages,
      lead,
      handoverReason: `Jawaban menyebut angka yang tidak ada di dokumen: ${verdict.unsupported.join(', ')}. Bot akan menyerahkan ke agent, bukan menebak.`,
      inputTokens,
      outputTokens,
      elapsedMs: Date.now() - started,
    };
  }

  return {
    reply,
    outcome: 'answered',
    passages,
    lead,
    handoverReason: null,
    inputTokens,
    outputTokens,
    elapsedMs: Date.now() - started,
  };
}

/**
 * The advisor equivalent: one interview turn, without WhatsApp.
 *
 * Runs the real prompt, the real model and the real parser, so the questions,
 * the options and the image brief can be judged before a customer sees them.
 * Nothing is sent and no session is stored; the image is described but not
 * generated, since the picture costs money and adds nothing to a rehearsal.
 */
export async function simulateAdvisor(
  env: Env,
  tenant: Tenant,
  text: string,
  history: SandboxTurn[] = [],
): Promise<SandboxResult> {
  const started = Date.now();
  const trimmed = history.slice(-MAX_TURNS);
  await finalizeDocuments(env, tenant.id).catch(() => {});
  // Each earlier reply of the bot was one question, which is what the live
  // pipeline counts to decide when the interview must stop.
  const questionNumber = trimmed.filter((turn) => turn.role === 'assistant').length + 1;
  const final = questionNumber > MAX_QUESTIONS;

  let knowledgeContext: string | null = null;
  let passages: { title: string; score: number; text: string }[] = [];
  try {
    const chunks = await retrieve(env, tenant.id, text, 4, 0.25).catch(() => []);
    const overview = chunks.length < 2 ? await getOverviewChunks(env, tenant.id, 3).catch(() => []) : [];
    const allChunks = [...chunks, ...overview].slice(0, 5);
    if (allChunks.length > 0) {
      knowledgeContext = allChunks.map((c) => `[${c.title}]: ${c.text}`).join('\n\n');
      passages = allChunks.map((c) => ({ title: c.title, score: c.score, text: c.text.slice(0, 600) }));
    }
  } catch { /* best-effort hybrid context */ }

  const config = await advisorLlmConfig(env, tenant);
  const result = await complete(config, buildAdvisorMessages(trimmed, text, questionNumber, null, knowledgeContext, tenant), false,
    { temperature: 0.7, maxTokens: 1200 });
  await recordTokens(env, tenant.id, result.inputTokens, result.outputTokens, {
    provider: config.provider, source: 'simulation', billing: 'platform' });

  const parsed = parseAdvisorOutput(result.text);
  return {
    reply: parsed.text || localMessage(tenant.language, 'fallback'),
    outcome: final ? 'advisor_final' : 'advisor_question',
    passages,
    lead: null,
    handoverReason: null,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    elapsedMs: Date.now() - started,
    advisor: {
      questionNumber: Math.min(questionNumber, MAX_QUESTIONS),
      maxQuestions: MAX_QUESTIONS,
      final,
      // The final turn never offers options, whatever the model wrote.
      choices: final ? [] : parsed.choices,
      imagePrompt: parsed.imagePrompt,
      brand: parsed.brand,
    },
  };
}
