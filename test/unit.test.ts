import { describe, expect, it } from 'vitest';
import { chunkText } from '../src/lib/chunker';
import { splitForWhatsApp } from '../src/lib/whatsapp';
import { checkMoneyClaims } from '../src/lib/guardrail';
import { type ToolCall, parseToolArguments } from '../src/lib/llm';

function toolCall(args: string): ToolCall {
  return { id: 'call_1', type: 'function', function: { name: 'capture_lead', arguments: args } };
}

describe('parseToolArguments', () => {
  it('parses a normal arguments payload', () => {
    expect(parseToolArguments(toolCall('{"name":"Budi","email":""}'))).toEqual({
      name: 'Budi',
      email: '',
    });
  });

  it('treats an empty arguments string as no arguments', () => {
    expect(parseToolArguments(toolCall(''))).toEqual({});
  });

  it('does not throw on malformed JSON from the model', () => {
    expect(parseToolArguments(toolCall('{"name": "Budi"'))).toEqual({});
  });

  it('rejects a non-object payload', () => {
    expect(parseToolArguments(toolCall('"just a string"'))).toEqual({});
  });
});

describe('chunkText', () => {
  it('keeps a short document as a single chunk', () => {
    const chunks = chunkText('Toko kami buka jam 9 pagi sampai 5 sore.');
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.ordinal).toBe(0);
  });

  it('returns nothing for whitespace-only input', () => {
    expect(chunkText('   \n\n  ')).toHaveLength(0);
  });

  it('splits a long document and numbers chunks in order', () => {
    const paragraph = 'Kebijakan pengembalian barang berlaku 14 hari. '.repeat(20);
    const chunks = chunkText([paragraph, paragraph, paragraph].join('\n\n'), 500, 100);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((c) => c.ordinal)).toEqual(chunks.map((_, i) => i));
  });

  it('hard-splits a single paragraph larger than the chunk size', () => {
    const chunks = chunkText('a'.repeat(2500), 500, 50);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.text.length).toBeLessThanOrEqual(500);
  });
});

describe('splitForWhatsApp', () => {
  it('leaves a normal reply untouched', () => {
    expect(splitForWhatsApp('Halo, ada yang bisa kami bantu?')).toEqual([
      'Halo, ada yang bisa kami bantu?',
    ]);
  });

  it('splits past the WhatsApp body limit without losing text', () => {
    const long = 'Paragraf informasi produk.\n\n'.repeat(400);
    const parts = splitForWhatsApp(long);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(3900);
    expect(parts.join(' ').replace(/\s+/g, '')).toBe(long.replace(/\s+/g, ''));
  });
});

describe('checkMoneyClaims', () => {
  const passage = (text: string) => [{ text, title: 'Harga', score: 0.9 }];

  it('allows an amount that appears in the passages', () => {
    const verdict = checkMoneyClaims(
      'Ongkir ke Malang Rp 15.000 ya kak.',
      passage('Ongkir ke Malang Rp 15.000, estimasi 1-2 hari.'),
    );
    expect(verdict.ok).toBe(true);
  });

  it('blocks an amount the passages never mention', () => {
    const verdict = checkMoneyClaims(
      'Harganya Rp 2.500.000 kak.',
      passage('Ongkir ke Malang Rp 15.000.'),
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.unsupported).toContain('2500000');
  });

  it('ignores separator style when comparing', () => {
    const verdict = checkMoneyClaims('Rp15,000', passage('ongkir Rp 15.000'));
    expect(verdict.ok).toBe(true);
  });

  it('passes a reply with no money in it', () => {
    expect(checkMoneyClaims('Halo, ada yang bisa dibantu?', passage('apa saja')).ok).toBe(true);
  });

  it('treats a bare amount followed by rupiah as a claim', () => {
    const verdict = checkMoneyClaims('sekitar 750.000 rupiah', passage('harga Rp 15.000'));
    expect(verdict.ok).toBe(false);
  });
});
