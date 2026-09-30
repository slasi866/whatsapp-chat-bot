import { describe, expect, it } from 'vitest';
import { readFonnteInbound, target } from '../src/lib/fonnte';

describe('target', () => {
  it('normalises Indonesian numbers to the form Fonnte expects', () => {
    expect(target('08123456789')).toBe('628123456789');
    expect(target('+62 812-3456-789')).toBe('628123456789');
    expect(target('628123456789')).toBe('628123456789');
  });
});

describe('readFonnteInbound', () => {
  it('reads a plain text message', () => {
    const message = readFonnteInbound({ sender: '628123456789', message: ' halo ', name: 'Andi' })!;
    expect(message.from).toBe('628123456789');
    expect(message.text).toBe('halo');
    expect(message.name).toBe('Andi');
    expect(message.mediaType).toBeNull();
  });

  it('marks an attachment so the bot can ask for text instead', () => {
    const message = readFonnteInbound({ sender: '08123456789', message: '', url: 'https://x/y.jpg', extension: 'jpg' })!;
    expect(message.text).toBe('[jpg]');
    expect(message.mediaType).toBe('jpg');
  });

  it('ignores group chats, which a bot must not answer', () => {
    expect(readFonnteInbound({ sender: '628123456789', message: 'halo', isgroup: 'true' })).toBeNull();
  });

  it('ignores a body with nothing to answer', () => {
    expect(readFonnteInbound(null)).toBeNull();
    expect(readFonnteInbound({ sender: '628123456789', message: '   ' })).toBeNull();
  });

  it('derives a stable id when Fonnte sends none, so a retry is not a new message', () => {
    const first = readFonnteInbound({ sender: '628123456789', message: 'halo' })!;
    const again = readFonnteInbound({ sender: '628123456789', message: 'halo' })!;
    expect(first.id).toBe(again.id);
    expect(readFonnteInbound({ sender: '628123456789', message: 'apa kabar' })!.id).not.toBe(first.id);
  });
});
