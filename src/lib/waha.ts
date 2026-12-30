import type { Env, Tenant } from '../types';
import { decryptSecret } from './crypto';
import { WhatsAppSendError, type WhatsAppClient, splitForWhatsApp } from './whatsapp';

/**
 * WAHA, the unofficial way in.
 *
 * The Cloud API needs a Meta app, a verified business and an approval that
 * can stall for weeks; WAHA drives a WhatsApp Web session instead, so a
 * client scans a QR code once and the number works. The trade is real: it is
 * not sanctioned by WhatsApp and a number can be banned for abuse, so it is
 * chosen per tenant and never forced on one.
 *
 * Everything above this file is unchanged. WAHA is wired in behind the same
 * WhatsAppClient interface, and the shapes the Cloud API understands —
 * interactive buttons, lists, images — are translated here into what a plain
 * WhatsApp Web session can actually deliver.
 */

export interface WahaConfig {
  baseUrl: string;
  session: string;
  apiKey: string | null;
}

/** WhatsApp Web addresses a person as 628...@c.us or <id>@lid. */
export function chatId(phone: string): string {
  const trimmed = String(phone).trim();
  if (trimmed.endsWith('@lid') || trimmed.endsWith('@c.us') || trimmed.endsWith('@s.whatsapp.net')) {
    return trimmed;
  }
  const digits = trimmed.replace(/[^0-9]/g, '');
  if (digits.length >= 15 && digits.startsWith('2')) {
    return `${digits}@lid`;
  }
  return `${digits}@c.us`;
}

/** The phone number behind a chat id, for the inbound direction. */
export function phoneFromChatId(id: string): string {
  const trimmed = String(id).trim();
  if (trimmed.endsWith('@lid')) {
    const digits = trimmed.split('@')[0]!.replace(/[^0-9]/g, '');
    return `${digits}@lid`;
  }
  return trimmed.split('@')[0]!.replace(/[^0-9]/g, '');
}

/**
 * Buttons do not exist in a plain WhatsApp Web session, so an interactive
 * message becomes its text plus a numbered list. resolveTypedChoice already
 * reads "2" back as the second option, so the interview still works.
 */
export function interactiveToText(message: Record<string, unknown>): string | null {
  const interactive = message.interactive as
    | { type?: string; body?: { text?: string }; action?: Record<string, any> }
    | undefined;
  if (!interactive) return null;

  const body = interactive.body?.text ?? '';
  if (interactive.type === 'cta_url') {
    const url = interactive.action?.parameters?.url;
    return url ? `${body}\n${url}` : body;
  }

  const titles: string[] = interactive.type === 'list'
    ? (interactive.action?.sections ?? []).flatMap((section: any) =>
        (section.rows ?? []).map((row: any) => String(row.title ?? '')))
    : (interactive.action?.buttons ?? []).map((button: any) => String(button.reply?.title ?? ''));

  const options = titles.filter(Boolean);
  if (!options.length) return body || null;
  const list = options.map((title, index) => `${index + 1}. ${title}`).join('\n');
  return `${body}\n\n${list}\n\nBalas dengan angka pilihan anda, atau tulis jawaban sendiri.`;
}

async function request(config: WahaConfig, path: string, payload: unknown, method = 'POST'): Promise<Response> {
  const base = config.baseUrl.replace(/\/+$/, '');
  try {
    return await fetch(`${base}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { 'X-Api-Key': config.apiKey } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    // Same rule as the Cloud API client: a timeout may land anyway, so the
    // caller must check before resending rather than duplicating a message.
    throw new WhatsAppSendError('Status kirim belum dapat dipastikan. Periksa sebelum mencoba lagi.', true);
  }
}

async function send(config: WahaConfig, path: string, payload: unknown): Promise<string | null> {
  const response = await request(config, path, payload);
  if (!response.ok) {
    throw new WhatsAppSendError(`WAHA menolak pesan (${response.status}): ${(await response.text()).slice(0, 300)}`, false);
  }
  const json = (await response.json().catch(() => null)) as Record<string, any> | null;
  const keyId = typeof json?.key?.id === 'string' ? json.key.id : null;
  const directId = typeof json?.id === 'string' ? json.id : null;
  const nestedId = (json?.id as { id?: string } | undefined)?.id ?? json?._data?.id?.id ?? null;
  const messageId = typeof json?.messageId === 'string' ? json.messageId : null;
  const id = directId ?? keyId ?? nestedId ?? messageId ?? (response.ok ? `waha_${Date.now()}` : null);
  return id;
}

export function createWahaClient(config: WahaConfig): WhatsAppClient {
  const session = config.session || 'default';

  return {
    async sendText(to, body) {
      let lastId: string | null = null;
      for (const chunk of splitForWhatsApp(body)) {
        lastId = await send(config, '/api/sendText', { session, chatId: chatId(to), text: chunk });
      }
      return lastId;
    },

    async sendTemplate(to, name, _languageCode, params) {
      // WhatsApp Web has no templates; the text is sent as an ordinary message,
      // which is allowed here because there is no 24-hour window to respect.
      const body = params.length ? `${name}: ${params.join(' ')}` : name;
      return this.sendText(to, body);
    },

    async sendPayload(to, message) {
      const target = chatId(to);
      if (message.type === 'image') {
        const image = (message.image ?? {}) as { link?: string; id?: string; caption?: string };
        const source = image.link ?? image.id ?? '';
        const file = source.startsWith('data:')
          ? { mimetype: source.slice(5, source.indexOf(';')), data: source.slice(source.indexOf(',') + 1), filename: 'image.jpg' }
          : { url: source, filename: 'image.jpg' };
        return send(config, '/api/sendImage', { session, chatId: target, file, caption: image.caption ?? '' });
      }
      const text = interactiveToText(message);
      if (text) return this.sendText(to, text);
      throw new WhatsAppSendError('Jenis pesan ini belum didukung WAHA.', false);
    },

    async markRead(waMessageId) {
      // Seen needs the chat, which the message id carries after the last underscore.
      const parts = String(waMessageId).split('_');
      const chat = parts.length > 1 ? parts[1]! : '';
      if (!chat) return;
      await request(config, '/api/sendSeen', { session, chatId: chat, messageId: waMessageId }).catch(() => null);
    },

    async react(to, waMessageId, emoji) {
      await request(config, '/api/reaction', { session, messageId: waMessageId, reaction: emoji }, 'PUT').catch(() => null);
    },

    async uploadMedia(bytes, mimeType) {
      // WAHA takes the bytes inline, so "upload" just encodes them and
      // sendPayload recognises the data URL it produces.
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return `data:${mimeType};base64,${btoa(binary)}`;
    },

    async startTyping(to) {
      await request(config, '/api/startTyping', { session, chatId: chatId(to) }).catch(() => null);
    },
  };
}

/** The WAHA settings stored on a tenant, or null when it uses the Cloud API. */
export async function wahaConfig(env: Env, tenant: Tenant): Promise<WahaConfig | null> {
  if (tenant.channel !== 'waha' || !tenant.waha_base_url) return null;
  return {
    baseUrl: tenant.waha_base_url,
    session: tenant.waha_session || 'default',
    apiKey: tenant.waha_key_enc ? await decryptSecret(tenant.waha_key_enc, env.ENCRYPTION_KEY) : null,
  };
}
