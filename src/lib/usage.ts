import type { Env, Tenant } from '../types';
import { newId, nowSeconds, utcDay } from './ids';

export interface UsageTotals {
  messages: number;
  input_tokens: number;
  output_tokens: number;
  embedding_tokens: number;
}

function monthPrefix(): string {
  return utcDay().slice(0, 7);
}

/**
 * Claims one message against the tenant's monthly allowance before any work is
 * done, then reports whether the claim fit inside the quota.
 *
 * Checking first and incrementing later let two concurrent messages both see
 * room at the limit and both go through. Incrementing first closes that: the
 * caller that pushes the counter past the quota is the one that gets refused,
 * and it hands the slot back.
 */
export async function claimMessageQuota(
  env: Env,
  tenant: Tenant,
  messageId: string,
): Promise<{ allowed: boolean; used: number }> {
  const day = utcDay();
  // D1 batch is a transaction: changes() refers to the immediately preceding
  // claim insert. A replay or over-quota attempt contributes exactly zero.
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO usage_daily (tenant_id, day, messages) VALUES (?, ?, 0)').bind(tenant.id, day),
    env.DB.prepare(`INSERT OR IGNORE INTO quota_claims (message_id, tenant_id, day, created_at)
      SELECT ?, ?, ?, ? WHERE
      (SELECT COALESCE(SUM(messages), 0) FROM usage_daily WHERE tenant_id = ? AND day LIKE ?) < ?`)
      .bind(messageId, tenant.id, day, nowSeconds(), tenant.id, `${monthPrefix()}%`, tenant.monthly_quota),
    env.DB.prepare('UPDATE usage_daily SET messages = messages + changes() WHERE tenant_id = ? AND day = ?').bind(tenant.id, day),
  ]);
  const claimed = await env.DB.prepare('SELECT message_id FROM quota_claims WHERE message_id = ? AND tenant_id = ?')
    .bind(messageId, tenant.id).first();
  const totals = await getMonthlyUsage(env, tenant.id);
  return { allowed: Boolean(claimed), used: totals.messages };
}

/** Records token spend for a message whose quota slot was already claimed. */
export async function recordTokens(
  env: Env,
  tenantId: string,
  inputTokens: number,
  outputTokens: number,
  context: { provider?: string; source?: string; billing?: string } = {},
): Promise<void> {
  await env.DB.batch([env.DB.prepare(
    `INSERT INTO usage_daily (tenant_id, day, messages, input_tokens, output_tokens)
     VALUES (?, ?, 0, ?, ?)
     ON CONFLICT (tenant_id, day) DO UPDATE SET
       input_tokens = input_tokens + excluded.input_tokens,
       output_tokens = output_tokens + excluded.output_tokens`,
  )
    .bind(tenantId, utcDay(), inputTokens, outputTokens),
    env.DB.prepare(`INSERT INTO usage_events
      (id, tenant_id, provider, source, billing, input_tokens, output_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(newId('use'), tenantId, context.provider ?? 'pesat', context.source ?? 'generation', context.billing ?? 'platform', inputTokens, outputTokens, nowSeconds()),
  ]);
}

export async function recordPlatformDiagnostic(env: Env, input: number, output: number): Promise<void> {
  await env.DB.prepare(`INSERT INTO usage_events
    (id, tenant_id, provider, source, billing, input_tokens, output_tokens, created_at)
    VALUES (?, NULL, 'pesat', 'diagnostic', 'platform', ?, ?, ?)`)
    .bind(newId('use'), input, output, nowSeconds()).run();
}

/**
 * Embedding spend, from both document ingest and every retrieval. Billed
 * separately from replies, so it is counted separately rather than folded into
 * the input tokens of a message it does not belong to.
 */
export async function recordEmbeddingTokens(
  env: Env,
  tenantId: string,
  tokens: number,
): Promise<void> {
  if (tokens <= 0) return;
  await env.DB.prepare(
    `INSERT INTO usage_daily (tenant_id, day, messages, embedding_tokens)
     VALUES (?, ?, 0, ?)
     ON CONFLICT (tenant_id, day) DO UPDATE SET
       embedding_tokens = embedding_tokens + excluded.embedding_tokens`,
  )
    .bind(tenantId, utcDay(), tokens)
    .run();
}

export async function getMonthlyUsage(env: Env, tenantId: string): Promise<UsageTotals> {
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(messages), 0) AS messages,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            COALESCE(SUM(embedding_tokens), 0) AS embedding_tokens
     FROM usage_daily WHERE tenant_id = ? AND day LIKE ?`,
  )
    .bind(tenantId, `${monthPrefix()}%`)
    .first<UsageTotals>();
  return row ?? { messages: 0, input_tokens: 0, output_tokens: 0, embedding_tokens: 0 };
}

export async function getDailyUsage(env: Env, tenantId: string, days: number) {
  const cutoff = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
  const result = await env.DB.prepare(
    `SELECT day, messages, input_tokens, output_tokens, embedding_tokens
     FROM usage_daily WHERE tenant_id = ? AND day >= ? ORDER BY day DESC LIMIT ?`,
  )
    .bind(tenantId, cutoff, days)
    .all();
  return result.results;
}
