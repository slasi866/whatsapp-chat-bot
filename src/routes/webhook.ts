import { Hono } from 'hono';
import type { Env, InboundJob, Tenant } from '../types';
import { verifyMetaSignature } from '../lib/signature';
import { decryptSecret } from '../lib/crypto';
import { getTenantByPhoneNumberId, getTenantToken } from '../lib/tenants';
import { createWhatsAppClient } from '../lib/whatsapp';
import { enqueueJob, storeInboundJob } from '../lib/jobs';
import { recordReceipt } from '../lib/outbox';
import { nowSeconds } from '../lib/ids';
import { whatsappClientFor } from '../lib/channel';
import { phoneFromChatId } from '../lib/waha';
import { type FonnteInbound, readFonnteInbound } from '../lib/fonnte';

const webhook = new Hono<{ Bindings: Env }>();

/** Meta calls this once when you save the webhook URL in the app dashboard. */
webhook.get('/whatsapp', (c) => {
  const mode = c.req.query('hub.mode');
  const token = c.req.query('hub.verify_token');
  const challenge = c.req.query('hub.challenge');

  if (mode === 'subscribe' && token === c.env.META_VERIFY_TOKEN && challenge) {
    return c.text(challenge, 200);
  }
  return c.text('Forbidden', 403);
});

interface MetaMessage {
  id: string;
  from: string;
  type: string;
  text?: { body: string };
  interactive?: {
    button_reply?: { id?: string; title: string };
    list_reply?: { id?: string; title: string };
  };
  timestamp?: string;
}

interface MetaChangeValue {
  metadata?: { phone_number_id?: string };
  contacts?: Array<{ profile?: { name?: string }; wa_id?: string }>;
  messages?: MetaMessage[];
  statuses?: Array<{ id: string; status: string; timestamp?: string; errors?: Array<{ message?: string; title?: string }> }>;
}

interface MetaWebhookBody {
  entry?: Array<{ changes?: Array<{ value?: MetaChangeValue }> }>;
}

/** Pulls the customer's words out of whichever message shape Meta sent. */
function readText(message: MetaMessage): string | null {
  if (message.type === 'text') return message.text?.body ?? null;
  if (message.type === 'interactive') {
    return (
      message.interactive?.button_reply?.title ??
      message.interactive?.list_reply?.title ??
      null
    );
  }
  return null;
}

/** The id of a tapped button or list row, used to recover the full option text. */
function readChoiceId(message: MetaMessage): string | null {
  if (message.type !== 'interactive') return null;
  return message.interactive?.button_reply?.id ?? message.interactive?.list_reply?.id ?? null;
}

/**
 * Advisor replies take tens of seconds (model plus image), so the customer is
 * shown blue ticks and a ⏳ reaction the moment the message lands. Skipped for
 * a conversation an agent owns: the agent, not the bot, answers there.
 */
async function instantAck(env: Env, tenant: Tenant, jobs: InboundJob[]): Promise<void> {
  try {
    const wa = await whatsappClientFor(env, tenant);
    for (const job of jobs) {
      const owner = await env.DB.prepare('SELECT status FROM conversations WHERE tenant_id = ? AND contact_wa_id = ?')
        .bind(tenant.id, job.from).first<{ status: string }>();
      await wa.markRead(job.waMessageId);
      if (owner?.status !== 'human' && !job.mediaType) await wa.react(job.from, job.waMessageId, '⏳');
    }
  } catch (error) {
    console.warn('instant ack skipped', error);
  }
}

/**
 * Meta retries any webhook it does not see acknowledged within seconds, so
 * this handler only validates, deduplicates, and enqueues. All model and
 * network work happens in the queue consumer.
 */
/**
 * Checks the signature against the platform App Secret, and, for a number
 * that lives in the client's own Meta app, against that tenant's stored
 * secret. Without the second case such a tenant's messages are dropped
 * silently, which is indistinguishable from a webhook that was never set up.
 */
async function verifyInbound(env: Env, raw: string, signature: string | null, body: MetaWebhookBody): Promise<boolean> {
  if (await verifyMetaSignature(raw, signature, env.META_APP_SECRET)) return true;

  const seen = new Set<string>();
  for (const entry of body.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const phoneNumberId = change.value?.metadata?.phone_number_id;
      if (!phoneNumberId || seen.has(phoneNumberId)) continue;
      seen.add(phoneNumberId);
      const tenant = await getTenantByPhoneNumberId(env, phoneNumberId);
      if (!tenant?.wa_app_secret_enc) continue;
      const secret = await decryptSecret(tenant.wa_app_secret_enc, env.ENCRYPTION_KEY);
      if (await verifyMetaSignature(raw, signature, secret)) return true;
    }
  }
  return false;
}

webhook.post('/whatsapp', async (c) => {
  const raw = await c.req.text();
  const signature = c.req.header('x-hub-signature-256') ?? null;

  // The body is parsed before the signature is checked, because which secret
  // signed it depends on which app owns the number, and that is only known
  // from the payload. Nothing is trusted or acted on until the check passes.
  let body: MetaWebhookBody;
  try {
    body = JSON.parse(raw) as MetaWebhookBody;
  } catch {
    return c.text('Bad Request', 400);
  }

  if (!await verifyInbound(c.env, raw, signature, body)) {
    console.warn('rejected webhook with invalid signature');
    return c.text('Forbidden', 403);
  }

  const jobs: InboundJob[] = [];
  const acks: Array<{ tenant: Tenant; jobs: InboundJob[] }> = [];

  for (const entry of body.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      const phoneNumberId = value?.metadata?.phone_number_id;
      // Delivery and read receipts carry no message to answer.
      if (!phoneNumberId || !value) continue;

      const tenant = await getTenantByPhoneNumberId(c.env, phoneNumberId);
      if (!tenant) {
        console.warn(`webhook for unknown phone_number_id=${phoneNumberId}`);
        continue;
      }

      for (const receipt of value.statuses ?? []) {
        await recordReceipt(c.env, tenant.id, receipt.id, receipt.status, Number(receipt.timestamp ?? 0),
          receipt.errors?.map((error) => error.message ?? error.title ?? 'Delivery failed').join('; ') ?? null);
      }

      const fresh: InboundJob[] = [];
      for (const message of value.messages ?? []) {
        const text = readText(message);
        const choiceId = readChoiceId(message);
        const job: InboundJob = {
          tenantId: tenant.id,
          phoneNumberId,
          waMessageId: message.id,
          from: message.from,
          contactName: value.contacts?.find((contact) => contact.wa_id === message.from)?.profile?.name ?? null,
          text: text || `[${message.type}]`,
          timestamp: Number(message.timestamp ?? 0),
          ...(!text ? { mediaType: message.type } : {}),
          ...(choiceId ? { choiceId } : {}),
        };
        if (await storeInboundJob(c.env, job)) { jobs.push(job); fresh.push(job); }
      }
      if (tenant.bot_mode === 'advisor' && fresh.length && tenant.wa_token_enc) acks.push({ tenant, jobs: fresh });
      if (value.messages?.length) await c.env.DB.prepare('UPDATE tenants SET wa_test_received_at = ? WHERE id = ?')
        .bind(nowSeconds(), tenant.id).run();
    }
  }

  for (const job of jobs) await enqueueJob(c.env, job);
  for (const ack of acks) {
    // Off the response path: Meta gets its 200 without waiting on the Graph API.
    try { c.executionCtx.waitUntil(instantAck(c.env, ack.tenant, ack.jobs)); }
    catch { await instantAck(c.env, ack.tenant, ack.jobs); }
  }

  return c.text('EVENT_RECEIVED', 200);
});

/**
 * Inbound from a WAHA session.
 *
 * WAHA signs nothing, so the tenant is identified by an unguessable token in
 * the path, issued when the channel is switched on. Everything after that is
 * the same pipeline the Cloud API uses: store, queue, and acknowledge.
 */
interface WahaEvent {
  event?: string;
  session?: string;
  payload?: {
    id?: string;
    from?: string;
    body?: string;
    fromMe?: boolean;
    timestamp?: number;
    notifyName?: string;
    hasMedia?: boolean;
    type?: string;
  };
}

webhook.post('/waha/:token', async (c) => {
  const token = c.req.param('token');
  if (!token || token.length < 16) return c.text('Forbidden', 403);

  const tenant = await c.env.DB.prepare('SELECT * FROM tenants WHERE waha_hook_token = ? AND deleted_at IS NULL')
    .bind(token).first<Tenant>();
  if (!tenant) return c.text('Forbidden', 403);

  const body = await c.req.json<WahaEvent>().catch(() => null);
  // WAHA sends session status, presence and receipts on the same hook; only a
  // message from a customer starts any work.
  if (!body || body.event !== 'message' || !body.payload || body.payload.fromMe) {
    return c.text('OK', 200);
  }

  const message = body.payload;
  const from = phoneFromChatId(message.from ?? '');
  if (!message.id || !from) return c.text('OK', 200);

  const text = (message.body ?? '').trim();
  const job: InboundJob = {
    tenantId: tenant.id,
    phoneNumberId: tenant.waha_session || 'waha',
    waMessageId: message.id,
    from,
    contactName: message.notifyName ?? null,
    text: text || `[${message.type ?? 'media'}]`,
    timestamp: Number(message.timestamp ?? 0),
    ...(text ? {} : { mediaType: message.type ?? 'media' }),
  };

  if (await storeInboundJob(c.env, job)) {
    await c.env.DB.prepare('UPDATE tenants SET wa_test_received_at = ? WHERE id = ?')
      .bind(nowSeconds(), tenant.id).run();
    await enqueueJob(c.env, job);
    if (tenant.bot_mode === 'advisor') {
      try { c.executionCtx.waitUntil(instantAck(c.env, tenant, [job])); }
      catch { await instantAck(c.env, tenant, [job]); }
    }
  }
  return c.text('OK', 200);
});

/** Names the tenant behind an unguessable webhook token. */
async function tokenTenant(env: Env, token: string): Promise<Tenant | null> {
  if (!token || token.length < 16) return null;
  return env.DB.prepare('SELECT * FROM tenants WHERE waha_hook_token = ? AND deleted_at IS NULL')
    .bind(token).first<Tenant>();
}

/**
 * Inbound from Fonnte. Like WAHA it signs nothing, so the tenant is named by
 * the unguessable token in the path and everything after that is the shared
 * pipeline: store, queue, acknowledge.
 */
webhook.post('/fonnte/:token', async (c) => {
  const tenant = await tokenTenant(c.env, c.req.param('token'));
  if (!tenant) return c.text('Forbidden', 403);

  // Fonnte posts a form by default and JSON when configured; accept either.
  const contentType = c.req.header('content-type') ?? '';
  const body = contentType.includes('application/json')
    ? await c.req.json<FonnteInbound>().catch(() => null)
    : Object.fromEntries(await c.req.formData().then((form) => form.entries()).catch(() => [])) as FonnteInbound;

  const message = readFonnteInbound(body);
  if (!message) return c.text('OK', 200);

  const job: InboundJob = {
    tenantId: tenant.id,
    phoneNumberId: 'fonnte',
    waMessageId: message.id,
    from: message.from,
    contactName: message.name,
    text: message.text,
    timestamp: nowSeconds(),
    ...(message.mediaType ? { mediaType: message.mediaType } : {}),
  };

  if (await storeInboundJob(c.env, job)) {
    await c.env.DB.prepare('UPDATE tenants SET wa_test_received_at = ? WHERE id = ?')
      .bind(nowSeconds(), tenant.id).run();
    await enqueueJob(c.env, job);
  }
  return c.text('OK', 200);
});

export default webhook;
