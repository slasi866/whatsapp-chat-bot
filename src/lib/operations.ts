import type { Env } from '../types';
import { newId, nowSeconds } from './ids';

export async function recordEvent(env: Env, tenantId: string, kind: string, detail: string,
  conversationId: string | null = null, jobId: string | null = null): Promise<void> {
  await env.DB.prepare(`INSERT INTO operational_events
    (id, tenant_id, conversation_id, job_id, kind, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(newId('evt'), tenantId, conversationId, jobId, kind, detail.slice(0, 2000), nowSeconds()).run();
}

export function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1200);
}
