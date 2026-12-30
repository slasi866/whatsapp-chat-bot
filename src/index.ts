import { Hono } from 'hono';
import type { Env, InboundJob } from './types';
import webhook from './routes/webhook';
import demo from './routes/demo';
import admin from './routes/admin';
import auth from './routes/auth';
import { chatRoutes, fixerCallbacks, platformAiRoutes, ticketRoutes } from './routes/fixer';
import { processInboundJob, recoverJobs } from './lib/jobs';
import { runRetention } from './handlers/retention';
import { newId, nowSeconds } from './lib/ids';
import { notifyPlatform } from './lib/notify';
import { createTrialTenant } from './lib/signup';
import { type AdvisorSession, type HistoryItem, interviewAnswers, readJson } from './lib/advisor';

const app = new Hono<{ Bindings: Env }>();

app.get('/health', async (c) => {
  const schema = await c.env.DB.prepare("SELECT name FROM pragma_table_info('messages') WHERE name = 'delivery_status'").first();
  return c.json({ ok: Boolean(schema), service: 'pesat-wa-bot',
    version: c.env.CF_VERSION_METADATA?.id ?? c.env.BUILD_VERSION ?? 'local-beta', schema: schema ? 5 : null }, schema ? 200 : 503);
});

/** Plans the landing page offers; anything else is a tampered form. */
const BETA_PLANS = new Set(['', 'starter', 'pro', 'enterprise', 'growth', 'scale']);
/** Submissions allowed from one address per hour, and the window in seconds. */
const BETA_LIMIT = 3;
const BETA_WINDOW = 3600;

app.post('/api/beta-signup', async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const raw = (key: string) => (typeof body[key] === 'string' ? (body[key] as string).trim() : '');
  const company = raw('company').slice(0, 120), name = raw('name').slice(0, 120), contact = raw('contact').slice(0, 200);

  if (!company || !name || !contact || !(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact) || /^\+?[\d\s()-]{8,25}$/.test(contact))) {
    return c.json({ error: 'Isi nama, company, dan email atau nomor WhatsApp yang valid.' }, 400);
  }
  // Truncating silently meant the tail of a long brief was lost without anyone
  // knowing, so an oversized message is refused instead.
  if (raw('message').length > 2000) {
    return c.json({ error: 'Kebutuhan maksimal 2000 karakter. Ringkas dulu, detailnya bisa dibahas saat kami hubungi.' }, 400);
  }
  const plan = raw('plan').toLowerCase();
  if (!BETA_PLANS.has(plan)) return c.json({ error: 'Paket yang dipilih tidak dikenal.' }, 400);

  // One form, one open request per contact: a repeated submit returns the
  // existing request rather than filling the pipeline with copies.
  const existing = await c.env.DB.prepare(
    "SELECT id FROM beta_requests WHERE contact = ? AND status IN ('new','contacted') ORDER BY created_at DESC LIMIT 1",
  ).bind(contact).first<{ id: string }>();
  if (existing) {
    return c.json({ id: existing.id, message: 'Permintaan Anda sudah kami terima sebelumnya. Tim akan menghubungi kontak yang sama.' }, 200);
  }

  // Rate limit per source address. KV is best effort: if it is unavailable the
  // form still works, because blocking a real prospect is the worse failure.
  const source = c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for') ?? 'unknown';
  const bucket = `beta:rate:${source}`;
  try {
    const seen = Number((await c.env.CACHE.get(bucket)) ?? '0');
    if (seen >= BETA_LIMIT) {
      return c.json({ error: 'Terlalu banyak permintaan dari koneksi ini. Coba lagi satu jam lagi atau hubungi kami langsung.' }, 429);
    }
    await c.env.CACHE.put(bucket, String(seen + 1), { expirationTtl: BETA_WINDOW });
  } catch (error) {
    console.error('beta rate limit unavailable', error);
  }

  const id = newId('beta');
  await c.env.DB.prepare('INSERT INTO beta_requests (id, company, name, contact, plan, message, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, company, name, contact, plan, raw('message'), nowSeconds()).run();
  await notifyPlatform(c.env, 'beta_request', { company, name, contact, plan });
  return c.json({ id, message: 'Permintaan beta tersimpan. Tim akan meninjau kebutuhan Anda melalui kontak yang diberikan.' }, 201);
});

/**
 * Self-serve trial. Creates the tenant, its key and its quota in one request so
 * a prospect can be inside the product before the interest cools. The key is
 * returned exactly once, which is why the response says so in words.
 */
app.post('/api/signup', async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const value = (key: string) => (typeof body[key] === 'string' ? (body[key] as string) : '');

  const result = await createTrialTenant(c.env, {
    company: value('company'),
    name: value('name'),
    contact: value('contact'),
    source: c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for') ?? 'unknown',
  });
  if ('error' in result) return c.json({ error: result.error }, result.status);

  return c.json({
    api_key: result.apiKey,
    tenant: { id: result.tenant.id, name: result.tenant.name, slug: result.tenant.slug },
    trial: { quota: result.trialQuota, days: result.trialDays },
    message: `Akun percobaan siap. Key ini hanya ditampilkan sekali, simpan sekarang. Kuota percobaan ${result.trialQuota} pesan selama ${result.trialDays} hari.`,
  }, 201);
});

/**
 * Web handoff for Pesat Advisor. pesat.ai/advisor?sid=... reads the finished
 * interview here to render the proposal. The unguessable session id is the
 * credential, so the payload leaves out the customer's phone number.
 */
function advisorCors(env: Env): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': env.ADVISOR_WEB_ORIGIN || 'https://pesat.ai',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

app.options('/api/advisor/sessions/:sid', (c) => c.body(null, 204, advisorCors(c.env)));

app.get('/api/advisor/sessions/:sid', async (c) => {
  const headers = { ...advisorCors(c.env), 'Cache-Control': 'no-store' };
  const sid = c.req.param('sid');
  if (!/^[0-9a-f-]{36}$/i.test(sid)) return c.json({ error: 'Sesi tidak ditemukan.' }, 404, headers);
  const session = await c.env.DB.prepare('SELECT * FROM advisor_sessions WHERE id = ?').bind(sid).first<AdvisorSession>();
  if (!session) return c.json({ error: 'Sesi tidak ditemukan.' }, 404, headers);
  const tenant = await c.env.DB.prepare('SELECT name FROM tenants WHERE id = ?').bind(session.tenant_id).first<{ name: string }>();
  return c.json({
    session_id: session.id,
    status: session.status,
    advisor: tenant?.name ?? null,
    contact_name: session.contact_name,
    brand: session.brand,
    question_count: session.question_count,
    answers: interviewAnswers(readJson<HistoryItem[]>(session.history, [])),
    summary: session.summary,
    research: session.research,
    created_at: session.created_at,
    completed_at: session.completed_at,
  }, 200, headers);
});

app.route('/api/auth', auth);
app.route('/api/fixer', fixerCallbacks);
app.route('/api/tickets', ticketRoutes);
app.route('/api/chat', chatRoutes);
app.route('/api/platform', platformAiRoutes);
app.route('/api/demo', demo);
app.route('/webhook', webhook);
app.route('/api', admin);

app.notFound((c) => c.json({ error: 'Alamat tidak dikenal.' }, 404));

app.onError((error, c) => {
  console.error('unhandled error', error);
  return c.json({ error: 'Terjadi kesalahan di server. Coba lagi sebentar lagi.' }, 500);
});

export default {
  fetch: app.fetch,

  /** Nightly clean-up of the two tables that would otherwise grow forever. */
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (event.cron === '0 3 * * *' ? runRetention(env) : recoverJobs(env)).catch((error) => {
        console.error('retention sweep failed', error);
      }),
    );
  },

  /**
   * Replies are generated here rather than in the webhook so Meta always gets
   * its 200 within seconds. Each message is acknowledged or retried on its
   * own; one bad message must not re-deliver the whole batch.
   */
  async queue(batch: MessageBatch<InboundJob>, env: Env): Promise<void> {
    for (const message of batch.messages) {
      try {
        await processInboundJob(env, message.body);
        message.ack();
      } catch (error) {
        console.error(`inbound job failed wa_message_id=${message.body.waMessageId}`, error);
        message.retry();
      }
    }
  },
} satisfies ExportedHandler<Env, InboundJob>;
