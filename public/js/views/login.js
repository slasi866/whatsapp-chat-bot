import { h } from '../core/dom.js';
import { icon } from '../components/icon.js';
import { BRAND, brandMark } from '../components/brand.js';
import { prefersReducedMotion } from '../core/motion.js';
import { onTeardown } from '../core/router.js';
import { locale, switchLocale, t } from '../core/i18n.js';
import {
  button,
  card,
  cardBody,
  checkbox,
  field,
  input,
  setLoading,
} from '../components/ui.js';

const DEMO = [
  { from: 'in', text: 'Halo, harga paket catering 100 pax berapa ya kak?' },
  { from: 'out', text: 'Halo kak! Paket 100 pax mulai Rp 3.500.000 sudah lengkap 5 menu utama + es teh + dessert.' },
  { from: 'in', text: 'Bisa kirim brosur & opsi menunya?' },
  { from: 'out', text: 'Tentu kak! Berikut tautan menu kami. Mau kami bantu buatkan estimasi totalnya sekarang?' },
];

/** Live WhatsApp chat demo simulation */
function demoThread() {
  const body = h('div', { class: 'login-demo-body' });
  const node = h(
    'div',
    { class: 'login-demo', 'aria-hidden': 'true' },
    h(
      'div',
      { class: 'login-demo-head' },
      h('span', { class: 'avatar avatar--sm', style: { background: '#00a884', color: '#fff', fontWeight: '700' }, text: 'S' }),
      h(
        'span',
        { class: 'col', style: { gap: '1px' } },
        h('span', { class: 'strong t-sm', style: { color: 'var(--c-text)' }, text: 'Sapa AI Assistant' }),
        h('span', { class: 't-xs', style: { color: '#059669', display: 'flex', alignItems: 'center', gap: '4px' } },
          h('span', { style: { width: '6px', height: '6px', borderRadius: '50%', background: '#22c55e', display: 'inline-block' } }),
          'Online · Membalas < 2 dtk',
        ),
      ),
    ),
    body,
  );

  if (prefersReducedMotion()) {
    body.append(...DEMO.map((line) => h('div', { class: `login-bubble login-bubble--${line.from}`, text: line.text })));
    return node;
  }

  let index = 0;
  const tick = () => {
    if (index >= DEMO.length) {
      index = 0;
      body.replaceChildren();
    }
    const line = DEMO[index++];
    body.appendChild(h('div', { class: `login-bubble login-bubble--${line.from}`, text: line.text }));
  };

  tick();
  const timer = setInterval(tick, 2400);
  onTeardown(() => clearInterval(timer));
  return node;
}

/**
 * Modern, cohesive SaaS login view.
 */
export function renderLogin(onSubmit) {
  const keyInput = input({
    id: 'api-key',
    type: 'password',
    placeholder: 'pk_... atau key admin',
    required: true,
    autocomplete: 'current-password',
  });
  const remember = checkbox({ id: 'remember', label: 'Ingat saya di browser ini', checked: true });
  const errorSlot = h('div', {});

  const submit = button({
    label: 'Masuk ke Dashboard',
    variant: 'primary',
    type: 'submit',
    block: true,
    style: { height: '44px', fontSize: '15px', fontWeight: '650' },
  });

  const form = h(
    'form',
    {
      class: 'col',
      style: { gap: '16px' },
      onSubmit: async (event) => {
        event.preventDefault();
        errorSlot.replaceChildren();

        const key = keyInput.value.trim();
        if (!key) return;

        setLoading(submit, true);
        try {
          await onSubmit(key, remember.querySelector('input').checked);
        } catch (error) {
          const message = error.status === 401
            ? 'API key tidak valid. Silakan periksa kembali atau hubungi admin.'
            : error.message;
          errorSlot.replaceChildren(
            h(
              'div',
              { class: 'notice notice--danger', role: 'alert' },
              icon('alert'),
              h('div', { text: message }),
            ),
          );
          keyInput.focus();
          keyInput.select();
        } finally {
          setLoading(submit, false);
        }
      },
    },
    field({
      label: 'API Key Akses',
      id: 'api-key',
      control: keyInput,
      hint: 'Key admin membuka semua bisnis. Key tenant membuka toko Anda saja.',
    }),
    remember,
    submit,
    errorSlot,
  );

  const points = [
    {
      iconName: 'sparkles',
      title: 'Respon Cerdas & Cepat (< 2 Detik)',
      body: 'Menjawab otomatis pertanyaan katalog, harga, dan jam buka tanpa jeda.',
    },
    {
      iconName: 'book',
      title: 'Anti-Halusinasi Berbasis Data Bisnis',
      body: 'Jawaban diambil eksklusif dari Info Bisnis & FAQ yang Anda unggah.',
    },
    {
      iconName: 'user',
      title: 'Human Handoff & Notifikasi CS',
      body: 'Tim CS bisa ambil alih percakapan kapan pun pelanggan butuh bantuan manusia.',
    },
  ];

  const pitch = h(
    'section',
    { class: 'login-pitch' },
    h(
      'a',
      { class: 'row login-home', href: '/', style: { gap: '12px' } },
      brandMark(),
      h(
        'span',
        { class: 'col', style: { gap: '0' } },
        h('span', { class: 'strong', style: { fontSize: '18px', color: 'var(--c-text)' }, text: BRAND.name }),
        h('span', { class: 't-xs', style: { color: 'var(--c-brand)', fontWeight: '700', letterSpacing: '0.12em' }, text: 'STUDIO' }),
      ),
    ),
    h(
      'div',
      { class: 'col', style: { gap: '10px' } },
      h('h1', { text: 'Bot WhatsApp Pintar untuk Bisnis & Toko Anda' }),
      h('p', {
        class: 'lede',
        text: 'Kelola asisten AI WhatsApp, dokumen info produk, dan percakapan pelanggan 24/7 dalam satu dashboard modern.',
      }),
    ),
    demoThread(),
    h(
      'ul',
      { class: 'login-points' },
      points.map((point, index) =>
        h(
          'li',
          { style: { '--i': index } },
          h('div', { class: 'icon-wrap' }, icon(point.iconName, 18)),
          h(
            'div',
            { class: 'col', style: { gap: '2px' } },
            h('div', { class: 'strong t-sm', style: { color: 'var(--c-text)' }, text: point.title }),
            h('div', { class: 't-xs', style: { color: 'var(--c-text-2)' }, text: point.body }),
          ),
        ),
      ),
    ),
  );

  const langIdBtn = h('button', {
    type: 'button',
    class: 'btn btn--sm',
    style: { fontWeight: locale() === 'id' ? '700' : '500', background: locale() === 'id' ? 'var(--c-surface)' : 'transparent', border: locale() === 'id' ? '1px solid var(--c-border)' : '1px solid transparent', color: 'var(--c-text)' },
    onClick: async () => {
      await switchLocale('id');
      location.reload();
    },
  }, 'ID');

  const langEnBtn = h('button', {
    type: 'button',
    class: 'btn btn--sm',
    style: { fontWeight: locale() === 'en' ? '700' : '500', background: locale() === 'en' ? 'var(--c-surface)' : 'transparent', border: locale() === 'en' ? '1px solid var(--c-border)' : '1px solid transparent', color: 'var(--c-text)' },
    onClick: async () => {
      await switchLocale('en');
      location.reload();
    },
  }, 'EN');

  const node = h(
    'div',
    { class: 'login' },
    pitch,
    h(
      'section',
      { class: 'login-form-side' },
      h(
        'div',
        { class: 'login-topbar' },
        h('div', { class: 'row', style: { gap: '4px', background: '#f1f5f9', padding: '3px', borderRadius: '8px' } }, langIdBtn, langEnBtn),
      ),
      h(
        'div',
        { class: 'login-card' },
        card(
          cardBody(
            h(
              'div',
              { class: 'col', style: { gap: '6px', marginBottom: '24px' } },
              h('div', { class: 'row', style: { gap: '10px', marginBottom: '8px' } }, brandMark()),
              h('h1', { text: 'Masuk ke Dashboard' }),
              h('p', { class: 'muted t-sm', text: 'Masukkan API key untuk mulai mengelola bot WhatsApp bisnis Anda.' }),
            ),
            form,
          ),
        ),
        h(
          'div',
          { class: 'login-links', style: { marginTop: '20px' } },
          h('a', { href: '/' }, icon('back', 14), h('span', { text: 'Kembali ke Beranda' })),
          h('span', { class: 'faint', text: '·' }),
          h('a', { href: '/panduan/' }, h('span', { text: 'Panduan Sambungan WhatsApp' })),
        ),
        h('p', {
          class: 't-xs faint',
          style: { textAlign: 'center', marginTop: '12px' },
          text: `${BRAND.full} · Platform Automasi WhatsApp Bisnis`,
        }),
      ),
    ),
  );

  requestAnimationFrame(() => keyInput.focus());
  return node;
}
