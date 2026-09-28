import type { Env, InboundJob, Tenant } from '../types';
import { nowSeconds } from './ids';
import { errorText, recordEvent } from './operations';
import { handleInbound } from '../handlers/message';
import { dispatchOutbound, type Outbound } from './outbox';
import { getTenantById } from './tenants';
import { finalizeDocuments } from './rag';

/** The durable row is the outbox. Enqueue can fail without losing its payload. */
export async function storeInboundJob(env: Env, job: InboundJob): Promise<boolean> {
  await env.DB.prepare(`INSERT OR IGNORE INTO inbound_jobs (id, tenant_id, payload, created_at, updated_at)
    SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM processed_messages WHERE wa_message_id = ?)`)
    .bind(job.waMessageId, job.tenantId, JSON.stringify(job), nowSeconds(), nowSeconds(), job.waMessageId).run();
  const row = await env.DB.prepare('SELECT status FROM inbound_jobs WHERE id = ?').bind(job.waMessageId).first<{ status: string }>();
  return Boolean(row && row.status === 'pending');
}

export async function enqueueJob(env: Env, job: InboundJob): Promise<void> {
  await env.INBOUND.send(job);
  // A fast consumer may already own/finish this job. Never overwrite it.
  await env.DB.prepare("UPDATE inbound_jobs SET status = 'enqueued', updated_at = ? WHERE id = ? AND status = 'pending'")
    .bind(nowSeconds(), job.waMessageId).run();
}

export async function processInboundJob(env: Env, job: InboundJob): Promise<void> {
  // Also admits jobs already present in the queue at rollout time.
  await env.DB.prepare(`INSERT OR IGNORE INTO inbound_jobs (id, tenant_id, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
    .bind(job.waMessageId, job.tenantId, JSON.stringify(job), nowSeconds(), nowSeconds()).run();
  const row = await env.DB.prepare(`UPDATE inbound_jobs SET status = 'processing', locked_until = ?,
    attempts = attempts + 1, updated_at = ? WHERE id = ?
    AND (status IN ('pending','enqueued') OR (status = 'processing' AND locked_until < ?)) RETURNING id`)
    .bind(nowSeconds() + 300, nowSeconds(), job.waMessageId, nowSeconds()).first();
  if (!row) return;
  try {
    const outcome = await handleInbound(env, job);
    await env.DB.batch([
      env.DB.prepare('UPDATE inbound_jobs SET status = ?, locked_until = 0, error = ?, updated_at = ? WHERE id = ?')
        .bind(outcome === 'failed' ? 'failed' : 'done', outcome === 'failed' ? 'Perlu ditinjau di Operasional; fallback/handover sudah dicatat.' : null, nowSeconds(), job.waMessageId),
      env.DB.prepare('INSERT OR IGNORE INTO processed_messages (wa_message_id, tenant_id, created_at) VALUES (?, ?, ?)')
        .bind(job.waMessageId, job.tenantId, nowSeconds()),
    ]);
  } catch (error) {
    const current = await env.DB.prepare('SELECT attempts FROM inbound_jobs WHERE id = ?').bind(job.waMessageId).first<{ attempts: number }>();
    const exhausted = (current?.attempts ?? 0) >= 4;
    await env.DB.prepare('UPDATE inbound_jobs SET status = ?, locked_until = 0, error = ?, updated_at = ? WHERE id = ?')
      .bind(exhausted ? 'failed' : 'pending', errorText(error), nowSeconds(), job.waMessageId).run();
    if (exhausted) await recordEvent(env, job.tenantId, 'inbound_failed', errorText(error), null, job.waMessageId);
    else throw error;
  }
}

/** Small bounded sweep, once a minute; it repairs crashes between durable write and enqueue. */
export async function recoverJobs(env: Env): Promise<void> {
  const now = nowSeconds();
  await env.DB.prepare(`UPDATE inbound_jobs SET status = 'pending', locked_until = 0
    WHERE (status = 'processing' AND locked_until < ?) OR (status = 'enqueued' AND updated_at < ?)`)
    .bind(now, now - 300).run();
  const pending = await env.DB.prepare("SELECT payload FROM inbound_jobs WHERE status = 'pending' ORDER BY created_at LIMIT 25")
    .all<{ payload: string }>();
  for (const row of pending.results) {
    try { await enqueueJob(env, JSON.parse(row.payload) as InboundJob); }
    catch (error) { console.error('Pending job remains durable for the next recovery sweep', errorText(error)); }
  }
  // An interrupted send is unknown, not safely retryable.
  await env.DB.batch([
    env.DB.prepare(`UPDATE messages SET delivery_status = 'unknown', delivery_error = 'Proses kirim terputus; periksa receipt.'
      WHERE operation_key IN (SELECT id FROM outbound_messages WHERE status = 'sending' AND locked_until < ?)` ).bind(now),
    env.DB.prepare("UPDATE outbound_messages SET status = 'unknown', error = 'Proses kirim terputus; periksa receipt.' WHERE status = 'sending' AND locked_until < ?").bind(now),
  ]);
  const outgoing = await env.DB.prepare("SELECT * FROM outbound_messages WHERE status = 'pending' ORDER BY created_at, id LIMIT 25").all<Outbound>();
  const tenants = new Map<string, Tenant>();
  for (const row of outgoing.results) {
    const tenant = tenants.get(row.tenant_id) ?? await getTenantById(env, row.tenant_id);
    if (!tenant) continue;
    tenants.set(tenant.id, tenant);
    await dispatchOutbound(env, tenant, row);
  }
  await finalizeDocuments(env);
}
