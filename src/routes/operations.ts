import { Hono } from 'hono';
import type { Env, InboundJob } from '../types';
import { type AuthVars, requireAdmin, requireTenantAccess } from '../middleware/auth';
import { getTenantById, getTenantToken } from '../lib/tenants';
import { newId, nowSeconds } from '../lib/ids';
import { enqueueJob } from '../lib/jobs';
import { dispatchOutbound, type Outbound } from '../lib/outbox';
import { recordEvent } from '../lib/operations';
import { setConversationStatus } from '../lib/conversations';
import { getPlatformRates } from '../lib/platform';
import { recordAudit } from '../lib/audit';

const ops = new Hono<{ Bindings: Env; Variables: AuthVars }>();

/**
 * Where every client is stuck, in one query.
 *
 * Onboarding fails quietly: a client who never connects WhatsApp looks exactly
 * like one who is simply idle. The platform owner needs that difference at a
 * glance, so the same five steps the client sees are summarised here for the
 * whole list.
 */
const SETUP_STEPS = [
  { key: 'whatsapp', label: 'Sambungkan nomor WhatsApp' },
  { key: 'knowledge', label: 'Isi knowledge base' },
  { key: 'tested', label: 'Uji jawaban bot' },
  { key: 'agent', label: 'Siapkan penanganan manusia' },
  { key: 'live', label: 'Tes dari WhatsApp asli' },
] as const;

ops.get('/tenants-setup', requireAdmin, async (c) => {
  const tenants = await c.env.DB.prepare(
    `SELECT id, name, slug, status, bot_mode, monthly_quota, escalation_number, wa_phone_number_id,
            wa_token_enc IS NOT NULL AS has_token, provider_verified_at, wa_test_received_at, created_at
     FROM tenants WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 100`).all<Record<string, unknown>>();
  const docs = await c.env.DB.prepare(
    "SELECT tenant_id, COUNT(*) AS ready FROM documents WHERE status = 'ready' GROUP BY tenant_id")
    .all<{ tenant_id: string; ready: number }>();
  const ready = new Map(docs.results.map((row) => [row.tenant_id, row.ready]));

  const items = tenants.results.map((tenant) => {
    const done: Record<string, boolean> = {
      whatsapp: Boolean(tenant.wa_phone_number_id && tenant.has_token),
      knowledge: (ready.get(String(tenant.id)) ?? 0) > 0,
      tested: Boolean(tenant.provider_verified_at),
      agent: Boolean(tenant.escalation_number) && tenant.status === 'active' && Number(tenant.monthly_quota) > 0,
      live: Boolean(tenant.wa_test_received_at),
    };
    const next = SETUP_STEPS.find((step) => !done[step.key]);
    return {
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      status: tenant.status,
      bot_mode: tenant.bot_mode,
      steps_done: SETUP_STEPS.filter((step) => done[step.key]).length,
      steps_total: SETUP_STEPS.length,
      next_step: next?.label ?? null,
      live_at: tenant.wa_test_received_at ?? null,
    };
  });
  return c.json({ tenants: items, steps: SETUP_STEPS.map((step) => step.label) });
});

ops.get('/tenants/:tenantId/readiness', requireTenantAccess, async (c) => {
  const tenant = await getTenantById(c.env, c.req.param('tenantId'));
  if (!tenant) return c.json({ error: 'Tenant tidak ditemukan.' }, 404);
  const docs = await c.env.DB.prepare("SELECT SUM(status = 'ready') AS ready, SUM(status = 'failed') AS failed FROM documents WHERE tenant_id = ?")
    .bind(tenant.id).first<{ ready: number; failed: number }>();
  const checks = [
    { key: 'configuration', label: 'Nomor dan token WhatsApp diisi', ok: Boolean(tenant.wa_phone_number_id && tenant.wa_token_enc) },
    { key: 'meta_configuration', label: 'Nomor dan token berhasil dibaca Meta', ok: Boolean(tenant.wa_config_checked_at), checked_at: tenant.wa_config_checked_at },
    { key: 'knowledge', label: 'Dokumen knowledge base siap dicari', ok: (docs?.ready ?? 0) > 0 },
    { key: 'provider', label: 'Kedua tool provider lulus diagnostik', ok: Boolean(tenant.provider_verified_at), checked_at: tenant.provider_verified_at },
    { key: 'inbound', label: 'Pesan WhatsApp nyata telah diterima', ok: Boolean(tenant.wa_test_received_at), checked_at: tenant.wa_test_received_at },
    { key: 'delivery', label: 'Receipt balasan delivered/read telah diterima', ok: Boolean(tenant.wa_verified_at), checked_at: tenant.wa_verified_at },
    { key: 'agent', label: 'Nomor agent eskalasi diisi', ok: Boolean(tenant.escalation_number) },
    { key: 'quota', label: 'Tenant aktif dan memiliki kuota', ok: tenant.status === 'active' && tenant.monthly_quota > 0 },
  ];
  return c.json({ ready: checks.every((item) => item.ok), checks, failed_documents: docs?.failed ?? 0 });
});

ops.post('/tenants/:tenantId/diagnostics/whatsapp', requireTenantAccess, async (c) => {
  const tenant = await getTenantById(c.env, c.req.param('tenantId'));
  if (!tenant?.wa_phone_number_id || !tenant.wa_token_enc) return c.json({ error: 'Isi nomor dan token WhatsApp terlebih dahulu.' }, 400);
  try {
    const token = await getTenantToken(c.env, tenant);
    const response = await fetch(`https://graph.facebook.com/${c.env.GRAPH_API_VERSION}/${tenant.wa_phone_number_id}?fields=id,display_phone_number,verified_name`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
    if (!response.ok) return c.json({ error: 'Meta menolak pemeriksaan nomor/token. Periksa izin, ID nomor, dan masa berlaku token.' }, 502);
    const details = await response.json();
    await c.env.DB.prepare('UPDATE tenants SET wa_config_checked_at = ? WHERE id = ?').bind(nowSeconds(), tenant.id).run();
    return c.json({ configuration_valid: true, details, note: 'Konfigurasi dapat dibaca. Lanjutkan uji inbound dan receipt delivered; pemeriksaan ini tidak mengirim pesan.' });
  } catch { return c.json({ error: 'Pemeriksaan Meta gagal. Coba kembali setelah koneksi pulih.' }, 502); }
});

/**
 * Subscribes this platform's Meta App to the client's WhatsApp Business
 * Account, which is the step that makes inbound messages actually arrive.
 * It used to be done by hand in the Meta dashboard for every client; Meta
 * exposes it as an API call, so the console makes it a button.
 *
 * The callback URL and verify token still belong to the App itself and are
 * configured once per deployment, not per client.
 */
ops.post('/tenants/:tenantId/whatsapp/subscribe', requireTenantAccess, async (c) => {
  const tenant = await getTenantById(c.env, c.req.param('tenantId'));
  if (!tenant) return c.json({ error: 'Tenant tidak ditemukan.' }, 404);
  if (!tenant.wa_business_id) {
    return c.json({ error: 'Isi WhatsApp Business ID (WABA ID) dulu; itu yang didaftarkan ke App.' }, 400);
  }
  if (!tenant.wa_token_enc) return c.json({ error: 'Isi token WhatsApp tenant dulu.' }, 400);

  const token = await getTenantToken(c.env, tenant);
  const base = `https://graph.facebook.com/${c.env.GRAPH_API_VERSION}/${tenant.wa_business_id}/subscribed_apps`;
  try {
    const response = await fetch(base, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
    const payload = await response.json<{ success?: boolean; error?: { message?: string } }>();
    if (!response.ok || payload.success === false) {
      return c.json({
        error: payload.error?.message
          ?? 'Meta menolak pendaftaran webhook. Pastikan token punya izin whatsapp_business_management dan App sudah punya akses ke WABA ini.',
      }, 502);
    }

    // Read the subscription back rather than trusting the write, so the console
    // reports what Meta actually holds.
    const check = await fetch(base, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
    const listed = await check.json<{ data?: { whatsapp_business_api_data?: { name?: string; id?: string } }[] }>();
    const apps = (listed.data ?? []).map((row) => row.whatsapp_business_api_data?.name ?? row.whatsapp_business_api_data?.id ?? 'app');

    await c.env.DB.prepare('UPDATE tenants SET wa_config_checked_at = ? WHERE id = ?')
      .bind(nowSeconds(), tenant.id).run();
    return c.json({ subscribed: true, apps, note: 'Webhook terdaftar. Kirim pesan nyata ke nomor ini untuk menyelesaikan checklist inbound.' });
  } catch (error) {
    return c.json({ error: `Tidak bisa menghubungi Meta: ${String((error as Error).message).slice(0, 200)}` }, 502);
  }
});

// --- Invoices -------------------------------------------------------------

/**
 * Billing is recorded, not collected: there is no payment provider wired in, so
 * these rows exist to make an unpaid month visible and chase-able rather than
 * to charge a card.
 */
ops.get('/tenants/:tenantId/invoices', requireTenantAccess, async (c) => {
  const rows = await c.env.DB.prepare(
    'SELECT * FROM invoices WHERE tenant_id = ? ORDER BY period DESC LIMIT 36',
  ).bind(c.req.param('tenantId')).all();
  const outstanding = await c.env.DB.prepare(
    "SELECT COALESCE(SUM(amount), 0) AS total FROM invoices WHERE tenant_id = ? AND status IN ('draft','sent','overdue')",
  ).bind(c.req.param('tenantId')).first<{ total: number }>();
  return c.json({ invoices: rows.results, outstanding: Number(outstanding?.total ?? 0) });
});

const INVOICE_STATUS = ['draft', 'sent', 'paid', 'void'];

ops.post('/tenants/:tenantId/invoices', requireAdmin, async (c) => {
  const tenantId = c.req.param('tenantId');
  const tenant = await getTenantById(c.env, tenantId);
  if (!tenant) return c.json({ error: 'Tenant tidak ditemukan.' }, 404);

  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const period = typeof body.period === 'string' && /^\d{4}-\d{2}$/.test(body.period)
    ? body.period
    : new Date().toISOString().slice(0, 7);
  const amount = typeof body.amount === 'number' ? Math.round(body.amount) : tenant.monthly_revenue ?? 0;
  if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000_000_000) {
    return c.json({ error: 'Jumlah tagihan harus angka nol atau positif.' }, 400);
  }
  const note = typeof body.note === 'string' ? body.note.slice(0, 500) : null;
  const dueAt = typeof body.due_at === 'number' ? body.due_at : nowSeconds() + 14 * 86400;
  const at = nowSeconds();

  // One invoice per tenant per month: re-running a monthly job updates the
  // draft rather than stacking duplicates on top of it.
  await c.env.DB.prepare(
    `INSERT INTO invoices (id, tenant_id, period, amount, status, note, due_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?)
     ON CONFLICT(tenant_id, period) DO UPDATE SET amount = excluded.amount, note = excluded.note,
       due_at = excluded.due_at, updated_at = excluded.updated_at
       WHERE invoices.status != 'paid'`,
  ).bind(newId('inv'), tenantId, period, amount, note, dueAt, at, at).run();

  const row = await c.env.DB.prepare('SELECT * FROM invoices WHERE tenant_id = ? AND period = ?')
    .bind(tenantId, period).first();
  await recordAudit(c.env, c.get('role'), 'tenant.plan', {
    tenantId, target: tenant.slug, detail: { invoice: period, amount },
  });
  return c.json({ invoice: row }, 201);
});

ops.patch('/tenants/:tenantId/invoices/:invoiceId', requireAdmin, async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const status = typeof body.status === 'string' ? body.status : '';
  if (!INVOICE_STATUS.includes(status)) {
    return c.json({ error: `Status tagihan harus ${INVOICE_STATUS.join(', ')}.` }, 400);
  }
  const at = nowSeconds();
  const row = await c.env.DB.prepare(
    `UPDATE invoices SET status = ?, paid_at = CASE WHEN ? = 'paid' THEN ? ELSE NULL END, updated_at = ?
     WHERE id = ? AND tenant_id = ? RETURNING *`,
  ).bind(status, status, at, at, c.req.param('invoiceId'), c.req.param('tenantId')).first();
  if (!row) return c.json({ error: 'Tagihan tidak ditemukan.' }, 404);

  await recordAudit(c.env, c.get('role'), 'tenant.plan', {
    tenantId: c.req.param('tenantId'), target: c.req.param('invoiceId'), detail: { invoice_status: status },
  });
  return c.json({ invoice: row });
});

/** Everything unpaid across the platform, which is the number that matters. */
ops.get('/billing/outstanding', requireAdmin, async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT i.*, t.name AS tenant_name, t.slug AS tenant_slug
     FROM invoices i JOIN tenants t ON t.id = i.tenant_id
     WHERE i.status IN ('draft','sent') AND t.deleted_at IS NULL
     ORDER BY i.due_at ASC LIMIT 100`,
  ).all();
  const total = await c.env.DB.prepare(
    "SELECT COALESCE(SUM(amount), 0) AS total FROM invoices WHERE status IN ('draft','sent')",
  ).first<{ total: number }>();
  return c.json({ invoices: rows.results, total: Number(total?.total ?? 0) });
});

ops.get('/tenants/:tenantId/operations', requireTenantAccess, async (c) => {
  const tenantId = c.req.param('tenantId');
  const kind = c.req.query('kind') ?? 'events';
  const specs: Record<string, { table: string; where: string; order: string }> = {
    events: { table: 'operational_events', where: 'resolved_at IS NULL', order: 'created_at' },
    jobs: { table: 'inbound_jobs', where: "status IN ('failed','pending','enqueued','processing')", order: 'updated_at' },
    outbound: { table: 'outbound_messages', where: "status IN ('failed','unknown','pending','sending')", order: 'updated_at' },
    handover: { table: 'conversations', where: "status = 'human'", order: 'handover_at' },
    activity: { table: 'operational_events', where: "kind LIKE 'agent_%'", order: 'created_at' },
  };
  const spec = specs[kind];
  if (!spec) return c.json({ error: 'Jenis daftar tidak valid.' }, 400);
  const offset = Math.max(0, Math.floor(Number(c.req.query('offset')) || 0));
  const rows = await c.env.DB.prepare(`SELECT * FROM ${spec.table} WHERE tenant_id = ? AND ${spec.where}
    ORDER BY ${spec.order} DESC, id DESC LIMIT 51 OFFSET ?`).bind(tenantId, offset).all<Record<string, unknown>>();
  const total = await c.env.DB.prepare(`SELECT COUNT(*) AS total FROM ${spec.table} WHERE tenant_id = ? AND ${spec.where}`).bind(tenantId).first();
  const more = rows.results.length > 50;
  // The inbox carries customer content. Operations doesn't need the raw job payload.
  const items = rows.results.slice(0, 50).map(({ payload: _payload, ...rest }) => rest);
  return c.json({ items, has_more: more, next_offset: more ? offset + 50 : null, ...total });
});

ops.post('/tenants/:tenantId/operations/:eventId/resolve', requireTenantAccess, async (c) => {
  await c.env.DB.prepare('UPDATE operational_events SET resolved_at = ? WHERE id = ? AND tenant_id = ?')
    .bind(nowSeconds(), c.req.param('eventId'), c.req.param('tenantId')).run();
  return c.json({ resolved: true });
});

ops.post('/tenants/:tenantId/jobs/:jobId/retry', requireTenantAccess, async (c) => {
  const tenantId = c.req.param('tenantId');
  const row = await c.env.DB.prepare("SELECT payload FROM inbound_jobs WHERE id = ? AND tenant_id = ? AND status = 'failed'")
    .bind(c.req.param('jobId'), tenantId).first<{ payload: string }>();
  if (!row) return c.json({ error: 'Hanya job gagal yang dapat dicoba ulang.' }, 409);
  const job = JSON.parse(row.payload) as InboundJob;
  const conversation = await c.env.DB.prepare('SELECT id, status FROM conversations WHERE tenant_id = ? AND contact_wa_id = ?')
    .bind(tenantId, job.from).first<{ id: string; status: string }>();
  if (conversation?.status !== 'bot') return c.json({ error: 'Tinjau chat dan kembalikan ke bot dahulu sebelum membuat jawaban ulang.' }, 409);
  job.replayId = newId('replay');
  await c.env.DB.prepare("UPDATE inbound_jobs SET payload = ?, status = 'pending', attempts = 0, error = NULL, updated_at = ? WHERE id = ? AND tenant_id = ?")
    .bind(JSON.stringify(job), nowSeconds(), job.waMessageId, tenantId).run();
  await enqueueJob(c.env, job);
  await recordEvent(c.env, tenantId, 'agent_retry', 'Agent meminta generation ulang; kuota pesan tetap menggunakan ID asal.', conversation.id, job.waMessageId);
  return c.json({ queued: true });
});

ops.post('/tenants/:tenantId/outbound/:outboundId/retry', requireTenantAccess, async (c) => {
  const tenant = await getTenantById(c.env, c.req.param('tenantId'));
  if (!tenant) return c.json({ error: 'Tenant tidak ditemukan.' }, 404);
  const row = await c.env.DB.prepare("SELECT * FROM outbound_messages WHERE id = ? AND tenant_id = ? AND status = 'failed'")
    .bind(c.req.param('outboundId'), tenant.id).first<Outbound>();
  if (!row) return c.json({ error: 'Hanya pengiriman yang pasti gagal dapat diulang. Status unknown harus diperiksa melalui receipt/WhatsApp.' }, 409);
  await c.env.DB.prepare("UPDATE outbound_messages SET status = 'pending', error = NULL WHERE id = ? AND status = 'failed'").bind(row.id).run();
  const status = await dispatchOutbound(c.env, tenant, { ...row, status: 'pending' });
  await recordEvent(c.env, tenant.id, 'agent_retry', `Agent mencoba ulang pengiriman: ${status}`, row.conversation_id, row.job_id);
  return c.json({ status });
});

ops.post('/tenants/:tenantId/conversations/:conversationId/close', requireTenantAccess, async (c) => {
  const conv = await c.env.DB.prepare('SELECT id FROM conversations WHERE tenant_id = ? AND id = ?')
    .bind(c.req.param('tenantId'), c.req.param('conversationId')).first<{ id: string }>();
  if (!conv) return c.json({ error: 'Percakapan tidak ditemukan.' }, 404);
  await setConversationStatus(c.env, conv.id, 'closed');
  await c.env.DB.prepare("UPDATE conversations SET resolution = 'resolved' WHERE id = ?").bind(conv.id).run();
  await recordEvent(c.env, c.req.param('tenantId'), 'agent_close', 'Agent menandai percakapan selesai.', conv.id);
  return c.json({ status: 'closed' });
});

/** Largest sale a lead may record, above which the figure is a typo. */
const MAX_SALE_VALUE = 1_000_000_000_000;

ops.patch('/tenants/:tenantId/leads/:leadId', requireTenantAccess, async (c) => {
  const body = await c.req.json<{ status?: string; sale_value?: number | null }>().catch(() => ({}));

  // Either field may be sent on its own: correcting a sale figure should not
  // force the caller to restate a status it is not changing.
  if ('status' in body && !['new', 'qualified', 'won', 'lost'].includes(String(body.status))) {
    return c.json({ error: 'Status lead harus new, qualified, won, atau lost.' }, 400);
  }
  if ('sale_value' in body && body.sale_value != null) {
    const value = body.sale_value;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      return c.json({ error: 'Nilai penjualan harus angka nol atau positif.' }, 400);
    }
    if (value > MAX_SALE_VALUE) {
      return c.json({ error: `Nilai penjualan maksimal ${MAX_SALE_VALUE.toLocaleString('id-ID')}.` }, 400);
    }
  }
  if (!('status' in body) && !('sale_value' in body)) {
    return c.json({ error: 'Tidak ada perubahan yang dikirim.' }, 400);
  }

  const sets = [];
  const values = [];
  if ('status' in body) { sets.push('status = ?'); values.push(String(body.status)); }
  if ('sale_value' in body) { sets.push('sale_value = ?'); values.push(body.sale_value ?? null); }
  sets.push('updated_at = ?'); values.push(nowSeconds());

  const row = await c.env.DB.prepare(`UPDATE leads SET ${sets.join(', ')} WHERE id = ? AND tenant_id = ? RETURNING id`)
    .bind(...values, c.req.param('leadId'), c.req.param('tenantId')).first();
  return row ? c.json({ updated: true }) : c.json({ error: 'Lead tidak ditemukan.' }, 404);
});

ops.get('/tenants/:tenantId/metrics', requireTenantAccess, async (c) => {
  const id = c.req.param('tenantId'); const tenant = await getTenantById(c.env, id);
  if (!tenant) return c.json({ error: 'Tenant tidak ditemukan.' }, 404);
  const month = new Date(); month.setUTCDate(1); month.setUTCHours(0, 0, 0, 0); const since = Math.floor(month.getTime() / 1000);
  const [conv, leads, spend, events, embeddings] = await Promise.all([
    c.env.DB.prepare(`SELECT COUNT(*) AS conversations, SUM(status = 'closed' AND resolution = 'resolved' AND resolved_at >= ?) AS resolved,
      SUM(status = 'human') AS awaiting_agent FROM conversations WHERE tenant_id = ? AND last_message_at >= ?`).bind(since, id, since).first(),
    c.env.DB.prepare(`SELECT COUNT(*) AS leads, SUM(status IN ('qualified','won')) AS qualified, SUM(status = 'won') AS won,
      SUM(CASE WHEN status = 'won' THEN COALESCE(sale_value,0) ELSE 0 END) AS sales_value FROM leads WHERE tenant_id = ? AND created_at >= ?`).bind(id, since).first(),
    c.env.DB.prepare(`SELECT COALESCE(SUM(input_tokens),0) AS input_tokens, COALESCE(SUM(output_tokens),0) AS output_tokens
      FROM usage_events WHERE tenant_id = ? AND created_at >= ? AND billing = 'platform'`).bind(id, since).first<{ input_tokens: number; output_tokens: number }>(),
    c.env.DB.prepare(`SELECT provider, source, billing, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens
      FROM usage_events WHERE tenant_id = ? AND created_at >= ? GROUP BY provider, source, billing`).bind(id, since).all(),
    c.env.DB.prepare('SELECT COALESCE(SUM(embedding_tokens),0) AS tokens FROM usage_daily WHERE tenant_id = ? AND day >= ?')
      .bind(id, month.toISOString().slice(0, 10)).first<{ tokens: number }>(),
  ]);
  // A tenant inherits the platform's rates until it overrides them, so cost
  // and margin are populated for a client created a minute ago.
  const platformRates = await getPlatformRates(c.env);
  const rate = {
    input: tenant.input_cost_per_million ?? platformRates.input,
    output: tenant.output_cost_per_million ?? platformRates.output,
    embedding: tenant.embedding_cost_per_million ?? platformRates.embedding,
  };
  const ratesKnown = [rate.input, rate.output, rate.embedding].every((value) => value != null);
  const ratesFrom = [tenant.input_cost_per_million, tenant.output_cost_per_million, tenant.embedding_cost_per_million]
    .every((value) => value != null) ? 'tenant' : ratesKnown ? 'platform' : 'belum diisi';
  const cost = ratesKnown ? ((spend?.input_tokens ?? 0) * rate.input! + (spend?.output_tokens ?? 0) * rate.output!
    + (embeddings?.tokens ?? 0) * rate.embedding!) / 1_000_000 : null;
  const revenue = tenant.monthly_revenue ?? null;
  const margin = cost !== null && revenue !== null ? revenue - cost : null;
  return c.json({ since, ...conv, ...leads, usage_breakdown: events.results,
    inference_cost: cost, monthly_revenue: revenue, rates_from: ratesFrom,
    inference_margin: margin,
    inference_margin_percent: margin !== null && revenue && revenue > 0 ? margin / revenue * 100 : null,
    cost_scope: 'Estimasi inferensi platform yang tercatat; tidak termasuk biaya Meta, infrastruktur, atau BYOK. Bukan laba bersih.' });
});

ops.get('/beta-requests', requireAdmin, async (c) => {
  const offset = Math.max(0, Math.floor(Number(c.req.query('offset')) || 0));
  const query = `%${(c.req.query('q') ?? '').trim()}%`;
  const status = c.req.query('status') ?? '';
  const filtered = ['new', 'contacted', 'accepted', 'closed'].includes(status);

  const sql = `SELECT * FROM beta_requests
    WHERE (company LIKE ? OR name LIKE ? OR contact LIKE ?) ${filtered ? 'AND status = ?' : ''}
    ORDER BY created_at DESC, id DESC LIMIT 51 OFFSET ?`;
  const binds = filtered ? [query, query, query, status, offset] : [query, query, query, offset];
  const rows = await c.env.DB.prepare(sql).bind(...binds).all();

  const counts = await c.env.DB.prepare('SELECT status, COUNT(*) AS total FROM beta_requests GROUP BY status').all();
  const total = await c.env.DB.prepare('SELECT COUNT(*) AS total FROM beta_requests').first<{ total: number }>();
  return c.json({
    requests: rows.results.slice(0, 50),
    has_more: rows.results.length > 50,
    next_offset: rows.results.length > 50 ? offset + 50 : null,
    total: Number(total?.total ?? 0),
    by_status: Object.fromEntries((counts.results ?? []).map((row: any) => [row.status, Number(row.total)])),
  });
});
ops.patch('/beta-requests/:id', requireAdmin, async (c) => {
  const body = await c.req.json<{ status?: string; notes?: string }>().catch(() => ({}));
  if ('status' in body && !['new', 'contacted', 'accepted', 'closed'].includes(String(body.status))) {
    return c.json({ error: 'Status harus new, contacted, accepted, atau closed.' }, 400);
  }
  if ('notes' in body && typeof body.notes === 'string' && body.notes.length > 2000) {
    return c.json({ error: 'Catatan maksimal 2000 karakter.' }, 400);
  }
  if (!('status' in body) && !('notes' in body)) return c.json({ error: 'Tidak ada perubahan yang dikirim.' }, 400);

  const sets = [];
  const values = [];
  if ('status' in body) { sets.push('status = ?'); values.push(String(body.status)); }
  if ('notes' in body) { sets.push('notes = ?'); values.push(String(body.notes ?? '').slice(0, 2000) || null); }
  sets.push('updated_at = ?'); values.push(nowSeconds());

  const row = await c.env.DB.prepare(`UPDATE beta_requests SET ${sets.join(', ')} WHERE id = ? RETURNING id`)
    .bind(...values, c.req.param('id')).first();
  return row ? c.json({ updated: true }) : c.json({ error: 'Permintaan tidak ditemukan.' }, 404);
});

export default ops;
