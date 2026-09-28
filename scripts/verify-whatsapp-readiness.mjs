/**
 * Release gate for a designated real WhatsApp test tenant.
 * It sends nothing: the gate passes only after Meta configuration check, a real
 * inbound webhook, and a delivered/read customer reply have already occurred.
 */
import { readFileSync } from 'node:fs';

function readLocalVars() {
  try {
    return Object.fromEntries(readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#') && line.includes('='))
      .map((line) => {
        const separator = line.indexOf('=');
        const name = line.slice(0, separator).trim();
        let value = line.slice(separator + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
          value = value.slice(1, -1);
        }
        return [name, value];
      }));
  } catch {
    return {};
  }
}

async function api(path, key) {
  const response = await fetch(`${base}${path}`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Readiness API failed (${response.status}): ${(await response.text()).slice(0, 300)}`);
  return response.json();
}

const local = readLocalVars();
const base = (process.env.WA_SMOKE_BASE_URL ?? 'https://pesat-wa-bot.pesat-wa-bot.workers.dev').replace(/\/$/, '');
const key = process.env.WA_SMOKE_API_KEY ?? local.WA_SMOKE_API_KEY ?? process.env.ADMIN_API_KEY ?? local.ADMIN_API_KEY;
let tenantId = process.argv[2] ?? process.env.WA_SMOKE_TENANT_ID ?? local.WA_SMOKE_TENANT_ID;

if (!key) {
  throw new Error('API key tidak ditemukan. Isi ADMIN_API_KEY di .dev.vars atau set WA_SMOKE_API_KEY pada sesi PowerShell.');
}

if (!tenantId) {
  const tenantsResult = await api('/api/tenants?limit=2&offset=0', key);
  const tenants = Array.isArray(tenantsResult.tenants) ? tenantsResult.tenants : [];
  if (tenants.length === 1) {
    tenantId = tenants[0].id;
    console.log(`Memakai satu-satunya tenant live: ${tenants[0].name ?? tenantId} (${tenantId})`);
  } else if (tenants.length === 0) {
    throw new Error('Belum ada tenant di deployment live. Buat tenant uji Meta di admin area, lalu jalankan kembali perintah ini.');
  } else {
    const choices = tenants.map((tenant) => `${tenant.name ?? 'Tanpa nama'} (${tenant.id})`).join(', ');
    throw new Error(`Ada lebih dari satu tenant. Jalankan: npm.cmd run test:whatsapp-live -- TENANT_ID. Pilihan awal: ${choices}`);
  }
}

const result = await api(`/api/tenants/${encodeURIComponent(tenantId)}/readiness`, key);
const required = ['configuration','meta_configuration','knowledge','provider','inbound','delivery','agent','quota'];
const failed = required.filter((name) => !result.checks?.find((check) => check.key === name)?.ok);
console.log(JSON.stringify({ tenant_id: tenantId, ready: failed.length === 0, failed_checks: failed,
  checks: result.checks }, null, 2));
if (failed.length) throw new Error(`WhatsApp live smoke belum lengkap: ${failed.join(', ')}`);
