import { Hono } from 'hono';
import type { Env } from '../types';
import { authenticate, requireAdmin, type AuthVars } from '../middleware/auth';
import { safeEqual } from '../lib/crypto';
import { newId, nowSeconds } from '../lib/ids';
import { complete, type ChatMessage } from '../lib/llm';
import { resolvePlatformLlm } from '../lib/platform';

/**
 * JDP AI Fixer Skill — integrated Hono routers:
 *  - fixerCallbacks   (/api/fixer/*)          guarded by X-Fixer-Token (503 if unset)
 *  - ticketRoutes     (/api/tickets/*)        authenticated users (scoped to org_id)
 *  - chatRoutes       (/api/chat/*)           whitelisted tools + 2-step confirm + audit
 *  - platformAiRoutes (/api/platform/*)       admin-only settings & ticket actions
 */

const GITHUB_API = 'https://api.github.com';
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_MAX_STEPS = 40;
const PENDING_TTL_SECONDS = 600; // 10 minutes
const LLM_MAX_TOTAL_BYTES = 400 * 1024;
const LLM_MAX_MESSAGES = 200;
const LLM_ALLOWED_ROLES = new Set(['system', 'user', 'assistant']);

function nowIso(): string {
  return new Date().toISOString();
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function callerInfo(c: { get: (k: keyof AuthVars) => AuthVars[keyof AuthVars] }) {
  const role = (c.get('role') as 'admin' | 'tenant') ?? 'tenant';
  const tenant = c.get('tenant') as AuthVars['tenant'];
  const user = c.get('user') as AuthVars['user'];
  const isAdmin = role === 'admin';
  const orgId = isAdmin ? (tenant?.id ?? 'platform') : (tenant?.id ?? 'unknown');
  const userId = user?.id ?? (isAdmin ? 'admin' : `tenant:${orgId}`);
  const userEmail = user?.email ?? (isAdmin ? 'n311311@gmail.com' : '');
  const userName = user?.name ?? (isAdmin ? 'Admin' : (tenant?.name ?? 'User'));
  return { role, isAdmin, orgId, userId, userEmail, userName };
}

async function getSetting(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT value FROM platform_settings WHERE key = ?')
    .bind(key)
    .first<{ value: string | null }>();
  return row?.value ?? null;
}

async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO platform_settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  )
    .bind(key, value, nowSeconds())
    .run();
}

async function getAiSettings(env: Env) {
  const [enabledRaw, repoRaw, maxAttemptsRaw, maxStepsRaw] = await Promise.all([
    getSetting(env, 'ai_fixer_enabled'),
    getSetting(env, 'github_repo'),
    getSetting(env, 'ai_max_attempts'),
    getSetting(env, 'llm_max_steps'),
  ]);
  const maxAttempts = Math.max(1, Math.min(10, Number(maxAttemptsRaw || DEFAULT_MAX_ATTEMPTS) || DEFAULT_MAX_ATTEMPTS));
  const maxSteps = Math.max(5, Math.min(60, Number(maxStepsRaw || DEFAULT_MAX_STEPS) || DEFAULT_MAX_STEPS));
  const enabled = enabledRaw !== 'false';
  const githubRepo = (repoRaw || env.GITHUB_REPO || 'slasi866/whatsapp-chat-bot').trim();
  return { enabled, githubRepo, maxAttempts, maxSteps };
}

function deriveTitle(title: unknown, description: string, fallback: string): string {
  const clean = typeof title === 'string' ? title.trim() : '';
  if (clean) return clean.slice(0, 120);
  const firstLine = description.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
  if (!firstLine) return fallback;
  return firstLine.length > 80 ? `${firstLine.slice(0, 79).trimEnd()}…` : firstLine;
}

interface TicketRow {
  id: string;
  org_id: string;
  reporter_user_id: string;
  reporter_nama: string | null;
  reporter_email: string | null;
  reporter_role: string | null;
  type: 'bug' | 'feature';
  title: string;
  description: string;
  page_url: string | null;
  status: string;
  priority: string;
  approved_by: string | null;
  approved_at: string | null;
  approval_note: string | null;
  fix_attempts: number;
  branch: string | null;
  commit_sha: string | null;
  last_fix_summary: string | null;
  last_error: string | null;
  verified_at: string | null;
  created_at: string;
  updated_at: string | null;
}

async function addTicketMessage(
  env: Env,
  ticketId: string,
  orgId: string,
  authorType: 'reporter' | 'admin' | 'system',
  authorId: string | null,
  authorNama: string | null,
  body: string,
) {
  await env.DB.prepare(
    `INSERT INTO ticket_messages (id, ticket_id, org_id, author_type, author_id, author_nama, body, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(newId('tmsg'), ticketId, orgId, authorType, authorId, authorNama, body.slice(0, 4000), nowIso())
    .run();
}

async function dispatchFixer(env: Env, ticket: TicketRow, attempt?: number): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  const settings = await getAiSettings(env);
  if (!settings.enabled) {
    await env.DB.prepare('UPDATE tickets SET last_error = ?, updated_at = ? WHERE id = ?')
      .bind('AI Fixer sedang dinonaktifkan di pengaturan admin.', nowIso(), ticket.id)
      .run();
    return { ok: false, skipped: true, error: 'AI Fixer dinonaktifkan.' };
  }

  const token = env.GITHUB_TOKEN;
  const repo = settings.githubRepo;
  if (!token || !repo) {
    const msg = 'GitHub dispatch belum dikonfigurasi (butuh secret GITHUB_TOKEN).';
    await env.DB.prepare('UPDATE tickets SET last_error = ?, updated_at = ? WHERE id = ?')
      .bind(msg, nowIso(), ticket.id)
      .run();
    return { ok: false, skipped: true, error: msg };
  }

  const latestMsg = await env.DB.prepare(
    `SELECT body FROM ticket_messages WHERE ticket_id = ? AND author_type = 'reporter' ORDER BY rowid DESC LIMIT 1`,
  )
    .bind(ticket.id)
    .first<{ body: string }>();

  const attemptNo = attempt && attempt > 0 ? attempt : (ticket.fix_attempts || 0) + 1;
  const payload = {
    ticket_id: ticket.id,
    type: ticket.type,
    title: deriveTitle(ticket.title, ticket.description, ticket.id),
    description: ticket.description,
    attempt: attemptNo,
    feedback: latestMsg?.body ?? null,
    page_url: ticket.page_url ?? null,
    org_id: ticket.org_id,
  };

  try {
    const resp = await fetch(`${GITHUB_API}/repos/${repo}/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': 'ai-fixer-dispatcher',
      },
      body: JSON.stringify({ event_type: 'ai-fixer', client_payload: payload }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) {
      const detail = await resp.text().catch(() => '');
      const msg = `GitHub dispatch gagal (${resp.status})${detail ? `: ${detail.slice(0, 180)}` : ''}`;
      await env.DB.prepare('UPDATE tickets SET last_error = ?, updated_at = ? WHERE id = ?')
        .bind(msg, nowIso(), ticket.id)
        .run();
      return { ok: false, error: msg };
    }
    await env.DB.prepare('UPDATE tickets SET last_error = NULL, updated_at = ? WHERE id = ?')
      .bind(nowIso(), ticket.id)
      .run();
    return { ok: true };
  } catch (err) {
    const msg = `GitHub dispatch error: ${err instanceof Error ? err.message : String(err)}`;
    await env.DB.prepare('UPDATE tickets SET last_error = ?, updated_at = ? WHERE id = ?')
      .bind(msg.slice(0, 250), nowIso(), ticket.id)
      .run();
    return { ok: false, error: msg };
  }
}

async function isActivePlatformAdmin(env: Env, email: string): Promise<boolean> {
  if (!email) return false;
  const row = await env.DB.prepare(
    `SELECT id FROM platform_admins WHERE lower(email) = lower(?) AND status = 'active'`,
  )
    .bind(email)
    .first();
  return Boolean(row);
}

async function createTicketRecord(
  env: Env,
  params: {
    orgId: string;
    userId: string;
    userName: string;
    userEmail: string;
    role: string;
    type: 'bug' | 'feature';
    title?: string;
    description: string;
    pageUrl?: string | null;
  },
) {
  const id = newId('tkt');
  const title = deriveTitle(params.title, params.description, id);
  const autoApprove = params.type === 'bug' || params.role === 'admin' || (await isActivePlatformAdmin(env, params.userEmail));
  const status = autoApprove ? 'antri' : 'menunggu_approval';
  const now = nowIso();

  await env.DB.prepare(
    `INSERT INTO tickets (id, org_id, reporter_user_id, reporter_nama, reporter_email, reporter_role,
       type, title, description, page_url, status, approved_by, approved_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      params.orgId,
      params.userId,
      params.userName,
      params.userEmail,
      params.role,
      params.type,
      title,
      params.description.slice(0, 4000),
      params.pageUrl ? params.pageUrl.slice(0, 500) : null,
      status,
      autoApprove && params.type === 'feature' ? (params.userEmail || 'admin') : null,
      autoApprove && params.type === 'feature' ? now : null,
      now,
      now,
    )
    .run();

  await addTicketMessage(
    env,
    id,
    params.orgId,
    'system',
    null,
    'Sistem',
    status === 'antri'
      ? `Tiket ${params.type === 'bug' ? 'bug' : 'fitur (auto-approved)'} masuk antrian AI Fixer.`
      : 'Permintaan fitur tercatat dan menunggu persetujuan admin platform.',
  );

  const ticket = await env.DB.prepare('SELECT * FROM tickets WHERE id = ?').bind(id).first<TicketRow>();
  let dispatch: { ok: boolean; skipped?: boolean; error?: string } | null = null;
  if (ticket && status === 'antri') {
    dispatch = await dispatchFixer(env, ticket, 1);
  }
  const fresh = await env.DB.prepare('SELECT * FROM tickets WHERE id = ?').bind(id).first<TicketRow>();
  return { ticket: fresh ?? ticket, dispatch };
}

// ===========================================================================
// 1. /api/fixer/* — CI Runner callbacks guarded strictly by X-Fixer-Token
// ===========================================================================

export const fixerCallbacks = new Hono<{ Bindings: Env }>();

fixerCallbacks.use('*', async (c, next) => {
  const expected = c.env.FIXER_TOKEN;
  if (!expected) {
    return c.json({ ok: false, error: 'Fixer belum dikonfigurasi.' }, 503);
  }
  const provided = c.req.header('X-Fixer-Token') || '';
  if (!provided || !(await safeEqual(provided, expected))) {
    return c.json({ ok: false, error: 'Akses ditolak.' }, 401);
  }
  return next();
});

fixerCallbacks.get('/config', async (c) => {
  const [llm, settings] = await Promise.all([resolvePlatformLlm(c.env), getAiSettings(c.env)]);
  return c.json({
    ok: true,
    provider: llm.provider,
    base_url: llm.baseUrl || '',
    model: llm.model,
    api_key_set: Boolean(llm.apiKey),
    max_steps: settings.maxSteps,
    repo: settings.githubRepo,
    test_cmd: c.env.FIXER_TEST_CMD || 'npx vitest run',
  });
});

fixerCallbacks.post('/llm', async (c) => {
  const body = await c.req.json<{ messages?: Array<{ role?: string; content?: string }>; temperature?: number; max_tokens?: number }>().catch(() => ({} as { messages?: Array<{ role?: string; content?: string }>; temperature?: number; max_tokens?: number }));
  const rawMessages = body.messages;
  if (!Array.isArray(rawMessages) || rawMessages.length === 0 || rawMessages.length > LLM_MAX_MESSAGES) {
    return c.json({ ok: false, error: 'messages tidak valid.' }, 400);
  }
  let totalBytes = 0;
  const messages: ChatMessage[] = [];
  for (const m of rawMessages) {
    const role = typeof m?.role === 'string' && LLM_ALLOWED_ROLES.has(m.role) ? (m.role as 'system' | 'user' | 'assistant') : null;
    const content = typeof m?.content === 'string' ? m.content : '';
    if (!role) return c.json({ ok: false, error: 'role pesan tidak diizinkan.' }, 400);
    totalBytes += byteLength(content);
    if (totalBytes > LLM_MAX_TOTAL_BYTES) return c.json({ ok: false, error: 'Ukuran messages melebihi batas 400KB.' }, 413);
    messages.push({ role, content });
  }
  const llm = await resolvePlatformLlm(c.env);
  const res = await complete(llm, messages, false, {
    temperature: typeof body.temperature === 'number' ? body.temperature : 0.2,
    maxTokens: typeof body.max_tokens === 'number' ? Math.min(4096, Math.max(128, body.max_tokens)) : 2048,
  });
  return c.json({
    ok: true,
    content: res.text,
    usage: { prompt_tokens: res.inputTokens, completion_tokens: res.outputTokens },
  });
});

fixerCallbacks.post('/progress', async (c) => {
  const body = await c.req.json<{ ticket_id?: string; message?: string; status?: string }>().catch(() => ({} as { ticket_id?: string; message?: string; status?: string }));
  const ticketId = (body.ticket_id ?? '').trim();
  if (!ticketId) return c.json({ ok: false, error: 'ticket_id wajib diisi.' }, 400);
  const ticket = await c.env.DB.prepare('SELECT * FROM tickets WHERE id = ?').bind(ticketId).first<TicketRow>();
  if (!ticket) return c.json({ ok: false, error: 'Tiket tidak ditemukan.' }, 404);
  await c.env.DB.prepare(`UPDATE tickets SET status = 'diproses', updated_at = ? WHERE id = ?`).bind(nowIso(), ticketId).run();
  if (body.message?.trim()) {
    await addTicketMessage(c.env, ticketId, ticket.org_id, 'system', null, 'AI Fixer', body.message.trim());
  }
  return c.json({ ok: true });
});

fixerCallbacks.post('/result', async (c) => {
  const body = await c.req.json<{
    ticket_id?: string;
    outcome?: 'deployed' | 'failed' | 'no_change';
    branch?: string;
    commit_sha?: string;
    summary?: string;
    error?: string;
  }>().catch(() => ({} as { ticket_id?: string; outcome?: 'deployed' | 'failed' | 'no_change'; branch?: string; commit_sha?: string; summary?: string; error?: string }));
  const ticketId = (body.ticket_id ?? '').trim();
  if (!ticketId) return c.json({ ok: false, error: 'ticket_id wajib diisi.' }, 400);
  const ticket = await c.env.DB.prepare('SELECT * FROM tickets WHERE id = ?').bind(ticketId).first<TicketRow>();
  if (!ticket) return c.json({ ok: false, error: 'Tiket tidak ditemukan.' }, 404);
  if (ticket.status === 'eskalasi') return c.json({ ok: true, status: 'eskalasi', ignored: true });

  const settings = await getAiSettings(c.env);
  const now = nowIso();
  if (body.outcome === 'deployed') {
    await c.env.DB.prepare(
      `UPDATE tickets SET status = 'menunggu_verifikasi', branch = ?, commit_sha = ?, last_fix_summary = ?, last_error = NULL, updated_at = ? WHERE id = ?`,
    )
      .bind(body.branch ?? null, body.commit_sha ?? null, body.summary ?? 'Perbaikan diterapkan dan lulus test.', now, ticketId)
      .run();
    await addTicketMessage(c.env, ticketId, ticket.org_id, 'system', null, 'AI Fixer', body.summary || 'Perbaikan sudah di-deploy dan menunggu verifikasi.');
    return c.json({ ok: true, status: 'menunggu_verifikasi' });
  }

  const nextAttempts = (ticket.fix_attempts || 0) + 1;
  const errMsg = (body.error || body.summary || 'Perbaikan belum berhasil.').slice(0, 1000);
  if (nextAttempts >= settings.maxAttempts) {
    await c.env.DB.prepare(
      `UPDATE tickets SET status = 'eskalasi', fix_attempts = ?, last_error = ?, updated_at = ? WHERE id = ?`,
    )
      .bind(nextAttempts, errMsg, now, ticketId)
      .run();
    await addTicketMessage(c.env, ticketId, ticket.org_id, 'system', null, 'AI Fixer', `Eskalasi ke admin setelah ${nextAttempts} percobaan gagal: ${errMsg}`);
    return c.json({ ok: true, status: 'eskalasi', fix_attempts: nextAttempts });
  }

  await c.env.DB.prepare(
    `UPDATE tickets SET status = 'antri', fix_attempts = ?, last_error = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(nextAttempts, errMsg, now, ticketId)
    .run();
  await addTicketMessage(c.env, ticketId, ticket.org_id, 'system', null, 'AI Fixer', `Percobaan ke-${nextAttempts} gagal (${errMsg}). Menjadwalkan ulang...`);
  const refreshed = await c.env.DB.prepare('SELECT * FROM tickets WHERE id = ?').bind(ticketId).first<TicketRow>();
  if (refreshed) await dispatchFixer(c.env, refreshed, nextAttempts + 1);
  return c.json({ ok: true, status: 'antri', fix_attempts: nextAttempts });
});

// ===========================================================================
// 2. /api/tickets/* — authenticated bug/feature intake & verification
// ===========================================================================

export const ticketRoutes = new Hono<{ Bindings: Env; Variables: AuthVars }>();
ticketRoutes.use('*', authenticate);

ticketRoutes.get('/', async (c) => {
  const me = callerInfo(c);
  const rows = me.isAdmin
    ? await c.env.DB.prepare('SELECT * FROM tickets ORDER BY created_at DESC LIMIT 100').all<TicketRow>()
    : await c.env.DB.prepare('SELECT * FROM tickets WHERE org_id = ? ORDER BY created_at DESC LIMIT 100').bind(me.orgId).all<TicketRow>();
  return c.json({ tickets: rows.results ?? [] });
});

ticketRoutes.post('/', async (c) => {
  const me = callerInfo(c);
  const body = await c.req.json<{ type?: string; title?: string; description?: string; page_url?: string }>().catch(() => ({} as { type?: string; title?: string; description?: string; page_url?: string }));
  const type = body.type === 'feature' ? 'feature' : 'bug';
  const description = (body.description ?? '').trim();
  if (description.length < 5) {
    return c.json({ error: 'Deskripsi minimal 5 karakter.' }, 400);
  }
  const result = await createTicketRecord(c.env, {
    orgId: me.orgId,
    userId: me.userId,
    userName: me.userName,
    userEmail: me.userEmail,
    role: me.role,
    type,
    title: body.title,
    description,
    pageUrl: body.page_url ?? null,
  });
  return c.json(result, 201);
});

ticketRoutes.get('/:id', async (c) => {
  const me = callerInfo(c);
  const id = c.req.param('id');
  const ticket = await c.env.DB.prepare('SELECT * FROM tickets WHERE id = ?').bind(id).first<TicketRow>();
  if (!ticket) return c.json({ error: 'Tiket tidak ditemukan.' }, 404);
  if (!me.isAdmin && ticket.org_id !== me.orgId) return c.json({ error: 'Akses ditolak.' }, 403);
  const messages = await c.env.DB.prepare('SELECT * FROM ticket_messages WHERE ticket_id = ? ORDER BY rowid ASC').bind(id).all();
  return c.json({ ticket, messages: messages.results ?? [] });
});

ticketRoutes.post('/:id/verify', async (c) => {
  const me = callerInfo(c);
  const id = c.req.param('id');
  const ticket = await c.env.DB.prepare('SELECT * FROM tickets WHERE id = ?').bind(id).first<TicketRow>();
  if (!ticket) return c.json({ error: 'Tiket tidak ditemukan.' }, 404);
  if (!me.isAdmin && ticket.org_id !== me.orgId) return c.json({ error: 'Akses ditolak.' }, 403);
  const body = await c.req.json<{ ok?: boolean; feedback?: string }>().catch(() => ({} as { ok?: boolean; feedback?: string }));
  const now = nowIso();
  if (body.ok) {
    await c.env.DB.prepare(`UPDATE tickets SET status = 'selesai', verified_at = ?, updated_at = ? WHERE id = ?`).bind(now, now, id).run();
    await addTicketMessage(c.env, id, ticket.org_id, 'reporter', me.userId, me.userName, 'Terverifikasi selesai.');
    return c.json({ ok: true, status: 'selesai' });
  }
  const fb = (body.feedback ?? 'Masih belum sesuai.').trim();
  await c.env.DB.prepare(`UPDATE tickets SET status = 'revisi', updated_at = ? WHERE id = ?`).bind(now, id).run();
  await addTicketMessage(c.env, id, ticket.org_id, 'reporter', me.userId, me.userName, fb);
  const refreshed = await c.env.DB.prepare('SELECT * FROM tickets WHERE id = ?').bind(id).first<TicketRow>();
  const dispatch = refreshed ? await dispatchFixer(c.env, refreshed) : null;
  return c.json({ ok: true, status: 'revisi', dispatch });
});

// ===========================================================================
// 3. /api/chat/* — safe in-app AI assistant (whitelist + 2-step confirm + audit)
// ===========================================================================

export const chatRoutes = new Hono<{ Bindings: Env; Variables: AuthVars }>();
chatRoutes.use('*', authenticate);

const ALLOWED_MUTATING_TOOLS = new Set(['create_bug_ticket', 'create_feature_ticket']);

async function ensureChatSession(env: Env, orgId: string, userId: string): Promise<string> {
  const existing = await env.DB.prepare(
    `SELECT id FROM chat_sessions WHERE org_id = ? AND user_id = ? AND closed_at IS NULL ORDER BY rowid DESC LIMIT 1`,
  )
    .bind(orgId, userId)
    .first<{ id: string }>();
  if (existing) return existing.id;
  const id = newId('cs');
  const now = nowIso();
  await env.DB.prepare(
    `INSERT INTO chat_sessions (id, org_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, 'Asisten AI', ?, ?)`,
  )
    .bind(id, orgId, userId, now, now)
    .run();
  return id;
}

chatRoutes.get('/session', async (c) => {
  const me = callerInfo(c);
  const sessionId = await ensureChatSession(c.env, me.orgId, me.userId);
  const [messages, pending] = await Promise.all([
    c.env.DB.prepare('SELECT id, role, content, meta, created_at FROM chat_messages WHERE session_id = ? ORDER BY rowid ASC LIMIT 60')
      .bind(sessionId)
      .all(),
    c.env.DB.prepare(
      `SELECT id, tool, args, summary, status, created_at FROM chat_pending_actions
       WHERE session_id = ? AND org_id = ? AND user_id = ? AND status = 'pending' ORDER BY rowid DESC LIMIT 5`,
    )
      .bind(sessionId, me.orgId, me.userId)
      .all(),
  ]);
  return c.json({ session_id: sessionId, messages: messages.results ?? [], pending_actions: pending.results ?? [] });
});

chatRoutes.post('/session/reset', async (c) => {
  const me = callerInfo(c);
  const now = nowIso();
  await c.env.DB.prepare(`UPDATE chat_sessions SET closed_at = ?, updated_at = ? WHERE org_id = ? AND user_id = ? AND closed_at IS NULL`)
    .bind(now, now, me.orgId, me.userId)
    .run();
  const sessionId = await ensureChatSession(c.env, me.orgId, me.userId);
  return c.json({ ok: true, session_id: sessionId });
});

chatRoutes.post('/message', async (c) => {
  const me = callerInfo(c);
  const body = await c.req.json<{ message?: string; page_url?: string }>().catch(() => ({} as { message?: string; page_url?: string }));
  const text = (body.message ?? '').trim();
  if (!text) return c.json({ error: 'Pesan tidak boleh kosong.' }, 400);

  const sessionId = await ensureChatSession(c.env, me.orgId, me.userId);
  const now = nowIso();
  await c.env.DB.prepare(
    `INSERT INTO chat_messages (id, session_id, org_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, ?)`,
  )
    .bind(newId('cm'), sessionId, me.orgId, text.slice(0, 3000), now)
    .run();

  const [historyRows, ticketRows] = await Promise.all([
    c.env.DB.prepare('SELECT role, content FROM chat_messages WHERE session_id = ? ORDER BY rowid DESC LIMIT 10')
      .bind(sessionId)
      .all<{ role: 'user' | 'assistant'; content: string }>(),
    (me.isAdmin
      ? c.env.DB.prepare('SELECT id, type, title, status FROM tickets ORDER BY created_at DESC LIMIT 8').all<{ id: string; type: string; title: string; status: string }>()
      : c.env.DB.prepare('SELECT id, type, title, status FROM tickets WHERE org_id = ? ORDER BY created_at DESC LIMIT 8').bind(me.orgId).all<{ id: string; type: string; title: string; status: string }>()),
  ]);

  const ticketsCtx = (ticketRows.results ?? []).length
    ? (ticketRows.results ?? []).map((t) => `- [${t.id}] (${t.type}) ${t.title} — ${t.status}`).join('\n')
    : '(Belum ada tiket)';

  const systemPrompt = `Kamu adalah Asisten AI internal di aplikasi Pesat AI WhatsApp Chatbot.
Kamu TIDAK bisa mengubah kode, file, atau database secara langsung.
Hanya dua aksi mutasi yang tersedia (selalu lewat konfirmasi 2 langkah oleh user):
- create_bug_ticket: { "description": "...", "title": "..." }
- create_feature_ticket: { "description": "...", "title": "..." }

TIKET SAAT INI:
${ticketsCtx}

KELUARKAN JSON MURNI (tanpa teks di luar JSON):
Jika cukup menjawab / membaca info:
{ "reply": "Jawaban singkat dan ramah", "pending_action": null }

Jika user ingin melaporkan bug atau meminta fitur baru:
{
  "reply": "Penjelasan singkat bahwa tiket siap dibuat setelah dikonfirmasi",
  "pending_action": {
    "tool": "create_bug_ticket",
    "title": "Judul singkat",
    "description": "Detail masalah atau fitur yang diminta",
    "summary": "Ringkasan 1 kalimat untuk kartu konfirmasi"
  }
}`;

  const history = (historyRows.results ?? []).reverse().slice(0, -1);
  const llm = await resolvePlatformLlm(c.env);
  const res = await complete(
    llm,
    [
      { role: 'system', content: systemPrompt },
      ...history.map((h): ChatMessage => ({ role: h.role === 'assistant' ? 'assistant' : 'user', content: h.content })),
      { role: 'user', content: text },
    ],
    false,
    { temperature: 0.2, maxTokens: 800 },
  );

  let replyText = res.text.trim();
  let pendingOut: { id: string; tool: string; summary: string; args: Record<string, unknown>; status: string } | null = null;
  try {
    const cleaned = res.text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (match) {
      const parsed = JSON.parse(match[0]) as {
        reply?: string;
        pending_action?: { tool?: string; title?: string; description?: string; summary?: string } | null;
      };
      if (parsed.reply?.trim()) replyText = parsed.reply.trim();
      const pa = parsed.pending_action;
      if (pa?.tool && ALLOWED_MUTATING_TOOLS.has(pa.tool) && pa.description?.trim()) {
        const paId = newId('cpa');
        const args = {
          title: (pa.title ?? '').trim().slice(0, 120),
          description: pa.description.trim().slice(0, 4000),
          page_url: body.page_url ?? null,
        };
        const summary = (pa.summary ?? `${pa.tool === 'create_bug_ticket' ? 'Buat laporan bug' : 'Buat permintaan fitur'}: ${args.title || args.description.slice(0, 60)}`).slice(0, 200);
        await c.env.DB.prepare(
          `INSERT INTO chat_pending_actions (id, session_id, org_id, user_id, tool, args, summary, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
          .bind(paId, sessionId, me.orgId, me.userId, pa.tool, JSON.stringify(args), summary, nowIso())
          .run();
        pendingOut = { id: paId, tool: pa.tool, summary, args, status: 'pending' };
      }
    }
  } catch {
    /* fall back to plain assistant text */
  }

  await c.env.DB.prepare(
    `INSERT INTO chat_messages (id, session_id, org_id, role, content, meta, created_at) VALUES (?, ?, ?, 'assistant', ?, ?, ?)`,
  )
    .bind(newId('cm'), sessionId, me.orgId, replyText.slice(0, 4000), pendingOut ? JSON.stringify({ pending_action_id: pendingOut.id }) : null, nowIso())
    .run();

  return c.json({ ok: true, session_id: sessionId, reply: replyText, pending_action: pendingOut });
});

chatRoutes.post('/confirm', async (c) => {
  const me = callerInfo(c);
  const body = await c.req.json<{ action_id?: string; approve?: boolean }>().catch(() => ({} as { action_id?: string; approve?: boolean }));
  const actionId = (body.action_id ?? '').trim();
  if (!actionId) return c.json({ error: 'action_id wajib diisi.' }, 400);

  const row = await c.env.DB.prepare('SELECT * FROM chat_pending_actions WHERE id = ?')
    .bind(actionId)
    .first<{ id: string; org_id: string; user_id: string; tool: string; args: string; status: string; created_at: string }>();
  if (!row) return c.json({ error: 'Aksi tidak ditemukan.' }, 404);
  if (row.org_id !== me.orgId || row.user_id !== me.userId) return c.json({ error: 'Aksi ini bukan milik Anda.' }, 403);
  if (row.status !== 'pending') return c.json({ error: `Aksi sudah berstatus ${row.status}.` }, 409);

  const ageSec = (Date.now() - Date.parse(row.created_at)) / 1000;
  if (Number.isFinite(ageSec) && ageSec > PENDING_TTL_SECONDS) {
    await c.env.DB.prepare(`UPDATE chat_pending_actions SET status = 'expired', decided_at = ? WHERE id = ?`).bind(nowIso(), row.id).run();
    return c.json({ error: 'Aksi sudah kedaluwarsa (lebih dari 10 menit).' }, 410);
  }

  if (!body.approve) {
    await c.env.DB.prepare(`UPDATE chat_pending_actions SET status = 'dismissed', decided_at = ? WHERE id = ?`).bind(nowIso(), row.id).run();
    await c.env.DB.prepare(
      `INSERT INTO chat_audit (id, org_id, user_id, tool, args, ok, result, created_at) VALUES (?, ?, ?, ?, ?, 0, 'dismissed', ?)`,
    )
      .bind(newId('ca'), me.orgId, me.userId, row.tool, row.args, nowIso())
      .run();
    return c.json({ ok: true, status: 'dismissed' });
  }

  if (!ALLOWED_MUTATING_TOOLS.has(row.tool)) {
    return c.json({ error: 'Tool tidak diizinkan.' }, 403);
  }

  const parsedArgs = JSON.parse(row.args || '{}') as { title?: string; description?: string; page_url?: string | null };
  const created = await createTicketRecord(c.env, {
    orgId: me.orgId,
    userId: me.userId,
    userName: me.userName,
    userEmail: me.userEmail,
    role: me.role,
    type: row.tool === 'create_feature_ticket' ? 'feature' : 'bug',
    title: parsedArgs.title,
    description: parsedArgs.description || 'Laporan dari Asisten AI',
    pageUrl: parsedArgs.page_url ?? null,
  });

  await c.env.DB.prepare(`UPDATE chat_pending_actions SET status = 'done', result = ?, decided_at = ? WHERE id = ?`)
    .bind(JSON.stringify({ ticket_id: created.ticket?.id }), nowIso(), row.id)
    .run();
  await c.env.DB.prepare(
    `INSERT INTO chat_audit (id, org_id, user_id, tool, args, ok, result, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
  )
    .bind(newId('ca'), me.orgId, me.userId, row.tool, row.args, JSON.stringify({ ticket_id: created.ticket?.id }), nowIso())
    .run();

  return c.json({ ok: true, status: 'done', ticket: created.ticket, dispatch: created.dispatch });
});

// ===========================================================================
// 4. /api/platform/* — admin AI Fixer settings & ticket moderation
// ===========================================================================

export const platformAiRoutes = new Hono<{ Bindings: Env; Variables: AuthVars }>();
platformAiRoutes.use('*', authenticate, requireAdmin);

platformAiRoutes.get('/settings/ai', async (c) => {
  const [settings, llm] = await Promise.all([getAiSettings(c.env), resolvePlatformLlm(c.env)]);
  return c.json({
    ai_fixer_enabled: settings.enabled,
    github_repo: settings.githubRepo,
    ai_max_attempts: settings.maxAttempts,
    llm_max_steps: settings.maxSteps,
    fixer_token_set: Boolean(c.env.FIXER_TOKEN),
    github_token_set: Boolean(c.env.GITHUB_TOKEN),
    llm: {
      provider: llm.provider,
      base_url: llm.baseUrl,
      model: llm.model,
      api_key_set: Boolean(llm.apiKey),
    },
  });
});

platformAiRoutes.put('/settings/ai', async (c) => {
  const body = await c.req.json<{
    ai_fixer_enabled?: boolean;
    github_repo?: string;
    ai_max_attempts?: number;
    llm_max_steps?: number;
  }>().catch(() => ({} as { ai_fixer_enabled?: boolean; github_repo?: string; ai_max_attempts?: number; llm_max_steps?: number }));

  if (typeof body.ai_fixer_enabled === 'boolean') {
    await setSetting(c.env, 'ai_fixer_enabled', String(body.ai_fixer_enabled));
  }
  if (typeof body.github_repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(body.github_repo.trim())) {
    await setSetting(c.env, 'github_repo', body.github_repo.trim());
  }
  if (typeof body.ai_max_attempts === 'number') {
    await setSetting(c.env, 'ai_max_attempts', String(Math.max(1, Math.min(10, Math.round(body.ai_max_attempts)))));
  }
  if (typeof body.llm_max_steps === 'number') {
    await setSetting(c.env, 'llm_max_steps', String(Math.max(5, Math.min(60, Math.round(body.llm_max_steps)))));
  }
  const settings = await getAiSettings(c.env);
  return c.json({ ok: true, ...settings });
});

platformAiRoutes.get('/tickets', async (c) => {
  const rows = await c.env.DB.prepare('SELECT * FROM tickets ORDER BY created_at DESC LIMIT 200').all<TicketRow>();
  return c.json({ tickets: rows.results ?? [] });
});

platformAiRoutes.post('/tickets/:id/approve', async (c) => {
  const me = callerInfo(c);
  const id = c.req.param('id');
  const ticket = await c.env.DB.prepare('SELECT * FROM tickets WHERE id = ?').bind(id).first<TicketRow>();
  if (!ticket) return c.json({ error: 'Tiket tidak ditemukan.' }, 404);
  const now = nowIso();
  await c.env.DB.prepare(
    `UPDATE tickets SET status = 'antri', approved_by = ?, approved_at = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(me.userEmail || 'admin', now, now, id)
    .run();
  await addTicketMessage(c.env, id, ticket.org_id, 'admin', me.userId, me.userName, 'Permintaan fitur disetujui dan masuk antrian AI Fixer.');
  const refreshed = await c.env.DB.prepare('SELECT * FROM tickets WHERE id = ?').bind(id).first<TicketRow>();
  const dispatch = refreshed ? await dispatchFixer(c.env, refreshed) : null;
  return c.json({ ok: true, status: 'antri', dispatch });
});

platformAiRoutes.post('/tickets/:id/reject', async (c) => {
  const me = callerInfo(c);
  const id = c.req.param('id');
  const ticket = await c.env.DB.prepare('SELECT * FROM tickets WHERE id = ?').bind(id).first<TicketRow>();
  if (!ticket) return c.json({ error: 'Tiket tidak ditemukan.' }, 404);
  const body = await c.req.json<{ note?: string }>().catch(() => ({} as { note?: string }));
  const now = nowIso();
  await c.env.DB.prepare(
    `UPDATE tickets SET status = 'ditolak', approval_note = ?, updated_at = ? WHERE id = ?`,
  )
    .bind((body.note ?? '').trim().slice(0, 500) || null, now, id)
    .run();
  await addTicketMessage(c.env, id, ticket.org_id, 'admin', me.userId, me.userName, body.note?.trim() || 'Permintaan ditolak admin.');
  return c.json({ ok: true, status: 'ditolak' });
});

platformAiRoutes.post('/tickets/:id/dispatch', async (c) => {
  const id = c.req.param('id');
  const ticket = await c.env.DB.prepare('SELECT * FROM tickets WHERE id = ?').bind(id).first<TicketRow>();
  if (!ticket) return c.json({ error: 'Tiket tidak ditemukan.' }, 404);
  await c.env.DB.prepare(`UPDATE tickets SET status = 'antri', updated_at = ? WHERE id = ?`).bind(nowIso(), id).run();
  const refreshed = await c.env.DB.prepare('SELECT * FROM tickets WHERE id = ?').bind(id).first<TicketRow>();
  const dispatch = refreshed ? await dispatchFixer(c.env, refreshed) : null;
  return c.json({ ok: true, dispatch });
});
