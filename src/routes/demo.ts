import { Hono } from 'hono';
import type { Env, Tenant } from '../types';
import { simulateAdvisor, type SandboxTurn } from '../lib/sandbox';
import { checkRateLimit } from '../lib/ratelimit';

/**
 * Public demo of the advisor.
 *
 * A link the owner can open on a phone and hand to a prospect: the real
 * prompt, the real model, the real parser, without a console login and
 * without WhatsApp. It exists because a blocked Meta app stops the product
 * being shown at all, and a demo that needs an API key is a demo nobody runs.
 *
 * The link carries an unguessable token, every caller is rate limited by IP,
 * and the whole feature stays off until a token is stored, so an untouched
 * deployment exposes nothing.
 */

const demo = new Hono<{ Bindings: Env }>();

/** Enough for a full five-question interview and a couple of restarts. */
const PER_IP_LIMIT = 30;
const PER_IP_WINDOW = 3600;
/** A ceiling for the whole link, so a shared URL cannot run up a bill. */
const GLOBAL_LIMIT = 400;
const GLOBAL_WINDOW = 86400;

const MAX_TEXT = 1000;
const MAX_HISTORY = 12;

async function readSetting(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT value FROM platform_settings WHERE key = ?')
    .bind(key).first<{ value: string }>();
  return row?.value?.trim() || null;
}

/**
 * The tenant whose persona and model the demo borrows: whichever one the
 * owner nominated, else any advisor tenant, so the link keeps working after
 * the nominated tenant is renamed or removed.
 */
async function demoTenant(env: Env): Promise<Tenant | null> {
  const nominated = await readSetting(env, 'demo_tenant_id');
  if (nominated) {
    const tenant = await env.DB.prepare('SELECT * FROM tenants WHERE id = ?').bind(nominated).first<Tenant>();
    if (tenant) return tenant;
  }
  return env.DB.prepare("SELECT * FROM tenants WHERE bot_mode = 'advisor' AND status = 'active' ORDER BY created_at LIMIT 1")
    .first<Tenant>();
}

demo.post('/advisor', async (c) => {
  const expected = await readSetting(c.env, 'demo_token');
  if (!expected) return c.json({ error: 'Demo belum diaktifkan.' }, 404);

  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  // Length is compared first so a mismatch cannot be timed out of the loop.
  if (token.length !== expected.length || token !== expected) {
    return c.json({ error: 'Link demo tidak berlaku.' }, 403);
  }

  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) return c.json({ error: 'Tulis pesan dulu.' }, 400);
  if (text.length > MAX_TEXT) return c.json({ error: `Pesan maksimal ${MAX_TEXT} karakter.` }, 400);

  const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
  if (!await checkRateLimit(c.env, `demo:ip:${ip}`, PER_IP_LIMIT, PER_IP_WINDOW)) {
    return c.json({ error: 'Batas percakapan demo tercapai. Coba lagi satu jam lagi.' }, 429);
  }
  if (!await checkRateLimit(c.env, 'demo:global', GLOBAL_LIMIT, GLOBAL_WINDOW)) {
    return c.json({ error: 'Demo sedang ramai. Coba lagi besok.' }, 429);
  }

  const tenant = await demoTenant(c.env);
  if (!tenant) return c.json({ error: 'Belum ada tenant bermode advisor untuk demo.' }, 404);

  const history: SandboxTurn[] = Array.isArray(body.history)
    ? (body.history as unknown[])
        .filter((turn): turn is { role: string; content: string } =>
          Boolean(turn) && typeof turn === 'object'
          && typeof (turn as { content?: unknown }).content === 'string'
          && ['user', 'assistant'].includes(String((turn as { role?: unknown }).role)))
        .slice(-MAX_HISTORY)
        .map((turn) => ({ role: turn.role as 'user' | 'assistant', content: turn.content.slice(0, 2000) }))
    : [];

  try {
    const result = await simulateAdvisor(c.env, tenant, text, history);
    // Only what the page draws; token counts and costs stay internal.
    return c.json({
      reply: result.reply,
      choices: result.advisor?.choices ?? [],
      question_number: result.advisor?.questionNumber ?? null,
      max_questions: result.advisor?.maxQuestions ?? null,
      final: result.advisor?.final ?? false,
    });
  } catch (error) {
    return c.json({ error: `Advisor sedang sibuk: ${String((error as Error).message).slice(0, 200)}` }, 502);
  }
});

export default demo;
