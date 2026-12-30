// Pure helpers for the generic AI fixer runner (scripts/ai-fixer.mjs).
//
// Kept dependency-free and side-effect-free so they can be unit tested
// without executing the runner's main().

export const DEFAULT_MAX_STEPS = 40;
export const MAX_DEFAULT_STEPS = 60;
// Fail fast when the LLM keeps reading without ever editing.
export const MAX_STEPS_WITHOUT_EDIT = 12;
export const MAX_REPEAT_READ_NUDGES = 3;

// Context budget. Model context windows differ widely (llama-3.3 is 24k,
// qwen2.5-coder-32b is 32k, gpt-oss-120b/glm/llama-4 are 128k+). Budgets below
// are in bytes with a conservative 3 bytes/token estimate so the request never
// trips the provider's context-limit error. The Worker proxy allows up to 400KB
// per request; this is the model-side ceiling.
export const MODEL_CONTEXT_WINDOWS = new Map([
  ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', 24000],
  ['@cf/qwen/qwen2.5-coder-32b-instruct', 32768],
  ['@cf/openai/gpt-oss-120b', 128000],
  ['@cf/openai/gpt-oss-20b', 128000],
  ['@cf/zai-org/glm-4.7-flash', 131072],
  ['@cf/zai-org/glm-5.3', 131072],
  ['@cf/meta/llama-4-scout-17b-16e-instruct', 131072],
]);
// Unknown Workers AI models stay conservative; unknown/openai-compatible
// models get a modern 128k window.
export const WORKERS_AI_FALLBACK_WINDOW_TOKENS = 24000;
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128000;
export const MAX_OUTPUT_TOKENS_SMALL = 4096;
export const MAX_OUTPUT_TOKENS_LARGE = 8192;
export const SAFETY_TOKENS = 1500;
export const EST_BYTES_PER_TOKEN = 3;
export const MAX_MESSAGE_BUDGET_BYTES = 360 * 1024; // Worker proxy allows 400KB
export const READ_FILE_LIMIT_SMALL = 12 * 1024;
export const READ_FILE_LIMIT_LARGE = 24 * 1024;
export const READ_BUDGET_MIN = 12 * 1024;
export const READ_BUDGET_MAX = 72 * 1024;

/** Picks the model's context window and a sensible output-token cap. */
export function contextPlanFor(model, provider = '') {
  const name = String(model || '').trim();
  const known = MODEL_CONTEXT_WINDOWS.get(name);
  let window;
  if (known) {
    window = known;
  } else if (String(provider || '').trim().toLowerCase() === 'workers_ai') {
    window = WORKERS_AI_FALLBACK_WINDOW_TOKENS;
  } else {
    window = DEFAULT_CONTEXT_WINDOW_TOKENS;
  }
  const maxOutputTokens = window >= 64000 ? MAX_OUTPUT_TOKENS_LARGE : MAX_OUTPUT_TOKENS_SMALL;
  const budget = Math.min(
    (window - maxOutputTokens - SAFETY_TOKENS) * EST_BYTES_PER_TOKEN,
    MAX_MESSAGE_BUDGET_BYTES
  );
  const messageBudget = Math.max(budget, 12 * 1024);
  const large = window >= 64000;
  const readFileLimit = large ? READ_FILE_LIMIT_LARGE : READ_FILE_LIMIT_SMALL;
  const readBudget = Math.min(
    READ_BUDGET_MAX,
    Math.max(READ_BUDGET_MIN, Math.floor(messageBudget * 0.25))
  );
  return { window, maxOutputTokens, messageBudget, readFileLimit, readBudget };
}

/** Clamps a configured max_steps value into a safe range. */
export function clampMaxSteps(value) {
  const parsed = Number.parseInt(value ?? '', 10);
  if (!Number.isInteger(parsed) || parsed <= 0) return DEFAULT_MAX_STEPS;
  return Math.min(parsed, MAX_DEFAULT_STEPS);
}

/** Stable signature for a read request (used to detect repeated reads). */
export function readSignature({ path, startLine = 0, lineCount = 0 } = {}) {
  const rel = String(path || '').replace(/\\/g, '/').replace(/^\.\//, '');
  return `${rel}|${Number(startLine) || 0}|${Number(lineCount) || 0}`;
}

/**
 * Tracks reads since the last successful edit. `record` returns how many
 * times the signature has now been seen (>= 2 means a repeat).
 */
export function createReadTracker() {
  const counts = new Map();
  return {
    record(signature) {
      const next = (counts.get(signature) || 0) + 1;
      counts.set(signature, next);
      return next;
    },
    reset() {
      counts.clear();
    },
    get size() {
      return counts.size;
    },
  };
}

export const REPEAT_READ_NUDGE =
  'Kamu sudah membaca file ini; lakukan edit sekarang atau panggil done.';

/** Human-readable one-line label for a parsed LLM action (for Actions logs). */
export function describeAction(action) {
  if (!action || typeof action !== 'object' || typeof action.action !== 'string') {
    return 'invalid';
  }
  const kind = action.action.trim().toLowerCase() || 'invalid';
  const joinPaths = (value) => {
    const list = Array.isArray(value) ? value : [];
    return list.map((p) => String(p)).slice(0, 30).join(', ');
  };
  if (kind === 'read') {
    const paths = joinPaths(action.paths);
    const extra = [];
    if (action.start_line) extra.push(`start_line=${action.start_line}`);
    if (action.line_count) extra.push(`line_count=${action.line_count}`);
    return `read ${paths || '(tanpa path)'}${extra.length ? ` [${extra.join(' ')}]` : ''}`;
  }
  if (kind === 'edit') return `edit ${action.path || '(tanpa path)'}`;
  if (kind === 'write') {
    const paths = Array.isArray(action.files)
      ? action.files.map((f) => (f && typeof f === 'object' ? f.path : '')).filter(Boolean)
      : [];
    return `write ${paths.join(', ') || '(tanpa path)'}`;
  }
  if (kind === 'done') return 'done';
  if (kind === 'reply') return 'reply';
  return kind;
}

/**
 * Decides whether the working tree has a substantive diff against HEAD for
 * the given paths. `diffExitCode` is from `git diff --quiet HEAD -- <paths>`
 * (0 = no diff, 1 = diff, anything else = error -> conservative true).
 */
export function isSubstantiveDiff({ diffExitCode, untrackedPaths = [] } = {}) {
  if (diffExitCode === 0) return untrackedPaths.length > 0;
  return true;
}

/** Parses newline-separated `git ls-files --others` output into paths. */
export function parsePathLines(output) {
  return String(output || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Splits an allowlist config string ("src/, public/, test/") into normalized
 * POSIX directory prefixes ("src/", "public/", "test/").
 */
export function parseAllowlist(value) {
  const items = Array.isArray(value) ? value : String(value ?? '').split(',');
  const out = [];
  for (const raw of items) {
    let p = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!p) continue;
    if (p.endsWith('/')) p = p.slice(0, -1);
    if (!p) continue;
    out.push(`${p}/`);
  }
  return [...new Set(out)];
}
