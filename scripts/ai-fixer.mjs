#!/usr/bin/env node
// Generic AI fixer runner — executed by .github/workflows/ai-fixer.yml on
// repository_dispatch (event_type: ai-fixer).
//
// Flow: load config (env + optional fixer.config.json) -> ask the LLM via the
// app's Worker proxy (`POST {FIXER_API_URL}/api/fixer/llm`, so the provider API
// key never reaches Actions) for JSON actions (read/edit/write/reply/done) ->
// apply mutations under strict path guardrails -> run the configured check and
// test commands -> optional cache bump -> commit to a new branch -> push ->
// optional deploy -> fast-forward main -> report the outcome to
// `POST {FIXER_API_URL}/api/fixer/result`.
//
// Everything is wrapped so a result is always reported when possible. Secrets
// are never printed.

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyCacheBump,
  isBumpTrigger,
  readCacheVersion,
  restoreCacheBump,
} from './lib/fixer-cache-bump.mjs';
import {
  MAX_STEPS_WITHOUT_EDIT,
  MAX_REPEAT_READ_NUDGES,
  REPEAT_READ_NUDGE,
  clampMaxSteps,
  contextPlanFor,
  createReadTracker,
  describeAction,
  isSubstantiveDiff,
  parseAllowlist,
  parsePathLines,
  readSignature,
} from './lib/fixer-runner-policy.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------
// Configuration (env overrides fixer.config.json)
// ---------------------------------------------------------------------------

function readConfigFile() {
  const candidates = [
    process.env.FIXER_CONFIG ? resolve(ROOT, process.env.FIXER_CONFIG) : null,
    join(ROOT, 'fixer.config.json'),
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      process.stdout.write(`[ai-fixer] config file tidak valid (${file}): ${error?.message || error}\n`);
    }
  }
  return {};
}

const FILE_CONFIG = readConfigFile();
const cfg = (envKey, fileKey, fallback = '') => {
  const fromEnv = process.env[envKey];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  const fromFile = FILE_CONFIG[fileKey];
  if (fromFile !== undefined && fromFile !== null && fromFile !== '') return String(fromFile);
  return fallback;
};

const FIXER_URL = cfg('FIXER_API_URL', 'api_url', 'https://your-app.example.com').replace(/\/+$/, '');
const FIXER_TOKEN = process.env.FIXER_TOKEN || '';
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const GITHUB_REPOSITORY = process.env.GITHUB_REPOSITORY || '';
const TICKET_ID = (process.env.TICKET_ID || '').trim();
const TICKET_TYPE = (process.env.TICKET_TYPE || 'bug').trim().toLowerCase();
const TICKET_TITLE = process.env.TICKET_TITLE || '';
const TICKET_DESCRIPTION = process.env.TICKET_DESCRIPTION || '';
const TICKET_PAGE_URL = process.env.TICKET_PAGE_URL || '';
const TICKET_FEEDBACK = process.env.TICKET_FEEDBACK || '';
const TICKET_ATTEMPT = process.env.TICKET_ATTEMPT || '1';

// Commands: check + test gate, optional cache bump, optional deploy.
const CHECK_CMD = cfg('CHECK_CMD', 'check_cmd', 'npm run check');
const TEST_CMD = cfg('TEST_CMD', 'test_cmd', 'npm test');
const CACHE_BUMP_CMD = cfg('CACHE_BUMP_CMD', 'cache_bump_cmd', '');
const DEPLOY_CMD = cfg('DEPLOY_CMD', 'deploy_cmd', '');
const MIGRATE_CMD = cfg('MIGRATE_CMD', 'migrate_cmd', '');
const DEPLOY_WHEN_MIGRATION = /^migrations\//;

// Repo policy.
const ALLOWED_PATHS = parseAllowlist(cfg('ALLOWED_PATHS', 'allowed_paths', 'src/,public/,test/,migrations/'));
const PROTECTED_PATHS = parseAllowlist(cfg('PROTECTED_PATHS', 'protected_paths', 'public/vendor/'));
const DEFAULT_BRANCH = cfg('BASE_BRANCH', 'base_branch', 'main');
const ALLOW_WORKFLOW_EDITS = String(cfg('ALLOW_WORKFLOW_EDITS', 'allow_workflow_edits', 'false')).toLowerCase() === 'true';
const ALLOW_MIGRATIONS_FOR_BUGS = String(cfg('ALLOW_MIGRATIONS_FOR_BUGS', 'allow_migrations_for_bugs', 'false')).toLowerCase() === 'true';
const ALLOW_FILE_DELETION = String(cfg('ALLOW_FILE_DELETION', 'allow_file_deletion', 'false')).toLowerCase() === 'true';

// Cache bump settings (optional).
const CACHE_PUBLIC_DIR = cfg('CACHE_PUBLIC_DIR', 'cache_public_dir', 'public');
const CACHE_TEST_DIR = cfg('CACHE_TEST_DIR', 'cache_test_dir', 'test');
const CACHE_SW_FILE = cfg('CACHE_SW_FILE', 'cache_sw_file', 'sw.js');
const CACHE_PREFIX = cfg('CACHE_PREFIX', 'cache_prefix', '');
const CACHE_MODULE_DIR = cfg('CACHE_MODULE_DIR', 'cache_module_dir', 'modules');
const CACHE_ENTRY_PREFIX = cfg('CACHE_ENTRY_PREFIX', 'cache_entry_prefix', '/app/');

// Project context for the system prompt.
const APP_NAME = cfg('APP_NAME', 'app_name', 'aplikasi ini');
const APP_STACK = cfg('APP_STACK', 'app_stack', 'Cloudflare Worker + web app statis');
const RUNNER_SELF = 'scripts/ai-fixer.mjs';

// Guardrail constants.
const MAX_FILES_CHANGED = 15;
const MAX_FILE_BYTES = 300 * 1024;
const MAX_OUTPUT_TOKENS_SMALL = 4096;
const DEFAULT_READ_LINE_COUNT = 200;
const FAILURE_TAIL_LIMIT = 10 * 1024;
// Whole-file `write` is only allowed for new files or small existing files.
// Larger existing files must be changed with the targeted `edit` action.
const WRITE_EXISTING_MAX_BYTES = 8 * 1024;
const CMD_TIMEOUT_MS = 10 * 60 * 1000;

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.wrangler',
  'dist',
  '.dev.vars',
  '.mimosa',
]);
const SKIP_PREFIXES = ['test/out/', 'public/vendor/'];

const READ_BLOCKED_PREFIXES = [
  '.git/',
  'node_modules/',
  '.wrangler/',
  'test/out/',
  '.mimosa/',
];

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function log(message) {
  const line = `[ai-fixer] ${sanitize(String(message))}`;
  process.stdout.write(`${line}\n`);
}

/** Removes tokens / credentialed URLs from any text before logging or reporting. */
function sanitize(text) {
  let out = String(text ?? '');
  for (const secret of [FIXER_TOKEN, GITHUB_TOKEN]) {
    if (secret && secret.length >= 8) out = out.split(secret).join('***');
  }
  out = out.replace(/x-access-token:[^@\s]+@/g, 'x-access-token:***@');
  out = out.replace(/https:\/\/[^@\s/]+@github\.com/g, 'https://***@github.com');
  return out;
}

function tail(text, limit) {
  const value = String(text ?? '');
  return value.length > limit ? value.slice(value.length - limit) : value;
}

function byteLength(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8');
}

async function postFixer(path, body) {
  if (!FIXER_TOKEN) return { ok: false, status: 0, error: 'FIXER_TOKEN kosong' };
  try {
    const res = await fetch(`${FIXER_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fixer-Token': FIXER_TOKEN },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text().catch(() => '');
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: res.ok && json?.ok !== false, status: res.status, json, text };
  } catch (error) {
    return { ok: false, status: 0, error: sanitize(error?.message || error) };
  }
}

async function reportProgress(status, message) {
  log(`progress(${status}): ${message}`);
  const res = await postFixer('/api/fixer/progress', {
    ticket_id: TICKET_ID,
    status,
    message: sanitize(message).slice(0, 2000),
  });
  if (!res.ok) log(`progress gagal (${res.status}): ${res.error || res.text || ''}`);
  return res;
}

async function fetchConfig() {
  const res = await fetch(`${FIXER_URL}/api/fixer/config`, {
    headers: { 'X-Fixer-Token': FIXER_TOKEN },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Gagal mengambil config fixer (${res.status})${detail ? `: ${detail.slice(0, 200)}` : ''}`);
  }
  const json = await res.json();
  if (!json || json.ok !== true) throw new Error('Config fixer tidak valid.');
  return json;
}

async function callLlmProxy(messages, { maxTokens = MAX_OUTPUT_TOKENS_SMALL, temperature = 0.1 } = {}) {
  const res = await fetch(`${FIXER_URL}/api/fixer/llm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Fixer-Token': FIXER_TOKEN },
    body: JSON.stringify({ messages, max_tokens: maxTokens, temperature }),
    signal: AbortSignal.timeout(180000),
  });
  const text = await res.text().catch(() => '');
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok || !json || json.ok !== true) {
    const detail = json?.error || text.slice(0, 300) || `status ${res.status}`;
    throw new Error(`LLM proxy gagal (${res.status}): ${sanitize(detail)}`);
  }
  return String(json.text ?? '');
}

/** Splits a shell-like command string into argv without invoking a shell. */
function splitCommand(command) {
  const parts = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < String(command ?? '').length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        parts.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) parts.push(current);
  return parts;
}

/** Resolves an executable name for the current OS without using a shell. */
function bin(name) {
  return process.platform === 'win32' ? `${name}.cmd` : name;
}

function runCmd(command, args, { cwd = ROOT, env = {}, timeout = CMD_TIMEOUT_MS } = {}) {
  const result = spawnSync(bin(command), args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout,
    shell: false,
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error ? String(result.error.message || result.error) : '',
    ok: result.status === 0 && !result.error,
  };
}

/** Runs a configured command string ("npm run check"). Empty -> skipped/ok. */
function runConfigured(command, { env = {}, label = command } = {}) {
  const trimmed = String(command ?? '').trim();
  if (!trimmed) return { ok: true, skipped: true, status: 0, stdout: '', stderr: '', error: '' };
  const [exe, ...args] = splitCommand(trimmed);
  if (!exe) return { ok: true, skipped: true, status: 0, stdout: '', stderr: '', error: '' };
  log(`menjalankan: ${label}`);
  return runCmd(exe, args, { env });
}

// ---------------------------------------------------------------------------
// Repo map
// ---------------------------------------------------------------------------

function buildRepoMap() {
  const files = [];
  const MAX_ENTRIES = 3000;

  function walk(dir, rel) {
    if (files.length >= MAX_ENTRIES) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= MAX_ENTRIES) return;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (childRel === 'test/out') continue;
        walk(join(dir, entry.name), childRel);
      } else if (entry.isFile()) {
        if (SKIP_PREFIXES.some((p) => childRel.startsWith(p))) continue;
        files.push(childRel);
      }
    }
  }

  walk(ROOT, '');
  return files;
}

// ---------------------------------------------------------------------------
// Path guardrails
// ---------------------------------------------------------------------------

function isProtectedPath(rel) {
  if (PROTECTED_PATHS.some((pre) => rel.startsWith(pre))) return 'path hanya-baca';
  if (!ALLOW_WORKFLOW_EDITS && (rel === '.github' || rel.startsWith('.github/'))) {
    return 'workflow GitHub tidak boleh diubah';
  }
  if (rel === RUNNER_SELF || rel === 'scripts/lib/fixer-runner-policy.mjs' || rel === 'scripts/lib/fixer-cache-bump.mjs') {
    return 'runner tidak boleh diubah';
  }
  if (rel === 'package.json' || rel === 'package-lock.json') {
    return 'manifest dependency tidak boleh diubah';
  }
  return null;
}

/**
 * Normalizes and validates a path proposed by the LLM.
 * Returns { ok: true, rel, abs } or { ok: false, reason }.
 * `mode` is 'read' or 'write'.
 */
function validatePath(rawPath, mode) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    return { ok: false, reason: 'path kosong' };
  }
  let p = rawPath.trim();
  if (p.includes('\\') || p.includes('\0')) return { ok: false, reason: 'backslash / null byte tidak diizinkan' };
  if (p.startsWith('/') || /^[a-zA-Z]:/.test(p)) return { ok: false, reason: 'path absolut tidak diizinkan' };
  if (p.split('/').some((seg) => seg === '..' || seg === '.' || seg === '')) {
    return { ok: false, reason: 'segmen path tidak valid' };
  }
  p = p.replace(/\/+$/, '');
  if (!p) return { ok: false, reason: 'path kosong' };

  if (READ_BLOCKED_PREFIXES.some((pre) => p.startsWith(pre))) {
    return { ok: false, reason: 'path tidak boleh diakses' };
  }
  // Secrets / local env files are never readable or writable.
  const base = p.split('/').pop();
  if (/^\.env/i.test(base) || /^\.dev\.vars/i.test(base) || base === '.gitignore') {
    return { ok: false, reason: 'file rahasia/konfigurasi lokal' };
  }

  if (mode === 'write') {
    const allowedRoot = ALLOWED_PATHS.some((root) => p.startsWith(root));
    if (!allowedRoot) return { ok: false, reason: 'di luar folder yang diizinkan' };
    const protectedReason = isProtectedPath(p);
    if (protectedReason) return { ok: false, reason: protectedReason };
    if (p.startsWith('migrations/')) {
      if (TICKET_TYPE !== 'feature' && !ALLOW_MIGRATIONS_FOR_BUGS) {
        return { ok: false, reason: 'migrasi hanya untuk tiket feature' };
      }
      if (!/^migrations\/\d{4}_[a-z0-9_]+\.sql$/.test(p)) {
        return { ok: false, reason: 'nama file migrasi harus migrations/00NN_nama.sql' };
      }
      let existing = [];
      try {
        existing = readdirSync(join(ROOT, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
      } catch {
        existing = [];
      }
      const latest = existing.length ? existing[existing.length - 1] : '';
      const latestNum = Number.parseInt(latest.slice(0, 4), 10) || 0;
      const num = Number.parseInt(p.slice('migrations/'.length, 'migrations/'.length + 4), 10);
      const exists = existsSync(join(ROOT, p));
      // Existing migrations are immutable; new ones must be numbered after the latest.
      if (exists) return { ok: false, reason: 'migrasi yang sudah ada tidak boleh diubah' };
      if (!(num > latestNum)) {
        return { ok: false, reason: `nomor migrasi baru harus > ${latestNum}` };
      }
    }
  }

  const abs = resolve(ROOT, p);
  const rootWithSep = ROOT.endsWith(sep) ? ROOT : `${ROOT}${sep}`;
  if (!abs.startsWith(rootWithSep)) return { ok: false, reason: 'path keluar dari repo' };

  // Reject symlinks anywhere along the path (existing components).
  try {
    const rootReal = realpathSync(ROOT);
    const parentRel = dirname(p);
    let cursor = ROOT;
    for (const seg of parentRel === '.' ? [] : parentRel.split('/')) {
      cursor = join(cursor, seg);
      if (existsSync(cursor)) {
        const st = lstatSync(cursor);
        if (st.isSymbolicLink()) return { ok: false, reason: 'symlink tidak diizinkan' };
        const real = realpathSync(cursor);
        if (!real.startsWith(rootReal)) return { ok: false, reason: 'path keluar dari repo' };
      }
    }
    if (existsSync(abs)) {
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) return { ok: false, reason: 'symlink tidak diizinkan' };
      if (!st.isFile()) return { ok: false, reason: 'bukan file biasa' };
    }
  } catch {
    return { ok: false, reason: 'path tidak dapat diverifikasi' };
  }

  return { ok: true, rel: p, abs };
}

// ---------------------------------------------------------------------------
// LLM protocol helpers
// ---------------------------------------------------------------------------

/** Extracts a JSON object from an assistant reply (strips code fences / prose). */
function parseAction(reply) {
  let text = String(reply ?? '').trim();
  const fence = text.match(/^```(?:json)?\s*([\s\S]*?)```$/i);
  if (fence) text = fence[1].trim();
  if (!text.startsWith('{')) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start !== -1 && end > start) text = text.slice(start, end + 1);
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function allowedFoldersText() {
  return ALLOWED_PATHS.map((p) => p.replace(/\/$/, '')).join(', ');
}

function buildSystemPrompt(repoMap, pkgJson) {
  const scripts = pkgJson?.scripts ? Object.keys(pkgJson.scripts).join(', ') : 'check, test';
  return [
    `Kamu adalah AI fixer untuk ${APP_NAME} (${APP_STACK}).`,
    'Kamu bekerja di dalam GitHub Actions runner. Kamu TIDAK punya akses shell; satu-satunya cara berinteraksi adalah balasan JSON tunggal.',
    '',
    'FORMAT BALASAN WAJIB — satu objek JSON valid, tanpa teks lain, tanpa code fence:',
    '{"action":"read","paths":["src/app.js"],"start_line":180,"line_count":40}',
    '{"action":"edit","path":"src/app.js","old_string":"teks lama yang unik","new_string":"teks baru","explanation":"kenapa diubah"}',
    '{"action":"write","files":[{"path":"src/...","content":"...isi file lengkap..."}],"summary":"ringkasan perubahan"}',
    '{"action":"reply","message":"penjelasan singkat"}',
    '{"action":"done","summary":"ringkasan perubahan"}',
    '',
    'ATURAN:',
    '- Untuk mengubah file yang SUDAH ADA, SELALU gunakan action "edit". JANGAN menulis ulang seluruh file dengan "write" untuk perubahan kecil.',
    '- "edit": old_string HARUS PERSIS SAMA (termasuk spasi/indentasi) dengan teks di file dan HARUS MUNCUL TEPAT SATU KALI. Kalau 0 atau >1 kemunculan, runner mengembalikan error; baca ulang bagian file lalu ulangi dengan konteks lebih panjang. new_string boleh string kosong "" untuk menghapus teks.',
    '- "write" hanya untuk file BARU, atau file yang sudah ada dengan ukuran <= 8KB. Menulis ulang file yang ada > 8KB ditolak; gunakan "edit".',
    '- "read" mengembalikan maksimal ~24KB per file per panggilan (model kecil ~12KB). Gunakan "start_line" (1-based) dan "line_count" untuk membaca hanya bagian yang relevan. Beberapa file boleh dalam satu "paths". Jangan membaca ulang bagian yang sama berulang kali.',
    '- Jika perubahan UI/perilaku memang disengaja dan tes lama mengunci perilaku lama, kamu BOLEH dan HARUS mengubah assertion di bawah test/ agar sesuai perilaku baru. JANGAN pernah membatalkan/mengembalikan perbaikanmu sendiri hanya supaya tes lulus.',
    '- Jika tiket berisi beberapa poin, selesaikan SEMUA poin sebelum memanggil "done". Jangan berhenti setelah satu edit.',
    `- Hanya boleh menulis di bawah ${allowedFoldersText()}.`,
    '- Dilarang mengubah .github/, scripts/, package.json, package-lock.json, .env*, .dev.vars*, .gitignore, node_modules.',
    '- Dilarang menghapus file.',
    '- Setelah setiap "edit" atau "write", runner otomatis menjalankan pemeriksaan lalu tes. Kalau gagal, kamu akan menerima output kegagalan dan harus memperbaikinya.',
    '- Buat perubahan MINIMAL dan fokus pada tiket. Jangan mengubah perilaku yang tidak terkait tiket.',
    '- Panggil action "done" hanya setelah perubahan yang diminta tiket benar-benar ada di file dan pemeriksaan + tes lulus. Jika tes lulus tetapi perubahan tiket belum lengkap, lanjutkan dengan "edit".',
    '- Jika tidak ada perubahan kode yang diperlukan, gunakan action "done" dengan ringkasan.',
    '- Summary harus singkat, bahasa Indonesia, menjelaskan apa yang diubah untuk pengguna.',
    `- Script package.json: ${scripts}.`,
    '',
    'DAFTAR FILE REPO:',
    repoMap.join('\n'),
  ].join('\n');
}

function buildTaskMessage() {
  return [
    'TIKET AI FIXER',
    `ID: ${TICKET_ID}`,
    `Tipe: ${TICKET_TYPE}`,
    `Judul: ${TICKET_TITLE}`,
    TICKET_PAGE_URL ? `Halaman: ${TICKET_PAGE_URL}` : '',
    `Percobaan: ${TICKET_ATTEMPT}`,
    '',
    'Deskripsi:',
    TICKET_DESCRIPTION || '(kosong)',
    TICKET_FEEDBACK ? `\nUmpan balik terakhir dari pelapor:\n${TICKET_FEEDBACK}` : '',
    '',
    'Langkah yang disarankan:',
    '1. "read" file yang relevan (pakai start_line/line_count bila file besar, mis. 40 baris di sekitar bug).',
    '2. "edit" dengan old_string unik dan perubahan minimal.',
    '3. Runner menjalankan tes; jika gagal, perbaiki dengan "edit" lagi. Jika tes lulus tetapi masih ada poin tiket yang belum dikerjakan, lanjutkan "edit".',
    '4. Panggil "done" setelah semua poin tiket selesai dan tes lulus. Jika ada tes yang mengunci perilaku lama, ubah assertion-nya agar sesuai perubahan yang disengaja.',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

/** Keeps total message bytes under the proxy limit by dropping oldest non-pinned turns. */
function trimMessages(messages, limit) {
  const pinned = messages[0]; // system prompt
  const task = messages[1]; // initial task message
  const rest = messages.slice(2);
  const total = () => messages.slice(0, 2).reduce((n, m) => n + byteLength(m.content), 0)
    + rest.reduce((n, m) => n + byteLength(m.content), 0);
  while (rest.length > 2 && total() > limit) {
    rest.shift();
  }
  // If still too large, truncate the largest content (keep the last message intact).
  if (total() > limit) {
    for (let i = 0; i < rest.length - 1; i += 1) {
      if (total() <= limit) break;
      const excess = total() - limit;
      if (rest[i].content.length > excess + 2000) {
        rest[i] = { ...rest[i], content: rest[i].content.slice(0, rest[i].content.length - excess - 1000) + '\n...[dipotong]' };
      }
    }
  }
  return [pinned, task, ...rest];
}

// ---------------------------------------------------------------------------
// LLM loop
// ---------------------------------------------------------------------------

async function runLlmLoop({ maxSteps, repoMap, pkgJson, model, provider }) {
  const plan = contextPlanFor(model, provider);
  const systemPrompt = buildSystemPrompt(repoMap, pkgJson);
  let messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: buildTaskMessage() },
  ];

  const writtenFiles = new Set();
  const changedPaths = new Set();
  const addedPaths = new Set();
  let lastTestPassed = false;
  let lastSummary = '';
  let llmCalls = 0;
  const readTracker = createReadTracker();
  let stepsWithoutEdit = 0;
  let repeatNudges = 0;

  /** Runs the configured check command then the test command. */
  async function verifyChanges() {
    await reportProgress('info', 'Menjalankan pemeriksaan & tes setelah perubahan');
    const check = runConfigured(CHECK_CMD);
    let test = { ok: true, skipped: true, status: 0, stdout: '', stderr: '', error: '' };
    if (check.ok) test = runConfigured(TEST_CMD);
    if (check.ok && test.ok) return { ok: true, failure: '' };
    const failure = [
      check.ok ? '' : `${CHECK_CMD || 'check'} GAGAL (exit ${check.status}):\n${check.stdout}\n${check.stderr}${check.error ? `\n${check.error}` : ''}`,
      check.ok && !test.ok ? `${TEST_CMD || 'test'} GAGAL (exit ${test.status}):\n${test.stdout}\n${test.stderr}${test.error ? `\n${test.error}` : ''}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    return { ok: false, failure };
  }

  for (let step = 1; step <= maxSteps; step += 1) {
    if (stepsWithoutEdit >= MAX_STEPS_WITHOUT_EDIT) {
      return {
        outcome: 'failed',
        error: `Tidak ada edit setelah ${stepsWithoutEdit} langkah tanpa perubahan file (${llmCalls} panggilan LLM).`,
      };
    }
    await reportProgress('info', `Langkah ${step}/${maxSteps}: meminta rencana ke LLM`);
    messages = trimMessages(messages, plan.messageBudget);
    const reply = await callLlmProxy(messages, { maxTokens: plan.maxOutputTokens });
    llmCalls += 1;
    messages.push({ role: 'assistant', content: reply });

    const action = parseAction(reply);
    const label = describeAction(action);
    log(`step ${step}: ${label} (balasan ${reply.length} char)`);
    if (!action || typeof action.action !== 'string') {
      messages.push({
        role: 'user',
        content: 'Balasanmu bukan JSON yang valid. Balas HANYA dengan satu objek JSON valid sesuai format (action read/edit/write/reply/done).',
      });
      stepsWithoutEdit += 1;
      continue;
    }

    const kind = action.action.trim().toLowerCase();

    if (kind === 'read') {
      stepsWithoutEdit += 1;
      const paths = Array.isArray(action.paths) ? action.paths.slice(0, 30) : [];
      const startLineRaw = Number.parseInt(action.start_line ?? '', 10);
      const lineCountRaw = Number.parseInt(action.line_count ?? '', 10);
      const startLine = Number.isInteger(startLineRaw) && startLineRaw > 0 ? startLineRaw : 0;
      const lineCount = Number.isInteger(lineCountRaw) && lineCountRaw > 0
        ? Math.min(lineCountRaw, 2000)
        : DEFAULT_READ_LINE_COUNT;
      let budget = plan.readBudget;
      const parts = [];
      let repeated = 0;
      for (const rawPath of paths) {
        const check = validatePath(rawPath, 'read');
        if (!check.ok) {
          parts.push(`--- ${rawPath} (DITOLAK: ${check.reason}) ---`);
          continue;
        }
        if (!existsSync(check.abs)) {
          parts.push(`--- ${check.rel} (tidak ditemukan) ---`);
          continue;
        }
        if (readTracker.record(readSignature({ path: check.rel, startLine, lineCount })) >= 2) {
          repeated += 1;
        }
        if (budget <= 0) {
          parts.push(`--- ${check.rel} (dilewati: budget konteks habis) ---`);
          continue;
        }
        const full = readFileSync(check.abs, 'utf8');
        let content = full;
        let header = check.rel;
        const lines = full.split('\n');
        const needsWindow = startLine > 0 || lines.length > lineCount;
        if (needsWindow) {
          const from = startLine > 0 ? startLine : 1;
          const slice = lines.slice(from - 1, from - 1 + lineCount);
          const lastLine = from - 1 + slice.length;
          content = slice.join('\n');
          header = `${check.rel} (baris ${from}-${lastLine} dari ${lines.length}${lastLine < lines.length ? `; baca lagi dengan start_line=${lastLine + 1}` : ''})`;
        }
        const cap = Math.min(plan.readFileLimit, budget);
        if (byteLength(content) > cap) {
          let cut = content.slice(0, cap);
          while (byteLength(cut) > cap && cut.length > 0) cut = cut.slice(0, Math.floor(cut.length * 0.9));
          content = `${cut}\n...[dipotong ${byteLength(content) - byteLength(cut)} byte; gunakan start_line/line_count untuk membaca bagian lain]`;
        }
        budget -= byteLength(content);
        parts.push(`--- ${header} ---\n${content}`);
      }
      const readContent = `Hasil pembacaan file:\n${parts.join('\n\n')}`;
      if (repeated > 0) {
        repeatNudges += 1;
        log(`pembacaan berulang terdeteksi (${repeated} file); nudge ${repeatNudges}/${MAX_REPEAT_READ_NUDGES}`);
        if (repeatNudges > MAX_REPEAT_READ_NUDGES) {
          return {
            outcome: 'failed',
            error: `LLM terus membaca ulang file yang sama tanpa edit (${llmCalls} panggilan). ${REPEAT_READ_NUDGE}`,
          };
        }
        messages.push({ role: 'user', content: `${readContent}\n\n${REPEAT_READ_NUDGE}` });
      } else {
        messages.push({ role: 'user', content: readContent });
      }
      continue;
    }

    if (kind === 'edit') {
      const check = validatePath(action.path, 'write');
      if (!check.ok) {
        messages.push({
          role: 'user',
          content: `Edit ditolak: ${action.path}: ${check.reason}`,
        });
        continue;
      }
      if (!existsSync(check.abs)) {
        messages.push({
          role: 'user',
          content: `Edit gagal: ${check.rel} tidak ditemukan. Untuk file baru gunakan action "write".`,
        });
        continue;
      }
      const oldString = action.old_string;
      const newString = action.new_string ?? '';
      if (typeof oldString !== 'string' || oldString === '') {
        messages.push({
          role: 'user',
          content: 'Edit ditolak: "old_string" wajib string tidak kosong. Baca file dulu lalu salin teks lama persis.',
        });
        continue;
      }
      if (typeof newString !== 'string') {
        messages.push({ role: 'user', content: 'Edit ditolak: "new_string" harus string (boleh "" untuk menghapus).' });
        continue;
      }
      if (!changedPaths.has(check.rel) && changedPaths.size >= MAX_FILES_CHANGED) {
        messages.push({
          role: 'user',
          content: `Edit ditolak: maksimal ${MAX_FILES_CHANGED} file berubah per run.`,
        });
        continue;
      }
      const current = readFileSync(check.abs, 'utf8');
      const occurrences = current.split(oldString).length - 1;
      if (occurrences !== 1) {
        const reason = occurrences === 0
          ? 'old_string TIDAK DITEMUKAN di file (harus persis sama, termasuk spasi/indentasi).'
          : `old_string MUNCUL ${occurrences} KALI (harus tepat 1). Tambahkan konteks sekitarnya agar unik.`;
        messages.push({
          role: 'user',
          content: `Edit gagal pada ${check.rel}: ${reason} Baca ulang bagian file (start_line/line_count) lalu ulangi "edit" dengan old_string yang unik dan persis.`,
        });
        continue;
      }
      const updated = current.replace(oldString, () => newString);
      if (byteLength(updated) > MAX_FILE_BYTES) {
        messages.push({ role: 'user', content: `Edit ditolak: hasil ${check.rel} melebihi 300KB.` });
        continue;
      }
      writeFileSync(check.abs, updated, 'utf8');
      writtenFiles.add(check.rel);
      changedPaths.add(check.rel);
      readTracker.reset();
      stepsWithoutEdit = 0;
      repeatNudges = 0;
      const explanation = typeof action.explanation === 'string' ? action.explanation.trim().slice(0, 500) : '';
      if (explanation) lastSummary = explanation;
      log(`edit diterapkan: ${check.rel}${explanation ? ` (${explanation.slice(0, 120)})` : ''}`);

      const verdict = await verifyChanges();
      if (verdict.ok) {
        lastTestPassed = true;
        log('check + test lulus');
        messages.push({
          role: 'user',
          content:
            'Pemeriksaan dan tes LULUS. Jika semua poin tiket sudah diterapkan, balas action "done" dengan ringkasan. Jika masih ada poin tiket yang belum dikerjakan, lanjutkan dengan action "edit". Jangan membatalkan perubahan yang sudah dibuat.',
        });
        continue;
      }
      lastTestPassed = false;
      messages.push({
        role: 'user',
        content: `Perubahan sudah diterapkan tapi pemeriksaan gagal. Output terakhir:\n${tail(verdict.failure, FAILURE_TAIL_LIMIT)}\n\nPerbaiki masalahnya dengan action "edit" (old_string unik), atau "write" bila file kecil/baru.`,
      });
      continue;
    }

    if (kind === 'write') {
      const files = Array.isArray(action.files) ? action.files : [];
      if (files.length === 0) {
        messages.push({ role: 'user', content: 'Action "write" butuh array "files" yang tidak kosong.' });
        continue;
      }
      // Validate everything first so a bad entry doesn't leave a half-applied write.
      const planned = [];
      const problems = [];
      for (const entry of files) {
        if (!entry || typeof entry !== 'object') {
          problems.push('entri file tidak valid');
          continue;
        }
        const check = validatePath(entry.path, 'write');
        if (!check.ok) {
          problems.push(`${entry.path}: ${check.reason}`);
          continue;
        }
        if (typeof entry.content !== 'string') {
          problems.push(`${entry.path}: content harus string`);
          continue;
        }
        if (byteLength(entry.content) > MAX_FILE_BYTES) {
          problems.push(`${entry.path}: konten melebihi 300KB`);
          continue;
        }
        if (existsSync(check.abs) && statSync(check.abs).size > WRITE_EXISTING_MAX_BYTES) {
          problems.push(
            `${entry.path}: file sudah ada dan > ${Math.floor(WRITE_EXISTING_MAX_BYTES / 1024)}KB — jangan ditulis ulang; gunakan action "edit"`
          );
          continue;
        }
        planned.push({ rel: check.rel, abs: check.abs, content: entry.content, isNew: !existsSync(check.abs) });
      }
      if (problems.length > 0) {
        messages.push({
          role: 'user',
          content: `Penulisan ditolak:\n- ${problems.join('\n- ')}\nPerbaiki path/konten lalu coba lagi dengan action "write" yang valid.`,
        });
        continue;
      }
      const newPaths = planned.map((f) => f.rel).filter((p) => !changedPaths.has(p));
      if (changedPaths.size + newPaths.length > MAX_FILES_CHANGED) {
        messages.push({
          role: 'user',
          content: `Penulisan ditolak: maksimal ${MAX_FILES_CHANGED} file berubah per run (sudah ${changedPaths.size}, tambahan ${newPaths.length}).`,
        });
        continue;
      }
      for (const file of planned) {
        mkdirSync(dirname(file.abs), { recursive: true });
        writeFileSync(file.abs, file.content, 'utf8');
        writtenFiles.add(file.rel);
        changedPaths.add(file.rel);
        if (file.isNew) addedPaths.add(file.rel);
      }
      readTracker.reset();
      stepsWithoutEdit = 0;
      repeatNudges = 0;
      lastSummary = typeof action.summary === 'string' ? action.summary.trim().slice(0, 2000) : lastSummary;
      log(`write diterapkan: ${planned.map((f) => f.rel).join(', ')}`);

      await reportProgress('info', `Menjalankan pemeriksaan & tes setelah mengubah ${planned.length} file`);
      const verdict = await verifyChanges();
      if (verdict.ok) {
        lastTestPassed = true;
        log('check + test lulus');
        messages.push({
          role: 'user',
          content:
            'Pemeriksaan dan tes LULUS. Jika semua poin tiket sudah diterapkan, balas action "done" dengan ringkasan. Jika masih ada poin tiket yang belum dikerjakan, lanjutkan dengan action "edit". Jangan membatalkan perubahan yang sudah dibuat.',
        });
        continue;
      }
      lastTestPassed = false;
      messages.push({
        role: 'user',
        content: `Perubahan sudah ditulis tapi pemeriksaan gagal. Output terakhir:\n${tail(verdict.failure, FAILURE_TAIL_LIMIT)}\n\nPerbaiki masalahnya dengan action "edit" (old_string unik), atau "write" bila file kecil/baru.`,
      });
      continue;
    }

    if (kind === 'reply') {
      const msg = typeof action.message === 'string' ? action.message.slice(0, 4000) : '';
      if (msg) log(`LLM: ${msg.slice(0, 300)}`);
      messages.push({ role: 'user', content: 'Lanjutkan. Balas dengan satu objek JSON (read/edit/write/reply/done).' });
      continue;
    }

    if (kind === 'done') {
      const summary = typeof action.summary === 'string' && action.summary.trim()
        ? action.summary.trim().slice(0, 2000)
        : lastSummary;
      if (writtenFiles.size === 0) {
        return { outcome: 'no_change', summary: summary || 'Tidak ada perubahan yang diperlukan.' };
      }
      if (lastTestPassed) {
        return { outcome: 'success', summary: summary || lastSummary || 'Perbaikan diterapkan.', changedPaths: [...changedPaths], addedPaths: [...addedPaths] };
      }
      // Files were written earlier but tests never passed (e.g. a later edit
      // broke them); ask the model to fix or finalize.
      messages.push({
        role: 'user',
        content: 'Masih ada file yang diubah tetapi tes belum lulus. Perbaiki dengan action "edit" (old_string unik), atau "write" bila file kecil/baru, lalu selesaikan.',
      });
      continue;
    }

    messages.push({
      role: 'user',
      content: `Action "${kind}" tidak dikenal. Gunakan salah satu: read, edit, write, reply, done.`,
    });
    stepsWithoutEdit += 1;
  }

  if (writtenFiles.size > 0 && lastTestPassed) {
    return { outcome: 'success', summary: lastSummary || 'Perbaikan diterapkan.', changedPaths: [...changedPaths], addedPaths: [...addedPaths] };
  }
  return {
    outcome: 'failed',
    error: writtenFiles.size > 0
      ? 'Batas langkah LLM habis sebelum tes lulus.'
      : `Batas langkah LLM habis tanpa perubahan (${llmCalls} panggilan).`,
  };
}

// ---------------------------------------------------------------------------
// Git + deploy
// ---------------------------------------------------------------------------

function gitRemoteUrl() {
  if (!GITHUB_TOKEN || !GITHUB_REPOSITORY) throw new Error('GITHUB_TOKEN / GITHUB_REPOSITORY belum diatur.');
  return `https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPOSITORY}.git`;
}

function commitAndPushBranch(changedPaths, cacheBump = null) {
  const git = (args, opts = {}) => {
    const res = runCmd('git', args, opts);
    if (!res.ok) {
      throw new Error(`git ${args[0]} gagal (${res.status}): ${sanitize(res.stderr || res.stdout || res.error).slice(0, 600)}`);
    }
    return res;
  };

  git(['config', 'user.name', 'ai-fixer']);
  git(['config', 'user.email', 'ai-fixer@users.noreply.github.com']);

  for (const rel of changedPaths) git(['add', '--', rel]);

  // Nothing actually changed (content identical to HEAD)?
  const diff = runCmd('git', ['diff', '--cached', '--quiet']);
  if (diff.status === 0) return { noDiff: true };

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const branch = `ai-fixer/ticket-${TICKET_ID}-${stamp}`;
  git(['checkout', '-b', branch]);

  let message = `fix(ai-fixer): tiket ${TICKET_ID} — ${TICKET_TITLE}`;
  if (cacheBump?.bumped) message += ` (cache v${cacheBump.from} -> v${cacheBump.to})`;
  message = message.slice(0, 200);
  git(['commit', '-m', message]);
  const shaRes = git(['rev-parse', 'HEAD']);
  const sha = shaRes.stdout.trim();

  log(`push branch ${branch}`);
  git(['push', gitRemoteUrl(), `HEAD:refs/heads/${branch}`]);
  return { noDiff: false, branch, sha };
}

function deployFromWorkingTree(changedPaths) {
  const touchedMigration = changedPaths.some((p) => DEPLOY_WHEN_MIGRATION.test(p));
  if (touchedMigration && MIGRATE_CMD) {
    log('menerapkan migrasi');
    const mig = runConfigured(MIGRATE_CMD, { label: 'migrasi' });
    if (!mig.ok) {
      return {
        ok: false,
        error: `Migrasi gagal (exit ${mig.status}): ${tail(sanitize(mig.stderr || mig.stdout || mig.error), 1200)}`,
      };
    }
  }
  if (DEPLOY_CMD) {
    log('deploy');
    const dep = runConfigured(DEPLOY_CMD, { label: 'deploy' });
    if (!dep.ok) {
      return {
        ok: false,
        error: `Deploy gagal (exit ${dep.status}): ${tail(sanitize(dep.stderr || dep.stdout || dep.error), 1200)}`,
      };
    }
  }
  return { ok: true };
}

function pushMain() {
  const res = runCmd('git', ['push', gitRemoteUrl(), `HEAD:${DEFAULT_BRANCH}`]);
  if (!res.ok) {
    return { ok: false, error: sanitize(res.stderr || res.stdout || res.error).slice(0, 600) };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

let finalResult = null; // { status, commit_sha?, summary?, error? }

async function main() {
  if (!FIXER_TOKEN) throw new Error('FIXER_TOKEN belum diatur.');
  if (!TICKET_ID) throw new Error('TICKET_ID belum diatur.');

  await reportProgress('running', 'Fixer mulai bekerja');

  const config = await fetchConfig();
  const maxSteps = clampMaxSteps(config.max_steps);
  log(`config: provider=${config.provider} model=${config.model} max_steps=${maxSteps}`);

  const repoMap = buildRepoMap();
  let pkgJson = null;
  try {
    pkgJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  } catch {
    pkgJson = null;
  }
  log(`repo map: ${repoMap.length} file`);

  // Capture the PWA cache version before the LLM runs so we can tell whether
  // it already bumped the cache itself.
  let originalCacheVersion = null;
  if (!CACHE_BUMP_CMD) {
    try {
      originalCacheVersion = readCacheVersion(
        readFileSync(join(ROOT, CACHE_PUBLIC_DIR, CACHE_SW_FILE), 'utf8'),
        CACHE_PREFIX
      );
    } catch {
      originalCacheVersion = null;
    }
  }

  const result = await runLlmLoop({
    maxSteps,
    repoMap,
    pkgJson,
    model: config.model,
    provider: config.provider,
  });
  log(`loop selesai: ${result.outcome}`);

  if (result.outcome === 'no_change') {
    finalResult = { status: 'no_change', summary: result.summary };
    return;
  }
  if (result.outcome !== 'success') {
    finalResult = { status: 'failed', error: result.error || 'Fixer gagal.' };
    return;
  }

  await reportProgress('info', 'Menyimpan perubahan dan menjalankan deploy');

  // Substantive-diff guard BEFORE any cache bump: a "fix" that only reverted
  // its own edits (or wrote identical content) must not produce a commit, and
  // especially must never ship a bump-only commit.
  const substantivePaths = [...new Set([...(result.changedPaths || []), ...(result.addedPaths || [])])];
  if (substantivePaths.length === 0) {
    finalResult = { status: 'no_change', summary: result.summary || 'Tidak ada perubahan yang diperlukan.' };
    return;
  }
  const diffCheck = runCmd('git', ['diff', '--quiet', 'HEAD', '--', ...substantivePaths]);
  const untrackedRes = runCmd('git', ['ls-files', '--others', '--exclude-standard', '--', ...substantivePaths]);
  const untracked = untrackedRes.ok ? parsePathLines(untrackedRes.stdout) : [];
  const substantive = isSubstantiveDiff({ diffExitCode: diffCheck.status, untrackedPaths: untracked });
  log(`guard diff substantif: ${substantive ? 'ada' : 'tidak ada'} (${substantivePaths.join(', ')})`);
  if (!substantive) {
    finalResult = { status: 'no_change', summary: result.summary || 'Perubahan tidak berbeda dari kode saat ini.' };
    return;
  }

  // Optional PWA cache bump (custom command, or the built-in helper when the
  // project follows the CACHE_VERSION / ?v=NN / SHELL_FILES convention).
  let cacheBump = { bumped: false, files: [] };
  const changedPaths = [...result.changedPaths];
  const touchedPublic = changedPaths.some((p) => isBumpTrigger(p, `${CACHE_PUBLIC_DIR}/`));
  if (CACHE_BUMP_CMD) {
    if (touchedPublic) {
      const bump = runConfigured(CACHE_BUMP_CMD, { label: 'cache bump' });
      if (bump.ok) {
        cacheBump = { bumped: true, files: [], from: null, to: null };
        for (const rel of changedPaths) {
          if (rel.startsWith(`${CACHE_PUBLIC_DIR}/`) && !changedPaths.includes(rel)) changedPaths.push(rel);
        }
      } else {
        log(`cache bump dilewati: perintah gagal (${bump.status})`);
      }
    }
  } else if (touchedPublic) {
    cacheBump = applyCacheBump({
      root: ROOT,
      changedPaths,
      addedPaths: result.addedPaths || [],
      originalVersion: originalCacheVersion,
      publicDir: CACHE_PUBLIC_DIR,
      testDir: CACHE_TEST_DIR,
      swFile: CACHE_SW_FILE,
      cachePrefix: CACHE_PREFIX,
      moduleDir: CACHE_MODULE_DIR,
      entryPrefix: CACHE_ENTRY_PREFIX,
    });
    if (cacheBump.skipped) {
      log(`cache bump dilewati: ${cacheBump.reason}`);
    } else if (cacheBump.bumped) {
      log(`cache bump v${cacheBump.from} -> v${cacheBump.to}: ${cacheBump.files.length} file`);
      if (cacheBump.addedShellEntries?.length) {
        log(`SHELL_FILES += ${cacheBump.addedShellEntries.join(', ')}`);
      }
      // Re-run check + test; if the bumped tree fails, roll the bump back so a
      // green LLM change still ships and the ticket is not failed for a tool bug.
      const check = runConfigured(CHECK_CMD);
      const test = check.ok ? runConfigured(TEST_CMD) : { ok: false, status: -1 };
      if (!(check.ok && test.ok)) {
        restoreCacheBump(ROOT, cacheBump.backups);
        log('cache bump dibatalkan: pemeriksaan/tes gagal setelah bump');
        cacheBump = { bumped: false, files: [] };
      } else {
        for (const rel of cacheBump.files) {
          if (!changedPaths.includes(rel)) changedPaths.push(rel);
        }
      }
    }
  }

  const commit = commitAndPushBranch(changedPaths, cacheBump.bumped ? cacheBump : null);
  if (commit.noDiff) {
    finalResult = { status: 'no_change', summary: result.summary || 'Perubahan tidak berbeda dari kode saat ini.' };
    return;
  }
  log(`commit ${commit.sha.slice(0, 7)} di branch ${commit.branch}`);

  const deploy = deployFromWorkingTree(changedPaths);
  if (!deploy.ok) {
    finalResult = { status: 'failed', error: deploy.error || 'Deploy gagal.' };
    return;
  }

  const mainPush = pushMain();
  if (!mainPush.ok) {
    finalResult = {
      status: 'failed',
      error: `Deploy berhasil tetapi push ke ${DEFAULT_BRANCH} ditolak: ${mainPush.error || 'unknown'}`,
    };
    return;
  }

  finalResult = {
    status: 'deployed',
    commit_sha: commit.sha,
    summary: result.summary || 'Perbaikan diterapkan.',
  };
}

try {
  await main();
} catch (error) {
  const message = sanitize(error?.stack || error?.message || error || 'Error tidak diketahui');
  log(`ERROR: ${message}`);
  finalResult = finalResult || { status: 'failed', error: tail(message, 1500) };
}

if (finalResult) {
  const body = {
    ticket_id: TICKET_ID,
    status: finalResult.status,
  };
  if (finalResult.commit_sha) body.commit_sha = finalResult.commit_sha;
  if (finalResult.summary) body.summary = finalResult.summary;
  if (finalResult.error) body.error = tail(finalResult.error, 1500);
  const posted = await postFixer('/api/fixer/result', body);
  log(`result ${finalResult.status} -> ${posted.ok ? 'terkirim' : `gagal (${posted.status || posted.error})`}`);
  if (finalResult.status !== 'deployed' && finalResult.status !== 'no_change') {
    process.exitCode = 1;
  }
} else {
  process.exitCode = 1;
}
