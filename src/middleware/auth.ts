import type { MiddlewareHandler } from 'hono';
import type { Env, Tenant } from '../types';
import { safeEqual, sha256Hex } from '../lib/crypto';
import { nowSeconds } from '../lib/ids';
import { getTenantByApiKeyHash, getTenantById } from '../lib/tenants';

export interface AuthVars {
  role: 'admin' | 'tenant';
  tenant?: Tenant;
  user?: { id: string; email: string; name: string; role: 'admin' | 'tenant' };
}

/**
 * Callers may present ADMIN_API_KEY, a user session token (`st_...`), or a
 * tenant API key (`pk_...`).
 */
export const authenticate: MiddlewareHandler<{
  Bindings: Env;
  Variables: AuthVars;
}> = async (c, next) => {
  const header = c.req.header('authorization');
  if (!header?.startsWith('Bearer ')) {
    return c.json({ error: 'Token akses tidak dikirim.' }, 401);
  }
  const presented = header.slice('Bearer '.length).trim();

  if (await safeEqual(presented, c.env.ADMIN_API_KEY)) {
    c.set('role', 'admin');
    return next();
  }

  if (presented.startsWith('st_')) {
    const tokenHash = await sha256Hex(presented);
    const row = await c.env.DB.prepare(
      `SELECT u.id, u.email, u.name, u.role, u.tenant_id, s.expires_at
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
      .bind(tokenHash)
      .first<{ id: string; email: string; name: string; role: 'admin' | 'tenant'; tenant_id: string | null; expires_at: number }>();

    if (!row || row.expires_at <= nowSeconds()) {
      return c.json({ error: 'Sesi login tidak valid atau sudah kedaluwarsa. Silakan masuk ulang.' }, 401);
    }

    c.set('user', { id: row.id, email: row.email, name: row.name, role: row.role });
    if (row.role === 'admin') {
      c.set('role', 'admin');
      return next();
    }

    const tenant = row.tenant_id ? await getTenantById(c.env, row.tenant_id) : null;
    if (!tenant) {
      return c.json({ error: 'Akun ini belum terhubung ke bisnis aktif.' }, 403);
    }
    if (tenant.status !== 'active') {
      return c.json({ error: 'Bisnis ini nonaktif. Hubungi admin platform.' }, 403);
    }
    c.set('role', 'tenant');
    c.set('tenant', tenant);
    return next();
  }

  const tenant = await getTenantByApiKeyHash(c.env, await sha256Hex(presented));
  if (!tenant) {
    return c.json({ error: 'Token atau API key tidak dikenal.' }, 401);
  }
  if (tenant.status !== 'active') {
    return c.json({ error: 'Tenant ini nonaktif. Hubungi admin platform.' }, 403);
  }

  c.set('role', 'tenant');
  c.set('tenant', tenant);
  return next();
};

/** Platform-owner-only routes, such as creating or deleting tenants. */
export const requireAdmin: MiddlewareHandler<{
  Bindings: Env;
  Variables: AuthVars;
}> = async (c, next) => {
  if (c.get('role') !== 'admin') {
    return c.json({ error: 'Butuh key admin platform.' }, 403);
  }
  return next();
};

/** Blocks a tenant key from reading or writing another tenant's data. */
export const requireTenantAccess: MiddlewareHandler<{
  Bindings: Env;
  Variables: AuthVars;
}> = async (c, next) => {
  if (c.get('role') === 'admin') return next();
  const tenant = c.get('tenant');
  if (!tenant || tenant.id !== c.req.param('tenantId')) {
    return c.json({ error: 'Key ini tidak punya akses ke tenant tersebut.' }, 403);
  }
  return next();
};
