import { Hono } from 'hono';
import type { Env } from '../types';
import {
  generateSessionToken,
  hashPassword,
  sha256Hex,
  verifyPassword,
} from '../lib/crypto';
import { newId, nowSeconds } from '../lib/ids';
import { createTrialTenant } from '../lib/signup';
import { getTenantById, publicTenant } from '../lib/tenants';
import { authenticate, type AuthVars } from '../middleware/auth';

const auth = new Hono<{ Bindings: Env; Variables: AuthVars }>();

const SESSION_TTL_SECONDS = 30 * 86400; // 30 days
const ADMIN_EMAIL = 'n311311@gmail.com';

function normalizeEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function normalizeUrl(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  return `https://${raw}`;
}

function companyFromUrl(url: string): string {
  try {
    const host = new URL(url).hostname.replace(/^www\./i, '');
    const core = host.split('.')[0] || host;
    return core.charAt(0).toUpperCase() + core.slice(1);
  } catch {
    return 'Bisnis Saya';
  }
}

async function issueSession(env: Env, userId: string): Promise<string> {
  const token = generateSessionToken();
  const tokenHash = await sha256Hex(token);
  const now = nowSeconds();
  await env.DB.prepare(
    'INSERT INTO user_sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
  )
    .bind(tokenHash, userId, now + SESSION_TTL_SECONDS, now)
    .run();
  return token;
}

auth.post('/login', async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const email = normalizeEmail(body.email);
  const password = typeof body.password === 'string' ? body.password : '';

  if (!email || !password) {
    return c.json({ error: 'Email dan kata sandi wajib diisi.' }, 400);
  }

  let user = await c.env.DB.prepare(
    'SELECT id, email, password_hash, role, tenant_id, name FROM users WHERE email = ?',
  )
    .bind(email)
    .first<{ id: string; email: string; password_hash: string; role: 'admin' | 'tenant'; tenant_id: string | null; name: string }>();

  // Auto-seed admin n311311@gmail.com on first login if not yet present in DB
  if (!user && email === ADMIN_EMAIL) {
    const defaultPass = 'PesatAdmin2026!';
    if (password === defaultPass) {
      const id = newId('usr');
      const now = nowSeconds();
      const passwordHash = await hashPassword(defaultPass);
      await c.env.DB.prepare(
        'INSERT INTO users (id, email, password_hash, role, tenant_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)',
      )
        .bind(id, ADMIN_EMAIL, passwordHash, 'admin', 'Nell (Admin)', now, now)
        .run();
      user = { id, email: ADMIN_EMAIL, password_hash: passwordHash, role: 'admin', tenant_id: null, name: 'Nell (Admin)' };
    }
  }

  if (!user || !(await verifyPassword(password, user.password_hash))) {
    return c.json({ error: 'Email atau kata sandi salah.' }, 401);
  }

  let tenant = null;
  if (user.role === 'tenant') {
    tenant = user.tenant_id ? await getTenantById(c.env, user.tenant_id) : null;
    if (!tenant || tenant.status !== 'active') {
      return c.json({ error: 'Akun bisnis belum aktif. Hubungi admin.' }, 403);
    }
  }

  const token = await issueSession(c.env, user.id);
  return c.json({
    token,
    role: user.role,
    user: { id: user.id, email: user.email, name: user.name, role: user.role },
    tenant: tenant ? publicTenant(tenant) : null,
  });
});

auth.post('/register', async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const email = normalizeEmail(body.email);
  const password = typeof body.password === 'string' ? body.password : '';
  const websiteUrl = normalizeUrl(body.website_url);
  const rawCompany = typeof body.company === 'string' ? body.company.trim() : '';
  const rawName = typeof body.name === 'string' ? body.name.trim() : '';

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return c.json({ error: 'Masukkan alamat email yang valid.' }, 400);
  }
  if (email === ADMIN_EMAIL) {
    return c.json({ error: 'Email admin sudah terdaftar. Silakan masuk.' }, 409);
  }
  if (password.length < 6) {
    return c.json({ error: 'Kata sandi minimal 6 karakter.' }, 400);
  }
  if (!websiteUrl) {
    return c.json({ error: 'Masukkan URL website bisnis Anda (contoh: bisnisanda.com).' }, 400);
  }
  try {
    const parsed = new URL(websiteUrl);
    if (!parsed.hostname.includes('.')) throw new Error('invalid host');
  } catch {
    return c.json({ error: 'URL website tidak valid. Contoh: https://bisnisanda.com' }, 400);
  }

  const existing = await c.env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  if (existing) {
    return c.json({ error: 'Email ini sudah terdaftar. Silakan masuk.' }, 409);
  }

  const company = rawCompany || companyFromUrl(websiteUrl);
  const ownerName = rawName || email.split('@')[0] || 'Pemilik Bisnis';

  const created = await createTrialTenant(c.env, {
    company,
    name: ownerName,
    contact: email,
    source: c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for') ?? 'register',
  });

  if ('error' in created) {
    return c.json({ error: created.error }, created.status);
  }

  await c.env.DB.prepare('UPDATE tenants SET website_url = ?, updated_at = ? WHERE id = ?')
    .bind(websiteUrl, nowSeconds(), created.tenant.id)
    .run();

  const userId = newId('usr');
  const now = nowSeconds();
  const passwordHash = await hashPassword(password);
  await c.env.DB.prepare(
    'INSERT INTO users (id, email, password_hash, role, tenant_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(userId, email, passwordHash, 'tenant', created.tenant.id, ownerName, now, now)
    .run();

  const token = await issueSession(c.env, userId);
  const freshTenant = await getTenantById(c.env, created.tenant.id);

  return c.json(
    {
      token,
      role: 'tenant',
      user: { id: userId, email, name: ownerName, role: 'tenant' },
      tenant: freshTenant ? publicTenant(freshTenant) : publicTenant(created.tenant),
    },
    201,
  );
});

auth.post('/logout', async (c) => {
  const header = c.req.header('authorization');
  if (header?.startsWith('Bearer ')) {
    const token = header.slice('Bearer '.length).trim();
    if (token.startsWith('st_')) {
      await c.env.DB.prepare('DELETE FROM user_sessions WHERE token_hash = ?')
        .bind(await sha256Hex(token))
        .run();
    }
  }
  return c.json({ ok: true });
});

auth.post('/change-password', authenticate, async (c) => {
  const user = c.get('user');
  if (!user) {
    return c.json({ error: 'Login dengan email untuk mengganti kata sandi.' }, 400);
  }
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const currentPassword = typeof body.current_password === 'string' ? body.current_password : '';
  const newPassword = typeof body.new_password === 'string' ? body.new_password : '';

  if (newPassword.length < 6) {
    return c.json({ error: 'Kata sandi baru minimal 6 karakter.' }, 400);
  }

  const row = await c.env.DB.prepare('SELECT password_hash FROM users WHERE id = ?')
    .bind(user.id)
    .first<{ password_hash: string }>();
  if (!row || !(await verifyPassword(currentPassword, row.password_hash))) {
    return c.json({ error: 'Kata sandi saat ini tidak cocok.' }, 401);
  }

  await c.env.DB.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
    .bind(await hashPassword(newPassword), nowSeconds(), user.id)
    .run();
  return c.json({ ok: true });
});

export default auth;
