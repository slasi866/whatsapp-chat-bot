import { describe, expect, it } from 'vitest';
import {
  ADVISOR_SYSTEM_PROMPT, MAX_QUESTIONS, buildAdvisorMessages, buildChoicePayload, detectBrand, interviewAnswers,
  parseAdvisorOutput, resolveChoice, resolveTypedChoice, toWhatsAppFormatting, turnInstruction,
} from '../src/lib/advisor';

type Interactive = { interactive: { type: string; action: Record<string, any> } };

describe('parseAdvisorOutput', () => {
  it('splits text from the CHOICE, IMAGE and BRAND tags', () => {
    const parsed = parseAdvisorOutput(
      'Menarik! Berapa omzet *Kopi Senja* per bulan?\n[CHOICE:< 50 Jt|50-200 Jt|> 200 Jt|Lainnya]\n[IMAGE:pemilik Kopi Senja frustrasi]\n[BRAND:Kopi Senja]',
    );
    expect(parsed.text).toBe('Menarik! Berapa omzet *Kopi Senja* per bulan?');
    expect(parsed.choices).toEqual(['< 50 Jt', '50-200 Jt', '> 200 Jt', 'Lainnya']);
    expect(parsed.imagePrompt).toBe('pemilik Kopi Senja frustrasi');
    expect(parsed.brand).toBe('Kopi Senja');
  });

  it('always keeps Lainnya last and drops duplicates', () => {
    expect(parseAdvisorOutput('Q? [CHOICE:Lainnya|A|a|B]').choices).toEqual(['A', 'B', 'Lainnya']);
  });

  it('returns no choices when the model sent none', () => {
    const parsed = parseAdvisorOutput('Rekap diagnosa. [IMAGE:before after]');
    expect(parsed.choices).toEqual([]);
    expect(parsed.text).toBe('Rekap diagnosa.');
  });

  it('caps options at the ten rows a WhatsApp list allows', () => {
    const many = Array.from({ length: 14 }, (_, index) => `Opsi ${index}`).join('|');
    const choices = parseAdvisorOutput(`Q? [CHOICE:${many}]`).choices;
    expect(choices).toHaveLength(10);
    expect(choices.at(-1)).toBe('Lainnya');
  });
});

describe('toWhatsAppFormatting', () => {
  it('converts markdown bold and turns headings into bold lines', () => {
    expect(toWhatsAppFormatting('## Rekap\n**Bottleneck** utama')).toBe('*Rekap*\n*Bottleneck* utama');
  });

  it('does not double the asterisks of a bold heading', () => {
    expect(toWhatsAppFormatting('## **Rekap Diagnosa**')).toBe('*Rekap Diagnosa*');
  });
});

describe('buildChoicePayload', () => {
  it('uses reply buttons for up to three short options', () => {
    const payload = buildChoicePayload('Pilih', ['Ya', 'Tidak', 'Lainnya'], 2) as Interactive;
    expect(payload.interactive.type).toBe('button');
    expect(payload.interactive.action.buttons.map((b: any) => b.reply.id)).toEqual(['adv:2:0', 'adv:2:1', 'adv:2:2']);
  });

  it('falls back to a list for more than three options', () => {
    const payload = buildChoicePayload('Pilih', ['A', 'B', 'C', 'Lainnya'], 1) as Interactive;
    expect(payload.interactive.type).toBe('list');
  });

  it('falls back to a list when a title exceeds the 20-character button limit', () => {
    const payload = buildChoicePayload('Pilih', ['Pencatatan stok manual', 'B', 'Lainnya'], 1) as Interactive;
    expect(payload.interactive.type).toBe('list');
    for (const row of payload.interactive.action.sections[0].rows) expect(row.title.length).toBeLessThanOrEqual(24);
  });
});

describe('resolveChoice', () => {
  const choices = ['Di bawah 500 Jt', '500 Jt - 2 M', 'Lainnya'];
  it('maps a tap back to the full option text', () => {
    expect(resolveChoice('adv:3:1', 3, choices)).toBe('500 Jt - 2 M');
  });
  it('ignores a stale tap from an earlier question', () => {
    expect(resolveChoice('adv:2:1', 3, choices)).toBeNull();
  });
  it('ignores ids that are not advisor replies', () => {
    expect(resolveChoice(undefined, 3, choices)).toBeNull();
    expect(resolveChoice('btn_1', 3, choices)).toBeNull();
  });
});

describe('turnInstruction', () => {
  it('asks a numbered question while under the limit', () => {
    expect(turnInstruction(1)).toContain('Giliran ke-1');
    expect(turnInstruction(4)).toContain('jawab tajam sesuai konteks');
  });
  it('stops asking once five questions are answered', () => {
    const final = turnInstruction(MAX_QUESTIONS + 1);
    expect(final).toContain('rekomendasi solusi');
    expect(final).not.toContain('Giliran ke-');
  });
});

describe('system prompt', () => {
  it('sends the prompt from the specification first', () => {
    const [system] = buildAdvisorMessages([], 'halo', 1, null);
    expect(system!.content.startsWith(ADVISOR_SYSTEM_PROMPT)).toBe(true);
    expect(ADVISOR_SYSTEM_PROMPT).toContain('OPTIMASI SKIMMER READER');
  });
});

describe('detectBrand', () => {
  it('finds a legal form, domain, url, social handle, or fallback name on turn 2', () => {
    expect(detectBrand('saya punya PT Maju Jaya di Surabaya')).toBe('PT Maju Jaya');
    expect(detectBrand('cek aja kopisenja.id')).toBe('kopisenja.id');
    expect(detectBrand('JDP.team')).toBe('JDP.team');
    expect(detectBrand('website kami https://kopisenja.com/menu')).toBe('https://kopisenja.com/menu');
    expect(detectBrand('ig kami @kopisenja.id')).toBe('@kopisenja.id');
    expect(detectBrand('Kopi Senja Nusantara', true)).toBe('Kopi Senja Nusantara');
  });
  it('returns null for plain answers', () => {
    expect(detectBrand('omzet saya sekitar 100 juta')).toBeNull();
  });
});

describe('interviewAnswers', () => {
  it('pairs each question with the answer that followed it', () => {
    const pairs = interviewAnswers([
      { role: 'user', content: 'halo' },
      { role: 'assistant', content: 'Q1' },
      { role: 'user', content: 'A1' },
      { role: 'assistant', content: 'Q2' },
    ]);
    expect(pairs).toEqual([{ question: 'Q1', answer: 'A1' }]);
  });
});

describe('resolveTypedChoice', () => {
  const choices = ['Operasional harian', 'Marketing & leads', 'Lainnya'];

  it('maps a typed number to the option at that position', () => {
    expect(resolveTypedChoice('2', choices)).toBe('Marketing & leads');
    expect(resolveTypedChoice('3.', choices)).toBe('Lainnya');
  });

  it('maps an option typed out in full, ignoring case', () => {
    expect(resolveTypedChoice('marketing & leads', choices)).toBe('Marketing & leads');
  });

  it('leaves a real answer alone', () => {
    expect(resolveTypedChoice('pesanan WA sering kelewat', choices)).toBeNull();
    expect(resolveTypedChoice('9', choices)).toBeNull();
  });
});
