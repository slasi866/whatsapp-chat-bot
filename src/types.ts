export interface Env {
  // Bindings
  DB: D1Database;
  VECTORIZE: VectorizeIndex;
  AI: Ai;
  CACHE: KVNamespace;
  INBOUND: Queue<InboundJob>;

  // Vars
  GRAPH_API_VERSION: string;
  LLM_BASE_URL: string;
  DEFAULT_MODEL: string;
  EMBEDDING_MODEL: string;
  MESSAGE_RETENTION_DAYS: string;
  DEDUPE_RETENTION_DAYS: string;

  // Secrets
  LLM_API_KEY: string;
  META_APP_SECRET: string;
  META_VERIFY_TOKEN: string;
  ADMIN_API_KEY: string;
  ENCRYPTION_KEY: string;
  META_APP_ID?: string;

  // Pesat Advisor mode. Optional: a platform without them still serves every
  // knowledge-base tenant, and advisor tenants fall back as documented.
  /** DeepSeek key for the advisor conversation; falls back to the tenant's model. */
  DEEPSEEK_API_KEY?: string;
  /** Image generation. Without it the advisor sends text and buttons only. */
  OPENAI_API_KEY?: string;
  /** Web search for brand context. Without it the step is skipped. */
  TAVILY_API_KEY?: string;
  ADVISOR_LLM_BASE_URL?: string;
  ADVISOR_LLM_MODEL?: string;
  ADVISOR_IMAGE_MODEL?: string;
  ADVISOR_IMAGE_SIZE?: string;
  ADVISOR_IMAGE_QUALITY?: string;
  /** Where the final magic link points, e.g. https://pesat.ai/advisor */
  PESAT_WEB_BASE?: string;
  /** Origin allowed to read a finished session for the web handoff. */
  ADVISOR_WEB_ORIGIN?: string;
  META_CONFIG_ID?: string;
  BUILD_VERSION?: string;
  CF_VERSION_METADATA?: { id: string; tag: string; timestamp: string };
  // JDP AI Fixer Skill (optional secrets/vars)
  FIXER_TOKEN?: string;
  GITHUB_TOKEN?: string;
  GITHUB_REPO?: string;
  FIXER_TEST_CMD?: string;
}

export interface Tenant {
  id: string;
  name: string;
  slug: string;
  wa_phone_number_id: string | null;
  wa_business_id: string | null;
  wa_token_enc: string | null;
  /** App Secret of the Meta app that owns this number, when it is not ours. */
  wa_app_secret_enc: string | null;
  /** Which transport reaches WhatsApp: the official Cloud API, or a WAHA session. */
  channel: 'cloud' | 'waha';
  waha_base_url: string | null;
  waha_session: string | null;
  waha_key_enc: string | null;
  waha_hook_token: string | null;
  /** Left from the dropped Fonnte channel; kept so the column is still stripped. */
  fonnte_token_enc: string | null;
  api_key_hash: string | null;
  status: 'active' | 'suspended';
  plan: string;
  monthly_quota: number;
  model: string | null;
  llm_provider: string | null;
  llm_base_url: string | null;
  llm_key_enc: string | null;
  objective: 'penjualan' | 'layanan';
  /** 'knowledge' answers from documents; 'advisor' runs the Pesat Advisor interview. */
  bot_mode?: 'knowledge' | 'advisor';
  persona: string;
  language: string;
  greeting: string | null;
  fallback_message: string | null;
  escalation_number: string | null;
  business_hours: string | null;
  created_at: number;
  updated_at: number;
  /** Set when the tenant is tombstoned; the nightly sweep purges it later. */
  deleted_at?: number | null;
  /** 'admin' when created from the console, 'self-serve' when signed up. */
  source?: string;
  signup_contact?: string | null;
  trial_ends_at?: number | null;
  wa_verified_at?: number | null;
  wa_config_checked_at?: number | null;
  provider_verified_at?: number | null;
  wa_test_received_at?: number | null;
  escalation_template?: string | null;
  escalation_template_language?: string;
  monthly_revenue?: number | null;
  input_cost_per_million?: number | null;
  output_cost_per_million?: number | null;
  embedding_cost_per_million?: number | null;
  website_url?: string | null;
  onboarded_at?: number | null;
}

export interface Conversation {
  id: string;
  tenant_id: string;
  contact_wa_id: string;
  contact_name: string | null;
  status: 'bot' | 'human' | 'closed';
  last_inbound_at: number | null;
  last_message_at: number | null;
  created_at: number;
  owner_version?: number;
  handover_at?: number | null;
  resolved_at?: number | null;
}

/** One inbound WhatsApp text message, queued for off-thread processing. */
export interface InboundJob {
  tenantId: string;
  phoneNumberId: string;
  waMessageId: string;
  from: string;
  contactName: string | null;
  text: string;
  timestamp: number;
  mediaType?: string;
  replayId?: string;
  /** Reply id of a tapped interactive button or list row, e.g. adv:2:1. */
  choiceId?: string;
}

export interface RetrievedChunk {
  text: string;
  title: string;
  score: number;
}
