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
    title: 'Hubungkan nomor WhatsApp',
    body: 'Sambungkan nomor WhatsApp bisnis Anda supaya bot bisa menerima dan membalas pesan.',
    done: 'Nomor WhatsApp sudah terhubung.',
    view: 'settings',
    action: 'Hubungkan sekarang',
  },
  {
    key: 'knowledge',
    title: 'Lengkapi info bisnis',
    body: 'Masukkan info layanan, harga, jam buka, alamat, dan lainnya. Bot menjawab berdasarkan info ini — semakin lengkap, semakin bagus jawabannya.',
    done: 'Info bisnis sudah diisi.',
    view: 'kb',
    action: 'Isi info bisnis',
  },
  {
    key: 'tested',
    title: 'Coba tanya ke bot',
    body: 'Tes bot dengan bertanya seperti pelanggan. Pesan ini tidak terkirim ke siapa pun. Kalau jawabannya kurang pas, perbaiki info bisnisnya.',
    done: 'Bot sudah diuji dan bisa menjawab.',
    view: 'sandbox',
    action: 'Coba bot',
  },
  {
    key: 'agent',
    title: 'Siapkan nomor tim Anda',
    body: 'Masukkan nomor HP yang dihubungi saat bot butuh bantuan manusia, dan pastikan kuota pesan masih tersedia.',
    done: 'Nomor tim sudah diisi dan kuota tersedia.',
    view: 'settings',
    action: 'Isi nomor tim',
  },
  {
    key: 'live',
    title: 'Tes langsung dari WhatsApp',
    body: 'Kirim pesan ke nomor bisnis Anda dari HP lain, lalu cek balasannya di Pesan masuk. Setelah ini, bot siap melayani pelanggan.',
    done: 'Pesan pertama sudah diterima.',
    view: 'inbox',
    action: 'Lihat pesan masuk',
  },
];

/**
 * Step one is the only step that differs per engine. Meta is connected with a
 * Facebook login, WAHA by scanning a QR on your own server; telling a WAHA
 * client to "klik tombol Facebook" sent them looking for a button that is not
 * on their screen.
 */
const CONNECT = {
  cloud: {
    title: 'Hubungkan nomor WhatsApp',
    body: 'Sambungkan nomor WhatsApp bisnis Anda lewat Facebook. Prosesnya cepat dan tidak perlu pengaturan teknis.',
    done: 'Nomor WhatsApp sudah terhubung.',
    action: 'Hubungkan sekarang',
  },
  waha: {
    title: 'Hubungkan nomor WhatsApp',
    body: 'Siapkan HP dengan nomor bisnis Anda. Tim kami akan membantu menghubungkannya — prosesnya sekitar 1 menit, Anda cukup scan QR dari HP.',
    done: 'Nomor WhatsApp sudah terhubung.',
    action: 'Lihat status nomor',
  },
};

/** The five steps as this tenant sees them, with step one matched to its engine. */
function stepsFor(channel) {
  const connect = CONNECT[channel] ?? CONNECT.cloud;
  return STEPS.map((step) => (step.key === 'whatsapp' ? { ...step, ...connect } : step));
}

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

  const steps = stepsFor(data.channel);
  const done = progress(data.checks);
  const finished = steps.filter((step) => done[step.key]).length;
  const next = steps.findIndex((step) => !done[step.key]);

  const rows = steps.map((step, index) => {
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
        ? notice('Semua langkah selesai! Bot Anda sudah aktif dan siap melayani pelanggan.', 'success')
        : notice(
            `${finished} dari ${steps.length} langkah sudah selesai. Ikuti urutan dari atas ke bawah.`,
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
              text: 'Meski nomor belum terhubung, Anda tetap bisa mencoba bot di menu "Coba bot" — pesan tidak terkirim ke siapa pun.',
            }),
            // The written guide covers the Meta route only, so a WAHA tenant
            // is sent to the one screen that actually connects their number.
            data.channel === 'waha'
              ? button({
                  label: 'Buka halaman scan QR',
                  size: 'sm',
                  onClick: () => go(tenantPath(tenantId, 'settings')),
                })
              : h('a', {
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
    pageHead('Mulai di sini', 'Ikuti 5 langkah ini supaya bot siap melayani pelanggan.'),
    slot,
  );
}
