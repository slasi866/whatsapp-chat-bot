import type { RetrievedChunk } from '../types';

/**
 * Deterministic check on money figures in a reply.
 *
 * Prompt rules reduce invented facts but do not eliminate them, and the
 * research on production RAG is consistent that a scored gate before the
 * answer is returned is what closes the remaining gap. This is the narrow
 * version of that gate: a rupiah amount the bot states must appear in the
 * passages it was given.
 *
 * Scoped deliberately to currency rather than to every number. A quantity or a
 * warranty length being slightly loose is a nuisance; a wrong price is a
 * commitment the business has to honour or retract, which is the one class of
 * error worth blocking on.
 */

/** Rp 15.000, Rp15,000, 15.000 rupiah, IDR 15000 */
const MONEY = /(?:rp\.?\s*|idr\s*)([\d][\d.,]{2,})|([\d][\d.,]{2,})\s*(?:rupiah|ribu|juta)/gi;

/** Comparison ignores separators, so "15.000" and "15,000" and "15000" match. */
function digitsOnly(value: string): string {
  return value.replace(/[^\d]/g, '');
}

export function extractMoney(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(MONEY)) {
    const raw = match[1] ?? match[2];
    if (!raw) continue;
    const digits = digitsOnly(raw);
    // Two digits or fewer is not a price worth gating on.
    if (digits.length >= 3) found.add(digits);
  }
  return [...found];
}

export interface GuardrailVerdict {
  ok: boolean;
  /** Amounts the reply asserted that no passage supports. */
  unsupported: string[];
}

export function checkMoneyClaims(reply: string, chunks: RetrievedChunk[]): GuardrailVerdict {
  const claimed = extractMoney(reply);
  if (claimed.length === 0) return { ok: true, unsupported: [] };

  // Every digit run in the passages counts as support, not only the ones that
  // looked like currency there. A passage may write "15rb" where the reply
  // expands it, and blocking that would be a false positive.
  const supported = new Set<string>();
  for (const chunk of chunks) {
    for (const run of chunk.text.matchAll(/[\d][\d.,]*/g)) {
      const digits = digitsOnly(run[0]);
      if (digits.length >= 3) supported.add(digits);
    }
  }

  const unsupported = claimed.filter((amount) => !supported.has(amount));
  return { ok: unsupported.length === 0, unsupported };
}
