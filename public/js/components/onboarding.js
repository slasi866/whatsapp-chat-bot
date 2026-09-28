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
    title: 'Sambungkan nomor WhatsApp',
    body: 'Hubungkan lewat tombol Facebook, atau isi Phone number ID dan token di Pengaturan.',
    view: 'settings',
    action: 'Buka Pengaturan',
    keys: ['configuration', 'meta_configuration'],
  },
  {
    title: 'Isi knowledge base',
    body: 'Unggah daftar layanan, harga, jam buka. Bot hanya menjawab dari dokumen ini.',
    view: 'kb',
    action: 'Buka Knowledge base',
    keys: ['knowledge'],
  },
  {
    title: 'Uji jawaban bot',
    body: 'Tanya seperti customer di menu Coba bot, dan perbaiki dokumennya bila jawabannya meleset.',
    view: 'sandbox',
    action: 'Coba bot',
    keys: ['provider'],
  },
  {
    title: 'Siapkan penanganan manusia',
    body: 'Isi nomor agent yang dihubungi saat bot menyerah, dan pastikan kuota masih ada.',
    view: 'settings',
    action: 'Buka Pengaturan',
    keys: ['agent', 'quota'],
  },
  {
    title: 'Tes dari WhatsApp asli',
    body: 'Kirim pesan ke nomor Anda dari HP lain, lalu pantau balasannya di Inbox.',
    view: 'inbox',
    action: 'Buka Inbox',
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
              text: 'Panduan ini hilang sendiri setelah semua langkah beres.',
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
              'Selama nomor WhatsApp belum tersambung, bot tetap bisa dicoba di menu Coba bot tanpa mengirim pesan ke siapa pun.',
              'info',
            ),
          ),
        ),
      ),
    );
  })();

  return slot;
}
