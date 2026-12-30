import { h, mount } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { store } from '../core/store.js';
import { go, tenantPath } from '../core/router.js';
import { pageHead } from '../components/shell.js';
import { badge, button, card, cardBody, cardHead, input, notice, setLoading, textarea } from '../components/ui.js';
import { toast } from '../core/toast.js';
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
    title: 'Sambungan WhatsApp (Dikelola Admin)',
    body: 'Sambungan nomor WhatsApp bisnis Anda akan dihubungkan dan dikelola oleh admin platform.',
    done: 'Nomor WhatsApp sudah terhubung.',
    action: 'Lihat status',
  },
  waha: {
    title: 'Sambungan WhatsApp (Dikelola Admin)',
    body: 'Sambungan nomor WhatsApp bisnis Anda akan dihubungkan dan dikelola oleh admin platform.',
    done: 'Nomor WhatsApp sudah terhubung.',
    action: 'Lihat status',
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

  const tenant = store.tenant ?? store.ownTenant;
  const obHistory = [];
  const obUrlInput = input({
    id: 'ob-url-input',
    type: 'text',
    value: tenant?.website_url ?? '',
    placeholder: 'Contoh: https://bisnisanda.com',
  });
  const obStartBtn = button({
    label: tenant?.website_url ? 'Riset Ulang & Mulai AI Interview' : 'Analisa Website & Mulai Interview',
    iconName: 'sparkles',
    variant: 'primary',
    onClick: () => startInterview(),
  });
  const obThread = h('div', {
    class: 'chat-scroll',
    style: { minHeight: '160px', maxHeight: '300px', background: 'var(--c-chat-bg)', padding: '14px', borderRadius: '10px', display: 'none' },
  });
  const obChatInput = textarea({
    id: 'ob-chat-input',
    rows: 2,
    placeholder: 'Jawab pertanyaan AI di sini...',
  });
  const obSendBtn = button({
    label: 'Kirim',
    iconName: 'send',
    variant: 'primary',
    onClick: () => sendInterview(),
  });
  const obFinishBtn = button({
    label: 'Cukup, langsung setup bot',
    size: 'sm',
    onClick: () => sendInterview('Sudah cukup, langsung setup chatbot saya sekarang.'),
  });
  const obComposer = h('div', { class: 'col', style: { gap: '8px', display: 'none' } },
    h('div', { class: 'row', style: { gap: '8px', alignItems: 'flex-end' } },
      h('div', { style: { flex: '1' } }, obChatInput),
      obSendBtn,
    ),
    h('div', { class: 'row between wrap', style: { gap: '8px' } },
      h('span', { class: 't-xs faint', text: 'Tekan Enter untuk kirim.' }),
      obFinishBtn,
    ),
  );
  const obDoneSlot = h('div', {});

  function obBubble(text, outbound) {
    return h('div', { class: ['bubble', outbound && 'bubble--out'] }, h('div', { text, style: { whiteSpace: 'pre-wrap' } }));
  }

  async function startInterview() {
    const url = obUrlInput.value.trim();
    if (!url) {
      toast('Masukkan URL website bisnis Anda dulu.', 'error');
      return;
    }
    setLoading(obStartBtn, true);
    obDoneSlot.replaceChildren();
    try {
      const res = await endpoints.onboardingStart(tenantId, url);
      obHistory.length = 0;
      obThread.replaceChildren(obBubble(res.reply, false));
      obHistory.push({ role: 'assistant', content: res.reply });
      obThread.style.display = 'flex';
      obComposer.style.display = 'flex';
      obChatInput.focus();
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setLoading(obStartBtn, false);
    }
  }

  async function sendInterview(preset = null) {
    const text = (preset ?? obChatInput.value).trim();
    if (!text) return;
    obThread.appendChild(obBubble(text, true));
    obThread.scrollTop = obThread.scrollHeight;
    if (!preset) obChatInput.value = '';
    setLoading(obSendBtn, true);
    try {
      const res = await endpoints.onboardingChat(tenantId, text, obHistory);
      obHistory.push({ role: 'user', content: text }, { role: 'assistant', content: res.reply });
      obThread.appendChild(obBubble(res.reply, false));
      obThread.scrollTop = obThread.scrollHeight;
      if (res.done) {
        obComposer.style.display = 'none';
        obDoneSlot.replaceChildren(
          notice(
            `Setup selesai! Chatbot ${res.setup_summary?.company_name ?? ''} sudah siap digunakan.`,
            'success',
          ),
          h('div', { class: 'row wrap', style: { gap: '8px', marginTop: '10px' } },
            button({ label: 'Coba Bot Sekarang', variant: 'primary', size: 'sm', onClick: () => go(tenantPath(tenantId, 'sandbox')) }),
            button({ label: 'Update Info via Chat', size: 'sm', onClick: () => go(tenantPath(tenantId, 'kb')) }),
          ),
        );
        toast('Chatbot berhasil di-setup otomatis!', 'success');
      }
    } catch (err) {
      obThread.appendChild(notice(err.message, 'danger'));
    } finally {
      setLoading(obSendBtn, false);
    }
  }

  obChatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendInterview();
    }
  });

  const hasWebsite = Boolean(tenant?.website_url);
  const wizardSteps = h(
    'div',
    { class: 'row wrap', style: { gap: '8px', alignItems: 'center' } },
    badge(hasWebsite ? '1. URL sudah diriset' : '1. Masukkan URL', hasWebsite ? 'success' : 'info', true),
    h('span', { class: 'faint t-xs', text: '→' }),
    badge(tenant?.onboarded_at ? '2. AI Interview selesai' : '2. AI Interview', tenant?.onboarded_at ? 'success' : 'neutral', true),
    h('span', { class: 'faint t-xs', text: '→' }),
    badge(data.ready ? '3. Bot siap dipakai' : '3. Coba bot / WA', data.ready ? 'success' : 'neutral', true),
  );

  const onboardingCard = card(
    cardHead('Setup Cepat: 3 Langkah', badge('AI Interview', 'info', true)),
    cardBody(
      h('div', { class: 'col', style: { gap: '12px' } },
        wizardSteps,
        h('p', {
          class: 'muted t-sm',
          text: hasWebsite
            ? `Website ${tenant.website_url} sudah tersimpan. Lanjutkan AI Interview agar bot makin akurat, atau langsung coba bot sekarang.`
            : 'Masukkan link website bisnis Anda. AI kami akan membaca website tersebut lalu mewawancarai Anda sebentar sampai chatbot siap dipakai.',
        }),
        h('div', { class: 'row wrap', style: { gap: '8px' } },
          h('div', { style: { flex: '1', minWidth: '220px' } }, obUrlInput),
          obStartBtn,
        ),
        hasWebsite
          ? h('div', { class: 'row wrap', style: { gap: '8px' } },
              button({ label: 'Coba bot sekarang', size: 'sm', onClick: () => go(tenantPath(tenantId, 'sandbox')) }),
              button({ label: 'Update info via chat', size: 'sm', onClick: () => go(tenantPath(tenantId, 'kb')) }),
            )
          : null,
        obThread,
        obComposer,
        obDoneSlot,
      ),
    ),
  );

  const checklistDrawer = h(
    'details',
    { style: { border: '1px solid var(--c-border)', borderRadius: '12px', padding: '12px 16px' } },
    h(
      'summary',
      { style: { cursor: 'pointer', fontWeight: '600', color: 'var(--c-text-2)' } },
      data.ready
        ? `Status setup lengkap: semua ${steps.length} langkah selesai`
        : `Lihat status detail setup (${finished} dari ${steps.length} selesai)`,
    ),
    h('div', { class: 'col', style: { gap: '12px', marginTop: '14px' } }, ...rows),
  );

  mount(
    slot,
    h(
      'div',
      { class: 'col', style: { gap: '16px' } },
      onboardingCard,
      checklistDrawer,
      notice(
        'Meski nomor WhatsApp belum terhubung, Anda tetap bisa langsung mencoba bot di menu "Coba bot". Sambungan WhatsApp dikelola oleh admin.',
        'info',
      ),
    ),
  );

  return h(
    'div',
    {},
    pageHead('Mulai di sini', 'Cukup masukkan URL website, jawab beberapa pertanyaan AI, lalu bot siap digunakan.'),
    slot,
  );
}
