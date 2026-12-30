import type { Env } from '../types';
import { nowSeconds } from './ids';

/**
 * Outbound notifications for the platform owner.
 *
 * Workers cannot send email without a third-party provider and its API key, so
 * the platform instead posts an event to a webhook URL the owner configures:
 * a Slack or Discord incoming webhook, an n8n or Zapier hook, or a WhatsApp
 * relay. Nothing here is on a request's critical path -- every failure is
 * logged and swallowed, because a missed notification must never fail a
 * customer's signup or an agent's handover.
 */

export const NOTIFY_WEBHOOK_KEY = 'notify_webhook';
/** Resend credentials, stored the same way as any other platform setting. */
export const NOTIFY_EMAIL_KEY = 'notify_email_key';
export const NOTIFY_EMAIL_FROM = 'notify_email_from';
export const NOTIFY_EMAIL_TO = 'notify_email_to';

export type PlatformEvent = 'beta_request' | 'handover' | 'quota_exhausted' | 'waha_offline';

const TITLES: Record<PlatformEvent, string> = {
  beta_request: 'Permintaan beta baru',
  handover: 'Percakapan menunggu agent',
  quota_exhausted: 'Kuota tenant habis',
  waha_offline: 'Sesi WhatsApp WAHA terputus',
};

async function settings(env: Env): Promise<Map<string, string>> {
  if (!env.DB) return new Map();
  try {
    const rows = await env.DB.prepare(
      'SELECT key, value FROM platform_settings WHERE key IN (?, ?, ?, ?)',
    )
      .bind(NOTIFY_WEBHOOK_KEY, NOTIFY_EMAIL_KEY, NOTIFY_EMAIL_FROM, NOTIFY_EMAIL_TO)
      .all<{ key: string; value: string | null }>();
    return new Map((rows.results ?? []).filter((row) => row.value).map((row) => [row.key, row.value as string]));
  } catch (error) {
    console.error('notify settings unavailable', error);
    return new Map();
  }
}

/**
 * Email through Resend.
 *
 * Workers cannot open an SMTP socket, so email needs a provider with an HTTP
 * API. Resend was chosen because a working setup is one key and one verified
 * sender domain. Nothing is sent until an admin saves that key, and a failure
 * here is logged rather than raised.
 */
async function sendEmail(
  env: Env,
  config: Map<string, string>,
  subject: string,
  body: string,
): Promise<void> {
  const key = config.get(NOTIFY_EMAIL_KEY);
  const from = config.get(NOTIFY_EMAIL_FROM);
  const to = config.get(NOTIFY_EMAIL_TO);
  if (!key || !from || !to) return;

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from,
        to: to.split(',').map((address) => address.trim()).filter(Boolean),
        subject,
        text: body,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      console.error(`notify email rejected status=${response.status} ${(await response.text()).slice(0, 200)}`);
    }
  } catch (error) {
    console.error('notify email failed', error);
  }
}

/**
 * Posts one event. The body carries both a plain `text` line, which is what
 * Slack-shaped receivers render, and the structured event for anything else.
 */
export async function notifyPlatform(
  env: Env,
  event: PlatformEvent,
  detail: Record<string, unknown>,
): Promise<void> {
  const config = await settings(env);
  const url = config.get(NOTIFY_WEBHOOK_KEY);

  const summary = Object.entries(detail)
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([key, value]) => `${key}: ${String(value)}`)
    .join(' · ');

  // Both channels are optional and independent; whichever is configured fires.
  await sendEmail(env, config, `[Sapa] ${TITLES[event]}`, `${TITLES[event]}

${summary}`);

  if (!url) return;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: `[Sapa] ${TITLES[event]} — ${summary}`,
        event,
        detail,
        at: nowSeconds(),
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) console.error(`notify webhook rejected event=${event} status=${response.status}`);
  } catch (error) {
    console.error(`notify webhook failed event=${event}`, error);
  }
}
