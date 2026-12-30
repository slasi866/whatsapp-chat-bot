import { h } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { pageHead } from '../components/shell.js';
import {
  button,
  card,
  cardBody,
  cardHead,
  copyField,
  field,
  input,
  notice,
  select,
  setLoading,
  textarea,
} from '../components/ui.js';
import { infoDialog } from '../core/modal.js';
import { openClientAccess } from '../components/client-access.js';
import { openMetaGuide } from '../components/meta-guide.js';
import { go, tenantPath } from '../core/router.js';
import { toast } from '../core/toast.js';

const PLANS = [
  { value: 'starter', label: 'Starter - 1.000 pesan/bulan' },
  { value: 'growth', label: 'Growth - 5.000 pesan/bulan' },
  { value: 'scale', label: 'Scale - 25.000 pesan/bulan' },
];

const LANGUAGES = [
  { value: 'id', label: 'Bahasa Indonesia' },
  { value: 'en', label: 'English' },
  { value: 'ms', label: 'Bahasa Melayu' },
  { value: 'jv', label: 'Basa Jawa' },
];

const CHANNELS = [
  { value: 'waha', label: 'WAHA (scan QR)' },
  { value: 'cloud', label: 'Cloud API (Meta)' },
];

/** Turns a company name into a usable slug so the field is rarely typed. */
function slugify(value) {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export async function render() {
  const { providers, platform_default: platformDefault } = await endpoints.listProviders();
  const fields = {
    name: input({ id: 'f-name', placeholder: 'Toko Sinar Jaya', required: true }),
    slug: input({ id: 'f-slug', placeholder: 'sinar-jaya', required: true, pattern: '[a-z0-9]+(-[a-z0-9]+)*' }),
    plan: select({ id: 'f-plan', value: 'growth', options: PLANS }),
    language: select({ id: 'f-lang', value: 'id', options: LANGUAGES }),
    channel: select({ id: 'f-channel', value: 'waha', options: CHANNELS }),
    phone: input({ id: 'f-phone', placeholder: '123456789012345' }),
    escalation: input({ id: 'f-esc', placeholder: '628123456789' }),
    token: input({ id: 'f-token', type: 'password', placeholder: 'EAAG...' }),
    persona: textarea({
      id: 'f-persona',
      rows: 5,
      placeholder:
        'Toko elektronik di Surabaya. Buka 09.00-17.00 WIB. Melayani pengiriman se-Jawa Timur. Garansi resmi 1 tahun.',
    }),
    greeting: input({ id: 'f-greeting', placeholder: 'Halo! Ada yang bisa kami bantu?' }),
    provider: select({
      id: 'f-provider',
      value: 'pesat',
      options: providers.map((provider) => ({ value: provider.id, label: provider.label })),
    }),
    model: input({ id: 'f-model', placeholder: `default platform: ${platformDefault.model}` }),
    llmKey: input({ id: 'f-llm-key', type: 'password', placeholder: 'API key milik Anda' }),
    baseUrl: input({ id: 'f-base-url', placeholder: 'https://...' }),
  };

  const modelHint = h('span', { class: 'hint' });
  const baseUrlField = field({
    label: 'Base URL endpoint', id: 'f-base-url', control: fields.baseUrl,
    hint: 'Khusus provider Lain-lain; wajib HTTPS dan OpenAI-compatible.',
  });
  const syncProvider = () => {
    const chosen = providers.find((provider) => provider.id === fields.provider.value);
    baseUrlField.hidden = chosen?.base_url !== null;
    modelHint.textContent = chosen?.example_models?.length
      ? `Contoh model: ${chosen.example_models.join(', ')}. ${chosen.id === 'pesat' ? 'Kosongkan untuk default platform.' : 'Isi model yang tersedia di akun provider.'}`
      : 'Masukkan nama model sesuai dokumentasi provider.';
  };
  fields.provider.addEventListener('change', syncProvider);
  syncProvider();

  // Slug follows the name until the user edits it directly.
  let slugTouched = false;
  fields.slug.addEventListener('input', () => {
    slugTouched = true;
  });
  fields.name.addEventListener('input', () => {
    if (!slugTouched) fields.slug.value = slugify(fields.name.value);
  });

  // --- Channel-aware WhatsApp card ----------------------------------------

  const metaGuideBtn = button({
    label: 'Panduan ambil token Meta',
    iconName: 'info',
    size: 'sm',
    onClick: () => openMetaGuide(),
  });

  const metaFields = h(
    'div',
    { class: 'col', style: { gap: '16px' } },
    notice(
      'Opsional: Nomor WhatsApp bisa diisi sekarang, atau dihubungkan nanti lewat tombol "Hubungkan WhatsApp via Facebook" di Pengaturan.',
      'info',
    ),
    h(
      'div',
      { class: 'grid form' },
      field({
        label: 'Phone number ID',
        id: 'f-phone',
        control: fields.phone,
        hint: 'Penentu tenant mana yang menerima pesan masuk.',
      }),
      field({
        label: 'Meta access token',
        id: 'f-token',
        control: fields.token,
      }),
    ),
  );

  const wahaHint = notice(
    'Setelah company dibuat, hubungkan nomor WhatsApp dengan scan QR di halaman Perangkat.',
    'info',
  );

  const escalationField = field({
    label: 'Nomor HP tim Anda',
    id: 'f-esc',
    control: fields.escalation,
    hint: 'Bot akan menghubungi nomor ini saat perlu bantuan manusia.',
  });

  const waCardBody = h('div', {});
  const waCardHead = h('div', {});
  const waCard = card(waCardHead, cardBody(
    h('div', { class: 'col', style: { gap: '16px' } },
      waCardBody,
      h('div', { class: 'grid form' }, escalationField),
    ),
  ));

  const syncChannel = () => {
    const ch = fields.channel.value;
    if (ch === 'cloud') {
      waCardHead.replaceChildren(cardHead('Sambungan WhatsApp — Cloud API', metaGuideBtn));
      waCardBody.replaceChildren(metaFields);
    } else {
      waCardHead.replaceChildren(cardHead('Sambungan WhatsApp — WAHA'));
      waCardBody.replaceChildren(wahaHint);
    }
  };
  fields.channel.addEventListener('change', syncChannel);
  syncChannel();

  const errorSlot = h('div', {});
  const submit = button({ label: 'Buat tenant', variant: 'primary', type: 'submit' });

  const form = h(
    'form',
    {
      onSubmit: async (event) => {
        event.preventDefault();
        errorSlot.replaceChildren();
        setLoading(submit, true);

        try {
          const ch = fields.channel.value;
          const result = await endpoints.createTenant({
            name: fields.name.value,
            slug: fields.slug.value,
            plan: fields.plan.value,
            language: fields.language.value,
            channel: ch,
            ...(ch === 'cloud' ? {
              wa_phone_number_id: fields.phone.value,
              wa_access_token: fields.token.value,
            } : {}),
            escalation_number: fields.escalation.value,
            persona: fields.persona.value,
            greeting: fields.greeting.value,
            llm_provider: fields.provider.value,
            model: fields.model.value,
            llm_api_key: fields.llmKey.value,
            llm_base_url: fields.provider.value === 'custom' ? fields.baseUrl.value : '',
          });

          toast('Tenant dibuat.', 'success');

          // The key is unrecoverable afterwards, so it gets a blocking dialog
          // rather than a panel the user can scroll past.
          // Everything the owner needs to hand this client its login, in one
          // place: the key, the one-click link, and the message to send.
          await openClientAccess(result.tenant, { freshKey: result.api_key });

          go(tenantPath(result.tenant.id, 'kb'));
        } catch (error) {
          errorSlot.replaceChildren(notice(error.message, 'danger'));
        } finally {
          setLoading(submit, false);
        }
      },
    },
    card(
      cardHead('Identitas company'),
      cardBody(
        h(
          'div',
          { class: 'grid form' },
          field({ label: 'Nama company', id: 'f-name', control: fields.name }),
          field({
            label: 'ID singkat',
            id: 'f-slug',
            control: fields.slug,
            hint: 'Otomatis dari nama. Huruf kecil, angka, dan strip.',
          }),
          field({ label: 'Paket', id: 'f-plan', control: fields.plan }),
          field({ label: 'Bahasa bot', id: 'f-lang', control: fields.language }),
          field({ label: 'Cara sambung WhatsApp', id: 'f-channel', control: fields.channel, hint: 'WAHA: cukup scan QR. Cloud API: perlu akun Meta Business.' }),
        ),
      ),
    ),
    h('div', { style: { height: '16px' } }),
    waCard,
    h('div', { style: { height: '16px' } }),
    card(
      cardHead('Model AI'),
      cardBody(
        h('div', { class: 'col', style: { gap: '16px' } },
          notice('Gunakan PesatRouter (tanpa perlu API key sendiri), atau masukkan API key dari DeepSeek, Claude, atau OpenAI.', 'info'),
          h('div', { class: 'grid form' },
            field({ label: 'Provider', id: 'f-provider', control: fields.provider }),
            h('div', { class: 'field' }, h('label', { for: 'f-model', text: 'Model' }), fields.model, modelHint),
            field({ label: 'API key provider', id: 'f-llm-key', control: fields.llmKey, hint: 'Wajib untuk DeepSeek, Claude, OpenAI, dan provider custom.' }),
          ),
          baseUrlField,
        ),
      ),
    ),
    h('div', { style: { height: '16px' } }),
    card(
      cardHead('Perilaku bot'),
      cardBody(
        h(
          'div',
          { class: 'col', style: { gap: '16px' } },
          field({
            label: 'Deskripsi bisnis',
            id: 'f-persona',
            control: fields.persona,
            hint: 'Ceritakan tentang bisnis ini. Bot akan pakai info ini untuk menjawab pelanggan.',
          }),
          field({ label: 'Sapaan pertama', id: 'f-greeting', control: fields.greeting, hint: 'Pesan pembuka saat pelanggan pertama kali chat.' }),
          notice('Bot hanya menjawab berdasarkan info bisnis dan dokumen yang diunggah. Kalau tidak tahu jawabannya, bot akan menyerahkan chat ke tim Anda.', 'warn'),
        ),
      ),
    ),
    h('div', { class: 'row', style: { marginTop: '16px' } }, submit),
    errorSlot,
  );

  const urlInput = input({ id: 'onboard-url', type: 'text', placeholder: 'https://bisnisanda.com' });
  const optNameInput = input({ id: 'onboard-name', type: 'text', placeholder: 'Opsional (diambil otomatis dari website)' });
  const urlSubmit = button({
    label: 'Riset Online & Buat Company Otomatis',
    iconName: 'sparkles',
    variant: 'primary',
    type: 'button',
    onClick: async () => {
      const website_url = urlInput.value.trim();
      if (!website_url) {
        toast('Masukkan URL website bisnisnya dulu.', 'error');
        urlInput.focus();
        return;
      }
      setLoading(urlSubmit, true);
      try {
        const res = await endpoints.onboardTenantFromUrl({
          website_url,
          name: optNameInput.value.trim() || undefined,
          channel: 'waha',
        });
        toast(`Berhasil riset online & membuat ${res.tenant.name}!`, 'success');
        go(tenantPath(res.tenant.id, 'setup'));
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        setLoading(urlSubmit, false);
      }
    },
  });

  const urlOnboardingCard = card(
    cardHead('Onboarding Cepat: Cukup Masukkan URL Website'),
    cardBody(
      h('div', { class: 'col', style: { gap: '14px' } },
        notice('Cukup masukkan link website bisnisnya. Sistem akan riset online terlebih dahulu, mengisi profil & Knowledge Base secara otomatis, lalu lanjut ke AI Interview jika ada detail tambahan.', 'info'),
        h('div', { class: 'grid form' },
          field({ label: 'URL Website Bisnis', id: 'onboard-url', control: urlInput, hint: 'Contoh: https://jdp.team atau namatoko.com' }),
          field({ label: 'Nama Company (opsional)', id: 'onboard-name', control: optNameInput }),
        ),
        h('div', { class: 'row' }, urlSubmit),
      ),
    ),
  );

  requestAnimationFrame(() => urlInput.focus());

  return h(
    'div',
    {},
    pageHead('Tambah Company Baru', 'Cukup masukkan URL website, sistem akan riset online dan menyiapkan bot secara otomatis.', [
      h(
        'a',
        { class: 'btn btn--ghost', href: '#/tenants' },
        h('span', { class: 'btn-label', text: 'Batal' }),
      ),
    ]),
    h('div', { class: 'col', style: { maxWidth: '840px', gap: '20px' } },
      urlOnboardingCard,
      h('details', { style: { border: '1px solid var(--c-border)', borderRadius: '12px', padding: '14px 18px' } },
        h('summary', { style: { cursor: 'pointer', fontWeight: '600', color: 'var(--c-text-2)' } }, 'Atau isi manual (opsi lanjutan)'),
        h('div', { style: { marginTop: '16px' } }, form),
      ),
    ),
  );
}
