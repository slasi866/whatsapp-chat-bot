import type { LlmConfig } from './providers';

/**
 * Model client.
 *
 * Two wire formats behind one interface. Written against the HTTP shapes
 * directly rather than through vendor SDKs, because a tenant picks their
 * provider at runtime and bundling an SDK per vendor into a Worker is not
 * worth the weight.
 */

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_TOKENS = 1024;
/** Customer service answers should be steady, not creative. */
const TEMPERATURE = 0.3;
const ANTHROPIC_VERSION = '2023-06-01';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** Internal message shape; the Anthropic adapter converts away from it. */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ToolDefinition {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

/** Per-call overrides; customer service keeps the steady defaults. */
export interface CompletionTuning {
  temperature?: number;
  maxTokens?: number;
}

export interface CompletionResult {
  text: string;
  toolCalls: ToolCall[];
  finishReason: string;
  inputTokens: number;
  outputTokens: number;
}

export const TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'escalate_to_human',
      description:
        'Hand the conversation to a human agent. Use when the customer asks for a person, is upset, reports a payment or delivery problem, wants to negotiate a price, or asks something the reference passages do not cover. After calling this, tell the customer an agent will follow up.',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            description: 'One sentence for the agent explaining why this was escalated.',
          },
          urgency: {
            type: 'string',
            enum: ['normal', 'high'],
            description: 'high for payment failures, complaints, or anything time critical.',
          },
        },
        required: ['reason', 'urgency'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'capture_lead',
      description:
        'Save a sales lead once the customer has shown buying intent and given a name plus a contact detail or a specific product interest. Call at most once per conversation unless new details arrive.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Customer name as they gave it.' },
          email: { type: 'string', description: 'Email address, or an empty string if not given.' },
          interest: {
            type: 'string',
            description: 'The product or service the customer asked about.',
          },
          notes: { type: 'string', description: 'Anything the sales team should know.' },
        },
        required: ['name', 'email', 'interest', 'notes'],
        additionalProperties: false,
      },
    },
  },
];

export class LlmError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`LLM request failed (${status}): ${body.slice(0, 400)}`);
    this.name = 'LlmError';
  }
}

async function send(url: string, headers: Record<string, string>, body: unknown) {
  const maxAttempts = 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.ok) return response.json();
    const text = await response.text();
    if (attempt < maxAttempts && (response.status === 502 || response.status === 503 || response.status === 504)) {
      await new Promise((r) => setTimeout(r, 500));
      continue;
    }
    throw new LlmError(response.status, text);
  }
}

// --- OpenAI-compatible --------------------------------------------------

interface OpenAiResponse {
  choices?: Array<{
    message?: { content?: string | null; tool_calls?: ToolCall[] };
    finish_reason?: string;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

async function completeOpenAi(
  config: LlmConfig,
  messages: ChatMessage[],
  tools: ToolDefinition[] | null,
  tuning: CompletionTuning = {},
): Promise<CompletionResult> {
  const body: Record<string, unknown> = {
    model: config.model,
    messages,
    max_tokens: tuning.maxTokens ?? MAX_OUTPUT_TOKENS,
    temperature: tuning.temperature ?? TEMPERATURE,
    stream: false,
  };
  if (tools) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  const payload = (await send(
    `${config.baseUrl}/chat/completions`,
    { Authorization: `Bearer ${config.apiKey}` },
    body,
  )) as OpenAiResponse;

  const choice = payload.choices?.[0];
  const rawCalls = choice?.message?.tool_calls ?? [];

  return {
    text: (choice?.message?.content ?? '').trim(),
    toolCalls: rawCalls.filter(
      (call): call is ToolCall => Boolean(call?.id) && Boolean(call?.function?.name),
    ),
    finishReason: choice?.finish_reason ?? 'stop',
    inputTokens: payload.usage?.prompt_tokens ?? 0,
    outputTokens: payload.usage?.completion_tokens ?? 0,
  };
}

// --- Anthropic Messages API ---------------------------------------------

interface AnthropicBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
}

interface AnthropicResponse {
  content?: AnthropicBlock[];
  stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/**
 * Converts the internal message list into Anthropic's shape.
 *
 * Two differences drive the whole function: the system prompt is a top-level
 * field rather than a message, and tool results are content blocks inside a
 * user turn. Consecutive tool results have to be merged into one such turn,
 * because sending them as separate messages teaches the model to stop making
 * parallel calls.
 */
function toAnthropic(messages: ChatMessage[]) {
  const system: string[] = [];
  const out: Array<{ role: 'user' | 'assistant'; content: unknown }> = [];

  for (const message of messages) {
    if (message.role === 'system') {
      if (message.content) system.push(message.content);
      continue;
    }

    if (message.role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: message.tool_call_id,
        content: message.content ?? '',
      };
      const last = out[out.length - 1];
      if (last && last.role === 'user' && Array.isArray(last.content)) {
        (last.content as unknown[]).push(block);
      } else {
        out.push({ role: 'user', content: [block] });
      }
      continue;
    }

    if (message.role === 'assistant' && message.tool_calls?.length) {
      const blocks: unknown[] = [];
      if (message.content) blocks.push({ type: 'text', text: message.content });
      for (const call of message.tool_calls) {
        let input: unknown = {};
        try {
          input = JSON.parse(call.function.arguments || '{}');
        } catch {
          input = {};
        }
        blocks.push({ type: 'tool_use', id: call.id, name: call.function.name, input });
      }
      out.push({ role: 'assistant', content: blocks });
      continue;
    }

    out.push({ role: message.role, content: message.content ?? '' });
  }

  return { system: system.join('\n\n'), messages: out };
}

async function completeAnthropic(
  config: LlmConfig,
  messages: ChatMessage[],
  tools: ToolDefinition[] | null,
  tuning: CompletionTuning = {},
): Promise<CompletionResult> {
  const { system, messages: converted } = toAnthropic(messages);

  const body: Record<string, unknown> = {
    model: config.model,
    max_tokens: tuning.maxTokens ?? MAX_OUTPUT_TOKENS,
    messages: converted,
  };
  if (tuning.temperature !== undefined) body.temperature = tuning.temperature;
  if (system) body.system = system;
  if (tools) {
    body.tools = tools.map((tool) => ({
      name: tool.function.name,
      description: tool.function.description,
      input_schema: tool.function.parameters,
    }));
  }

  const payload = (await send(
    `${config.baseUrl}/messages`,
    { 'x-api-key': config.apiKey, 'anthropic-version': ANTHROPIC_VERSION },
    body,
  )) as AnthropicResponse;

  const blocks = payload.content ?? [];
  const text = blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n')
    .trim();

  const toolCalls: ToolCall[] = blocks
    .filter((block) => block.type === 'tool_use' && block.id && block.name)
    .map((block) => ({
      id: block.id as string,
      type: 'function' as const,
      function: { name: block.name as string, arguments: JSON.stringify(block.input ?? {}) },
    }));

  return {
    text,
    toolCalls,
    // Mapped onto the OpenAI vocabulary the caller already handles.
    finishReason:
      payload.stop_reason === 'tool_use'
        ? 'tool_calls'
        : payload.stop_reason === 'refusal'
          ? 'content_filter'
          : 'stop',
    inputTokens: payload.usage?.input_tokens ?? 0,
    outputTokens: payload.usage?.output_tokens ?? 0,
  };
}

// --- Public entry point -------------------------------------------------

/**
 * One completion round.
 *
 * Tool calling is optional across providers, and one that does not implement
 * it usually rejects the request outright. Rather than leave the customer with
 * silence, a 4xx on a request carrying tools is retried once without them. The
 * lost escalation is logged loudly, because it means tool support needs
 * checking for that provider.
 */
export async function complete(
  config: LlmConfig,
  messages: ChatMessage[],
  useTools: boolean,
  tuning: CompletionTuning = {},
): Promise<CompletionResult> {
  const run = (tools: ToolDefinition[] | null) =>
    config.wire === 'anthropic'
      ? completeAnthropic(config, messages, tools, tuning)
      : completeOpenAi(config, messages, tools, tuning);

  try {
    return await run(useTools ? TOOLS : null);
  } catch (error) {
    if (useTools && error instanceof LlmError && error.status >= 400 && error.status < 500) {
      console.error(
        `provider ${config.provider} model ${config.model} rejected a tools request, ` +
          `retrying without tools. Escalation and lead capture are disabled for this reply. ` +
          error.message,
      );
      return run(null);
    }
    throw error;
  }
}

/** Tool arguments arrive as a JSON string and may be malformed. */
export function parseToolArguments(call: ToolCall): Record<string, unknown> {
  try {
    const parsed = JSON.parse(call.function.arguments || '{}');
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    console.warn(`unparseable arguments for tool ${call.function.name}`);
    return {};
  }
}
