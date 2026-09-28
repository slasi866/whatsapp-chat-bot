import { h } from '../core/dom.js';
import { icon } from '../components/icon.js';
import { BRAND, brandMark } from '../components/brand.js';
import { prefersReducedMotion } from '../core/motion.js';
import { onTeardown } from '../core/router.js';
import {
  button,
  card,
  cardBody,
  checkbox,
  field,
  input,
  setLoading,
} from '../components/ui.js';

const POINTS = [
  {
    iconName: 'bot',
    title: 'Jawab otomatis dari knowledge base',
    body: 'Bot memakai referensi dokumen company. Uji akurasi sebelum menerima customer.',
  },
  {
    iconName: 'user',
    title: 'Ambil alih kapan saja',
    body: 'Agent bisa masuk ke percakapan dan bot langsung diam.',
  },
  {
    iconName: 'shield',
    title: 'Terpisah per company',
    body: 'Data dan knowledge base tiap client tidak pernah tercampur.',
  },
];

/** Illustrative exchange replayed behind the form. Not real data. */
const DEMO = [
  { from: 'in', text: 'Halo, harga paket katering 100 pax berapa ya?' },
  { from: 'out', text: 'Halo! Paket 100 pax mulai Rp 3.500.000 sudah termasuk 5 menu utama.' },
  { from: 'in', text: 'Bisa kirim proposalnya?' },
  { from: 'out', text: 'Siap. Saya sambungkan ke tim sales kami sekarang ya.' },
];

/** Types the demo thread in a loop, so the panel has something alive on it. */
function demoThread() {
  const body = h('div', { class: 'login-demo-body' });
  const node = h(
    'div',
    { class: 'login-demo', 'aria-hidden': 'true' },
    h(
      'div',
      { class: 'login-demo-head' },
      h('span', { class: 'avatar avatar--sm', style: { background: 'var(--g-brand-soft)' }, text: 'TS' }),
      h(
        'span',
        { class: 'col', style: { gap: '0' } },
        h('span', { class: 'strong t-sm', text: 'Toko Sinar Jaya' }),
        h('span', { class: 't-xs', style: { opacity: '0.6' }, text: 'ilustrasi demo' }),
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
  const timer = setInterval(tick, 2200);
  onTeardown(() => clearInterval(timer));
  return node;
}

/**
 * Login screen. The API key is the only credential the backend understands,
 * so the form is a single field; the left panel exists to make a demo to a
 * prospective client look like a product rather than an internal tool.
 *
 * @param {(key: string, remember: boolean) => Promise<void>} onSubmit
 */
export function renderLogin(onSubmit) {
  const keyInput = input({
    id: 'api-key',
    type: 'password',
    placeholder: 'pk_... atau key admin',
    required: true,
    autocomplete: 'current-password',
  });
  const remember = checkbox({ id: 'remember', label: 'Ingat di browser ini', checked: true });
  const errorSlot = h('div', {});

  const submit = button({
    label: 'Masuk',
    variant: 'primary',
    type: 'submit',
    block: true,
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
          // 401 here means the key was typed wrong, which is a different
          // sentence from a key that stopped working mid-session.
          const message = error.status === 401
            ? 'API key tidak dikenal. Periksa lagi, atau minta key baru ke admin platform.'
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
      label: 'API key',
      id: 'api-key',
      control: keyInput,
      hint: 'Key admin membuka semua tenant. Key tenant hanya membuka datanya sendiri.',
    }),
    remember,
    submit,
    errorSlot,
  );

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
        h('span', { class: 'strong', style: { fontSize: '17px' }, text: BRAND.name }),
        h('span', { class: 't-xs', style: { opacity: '0.62', letterSpacing: '0.14em' }, text: 'STUDIO' }),
      ),
    ),
    h(
      'div',
      { class: 'col', style: { gap: '12px' } },
      h('h1', { text: 'Chatbot WhatsApp untuk company Anda' }),
      h('p', {
        class: 'lede',
        text: 'Satu console untuk mengelola bot, knowledge base, dan percakapan customer.',
      }),
    ),
    demoThread(),
    h(
      'ul',
      { class: 'login-points' },
      POINTS.map((point, index) =>
        h(
          'li',
          { style: { '--i': index } },
          icon(point.iconName),
          h(
            'div',
            {},
            h('div', { class: 'strong', text: point.title }),
            h('div', { class: 't-sm', style: { opacity: '0.85' }, text: point.body }),
          ),
        ),
      ),
    ),
  );

  const node = h(
    'div',
    { class: 'login' },
    pitch,
    h(
      'section',
      { class: 'login-form-side' },
      h(
        'div',
        { class: 'login-card' },
        card(
          cardBody(
            h(
              'div',
              { class: 'col', style: { gap: '4px', marginBottom: '20px' } },
              h('div', { class: 'row', style: { gap: '10px', marginBottom: '8px' } }, brandMark()),
              h('h1', { text: `Masuk ke ${BRAND.console}` }),
              h('p', { class: 'muted', text: 'Tempel API key yang Anda terima.' }),
            ),
            form,
          ),
        ),
        // Someone who lands here without an account -- or who only wanted the
        // setup guide -- otherwise has no way out of the login screen.
        h(
          'div',
          { class: 'login-links' },
          h('a', { href: '/' }, icon('back', 14), h('span', { text: 'Kembali ke beranda' })),
          h('span', { class: 'faint', text: '·' }),
          h('a', { href: '/panduan/' }, h('span', { text: 'Panduan sambungan WhatsApp' })),
        ),
        h('p', {
          class: 't-xs faint',
          style: { textAlign: 'center', marginTop: '10px' },
          text: `${BRAND.full} · ${BRAND.tagline}`,
        }),
      ),
    ),
  );

  // Focus lands on the only field that needs input.
  requestAnimationFrame(() => keyInput.focus());
  return node;
}
