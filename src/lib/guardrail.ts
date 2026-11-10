import type { RetrievedChunk } from '../types';

// Rupiah notation and Indonesian shorthand, including small amounts.
const MONEY = /(?:\b(?:rp\.?|idr)\s*)(\d+(?:[.,]\d+)*)(?:\s*(ribu|rb|juta|jt|miliar))?|(\d+(?:[.,]\d+)*)\s*(rupiah|ribu|rb|juta|jt|miliar)\b/gi;

function normalizeAmount(raw: string, unit: string): string {
  const multiplier = /^(ribu|rb)$/i.test(unit) ? 1_000
    : /^(juta|jt)$/i.test(unit) ? 1_000_000
    : /^miliar$/i.test(unit) ? 1_000_000_000 : 1;
  const normalized = multiplier > 1
    ? raw.replace(',', '.')
    : raw.replace(/[.,](?=\d{3}(?:[.,]|$))/g, '').replace(',', '.');
  return String(Math.round(Number(normalized) * multiplier * 100) / 100);
}

export function extractMoney(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(MONEY)) {
    const raw = match[1] ?? match[3];
    if (!raw) continue;
    const amount = normalizeAmount(raw, match[2] ?? match[4] ?? '');
    if (Number.isFinite(Number(amount))) found.add(amount);
  }
  // Bare prices occur frequently in chat: "harganya 999.000", "ongkir 15000".
  const bare = /\b(?:harga(?:nya)?|price|biaya|ongkir|total|bayar|cost|diskon|discount)\s*(?:(?:adalah|is|sebesar|cuma|hanya|jadi|sekitar|:|=)\s*)*(\d+(?:[.,]\d+)*)(?:\s*(ribu|rb|juta|jt|miliar|rupiah))?\b/gi;
  for (const match of text.matchAll(bare)) {
    const raw = match[1];
    if (raw) found.add(normalizeAmount(raw, match[2] ?? ''));
  }
  // Grouped thousands without a currency marker are treated conservatively.
  for (const match of text.replace(MONEY, ' ').matchAll(/\b\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?\b/g)) {
    found.add(normalizeAmount(match[0], ''));
  }
  return [...found];
}

export interface GuardrailVerdict {
  ok: boolean;
  unsupported: string[];
}

const STOP = new Set('harga harganya price biaya cost produk product paket model item rp idr rupiah ribu rb juta jt adalah is the a an untuk for dari mulai hanya saja cuma tersedia total dan atau dengan sebesar ini itu bisa kami anda ya harga tersebut'.split(' '));
function words(text: string): string[] {
  return [...new Set(text.toLowerCase().replace(MONEY, ' ').replace(/[\d.,]+/g, ' ').match(/[\p{L}][\p{L}\p{N}-]*/gu) ?? [])]
    .filter((word) => !STOP.has(word) && word.length > 1);
}
function statements(text: string): string[] {
  return text.split(/\n|;|\/|[.!?](?=\s+[A-Za-z])|,\s*(?=[\p{L}])|\s+(?:dan|and)\s+(?=[\p{L}])/u).filter(Boolean);
}

/** Conservative product/amount binding. It is a quality gate, not a proof of all factual claims. */
export function checkMoneyClaims(reply: string, chunks: RetrievedChunk[]): GuardrailVerdict {
  const supported = new Set(chunks.flatMap((chunk) => extractMoney(chunk.text)));
  const unsupported = extractMoney(reply).filter((amount) => !supported.has(amount));
  const sources = chunks.flatMap((chunk) => statements(chunk.text));
  const sourceWords = new Set(sources.flatMap(words));
  for (const sentence of statements(reply)) {
    const amounts = extractMoney(sentence);
    if (!amounts.length) continue;
    const anchors = words(sentence).filter((word) => sourceWords.has(word));
    for (const amount of amounts) {
      const matching = sources.filter((source) => extractMoney(source).includes(amount));
      if (matching.length) {
        const sourceHasMatch = matching.some((source) => {
          const sWords = words(source);
          return sWords.some((w) => anchors.includes(w));
        });
        if (!sourceHasMatch && anchors.length) {
          unsupported.push(`produk/harga:${amount}`);
        } else if (!anchors.length && supported.size > 1) {
          unsupported.push(`harga-tanpa-produk:${amount}`);
        }
      }
    }
  }
  return { ok: unsupported.length === 0, unsupported };
}

/* ------------------------------------------------------------------------ *
 * Non-money facts.
 *
 * The money gate above stops invented prices, which used to leave everything
 * else unguarded: a warranty period, a delivery time, a discount percentage or
 * a stock count could all be produced from nowhere and sound perfectly
 * reasonable. Those are the claims a customer acts on, so they are checked the
 * same mechanical way -- every number that carries a unit must appear, with
 * that unit, in the retrieved passages.
 *
 * Numbers the customer supplied are treated as supported: echoing "paket 100
 * pax" back to the person who just said it is not a fabrication.
 * ------------------------------------------------------------------------ */

/** Units normalised to one spelling so "gr" and "gram" compare equal. */
const UNIT_ALIASES: Record<string, string> = {
  pc: 'pcs', pcs: 'pcs', buah: 'pcs', unit: 'pcs', item: 'pcs', biji: 'pcs',
  gr: 'gram', gram: 'gram', kg: 'kg', kilo: 'kg', kilogram: 'kg',
  ltr: 'liter', liter: 'liter', ml: 'ml',
  m: 'meter', meter: 'meter', cm: 'cm', mm: 'mm', km: 'km',
  inci: 'inch', inch: 'inch', inchi: 'inch',
  menit: 'menit', jam: 'jam', hari: 'hari', minggu: 'minggu', bulan: 'bulan', tahun: 'tahun',
  porsi: 'porsi', pax: 'pax', orang: 'pax', slot: 'slot', watt: 'watt', kwh: 'kwh',
};

const UNIT_PATTERN = Object.keys(UNIT_ALIASES).sort((a, b) => b.length - a.length).join('|');
// Escapes are doubled because this is a string, not a regex literal: inside a
// template literal `\b` would be a backspace and `\d` just the letter d.
const NUMBER_WITH_UNIT = new RegExp(`\\b(\\d+(?:[.,]\\d+)*)\\s*(${UNIT_PATTERN})\\b`, 'gi');
// No trailing \b: "%" is not a word character, so requiring a boundary after
// it would miss "diskon 20% minggu ini".
const PERCENT = /\b(\d+(?:[.,]\d+)?)\s*(?:%|persen\b|percent\b)/gi;

function numeric(raw: string): string {
  // 1.500 is fifteen hundred in Indonesian notation; 1,5 is one and a half.
  const cleaned = raw.replace(/[.,](?=\d{3}(?:[.,]|$))/g, '').replace(',', '.');
  const value = Number(cleaned);
  return Number.isFinite(value) ? String(value) : raw;
}

/** Facts as comparable tokens, e.g. `3:tahun`, `20:persen`, `15:pcs`. */
export function extractFacts(text: string): string[] {
  const found = new Set<string>();
  // Money is handled by its own, more careful gate; skip it here so a price is
  // not double-reported as an unsupported quantity.
  const withoutMoney = text.replace(MONEY, ' ');

  for (const match of withoutMoney.matchAll(NUMBER_WITH_UNIT)) {
    const [, amount, rawUnit] = match;
    if (!amount || !rawUnit) continue;
    const unit = UNIT_ALIASES[rawUnit.toLowerCase()];
    if (unit) found.add(`${numeric(amount)}:${unit}`);
  }
  for (const match of withoutMoney.matchAll(PERCENT)) {
    const [, amount] = match;
    if (amount) found.add(`${numeric(amount)}:persen`);
  }
  return [...found];
}

/**
 * @param reply what the model wants to send
 * @param chunks the passages it was given
 * @param customerText the message being answered, whose own numbers are fair
 *        to repeat back
 */
export function checkFactClaims(
  reply: string,
  chunks: RetrievedChunk[],
  customerText = '',
): GuardrailVerdict {
  const supported = new Set([
    ...chunks.flatMap((chunk) => extractFacts(chunk.text)),
    ...extractFacts(customerText),
  ]);
  const unsupported = extractFacts(reply).filter((fact) => !supported.has(fact));
  return { ok: unsupported.length === 0, unsupported };
}

/** Both gates in one verdict, which is what the reply path actually needs. */
export function checkGrounding(
  reply: string,
  chunks: RetrievedChunk[],
  customerText = '',
): GuardrailVerdict {
  const money = checkMoneyClaims(reply, chunks);
  const facts = checkFactClaims(reply, chunks, customerText);
  return { ok: money.ok && facts.ok, unsupported: [...money.unsupported, ...facts.unsupported] };
}
