import { describe, expect, it } from 'vitest';
import { chatId, interactiveToText, phoneFromChatId } from '../src/lib/waha';

describe('chat ids', () => {
  it('turns a phone number into a WhatsApp Web address', () => {
    expect(chatId('6281389623746')).toBe('6281389623746@c.us');
    expect(chatId('+62 813-8962-3746')).toBe('6281389623746@c.us');
  });

  it('preserves and recognizes WhatsApp LID addresses', () => {
    expect(chatId('266017607553108@lid')).toBe('266017607553108@lid');
    expect(chatId('266017607553108')).toBe('266017607553108@lid');
  });

  it('reads the number back out of one', () => {
    expect(phoneFromChatId('6281389623746@c.us')).toBe('6281389623746');
    expect(phoneFromChatId('6281389623746')).toBe('6281389623746');
    expect(phoneFromChatId('266017607553108@lid')).toBe('266017607553108@lid');
  });
});

describe('interactiveToText', () => {
  const buttons = {
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: 'Bagian mana yang paling bikin frustrasi?' },
      action: {
        buttons: [
          { type: 'reply', reply: { id: 'adv:1:0', title: 'Order WA kelewat' } },
          { type: 'reply', reply: { id: 'adv:1:1', title: 'Jam sepi' } },
          { type: 'reply', reply: { id: 'adv:1:2', title: 'Lainnya' } },
        ],
      },
    },
  };

  it('turns buttons into a numbered list the customer can answer with "2"', () => {
    const text = interactiveToText(buttons)!;
    expect(text).toContain('Bagian mana yang paling bikin frustrasi?');
    expect(text).toContain('1. Order WA kelewat');
    expect(text).toContain('2. Jam sepi');
    expect(text).toContain('3. Lainnya');
    expect(text).toContain('Balas dengan angka');
  });

  it('turns a list message into the same shape', () => {
    const text = interactiveToText({
      type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: 'Berapa omzet per bulan?' },
        action: { sections: [{ rows: [{ title: 'Di bawah 500 Jt' }, { title: '500 Jt - 2 M' }] }] },
      },
    })!;
    expect(text).toContain('1. Di bawah 500 Jt');
    expect(text).toContain('2. 500 Jt - 2 M');
  });

  it('keeps a link button as text plus its URL, since WAHA has no buttons', () => {
    const text = interactiveToText({
      type: 'interactive',
      interactive: {
        type: 'cta_url',
        body: { text: 'Buka proposal lengkap' },
        action: { name: 'cta_url', parameters: { url: 'https://pesat.ai/advisor?sid=abc' } },
      },
    })!;
    expect(text).toBe('Buka proposal lengkap\nhttps://pesat.ai/advisor?sid=abc');
  });

  it('returns null for a payload that carries no interactive part', () => {
    expect(interactiveToText({ type: 'image', image: { link: 'https://x/y.jpg' } })).toBeNull();
  });
});
