import type { Env, Tenant } from '../types';
import { complete, type ChatMessage } from './llm';
import { getTenantById, publicTenant, resolveLlmConfig } from './tenants';
import { resolvePlatformLlm } from './platform';
import { generateApiKey, sha256Hex } from './crypto';
import { slugify } from './signup';
import { searchBrand } from './advisor';
import { ingestDocument } from './rag';
import { newId, nowSeconds } from './ids';
import { recordAudit } from './audit';

export interface OnboardingStartResult {
  reply: string;
  website_url: string;
  researched: boolean;
  done: false;
}

export interface OnboardingChatResult {
  reply: string;
  done: boolean;
  setup_summary?: {
    company_name: string;
    kb_title: string;
  };
}

function extractJson<T>(raw: string): T | null {
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]) as T;
  } catch {
    return null;
  }
}

export async function startUrlOnboarding(
  env: Env,
  tenant: Tenant,
  rawUrl: string,
): Promise<OnboardingStartResult> {
  const trimmed = rawUrl.trim();
  const websiteUrl = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

  await env.DB.prepare('UPDATE tenants SET website_url = ?, updated_at = ? WHERE id = ?')
    .bind(websiteUrl, nowSeconds(), tenant.id)
    .run();

  const research = await searchBrand(env, websiteUrl);
  if (research) {
    await ingestDocument(env, tenant.id, 'Profil Website Bisnis', research, 'onboarding-url').catch(() => {});
  }

  const config = await resolveLlmConfig(env, tenant);
  const prompt = `Kamu adalah Asisten Onboarding UX Expert untuk ${tenant.name}.
User baru saja mendaftarkan URL website bisnisnya: ${websiteUrl}.

HASIL RISET WEBSITE:
${research || '(Website tidak bisa diakses otomatis atau masih kosong)'}

TUGASMU:
1. Sapa user dengan hangat dan ringkas dalam 1-2 kalimat tentang apa yang kamu tangkap dari website tersebut (kalau website tidak terbaca, bilang singkat tanpa menyalahkan user).
2. Ajukan 1 pertanyaan pertama yang paling penting untuk melengkapi bot CS/Sales mereka (misalnya: produk/paket unggulan beserta harganya, atau pertanyaan yang paling sering ditanyakan pelanggan).
3. Maksimal 60 kata, bahasa santai & ramah, tanpa markdown bintang (*).`;

  const completion = await complete(config, [{ role: 'user', content: prompt }], false, {
    temperature: 0.3,
    maxTokens: 400,
  });

  return {
    reply: completion.text.trim(),
    website_url: websiteUrl,
    researched: Boolean(research),
    done: false,
  };
}

interface OnboardingLlmJson {
  done?: boolean;
  reply?: string;
  company_name?: string;
  persona?: string;
  greeting?: string;
  kb_title?: string;
  kb_content?: string;
  escalation_number?: string;
}

export async function chatUrlOnboarding(
  env: Env,
  tenant: Tenant,
  message: string,
  history: Array<{ role: 'user' | 'assistant'; content: string }> = [],
): Promise<OnboardingChatResult> {
  const config = await resolveLlmConfig(env, tenant);
  const userTurns = history.filter((h) => h.role === 'user').length + 1;

  const systemPrompt = `Kamu adalah Asisten Onboarding UX Expert yang mewawancarai pemilik bisnis untuk menyiapkan chatbot WhatsApp mereka (${tenant.name}, website: ${tenant.website_url || '-'}).

ATURAN INTERVIEW:
- Tanya 1 hal spesifik per giliran (misal: daftar produk/harga, jam operasional, promo/garansi, cara order, atau nomor WA tim/CS untuk eskalasi).
- Jangan ulangi pertanyaan yang sudah dijawab atau sudah ada dari website.
- Begitu informasi inti sudah cukup (biasanya setelah 3-5 jawaban user, ATAU jika user bilang "cukup" / "selesai" / "sudah"), SEGERA selesaikan onboarding dengan "done": true!
- Saat ini sudah giliran user ke-${userTurns}.

KELUARKAN JSON MURNI (tanpa teks lain di luar JSON):
Jika masih butuh 1 pertanyaan lagi:
{
  "done": false,
  "reply": "Apresiasi singkat + 1 pertanyaan berikutnya (ramah, max 50 kata)"
}

Jika informasi sudah cukup untuk setup bot:
{
  "done": true,
  "reply": "Pesan penutup ramah bahwa chatbot sudah siap dipakai & bisa langsung dicoba!",
  "company_name": "Nama bisnis yang rapi",
  "persona": "Deskripsi singkat peran bot, gaya bicara ramah, dan fokus bisnis",
  "greeting": "Pesan sapaan pertama yang ramah saat pelanggan chat",
  "kb_title": "FAQ & Info Lengkap Bisnis",
  "kb_content": "Rangkuman lengkap semua produk, harga, jam buka, cara order, dan FAQ dari interview ini",
  "escalation_number": "Nomor WA CS jika disebut user, atau string kosong"
}`;

  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt },
    ...history.slice(-12).map((h): ChatMessage => ({ role: h.role, content: h.content })),
    { role: 'user', content: message },
  ];

  const completion = await complete(config, messages, false, {
    temperature: 0.3,
    maxTokens: 1600,
  });

  const parsed = extractJson<OnboardingLlmJson>(completion.text);
  if (!parsed) {
    return {
      reply: completion.text.trim() || 'Boleh ceritakan sedikit lagi tentang layanan dan harganya?',
      done: false,
    };
  }

  if (!parsed.done) {
    return {
      reply: parsed.reply?.trim() || 'Oke! Ada info tambahan seperti jam buka atau nomor admin?',
      done: false,
    };
  }

  const companyName = parsed.company_name?.trim() || tenant.name;
  const persona = parsed.persona?.trim() || tenant.persona;
  const greeting = parsed.greeting?.trim() || tenant.greeting || `Halo! Selamat datang di ${companyName}. Ada yang bisa kami bantu?`;
  const kbTitle = parsed.kb_title?.trim().slice(0, 120) || `Profil & FAQ ${companyName}`;
  const kbContent = parsed.kb_content?.trim() || '';
  const esc = parsed.escalation_number?.trim() || tenant.escalation_number;
  const now = nowSeconds();

  await env.DB.prepare(
    `UPDATE tenants
     SET name = ?, persona = ?, greeting = ?, escalation_number = ?, onboarded_at = ?, updated_at = ?
     WHERE id = ?`,
  )
    .bind(companyName, persona, greeting, esc, now, now, tenant.id)
    .run();

  if (kbContent.length >= 20) {
    await ingestDocument(env, tenant.id, kbTitle, kbContent, 'onboarding-interview').catch(() => {});
  }

  await recordAudit(env, 'tenant', 'onboarding.completed', {
    tenantId: tenant.id,
    detail: { company_name: companyName, kb_title: kbTitle },
  }).catch(() => {});

  return {
    reply: parsed.reply?.trim() || `Mantap! Chatbot ${companyName} sudah ter-setup dan siap digunakan.`,
    done: true,
    setup_summary: {
      company_name: companyName,
      kb_title: kbTitle,
    },
  };
}

export async function onboardAdminFromUrl(
  env: Env,
  rawUrl: string,
  options: { name?: string; plan?: string; channel?: 'waha' | 'cloud' } = {},
) {
  const trimmed = rawUrl.trim();
  const websiteUrl = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const research = await searchBrand(env, websiteUrl);

  let hostLabel = 'Bisnis Baru';
  try {
    const host = new URL(websiteUrl).hostname.replace(/^www\./i, '');
    const core = host.split('.')[0] || host;
    hostLabel = core.charAt(0).toUpperCase() + core.slice(1);
  } catch { /* fallback */ }

  let companyName = options.name?.trim() || hostLabel;
  let persona = `Asisten resmi ${companyName} yang ramah, ringkas, dan membantu pelanggan.`;
  let greeting = `Halo! Selamat datang di ${companyName}. Ada yang bisa kami bantu?`;
  let kbTitle = `Profil & Layanan ${companyName}`;
  let kbContent = research || `Website: ${websiteUrl}`;

  try {
    const platform = await resolvePlatformLlm(env);
    const synthesisPrompt = `Kamu adalah Asisten Onboarding Bisnis.
Website yang baru didaftarkan: ${websiteUrl}
Nama awal (opsional): ${options.name?.trim() || '-'}

HASIL RISET ONLINE & WEBSITE:
${research || '(Website tidak mengembalikan teks detail)'}

KELUARKAN JSON MURNI (tanpa teks lain):
{
  "company_name": "Nama brand/perusahaan yang paling tepat",
  "persona": "Ringkasan peran bot, core bisnis, USP, ICP, dan gaya komunikasi (2-4 kalimat)",
  "greeting": "Pesan sapaan pertama yang ramah saat customer chat (1 kalimat)",
  "kb_title": "Judul dokumen Knowledge Base utama",
  "kb_content": "Rangkuman lengkap layanan, produk, keunggulan, target pasar, dan info penting dari riset online di atas"
}`;
    const completion = await complete(platform, [{ role: 'user', content: synthesisPrompt }], false, {
      temperature: 0.3,
      maxTokens: 1200,
    });
    const parsed = extractJson<{
      company_name?: string;
      persona?: string;
      greeting?: string;
      kb_title?: string;
      kb_content?: string;
    }>(completion.text);
    if (parsed) {
      if (parsed.company_name?.trim()) companyName = parsed.company_name.trim().slice(0, 120);
      if (parsed.persona?.trim()) persona = parsed.persona.trim().slice(0, 2000);
      if (parsed.greeting?.trim()) greeting = parsed.greeting.trim().slice(0, 500);
      if (parsed.kb_title?.trim()) kbTitle = parsed.kb_title.trim().slice(0, 120);
      if (parsed.kb_content?.trim()) kbContent = parsed.kb_content.trim();
    }
  } catch (err) {
    console.warn('onboardAdminFromUrl synthesis fallback:', err);
  }

  const baseSlug = slugify(companyName) || 'company';
  let slug = baseSlug;
  for (let i = 0; i < 6; i++) {
    const candidate = i === 0 ? baseSlug : `${baseSlug.slice(0, 34)}-${Math.random().toString(36).slice(2, 6)}`;
    const taken = await env.DB.prepare('SELECT id FROM tenants WHERE slug = ?').bind(candidate).first();
    if (!taken) {
      slug = candidate;
      break;
    }
  }

  const channel = options.channel === 'cloud' ? 'cloud' : 'waha';
  const plan = options.plan && ['trial', 'starter', 'growth', 'scale'].includes(options.plan) ? options.plan : 'growth';
  const quotas: Record<string, number> = { trial: 100, starter: 1000, growth: 5000, scale: 25000 };
  const quota = quotas[plan] ?? 5000;

  let wahaBaseUrl: string | null = null;
  let wahaKeyEnc: string | null = null;
  let wahaSession: string | null = null;
  let wahaHookToken: string | null = null;

  if (channel === 'waha') {
    const wahaDefaults = await env.DB.prepare(
      `SELECT waha_base_url, waha_key_enc FROM tenants
       WHERE channel = 'waha' AND waha_base_url IS NOT NULL AND waha_key_enc IS NOT NULL
       ORDER BY updated_at DESC LIMIT 1`,
    ).first<{ waha_base_url: string; waha_key_enc: string }>();
    wahaBaseUrl = wahaDefaults?.waha_base_url ?? null;
    wahaKeyEnc = wahaDefaults?.waha_key_enc ?? null;
    wahaSession = slug;
    wahaHookToken = crypto.randomUUID().replace(/-/g, '');
  }

  const id = newId('tnt');
  const apiKey = generateApiKey();
  const at = nowSeconds();

  await env.DB.prepare(
    `INSERT INTO tenants (id, name, slug, api_key_hash, status, plan, monthly_quota,
       persona, language, greeting, objective, channel, waha_base_url, waha_session,
       waha_key_enc, waha_hook_token, website_url, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'active', ?, ?, ?, 'id', ?, 'penjualan', ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      companyName,
      slug,
      await sha256Hex(apiKey),
      plan,
      quota,
      persona,
      greeting,
      channel,
      wahaBaseUrl,
      wahaSession,
      wahaKeyEnc,
      wahaHookToken,
      websiteUrl,
      at,
      at,
    )
    .run();

  if (kbContent.length >= 15) {
    await ingestDocument(env, id, kbTitle, kbContent, 'onboarding-url').catch(() => {});
  }

  await recordAudit(env, 'admin', 'tenant.create', {
    tenantId: id,
    target: slug,
    detail: { source: 'url_onboarding', website_url: websiteUrl, channel },
  }).catch(() => {});

  const tenant = await getTenantById(env, id);
  return {
    tenant: tenant ? publicTenant(tenant) : null,
    api_key: apiKey,
    researched: Boolean(research),
    kb_title: kbTitle,
    research_summary: persona,
  };
}
