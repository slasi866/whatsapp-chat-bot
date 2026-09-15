import { h, mount } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { isAdmin, store } from '../core/store.js';
import { go } from '../core/router.js';
import { toast } from '../core/toast.js';
import { confirmDialog, infoDialog } from '../core/modal.js';
import { pageHead } from '../components/shell.js';
import { skeletonTable } from '../components/feedback.js';
import { openMetaGuide } from '../components/meta-guide.js';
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

const LANGUAGES = [
  { value: 'id', label: 'Bahasa Indonesia' },
  { value: 'en', label: 'English' },
  { value: 'ms', label: 'Bahasa Melayu' },
  { value: 'jv', label: 'Basa Jawa' },
];

const OBJECTIVES = [
  { value: 'penjualan', label: 'Penjualan, bot mengarahkan ke langkah berikutnya' },
  { value: 'layanan', label: 'Layanan, bot menjawab lalu selesai' },
];

const PLANS = [
  { value: 'starter', label: 'starter' },
  { value: 'growth', label: 'growth' },
  { value: 'scale', label: 'scale' },
];

const STATUSES = [
  { value: 'active', label: 'aktif' },
  { value: 'suspended', label: 'suspend' },
];

export function skeleton() {
  return h('div', {}, pageHead('Pengaturan', 'Memuat...'), skeletonTable(6, 2));
}

export async function render() {
  const tenant = store.tenant;
  const admin = isAdmin();
  const { providers, platform_default: platformDefault } = await endpoints.listProviders();

  const fields = {
    name: input({ id: 's-name', value: tenant.name }),
    language: select({ id: 's-lang', value: tenant.language, options: LANGUAGES }),
    objective: select({
      id: 's-objective',
      value: tenant.objective ?? 'penjualan',
      options: OBJECTIVES,
    }),
    escalation: input({ id: 's-esc', value: tenant.escalation_number ?? '' }),
    persona: textarea({ id: 's-persona', value: tenant.persona ?? '', rows: 6 }),
    greeting: input({ id: 's-greeting', value: tenant.greeting ?? '' }),
    fallback: input({ id: 's-fallback', value: tenant.fallback_message ?? '' }),
    phone: input({ id: 's-phone', value: tenant.wa_phone_number_id ?? '' }),
    token: input({
      id: 's-token',
      type: 'password',
      placeholder: 'kosongkan bila tidak diubah',
    }),
  };

  // Commercial fields exist only for the platform owner. A tenant sending them
  // is refused by the API, so they are not rendered at all.
  const adminFields = admin
    ? {
        plan: select({ id: 's-plan', value: tenant.plan, options: PLANS }),
        quota: input({ id: 's-quota', type: 'number', value: tenant.monthly_quota, min: '0' }),
        status: select({ id: 's-status', value: tenant.status, options: STATUSES }),
      }
    : null;

  // --- Model provider ----------------------------------------------------

  const providerSelect = select({
    id: 's-provider',
    value: tenant.llm_provider ?? 'pesat',
    options: providers.map((provider) => ({ value: provider.id, label: provider.label })),
  });
  const modelInput = input({
    id: 's-model',
    value: tenant.model ?? '',
    placeholder: `default platform: ${platformDefault.model}`,
  });
  const llmKeyInput = input({
    id: 's-llm-key',
    type: 'password',
    placeholder: tenant.llm_key_set ? 'tersimpan, kosongkan bila tidak diubah' : 'kosong = pakai key platform',
  });
  const baseUrlInput = input({
    id: 's-base-url',
    value: tenant.llm_base_url ?? '',
    placeholder: 'https://...',
  });

  const modelHint = h('span', { class: 'hint' });
  const baseUrlField = field({
    label: 'Base URL endpoint',
    id: 's-base-url',
    control: baseUrlInput,
    hint: 'Wajib untuk provider Lain-lain. Harus https dan berformat OpenAI-compatible.',
  });

  /** Only a custom endpoint needs a URL, so the field appears with it. */
  function syncProvider() {
    const chosen = providers.find((provider) => provider.id === providerSelect.value);
    baseUrlField.hidden = chosen?.base_url !== null;
    modelHint.textContent = chosen?.example_models?.length
      ? `Contoh model: ${chosen.example_models.join(', ')}. Kosongkan untuk mengikuti default platform.`
      : 'Masukkan nama model sesuai dokumentasi provider Anda.';
  }
  providerSelect.addEventListener('change', syncProvider);
  syncProvider();

  const diagButton = button({
    label: 'Cek provider tenant ini',
    iconName: 'zap',
    onClick: async () => {
      setLoading(diagButton, true);
      try {
        const result = await endpoints.diagnoseTenantLlm(store.tenantId);
        await showDiagnostics(result);
      } catch (error) {
        // A failing provider answers with 502 and a body worth reading, which
        // the client throws as an error message.
        await infoDialog({
          title: 'Provider tidak bisa dihubungi',
          description: 'Bot tidak akan bisa membalas sampai ini beres.',
          content: notice(error.message, 'danger'),
        });
      } finally {
        setLoading(diagButton, false);
      }
    },
  });

  const errorSlot = h('div', {});
  const saveButton = button({ label: 'Simpan perubahan', variant: 'primary', type: 'submit' });

  const form = h(
    'form',
    {
      onSubmit: async (event) => {
        event.preventDefault();
        errorSlot.replaceChildren();
        setLoading(saveButton, true);

        const body = {
          name: fields.name.value,
          language: fields.language.value,
          objective: fields.objective.value,
          model: modelInput.value,
          llm_provider: providerSelect.value,
          llm_base_url: baseUrlInput.value,
          escalation_number: fields.escalation.value,
          persona: fields.persona.value,
          greeting: fields.greeting.value,
          fallback_message: fields.fallback.value,
          wa_phone_number_id: fields.phone.value,
        };
        if (fields.token.value) body.wa_access_token = fields.token.value;
        // Sent only when touched, so saving the form does not wipe a stored key.
        if (llmKeyInput.value) body.llm_api_key = llmKeyInput.value;
        if (adminFields) {
          body.plan = adminFields.plan.value;
          body.monthly_quota = Number(adminFields.quota.value);
          body.status = adminFields.status.value;
        }

        try {
          const result = await endpoints.updateTenant(store.tenantId, body);
          store.tenant = result.tenant;
          fields.token.value = '';
          llmKeyInput.value = '';
          toast('Pengaturan disimpan.', 'success');
        } catch (requestError) {
          errorSlot.replaceChildren(notice(requestError.message, 'danger'));
        } finally {
          setLoading(saveButton, false);
        }
      },
    },
    h(
      'div',
      { class: 'col', style: { gap: '16px' } },
      card(
        cardHead('Perilaku bot'),
        cardBody(
          h(
            'div',
            { class: 'col', style: { gap: '16px' } },
            h(
              'div',
              { class: 'grid form' },
              field({ label: 'Nama company', id: 's-name', control: fields.name }),
              field({ label: 'Bahasa balasan', id: 's-lang', control: fields.language }),
              field({
                label: 'Tujuan bot',
                id: 's-objective',
                control: fields.objective,
                hint: 'Menentukan apakah bot mengarahkan ke pembelian atau hanya menjawab.',
              }),
              field({
                label: 'Nomor agent untuk eskalasi',
                id: 's-esc',
                control: fields.escalation,
                hint: 'Dikirimi notifikasi saat bot menyerahkan percakapan.',
              }),
            ),
            field({
              label: 'Tentang bisnis (persona)',
              id: 's-persona',
              control: fields.persona,
              hint: 'Konteks tetap. Fakta yang sering berubah sebaiknya masuk knowledge base, bukan di sini.',
            }),
            field({ label: 'Sapaan pertama', id: 's-greeting', control: fields.greeting }),
            field({
              label: 'Pesan cadangan saat bot gagal',
              id: 's-fallback',
              control: fields.fallback,
              hint: 'Dipakai saat kuota habis atau terjadi kegagalan teknis.',
            }),
          ),
        ),
      ),

      card(
        cardHead('Model AI'),
        cardBody(
          h(
            'div',
            { class: 'col', style: { gap: '16px' } },
            notice(
              'Kosongkan API key untuk memakai key platform, dan tagihannya ikut kami. Kalau Anda mengisi key sendiri, panggilan model memakai akun Anda dan ditagih langsung oleh provider tersebut.',
              'info',
            ),
            h(
              'div',
              { class: 'grid form' },
              field({ label: 'Provider', id: 's-provider', control: providerSelect }),
              h(
                'div',
                { class: 'field' },
                h('label', { for: 's-model', text: 'Model' }),
                modelInput,
                modelHint,
              ),
              field({
                label: 'API key provider',
                id: 's-llm-key',
                control: llmKeyInput,
                hint: 'Disimpan terenkripsi dan tidak bisa dibaca kembali.',
              }),
            ),
            baseUrlField,
            h('div', { class: 'row' }, diagButton),
          ),
        ),
      ),

      card(
        cardHead(
          'Sambungan WhatsApp',
          button({
            label: 'Panduan ambil token Meta',
            iconName: 'info',
            size: 'sm',
            onClick: () => openMetaGuide(),
          }),
        ),
        cardBody(
          h(
            'div',
            { class: 'grid form' },
            field({
              label: 'Phone number ID',
              id: 's-phone',
              control: fields.phone,
              hint: 'Penentu tenant mana yang menerima pesan masuk.',
            }),
            field({
              label: 'Access token baru',
              id: 's-token',
              control: fields.token,
              hint: 'Token lama tidak bisa ditampilkan karena tersimpan terenkripsi.',
            }),
          ),
        ),
      ),

      adminFields &&
        card(
          cardHead('Komersial'),
          cardBody(
            h(
              'div',
              { class: 'col', style: { gap: '16px' } },
              notice('Bagian ini hanya terlihat dan bisa diubah oleh admin platform.', 'info'),
              h(
                'div',
                { class: 'grid form' },
                field({ label: 'Paket', id: 's-plan', control: adminFields.plan }),
                field({
                  label: 'Kuota pesan per bulan',
                  id: 's-quota',
                  control: adminFields.quota,
                }),
                field({
                  label: 'Status',
                  id: 's-status',
                  control: adminFields.status,
                  hint: 'Tenant suspend tidak dijawab bot sama sekali.',
                }),
              ),
            ),
          ),
        ),

      h('div', { class: 'row' }, saveButton),
      errorSlot,
    ),
  );

  const dangerCard = admin
    ? card(
        cardHead('Tindakan admin'),
        cardBody(
          h(
            'div',
            { class: 'col', style: { gap: '14px' } },
            h('p', {
              class: 'muted t-sm',
              text: 'Rotasi key mencabut key lama milik client seketika. Penghapusan tenant tidak bisa dibatalkan.',
            }),
            h(
              'div',
              { class: 'row wrap' },
              button({
                label: 'Rotasi API key',
                iconName: 'key',
                onClick: async () => {
                  const confirmed = await confirmDialog({
                    title: 'Rotasi API key?',
                    description:
                      'Key lama langsung tidak berlaku. Dashboard client akan meminta login lagi dengan key baru.',
                    confirmLabel: 'Rotasi sekarang',
                    danger: true,
                  });
                  if (!confirmed) return;
                  try {
                    const result = await endpoints.rotateKey(store.tenantId);
                    await infoDialog({
                      title: 'API key baru',
                      description: 'Hanya ditampilkan sekali. Simpan lalu kirimkan ke client.',
                      closeLabel: 'Sudah saya simpan',
                      content: copyField(result.api_key),
                    });
                  } catch (error) {
                    toast(error.message, 'error');
                  }
                },
              }),
              button({
                label: 'Hapus tenant',
                iconName: 'trash',
                variant: 'danger',
                onClick: async () => {
                  const confirmed = await confirmDialog({
                    title: `Hapus ${tenant.name}?`,
                    description:
                      'Seluruh percakapan, dokumen, vektor, lead, dan riwayat pemakaian tenant ini akan hilang permanen.',
                    confirmLabel: 'Hapus permanen',
                    danger: true,
                  });
                  if (!confirmed) return;
                  try {
                    await endpoints.deleteTenant(store.tenantId);
                    store.tenant = null;
                    store.tenantId = null;
                    toast('Tenant dihapus.', 'success');
                    go('#/tenants');
                  } catch (error) {
                    toast(error.message, 'error');
                  }
                },
              }),
            ),
          ),
        ),
      )
    : null;

  return h(
    'div',
    {},
    pageHead('Pengaturan', `${tenant.name} · ${tenant.slug}`),
    h('div', { class: 'col', style: { gap: '16px', maxWidth: '860px' } }, form, dangerCard),
  );

  // --- Helpers -----------------------------------------------------------

  function showDiagnostics(result) {
    const rows = [
      ['Provider', result.provider],
      ['Model', result.model],
      ['Endpoint', result.base_url],
      ['Terjangkau', result.reachable ? 'ya' : 'tidak'],
      ['Tool calling didukung', result.tool_calling ? 'ya' : 'TIDAK'],
      ['Tool yang dipanggil', (result.tools_called ?? []).join(', ') || '-'],
      ['Waktu respons', `${result.elapsed_ms} ms`],
      ['Token input/output', `${result.input_tokens} / ${result.output_tokens}`],
    ];
    return infoDialog({
      title: 'Diagnosa provider tenant',
      description: result.tool_calling
        ? 'Tool calling berfungsi, jadi eskalasi ke agent dan penangkapan lead akan jalan.'
        : 'Tool calling TIDAK berfungsi pada provider ini. Bot tetap membalas, tetapi eskalasi dan penangkapan lead akan mati diam-diam.',
      wide: true,
      content: h(
        'div',
        { class: 'col', style: { gap: '8px' } },
        rows.map(([label, value]) =>
          h(
            'div',
            { class: 'row' },
            h('span', { class: 'muted t-sm', style: { minWidth: '190px' }, text: label }),
            h('span', { class: 'strong', text: String(value) }),
          ),
        ),
        result.reply_preview && h('div', { class: 'passage-text', text: result.reply_preview }),
      ),
    });
  }
}
