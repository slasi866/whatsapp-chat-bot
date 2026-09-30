import type { Env, Tenant } from '../types';
import { decryptSecret } from './crypto';
import { interactiveToText } from './waha';
import { WhatsAppSendError, type WhatsAppClient, splitForWhatsApp } from './whatsapp';

/**
 * Fonnte, an Indonesian WhatsApp gateway.
 *
 * The other unofficial routes need a machine of ours kept alive; Fonnte holds
 * the WhatsApp session on its own servers, so the Worker only makes an HTTP
 * call, exactly as it does for Meta. A client scans a QR code once in Fonnte's
 * dashboard and the number works the same day, with no Meta review.
 *
 * It is unofficial, so a number can be banned; that is a business decision
 * made per tenant, not something this file can soften.
 */

const ENDPOINT = 'https://api.fonnte.com/send';

/** Fonnte addresses a recipient by bare digits, with the country code. */
export function target(phone: string): string {
  const digits = phone.replace(/[^0-9]/g, '');
  return digits.startsWith('0') ? `62${digits.slice(1)}` : digits;
}

interface FonnteResponse {
  status?: boolean;
  detail?: string;
  id?: unknown;
  reason?: string;
}

async function post(token: string, payload: Record<string, unknown>): Promise<string | null> {
  let response: Response;
  try {
    response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    // As with the other channels: a timeout may still have been delivered, so
    // the caller checks rather than sending the customer a duplicate.
    throw new WhatsAppSendError('Status kirim belum dapat dipastikan. Periksa sebelum mencoba lagi.', true);
  }

  const json = (await response.json().catch(() => null)) as FonnteResponse | null;
  // Fonnte answers 200 even when it refuses, so the body decides, not the code.
  if (!response.ok || json?.status === false) {
    const reason = json?.reason ?? json?.detail ?? `HTTP ${response.status}`;
    throw new WhatsAppSendError(`Fonnte menolak pesan: ${String(reason).slice(0, 200)}`, false);
  }
  const id = Array.isArray(json?.id) ? json?.id[0] : json?.id;
  return id ? String(id) : null;
}

export function createFonnteClient(token: string): WhatsAppClient {
  return {
    async sendText(to, body) {
      let lastId: string | null = null;
      for (const chunk of splitForWhatsApp(body)) {
        lastId = await post(token, { target: target(to), message: chunk });
      }
      return lastId;
    },

    async sendTemplate(to, name, _languageCode, params) {
      // No template concept here, and no 24-hour window to respect either.
      return this.sendText(to, params.length ? `${name}: ${params.join(' ')}` : name);
    },

    async sendPayload(to, message) {
      if (message.type === 'image') {
        const image = (message.image ?? {}) as { link?: string; id?: string; caption?: string };
        const source = image.link ?? image.id ?? '';
        if (source.startsWith('data:')) {
          // Fonnte fetches media by URL; inline bytes have nowhere to live, so
          // the caption still goes out rather than the turn being lost.
          return image.caption ? this.sendText(to, image.caption) : null;
        }
        return post(token, { target: target(to), message: image.caption ?? '', url: source });
      }
      // Buttons exist only on the Cloud API; options travel as a numbered list.
      const text = interactiveToText(message);
      if (text) return this.sendText(to, text);
      throw new WhatsAppSendError('Jenis pesan ini belum didukung Fonnte.', false);
    },

    // Fonnte exposes neither read receipts nor reactions; the interview reads
    // the same either way, so these stay quiet instead of failing a turn.
    async markRead() {},
    async react() {},

    async uploadMedia(bytes, mimeType) {
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return `data:${mimeType};base64,${btoa(binary)}`;
    },
  };
}

/** The Fonnte token stored on a tenant, or null when it uses another channel. */
export async function fonnteToken(env: Env, tenant: Tenant): Promise<string | null> {
  if (tenant.channel !== 'fonnte' || !tenant.fonnte_token_enc) return null;
  return decryptSecret(tenant.fonnte_token_enc, env.ENCRYPTION_KEY);
}

/**
 * What Fonnte posts to our webhook. Field names are its own, and several are
 * sent as strings even when they mean booleans.
 */
export interface FonnteInbound {
  device?: string;
  sender?: string;
  message?: string;
  name?: string;
  url?: string;
  filename?: string;
  extension?: string;
  isgroup?: string | boolean;
  isforwarded?: string | boolean;
  id?: string;
}

/** Normalises one Fonnte webhook body, or null when it carries no message. */
export function readFonnteInbound(body: FonnteInbound | null): {
  from: string; text: string; name: string | null; mediaType: string | null; id: string;
} | null {
  if (!body?.sender) return null;
  // Group chats are out of scope: a bot answering every group message is a
  // fast way to get a number reported.
  if (String(body.isgroup) === 'true') return null;

  const from = target(body.sender);
  const text = String(body.message ?? '').trim();
  const mediaType = body.url ? (body.extension ? String(body.extension) : 'media') : null;
  if (!from || (!text && !mediaType)) return null;

  return {
    from,
    text: text || `[${mediaType}]`,
    name: body.name?.trim() || null,
    mediaType: text ? null : mediaType,
    // Fonnte does not always send an id, so one is derived that stays stable
    // for the same message and keeps the queue idempotent.
    id: body.id ? String(body.id) : `fonnte:${from}:${hash(text)}`,
  };
}

function hash(value: string): string {
  let result = 0;
  for (let index = 0; index < value.length; index++) {
    result = (result * 31 + value.charCodeAt(index)) | 0;
  }
  return Math.abs(result).toString(36);
}
