import { h } from '../core/dom.js';
import { icon } from '../components/icon.js';
import { BRAND, brandMark } from '../components/brand.js';
import { prefersReducedMotion } from '../core/motion.js';
import { onTeardown } from '../core/router.js';
import { locale, switchLocale, t } from '../core/i18n.js';
import { applyTheme, resolvedTheme } from '../core/theme.js';
import { endpoints } from '../core/api.js';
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
      h('span', { class: 'avatar avatar--sm', style: { background: '#00a884', color: '#fff', fontWeight: '700' }, text: 'P' }),
      h(
        'span',
        { class: 'col', style: { gap: '1px' } },
        h('span', { class: 'strong t-sm', style: { color: 'var(--c-text)' }, text: 'Pesat AI Assistant' }),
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
  let mode = 'login'; // 'login' | 'register' | 'apikey'

  const emailInput = input({
    id: 'login-email',
    type: 'email',
    placeholder: 'nama@bisnis.com',
    autocomplete: 'email',
  });
  const passInput = input({
    id: 'login-password',
    type: 'password',
    placeholder: 'Minimal 6 karakter',
    autocomplete: 'current-password',
  });
  const urlInput = input({
    id: 'register-url',
    type: 'text',
    placeholder: 'https://bisnisanda.com',
  });
  const keyInput = input({
    id: 'api-key',
    type: 'password',
    placeholder: 'pk_... atau key admin',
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

  const headingTitle = h('h1', { text: 'Masuk ke Dashboard' });
  const headingDesc = h('p', { class: 'muted t-sm', text: 'Masuk sebagai admin atau pemilik bisnis untuk mengelola bot WhatsApp Anda.' });

  const urlField = field({
    label: 'URL Website Bisnis',
    id: 'register-url',
    control: urlInput,
    hint: 'Cukup masukkan website Anda, AI kami akan langsung mempelajari bisnis Anda.',
  });
  const emailField = field({ label: 'Email', id: 'login-email', control: emailInput });
  const passField = field({ label: 'Kata Sandi', id: 'login-password', control: passInput });
  const keyField = field({
    label: 'API Key Akses',
    id: 'api-key',
    control: keyInput,
    hint: 'Opsional: masuk langsung menggunakan API key.',
  });

  const tabLogin = button({ label: 'Masuk', size: 'sm', variant: 'primary', type: 'button', onClick: () => setMode('login') });
  const tabRegister = button({ label: 'Daftar Bisnis Baru', size: 'sm', type: 'button', onClick: () => setMode('register') });
  const apiKeyToggle = h('button', {
    type: 'button',
    class: 'btn btn--sm',
    style: { background: 'transparent', border: 'none', color: 'var(--c-text-2)', textDecoration: 'underline', alignSelf: 'center' },
    text: 'Masuk dengan API Key',
    onClick: () => setMode(mode === 'apikey' ? 'login' : 'apikey'),
  });

  function setMode(next) {
    mode = next;
    errorSlot.replaceChildren();
    urlField.hidden = mode !== 'register';
    emailField.hidden = mode === 'apikey';
    passField.hidden = mode === 'apikey';
    keyField.hidden = mode !== 'apikey';

    tabLogin.classList.toggle('btn--primary', mode === 'login');
    tabRegister.classList.toggle('btn--primary', mode === 'register');

    if (mode === 'login') {
      headingTitle.textContent = 'Masuk ke Dashboard';
      headingDesc.textContent = 'Masuk sebagai admin atau pemilik bisnis dengan email dan kata sandi.';
      submit.textContent = 'Masuk ke Dashboard';
      apiKeyToggle.textContent = 'Masuk dengan API Key';
      requestAnimationFrame(() => emailInput.focus());
    } else if (mode === 'register') {
      headingTitle.textContent = 'Daftarkan Bisnis Anda';
      headingDesc.textContent = 'Cukup masukkan URL website Anda — AI kami akan interview & menyiapkan bot secara otomatis.';
      submit.textContent = 'Buat Akun & Mulai Setup AI';
      apiKeyToggle.textContent = 'Masuk dengan API Key';
      requestAnimationFrame(() => urlInput.focus());
    } else {
      headingTitle.textContent = 'Masuk dengan API Key';
      headingDesc.textContent = 'Masukkan API key admin atau tenant Anda.';
      submit.textContent = 'Masuk dengan Key';
      apiKeyToggle.textContent = 'Kembali ke Login Email';
      requestAnimationFrame(() => keyInput.focus());
    }
  }

  const form = h(
    'form',
    {
      class: 'col',
      style: { gap: '16px' },
      onSubmit: async (event) => {
        event.preventDefault();
        errorSlot.replaceChildren();

        const keepSignedIn = remember.querySelector('input').checked;
        setLoading(submit, true);
        try {
          if (mode === 'apikey') {
            const key = keyInput.value.trim();
            if (!key) throw new Error('Masukkan API key terlebih dahulu.');
            await onSubmit(key, keepSignedIn);
          } else if (mode === 'register') {
            const website_url = urlInput.value.trim();
            const email = emailInput.value.trim();
            const password = passInput.value;
            if (!website_url || !email || !password) {
              throw new Error('URL website, email, dan kata sandi wajib diisi.');
            }
            const res = await endpoints.registerBusiness({ website_url, email, password });
            await onSubmit(res.token, keepSignedIn);
          } else {
            const email = emailInput.value.trim();
            const password = passInput.value;
            if (!email || !password) {
              throw new Error('Email dan kata sandi wajib diisi.');
            }
            const res = await endpoints.loginEmail(email, password);
            await onSubmit(res.token, keepSignedIn);
          }
        } catch (error) {
          const message = error.status === 401
            ? (mode === 'apikey' ? 'API key tidak valid.' : 'Email atau kata sandi salah.')
            : error.message;
          errorSlot.replaceChildren(
            h(
              'div',
              { class: 'notice notice--danger', role: 'alert' },
              icon('alert'),
              h('div', { text: message }),
            ),
          );
        } finally {
          setLoading(submit, false);
        }
      },
    },
    h('div', { class: 'row', style: { gap: '8px' } }, tabLogin, tabRegister),
    urlField,
    emailField,
    passField,
    keyField,
    remember,
    submit,
    errorSlot,
    apiKeyToggle,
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

  const themeBtn = h('button', {
    type: 'button',
    class: 'btn btn--sm',
    title: 'Ganti tema gelap/terang',
    style: { background: 'var(--c-surface-2, rgba(255,255,255,0.06))', border: '1px solid var(--c-border)', color: 'var(--c-text)' },
    onClick: () => {
      const next = resolvedTheme() === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      themeBtn.replaceChildren(icon(next === 'dark' ? 'sun' : 'moon', 15));
    },
  }, icon(resolvedTheme() === 'dark' ? 'sun' : 'moon', 15));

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
        themeBtn,
        h('div', { class: 'row', style: { gap: '4px', background: 'var(--c-surface-2, rgba(255,255,255,0.06))', padding: '3px', borderRadius: '8px', border: '1px solid var(--c-border)' } }, langIdBtn, langEnBtn),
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
              headingTitle,
              headingDesc,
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

  setMode('login');
  return node;
}
