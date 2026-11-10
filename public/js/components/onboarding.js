import { h, mount } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { go, tenantPath } from '../core/router.js';
import { badge, button, card, cardBody, cardHead, notice } from './ui.js';

/**
 * The path from a fresh tenant to a bot that answers customers.
 *
 * The readiness checks already existed, but they lived inside Settings, where
 * someone who does not yet know the product will never look. Shown on the
 * first page after login, and hidden once everything passes, they become the
 * flow itself rather than a report about it.
 */
const STEPS = [
  {
    title: 'Hubungkan nomor WhatsApp',
    body: 'Sambungkan nomor WhatsApp bisnis Anda supaya bot bisa menerima pesan.',
    view: 'settings',
    action: 'Buka Pengaturan',
    keys: ['configuration', 'meta_configuration'],
  },
  {
    title: 'Lengkapi info bisnis',
    body: 'Masukkan info layanan, harga, jam buka, dan alamat. Bot menjawab dari info ini.',
    view: 'kb',
    action: 'Isi info bisnis',
    keys: ['knowledge'],
  },
  {
    title: 'Coba tanya ke bot',
    body: 'Tes bot dengan bertanya seperti pelanggan. Kalau kurang pas, perbaiki info bisnisnya.',
    view: 'sandbox',
    action: 'Coba bot',
    keys: ['provider'],
  },
  {
    title: 'Siapkan nomor tim Anda',
    body: 'Masukkan nomor HP yang dihubungi saat bot butuh bantuan manusia.',
    view: 'settings',
    action: 'Buka Pengaturan',
    keys: ['agent', 'quota'],
  },
  {
    title: 'Tes langsung dari WhatsApp',
    body: 'Kirim pesan ke nomor bisnis dari HP lain, lalu cek balasannya di Pesan masuk.',
    view: 'inbox',
    action: 'Lihat pesan masuk',
    keys: ['inbound', 'delivery'],
  },
];

/**
 * Returns a slot that fills itself with the remaining steps, and stays empty
 * when the tenant is ready or the check cannot be loaded.
 */
export function onboardingSlot(tenantId) {
  const slot = h('div');

  (async () => {
    let data;
    try {
      data = await endpoints.readiness(tenantId);
    } catch {
      // A tenant that cannot read its own checklist still has a working inbox.
      return;
    }
    if (data.ready) return;

    const state = new Map(data.checks.map((check) => [check.key, check.ok]));
    const done = (step) => step.keys.every((key) => state.get(key));
    const next = STEPS.findIndex((step) => !done(step));

    mount(
      slot,
      card(
        cardHead(
          'Mulai di sini',
          badge(`${STEPS.filter(done).length} dari ${STEPS.length} langkah selesai`, 'info', true),
        ),
        cardBody(
          h(
            'div',
            { class: 'col', style: { gap: '14px' } },
            h('p', {
              class: 'muted t-sm',
              text: 'Panduan ini otomatis hilang setelah semua langkah selesai.',
            }),
            h(
              'ol',
              { class: 'guide-steps' },
              STEPS.map((step, index) =>
                h(
                  'li',
                  { style: { opacity: done(step) ? '0.55' : '1' } },
                  h(
                    'div',
                    { class: 'row', style: { gap: '8px', alignItems: 'center' } },
                    h('span', { class: 'strong', text: step.title }),
                    done(step) ? badge('selesai', 'success') : index === next ? badge('berikutnya', 'warn', true) : null,
                  ),
                  h('div', { class: 'muted t-sm', text: step.body }),
                  done(step)
                    ? null
                    : h(
                        'div',
                        { class: 'row', style: { marginTop: '6px' } },
                        button({
                          label: step.action,
                          size: 'sm',
                          variant: index === next ? 'primary' : 'default',
                          onClick: () => go(tenantPath(tenantId, step.view)),
                        }),
                      ),
                ),
              ),
            ),
            notice(
              'Meski nomor belum terhubung, Anda tetap bisa mencoba bot di menu "Coba bot".',
              'info',
            ),
          ),
        ),
      ),
    );
  })();

  return slot;
}
