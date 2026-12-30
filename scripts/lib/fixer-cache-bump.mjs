// Generic PWA cache-bump helper for the AI fixer runner.
//
// OPTIONAL — only needed if your app uses a service-worker cache version
// convention like the JDP app:
//   - `public/sw.js` declares `const CACHE_VERSION = 'your-app-shell-vNN';`
//   - assets are referenced with `?v=NN` tokens matching CACHE_VERSION
//   - `const SHELL_FILES = [...]` lists files the service worker pre-caches
//
// When the LLM changes a file under `public/`, every token must be bumped
// together so users actually receive the new files. Projects that do not use
// this convention can leave CACHE_BUMP_CMD empty in fixer.config.json and
// ignore this module entirely.
//
// Kept dependency-free and filesystem-root-parameterised so it can be unit
// tested against temp fixtures without touching the real public/ tree.

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_CACHE_PREFIX = 'your-app-shell-v';
export const DEFAULT_CACHE_VERSION_RE = /const CACHE_VERSION = ['"]([a-z0-9-]+-v)(\d+)['"]/;

/**
 * Builds the CACHE_VERSION regex for a custom prefix (or the generic one).
 * `prefix` is everything before the number, e.g. "your-app-shell-v".
 */
export function cacheVersionRe(prefix = '') {
  const clean = String(prefix || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!clean) return DEFAULT_CACHE_VERSION_RE;
  return new RegExp(`const CACHE_VERSION = ['"](${clean})(\\d+)['"]`);
}

/** Returns true when a changed path should trigger the PWA cache bump. */
export function isBumpTrigger(relPath, publicRoot = 'public/') {
  const p = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const root = String(publicRoot || 'public/').replace(/\\/g, '/').replace(/\/+$/, '') + '/';
  if (!p.startsWith(root)) return false;
  if (p.startsWith(`${root}vendor/`)) return false;
  // sw.js is bumped by this helper, not a trigger on its own.
  if (p === `${root}sw.js`) return false;
  return true;
}

/** Reads the numeric cache version from sw.js content (null if absent). */
export function readCacheVersion(swText, prefix = '') {
  const m = cacheVersionRe(prefix).exec(String(swText || ''));
  if (!m) return null;
  const n = Number.parseInt(m[2], 10);
  return Number.isInteger(n) ? n : null;
}

/** Lists every file under the public root (relative POSIX paths), excluding vendor/. */
export function listPublicFiles(root, publicDir = 'public') {
  const out = [];
  const base = join(root, publicDir);
  const publicRoot = String(publicDir || 'public').replace(/\\/g, '/').replace(/\/+$/, '');
  function walk(dir, rel) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (childRel === 'vendor') continue;
        walk(join(dir, entry.name), childRel);
      } else if (entry.isFile()) {
        out.push(`${publicRoot}/${childRel}`);
      }
    }
  }
  walk(base, '');
  return out;
}

/** Lists every *.mjs test file under test/ (relative POSIX paths). */
export function listTestFiles(root, testDir = 'test') {
  const out = [];
  const testRoot = String(testDir || 'test').replace(/\\/g, '/').replace(/\/+$/, '');
  function walk(dir, rel) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), childRel);
      else if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(`${testRoot}/${childRel}`);
    }
  }
  walk(join(root, testRoot), '');
  return out;
}

/** Returns the set of numeric `?v=N` token values found in a text. */
export function versionTokensIn(text) {
  const found = new Set();
  const re = /\?v=(\d+)(?!\d)/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    found.add(Number.parseInt(m[1], 10));
  }
  return found;
}

/**
 * Adds newly created public/modules/*.js files to SHELL_FILES in sw.js.
 * Returns { text, added } where added is the list of `/app/...` entries inserted.
 * `entryPrefix` is the URL prefix used by your service worker (e.g. `/app/`).
 */
export function addNewModulesToShellFiles(swText, addedPaths, { publicDir = 'public', moduleDir = 'modules', entryPrefix = '/app/' } = {}) {
  const source = String(swText || '');
  const match = /const SHELL_FILES = \[([\s\S]*?)\];/.exec(source);
  if (!match) return { text: source, added: [] };
  const body = match[1];
  const existing = new Set([...body.matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const candidates = [];
  const publicRoot = String(publicDir || 'public').replace(/\\/g, '/').replace(/\/+$/, '');
  const moduleRoot = `${publicRoot}/${moduleDir}/`;
  const prefix = String(entryPrefix || '/app/').replace(/\/+$/, '');
  for (const raw of addedPaths || []) {
    const p = String(raw || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!p.startsWith(moduleRoot) || !p.endsWith('.js')) continue;
    const entry = `${prefix}/${p.slice(publicRoot.length + 1)}`;
    if (existing.has(entry)) continue;
    if (!candidates.includes(entry)) candidates.push(entry);
  }
  if (candidates.length === 0) return { text: source, added: [] };

  // Insert after the last module entry so the list stays grouped.
  const lines = body.split('\n');
  let insertAt = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes(`'${prefix}/${moduleDir}/`)) insertAt = i;
  }
  if (insertAt === -1) {
    // No module entries yet: insert before the closing line (last non-empty line).
    insertAt = lines.length - 1;
    while (insertAt > 0 && lines[insertAt].trim() === '') insertAt -= 1;
  }
  const indent = (/^\s*/.exec(lines[insertAt] || '') || ['  '])[0] || '  ';
  const inserted = candidates.map((entry) => `${indent}'${entry}',`);
  lines.splice(insertAt + 1, 0, ...inserted);
  const newBody = lines.join('\n');
  const text = source.replace(match[0], `const SHELL_FILES = [${newBody}];`);
  return { text, added: candidates };
}

/**
 * Bumps the PWA cache version when the LLM changed files under public/.
 *
 * Skips (returns { bumped: false, skipped: true, reason }) when:
 *  - no changed path is under public/ (excluding vendor/ and sw.js), or
 *  - CACHE_VERSION already differs from `originalVersion` (LLM bumped it), or
 *  - any public file already carries a `?v=` token different from the current
 *    CACHE_VERSION (LLM touched version tokens itself).
 *
 * On bump: increments CACHE_VERSION vN -> v(N+1), rewrites `?v=N` across
 * public/ (excluding vendor/) and test/**\/*.mjs, rewrites the version tag in
 * tests, and appends new public/modules/*.js files to SHELL_FILES.
 */
export function applyCacheBump({
  root,
  changedPaths = [],
  addedPaths = [],
  originalVersion = null,
  publicDir = 'public',
  testDir = 'test',
  swFile = 'sw.js',
  cachePrefix = '',
  moduleDir = 'modules',
  entryPrefix = '/app/',
}) {
  const publicRoot = String(publicDir || 'public').replace(/\\/g, '/').replace(/\/+$/, '');
  const triggers = [...changedPaths, ...addedPaths].filter((p) => isBumpTrigger(p, `${publicRoot}/`));
  if (triggers.length === 0) {
    return { bumped: false, skipped: false, reason: 'tidak ada perubahan public/' };
  }
  const swRel = `${publicRoot}/${String(swFile || 'sw.js').replace(/^\/+/, '')}`;
  const swAbs = join(root, ...swRel.split('/'));
  let swText;
  try {
    swText = readFileSync(swAbs, 'utf8');
  } catch {
    return { bumped: false, skipped: true, reason: `${swRel} tidak ditemukan` };
  }
  const current = readCacheVersion(swText, cachePrefix);
  if (current === null) {
    return { bumped: false, skipped: true, reason: `CACHE_VERSION tidak ditemukan di ${swRel}` };
  }
  if (originalVersion !== null && originalVersion !== undefined && current !== originalVersion) {
    return {
      bumped: false,
      skipped: true,
      reason: `CACHE_VERSION sudah diubah LLM (v${originalVersion} -> v${current})`,
    };
  }
  const publicFiles = listPublicFiles(root, publicRoot);
  for (const rel of publicFiles) {
    let text;
    try {
      text = readFileSync(join(root, rel), 'utf8');
    } catch {
      continue;
    }
    const tokens = versionTokensIn(text);
    for (const token of tokens) {
      if (token !== current) {
        return {
          bumped: false,
          skipped: true,
          reason: `token ?v=${token} di ${rel} sudah diubah LLM (CACHE_VERSION v${current})`,
        };
      }
    }
  }

  const from = current;
  const to = current + 1;
  const files = [];
  const backups = [];
  const vTokenRe = new RegExp(`\\?v=${from}(?!\\d)`, 'g');
  const prefixClean = String(cachePrefix || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tagRe = prefixClean
    ? new RegExp(`(${prefixClean})${from}(?![\\d])`, 'g')
    : new RegExp(`(-v)${from}(?!\\d)`, 'g');
  const addedShellEntries = [];

  const writeWithBackup = (rel, before, after) => {
    backups.push({ rel, content: before });
    writeFileSync(join(root, ...rel.split('/')), after, 'utf8');
    files.push(rel);
  };

  for (const rel of publicFiles) {
    const abs = join(root, rel);
    let text;
    try {
      text = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    let next = text.replace(vTokenRe, `?v=${to}`);
    if (rel === swRel) {
      next = next.replace(tagRe, `$1${to}`);
      const shell = addNewModulesToShellFiles(next, addedPaths, { publicDir: publicRoot, moduleDir, entryPrefix });
      next = shell.text;
      addedShellEntries.push(...shell.added);
    }
    if (next !== text) writeWithBackup(rel, text, next);
  }

  for (const rel of listTestFiles(root, testDir)) {
    const abs = join(root, rel);
    let text;
    try {
      text = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const next = text
      .replace(vTokenRe, `?v=${to}`)
      .replace(tagRe, `$1${to}`);
    if (next !== text) writeWithBackup(rel, text, next);
  }

  return { bumped: true, skipped: false, from, to, files, addedShellEntries, backups };
}

/** Restores files captured in `backups` (used when post-bump tests fail). */
export function restoreCacheBump(root, backups) {
  for (const item of backups || []) {
    try {
      writeFileSync(join(root, ...String(item.rel).split('/')), item.content, 'utf8');
    } catch {
      /* best effort */
    }
  }
}
