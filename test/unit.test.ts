import { describe, expect, it } from 'vitest';
import { chunkText } from '../src/lib/chunker';
import { splitForWhatsApp } from '../src/lib/whatsapp';
import { checkFactClaims, checkGrounding, checkMoneyClaims, extractFacts } from '../src/lib/guardrail';
import { type ToolCall, parseToolArguments } from '../src/lib/llm';
import { resolveLlmConfig } from '../src/lib/tenants';
import type { Env, Tenant } from '../src/types';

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

  it.each(['15 ribu', 'Rp15rb', '0,015 juta', 'IDR 15000'])('normalizes %s', (reply) => {
    expect(checkMoneyClaims(reply, passage('Harga Rp 15.000')).ok).toBe(true);
  });

  it.each(['Rp 15', '2 juta', '1,5 jt', '15rb'])('blocks unsupported %s', (reply) => {
    expect(checkMoneyClaims(reply, passage('Hubungi agent')).ok).toBe(false);
  });

  it('does not treat a product code as evidence for a price', () => {
    expect(checkMoneyClaims('Rp 15000', passage('Kode produk 15000')).ok).toBe(false);
  });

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

describe('provider credential isolation', () => {
  const env = { LLM_API_KEY: 'platform-only', LLM_BASE_URL: 'https://platform.example/v1', DEFAULT_MODEL: 'pesat-flash' } as Env;

  it.each(['openai', 'deepseek', 'anthropic', 'custom'])('rejects %s without a tenant key', async (llm_provider) => {
    await expect(resolveLlmConfig(env, { llm_provider, model: 'test' } as Tenant)).rejects.toThrow('API key sendiri');
  });

  it('uses the configured platform URL rather than a stale tenant URL', async () => {
    const config = await resolveLlmConfig(env, { llm_provider: 'pesat', llm_base_url: 'https://old.example' } as Tenant);
    expect(config.baseUrl).toBe(env.LLM_BASE_URL);
    expect(config.apiKey).toBe('platform-only');
  });
});

describe('grounding gate for non-money facts', () => {
  const passage = (text: string) => [{ title: 'Dokumen', text, score: 0.9 }];

  it('accepts a duration that appears in the passages', () => {
    expect(checkFactClaims('Garansi resmi 1 tahun.', passage('Semua unit bergaransi 1 tahun.')).ok).toBe(true);
  });

  it('blocks a warranty period that was never written down', () => {
    const verdict = checkFactClaims('Garansi resmi 3 tahun.', passage('Semua unit bergaransi 1 tahun.'));
    expect(verdict.ok).toBe(false);
    expect(verdict.unsupported).toContain('3:tahun');
  });

  it('blocks an invented delivery time', () => {
    expect(checkFactClaims('Pengiriman 2 hari sampai.', passage('Area Surabaya dikirim setiap hari kerja.')).ok).toBe(false);
  });

  it('blocks a discount percentage the documents never offered', () => {
    const verdict = checkFactClaims('Ada diskon 20% minggu ini.', passage('Harga belum termasuk ongkir.'));
    expect(verdict.unsupported).toContain('20:persen');
  });

  it('treats the customer own numbers as fair to repeat', () => {
    const verdict = checkFactClaims(
      'Untuk 100 pax kami siapkan paket prasmanan.',
      passage('Paket prasmanan tersedia untuk acara kantor.'),
      'Saya butuh katering untuk 100 pax',
    );
    expect(verdict.ok).toBe(true);
  });

  it('normalises unit spellings and thousand separators', () => {
    expect(checkFactClaims('Berat 1.500 gram.', passage('Berat bersih 1.500 gr.')).ok).toBe(true);
    expect(checkFactClaims('Muat 50 orang.', passage('Kapasitas 50 pax.')).ok).toBe(true);
  });

  it('ignores prices here so the money gate stays the only judge of them', () => {
    expect(extractFacts('Harganya Rp 250.000 untuk 2 pcs').sort()).toEqual(['2:pcs']);
  });

  it('combines both gates in one verdict', () => {
    const verdict = checkGrounding('Harga Rp 99.000, garansi 5 tahun.', passage('Harga Rp 99.000, garansi 1 tahun.'));
    expect(verdict.ok).toBe(false);
    expect(verdict.unsupported).toContain('5:tahun');
  });
});
