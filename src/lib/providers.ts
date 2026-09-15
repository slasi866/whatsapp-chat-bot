/**
 * Model providers a tenant can be pointed at.
 *
 * Most vendors speak the OpenAI chat completions shape, so they differ only by
 * base URL. Anthropic uses its own Messages API and needs a real adapter,
 * which is why `wire` exists rather than a single code path with exceptions.
 */

export type Wire = 'openai' | 'anthropic';

export interface ProviderSpec {
  id: string;
  label: string;
  wire: Wire;
  baseUrl: string | null;
  /** Shown in the console so a client knows which model names are valid. */
  exampleModels: string[];
}

export const PROVIDERS: ProviderSpec[] = [
  {
    id: 'pesat',
    label: 'PesatRouter (default platform)',
    wire: 'openai',
    baseUrl: 'https://api.pesatrouter.com/v1',
    exampleModels: ['pesat-flash', 'pesat-pro', 'pesat-lite'],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    wire: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    exampleModels: ['gpt-4.1', 'gpt-4.1-mini'],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    wire: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    exampleModels: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'anthropic',
    label: 'Anthropic (Claude)',
    wire: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    exampleModels: ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5'],
  },
  {
    id: 'custom',
    label: 'Lain-lain (OpenAI-compatible)',
    wire: 'openai',
    // Supplied by the tenant; there is no sensible default.
    baseUrl: null,
    exampleModels: [],
  },
];

export const PROVIDER_IDS = new Set(PROVIDERS.map((provider) => provider.id));

export function findProvider(id: string | null | undefined): ProviderSpec | null {
  if (!id) return null;
  return PROVIDERS.find((provider) => provider.id === id) ?? null;
}

/** What the caller needs to actually make a request. */
export interface LlmConfig {
  provider: string;
  wire: Wire;
  baseUrl: string;
  apiKey: string;
  model: string;
}
