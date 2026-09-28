import type { Env, Tenant } from '../types';
import { generateApiKey, sha256Hex } from './crypto';
import { newId, nowSeconds } from './ids';
import { recordAudit } from './audit';
import { notifyPlatform } from './notify';

/**
 * Self-serve trial.
 *
 * A prospect used to have to wait for someone to create their tenant by hand,
 * which meant every lead cooled overnight. This creates the tenant, its key and
 * its trial quota in one request, while keeping the two things that must stay
 * an admin decision out of reach: the paid plan and the quota.
 *
 * A trial tenant is useful immediately without WhatsApp: it can load its
 * knowledge base and rehearse in the sandbox. Connecting a real number is
 * still the step where a human is involved.
 */

/** Messages a trial may answer before an admin upgrades it. */
export const TRIAL_QUOTA = 100;
export const TRIAL_DAYS = 14;

/** Signups allowed from one address per window, and the window in seconds. */
const SIGNUP_LIMIT = 2;
const SIGNUP_WINDOW = 3600;

const SLUG_MAX = 40;

export function slugify(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX);
}

/** Appends a short suffix until the slug is free, so a common name still works. */
async function uniqueSlug(env: Env, base: string): Promise<string> {
  const root = base || 'company';
  for (let attempt = 0; attempt < 6; attempt++) {
    const candidate = attempt === 0 ? root : `${root.slice(0, SLUG_MAX - 5)}-${Math.random().toString(36).slice(2, 6)}`;
    const taken = await env.DB.prepare('SELECT id FROM tenants WHERE slug = ?').bind(candidate).first();
    if (!taken) return candidate;
  }
  return `${root.slice(0, SLUG_MAX - 9)}-${Date.now().toString(36).slice(-6)}`;
}

export interface SignupInput {
  company: string;
  name: string;
  contact: string;
  source: string;
}

export type SignupResult =
  | { error: string; status: 400 | 429 | 409 }
  | { tenant: Tenant; apiKey: string; trialQuota: number; trialDays: number };

export async function createTrialTenant(env: Env, input: SignupInput): Promise<SignupResult> {
  const company = input.company.trim().slice(0, 120);
  const name = input.name.trim().slice(0, 120);
  const contact = input.contact.trim().slice(0, 200);

  if (!company || !name || !contact) {
    return { error: 'Isi nama, company, dan email atau nomor WhatsApp.', status: 400 };
  }
  const looksLikeContact = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact) || /^\+?[\d\s()-]{8,25}$/.test(contact);
  if (!looksLikeContact) {
    return { error: 'Email atau nomor WhatsApp belum benar.', status: 400 };
  }

  // One trial per contact. A second attempt is a person who lost their key,
  // and handing out a fresh tenant would quietly strand their first one.
  const existing = await env.DB.prepare(
    "SELECT id FROM tenants WHERE signup_contact = ? AND deleted_at IS NULL",
  )
    .bind(contact)
    .first();
  if (existing) {
    return { error: 'Kontak ini sudah punya akun percobaan. Hubungi kami untuk mendapatkan key-nya kembali.', status: 409 };
  }

  // Rate limit per source address; KV failures never block a real prospect.
  const bucket = `signup:rate:${input.source}`;
  try {
    const seen = Number((await env.CACHE.get(bucket)) ?? '0');
    if (seen >= SIGNUP_LIMIT) {
      return { error: 'Terlalu banyak pendaftaran dari koneksi ini. Coba lagi satu jam lagi.', status: 429 };
    }
    await env.CACHE.put(bucket, String(seen + 1), { expirationTtl: SIGNUP_WINDOW });
  } catch (error) {
    console.error('signup rate limit unavailable', error);
  }

  const id = newId('tnt');
  const apiKey = generateApiKey();
  const at = nowSeconds();
  const slug = await uniqueSlug(env, slugify(company));

  await env.DB.prepare(
    `INSERT INTO tenants (id, name, slug, api_key_hash, status, plan, monthly_quota, persona, language,
       objective, source, signup_contact, trial_ends_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'active', 'trial', ?, '', 'id', 'penjualan', 'self-serve', ?, ?, ?, ?)`,
  )
    .bind(id, company, slug, await sha256Hex(apiKey), TRIAL_QUOTA, contact, at + TRIAL_DAYS * 86400, at, at)
    .run();

  const tenant = await env.DB.prepare('SELECT * FROM tenants WHERE id = ?').bind(id).first<Tenant>();
  if (!tenant) return { error: 'Pendaftaran gagal disimpan. Coba lagi.', status: 400 };

  // The trial is also a prospect. Without this row the sales pipeline in the
  // console would silently empty out the moment signup became self-serve.
  await env.DB.prepare(
    `INSERT INTO beta_requests (id, company, name, contact, plan, message, status, created_at)
     VALUES (?, ?, ?, ?, 'trial', ?, 'new', ?)`,
  )
    .bind(newId('beta'), company, name, contact,
      `Akun percobaan dibuat sendiri lewat landing page. Tenant: ${slug}.`, at)
    .run()
    .catch((error) => console.error('prospect row for trial failed', error));

  await recordAudit(env, 'self-serve', 'tenant.create', {
    tenantId: id, target: slug, detail: { name, contact, plan: 'trial' },
  });
  await notifyPlatform(env, 'beta_request', { company, name, contact, plan: 'trial (self-serve)' });

  return { tenant, apiKey, trialQuota: TRIAL_QUOTA, trialDays: TRIAL_DAYS };
}
