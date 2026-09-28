import { h, mount } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { store } from '../core/store.js';
import { go, tenantPath } from '../core/router.js';
import { pageHead } from '../components/shell.js';
import { badge, button, card, cardBody, cardHead, notice } from '../components/ui.js';
import { icon } from '../components/icon.js';
import { skeletonTable } from '../components/feedback.js';

/**
 * The client's path from nothing to a bot that answers customers.
 *
 * The console used to open on an empty Inbox, which tells a new company
 * nothing about what to do; the readiness checks existed but were buried in
 * Settings. This page is the flow itself: five steps in order, each with the
 * one button that performs it, and each explained in the words of someone who
 * has never heard of a webhook.
 */
const STEPS = [
  {
    key: 'whatsapp',
    title: 'Sambungkan nomor WhatsApp',
    body: 'Klik tombol Facebook di Pengaturan, masukkan nomor bisnis Anda, lalu masukkan kode OTP. Anda tidak perlu menyentuh token apa pun.',
    done: 'Nomor WhatsApp sudah tersambung.',
    view: 'settings',
    action: 'Sambungkan sekarang',
  },
  {
    key: 'knowledge',
    title: 'Isi knowledge base',
    body: 'Unggah daftar layanan, harga, jam buka, dan alamat. Bot hanya menjawab dari dokumen ini, jadi semakin lengkap semakin jarang ia menyerah.',
    done: 'Dokumen sudah terbaca bot.',
    view: 'kb',
    action: 'Unggah dokumen',
  },
  {
    key: 'tested',
    title: 'Uji jawaban bot',
    body: 'Tanya seperti customer di menu Coba bot. Tidak ada pesan yang terkirim ke siapa pun. Kalau jawabannya meleset, perbaiki dokumennya lalu ulangi.',
    done: 'Bot sudah diuji dan menjawab.',
    view: 'sandbox',
    action: 'Coba bot',
  },
  {
    key: 'agent',
    title: 'Siapkan penanganan manusia',
    body: 'Isi nomor agent yang dihubungi saat bot menyerah, dan pastikan paket Anda masih punya kuota pesan.',
    done: 'Nomor agent terisi dan kuota tersedia.',
    view: 'settings',
    action: 'Isi nomor agent',
  },
  {
    key: 'live',
    title: 'Tes dari WhatsApp asli',
    body: 'Kirim pesan ke nomor bisnis Anda dari HP lain, lalu lihat balasannya masuk di Inbox. Setelah ini, bot siap melayani customer.',
    done: 'Pesan asli sudah pernah diterima.',
    view: 'inbox',
    action: 'Buka Inbox',
  },
];

/** The five steps, mapped from the readiness checks the server returns. */
function progress(checks) {
  const ok = new Map(checks.map((check) => [check.key, check.ok]));
  return {
    whatsapp: Boolean(ok.get('configuration')),
    knowledge: Boolean(ok.get('knowledge')),
    tested: Boolean(ok.get('provider')),
    agent: Boolean(ok.get('agent')) && Boolean(ok.get('quota')),
    live: Boolean(ok.get('inbound')),
  };
}

export function skeleton() {
  return h('div', {}, pageHead('Mulai di sini', 'Memuat...'), skeletonTable(5, 2));
}

export async function render({ isCurrent = () => true } = {}) {
  const tenantId = store.tenantId;
  const slot = h('div', { class: 'col', style: { gap: '16px', maxWidth: '820px' } });

  let data;
  try {
    data = await endpoints.readiness(tenantId);
  } catch (error) {
    return h('div', {}, pageHead('Mulai di sini', 'Panduan menyiapkan bot'), notice(error.message, 'danger'));
  }
  if (!isCurrent()) return h('div');

  const done = progress(data.checks);
  const finished = STEPS.filter((step) => done[step.key]).length;
  const next = STEPS.findIndex((step) => !done[step.key]);

  const rows = STEPS.map((step, index) => {
    const isDone = done[step.key];
    const isNext = index === next;
    return card(
      cardBody(
        h(
          'div',
          { class: 'row', style: { gap: '14px', alignItems: 'flex-start' } },
          h(
            'div',
            {
              class: 'step-dot',
              style: {
                background: isDone ? 'var(--c-success, #0d9276)' : isNext ? 'var(--c-brand)' : 'var(--c-surface-2)',
                color: isDone || isNext ? '#fff' : 'var(--c-text-3)',
              },
            },
            isDone ? icon('check', 16) : String(index + 1),
          ),
          h(
            'div',
            { class: 'col', style: { gap: '6px', flex: '1' } },
            h(
              'div',
              { class: 'row', style: { gap: '8px', alignItems: 'center' } },
              h('span', { class: 'strong', text: step.title }),
              isDone ? badge('selesai', 'success') : isNext ? badge('lakukan ini', 'warn', true) : null,
            ),
            h('div', { class: 'muted t-sm', text: isDone ? step.done : step.body }),
            isDone
              ? null
              : h(
                  'div',
                  { class: 'row', style: { marginTop: '4px' } },
                  button({
                    label: step.action,
                    variant: isNext ? 'primary' : 'default',
                    size: 'sm',
                    onClick: () => go(tenantPath(tenantId, step.view)),
                  }),
                ),
          ),
        ),
      ),
    );
  });

  mount(
    slot,
    h(
      'div',
      { class: 'col', style: { gap: '16px' } },
      data.ready
        ? notice('Semua langkah selesai. Bot Anda sudah melayani customer, dan halaman ini hanya jadi pengingat.', 'success')
        : notice(
            `Selesai ${finished} dari ${STEPS.length} langkah. Kerjakan berurutan dari atas; tiap langkah punya tombolnya sendiri.`,
            'info',
          ),
      ...rows,
      card(
        cardHead('Butuh bantuan?'),
        cardBody(
          h(
            'div',
            { class: 'col', style: { gap: '8px' } },
            h('p', {
              class: 'muted t-sm',
              text: 'Selama nomor WhatsApp belum tersambung, bot tetap bisa dicoba di menu Coba bot tanpa mengirim pesan ke siapa pun.',
            }),
            h('a', {
              class: 'btn btn--sm',
              href: '/panduan/',
              target: '_blank',
              rel: 'noopener',
              text: 'Buka panduan sambungan WhatsApp',
            }),
          ),
        ),
      ),
    ),
  );

  return h(
    'div',
    {},
    pageHead('Mulai di sini', 'Lima langkah dari nol sampai bot melayani customer.'),
    slot,
  );
}
