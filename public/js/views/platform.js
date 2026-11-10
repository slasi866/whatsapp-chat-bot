import { h } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { fmtDateTime } from '../core/format.js';
import { pageHead } from '../components/shell.js';
import { openPlatformMetaGuide } from '../components/platform-meta-guide.js';
import {
  badge,
  button,
  card,
  cardBody,
  cardHead,
  field,
  input,
  kvList,
  notice,
  select,
  setLoading,
} from '../components/ui.js';
import { skeletonCards } from '../components/feedback.js';
import { confirmDialog, infoDialog } from '../core/modal.js';
import { toast } from '../core/toast.js';

/**
 * Platform model credentials.
 *
 * The deployment ships with a provider, a model and a key in its environment.
 * This screen writes an override into the database, so the owner can move the
 * whole platform onto their own DeepSeek, Claude or OpenAI account without a
 * terminal. Tenants that brought their own key are untouched by anything here.
 */

export function skeleton() {
  return h(
    'div',
    {},
    pageHead('Pengaturan platform', 'Memuat...', [], 'Platform'),
    skeletonCards(3),
  );
}



export async function render({ isCurrent = () => true } = {}) {
  const [settings, { providers }, extras] = await Promise.all([
    endpoints.platformLlm(),
    endpoints.listProviders(),
    endpoints.platformSettings().catch(() => ({ notify_webhook: '', rates: {} })),
  ]);
  if (!isCurrent()) return h('div');

  let current = settings;

  const providerSelect = select({
    id: 'p-provider',
    value: current.provider,
    options: providers.map((provider) => ({ value: provider.id, label: provider.label })),
  });
  const modelInput = input({
    id: 'p-model',
    value: current.model ?? '',
    placeholder: current.env_default.model ?? 'nama model',
  });
  const keyInput = input({
    id: 'p-key',
    type: 'password',
    placeholder: current.key_from_console
      ? 'tersimpan, kosongkan bila tidak diubah'
      : 'API key dari akun provider Anda',
  });
  const baseUrlInput = input({
    id: 'p-base-url',
    value: current.base_url ?? '',
    placeholder: 'https://...',
  });

  const modelHint = h('span', { class: 'hint' });
  const baseUrlField = field({
    label: 'Base URL endpoint',
    id: 'p-base-url',
    control: baseUrlInput,
    hint: 'Harus https dan berformat OpenAI-compatible.',
  });

  /**
   * Only the platform router and a custom endpoint take a URL; every other
   * vendor has exactly one address, which the backend already knows.
   */
  function syncProvider() {
    const chosen = providers.find((provider) => provider.id === providerSelect.value);
    const needsUrl = chosen?.id === 'custom' || chosen?.id === 'pesat';
    baseUrlField.hidden = !needsUrl;
    modelHint.textContent = chosen?.example_models?.length
      ? `Contoh model: ${chosen.example_models.join(', ')}.`
      : 'Masukkan nama model persis seperti di dokumentasi provider Anda.';
  }
  providerSelect.addEventListener('change', syncProvider);
  syncProvider();

  const statusSlot = h('div', { class: 'col', style: { gap: '10px' } });

  function drawStatus() {
    const chosen = providers.find((provider) => provider.id === current.provider);
    statusSlot.replaceChildren(
      kvList([
        [
          'Sumber kredensial',
          current.source === 'console'
            ? badge('key dari console', 'success', true)
            : badge('key dari deployment', 'info', true),
        ],
        ['Provider aktif', chosen?.label ?? current.provider],
        ['Model default', current.model || '(belum diisi)', { mono: Boolean(current.model) }],
        ['Endpoint', current.base_url || '(belum diisi)', { mono: Boolean(current.base_url) }],
        ['API key', current.key_set ? badge('tersimpan', 'success') : badge('belum ada', 'danger')],
        [
          'Terakhir diubah',
          current.updated_at ? fmtDateTime(current.updated_at) : 'belum pernah dari console',
        ],
      ]),
    );
  }
  drawStatus();

  const errorSlot = h('div', {});
  const saveButton = button({ label: 'Simpan kredensial', variant: 'primary', type: 'submit' });

  const testButton = button({
    label: 'Tes koneksi',
    iconName: 'zap',
    onClick: async () => {
      setLoading(testButton, true);
      try {
        const result = await endpoints.diagnoseLlm();
        const rows = [
          ['Model', String(result.model ?? '-')],
          ['Endpoint terjangkau', result.reachable ? 'ya' : 'tidak'],
          ['Tool calling didukung', result.tool_calling ? 'ya' : 'TIDAK'],
          ['Waktu respons', `${result.elapsed_ms} ms`],
          ['Token input/output', `${result.input_tokens} / ${result.output_tokens}`],
        ];
        await infoDialog({
          title: 'Tes kredensial platform',
          wide: true,
          description: result.tool_calling
            ? 'Key dan model bekerja, termasuk tool calling yang dipakai eskalasi dan penangkapan lead.'
            : 'Model menjawab, tetapi tool calling TIDAK berfungsi. Eskalasi ke agent dan penangkapan lead akan mati diam-diam.',
          content: h(
            'div',
            { class: 'col', style: { gap: '12px' } },
            kvList(rows),
            result.reply_preview && h('div', { class: 'passage-text', text: result.reply_preview }),
            result.error && notice(result.error, 'danger'),
          ),
        });
      } catch (error) {
        await infoDialog({
          title: 'Provider tidak bisa dihubungi',
          description: 'Bot tidak akan bisa membalas sampai ini beres.',
          content: notice(error.message, 'danger'),
        });
      } finally {
        setLoading(testButton, false);
      }
    },
  });

  const revertButton = button({
    label: 'Kembali ke key deployment',
    variant: 'ghost',
    onClick: async () => {
      const confirmed = await confirmDialog({
        title: 'Hapus key dari console?',
        description:
          'Platform akan kembali memakai LLM_API_KEY yang dipasang lewat wrangler. Key yang tersimpan di database dihapus dan tidak bisa dikembalikan.',
        confirmLabel: 'Hapus key',
      });
      if (!confirmed) return;
      try {
        current = await endpoints.updatePlatformLlm({ llm_provider: 'pesat', clear_key: true });
        providerSelect.value = current.provider;
        modelInput.value = current.model ?? '';
        baseUrlInput.value = current.base_url ?? '';
        keyInput.value = '';
        keyInput.placeholder = 'API key dari akun provider Anda';
        revertButton.hidden = true;
        syncProvider();
        drawStatus();
        toast('Kembali memakai kredensial deployment.', 'success');
      } catch (error) {
        toast(error.message, 'error');
      }
    },
  });

  revertButton.hidden = !current.key_from_console;

  const form = h(
    'form',
    {
      onSubmit: async (event) => {
        event.preventDefault();
        errorSlot.replaceChildren();
        setLoading(saveButton, true);
        try {
          current = await endpoints.updatePlatformLlm({
            llm_provider: providerSelect.value,
            model: modelInput.value.trim(),
            llm_base_url: baseUrlInput.value.trim(),
            llm_api_key: keyInput.value.trim(),
          });
          keyInput.value = '';
          keyInput.placeholder = current.key_from_console
            ? 'tersimpan, kosongkan bila tidak diubah'
            : 'API key dari akun provider Anda';
          modelInput.value = current.model ?? '';
          baseUrlInput.value = current.base_url ?? '';
          revertButton.hidden = !current.key_from_console;
          drawStatus();
          toast('Kredensial platform disimpan.', 'success');

          // Pinned tenant models belong to the old vendor, so the backend
          // clears them; saying so is the difference between a surprise and
          // an expected consequence.
          if (current.models_cleared) {
            errorSlot.replaceChildren(
              notice(
                `Provider berubah, jadi model khusus pada ${current.models_cleared} tenant dikosongkan agar mengikuti model platform yang baru. Atur ulang bila ada tenant yang perlu model berbeda.`,
                'warn',
              ),
            );
          }
        } catch (error) {
          errorSlot.replaceChildren(notice(error.message, 'danger'));
        } finally {
          setLoading(saveButton, false);
        }
      },
    },
    card(
      cardHead('Kredensial model platform', testButton),
      cardBody(
        h(
          'div',
          { class: 'col', style: { gap: '16px' } },
          notice(
            'Key di sini dipakai semua tenant yang belum membawa key sendiri. Tenant yang sudah mengisi API key di Pengaturan-nya tetap memakai key dan tagihan miliknya sendiri.',
            'info',
          ),
          h(
            'div',
            { class: 'grid form' },
            field({ label: 'Provider', id: 'p-provider', control: providerSelect }),
            h(
              'div',
              { class: 'field' },
              h('label', { for: 'p-model', text: 'Model default' }),
              modelInput,
              modelHint,
            ),
            field({
              label: 'API key provider',
              id: 'p-key',
              control: keyInput,
              hint: 'Disimpan terenkripsi dan tidak pernah bisa dibaca kembali dari console.',
            }),
          ),
          baseUrlField,
          h('div', { class: 'row wrap' }, saveButton, revertButton),
          errorSlot,
        ),
      ),
    ),
  );

  // --- Defaults every tenant inherits -----------------------------------

  const webhookInput = input({
    id: 'p-webhook',
    value: extras.notify_webhook ?? '',
    placeholder: 'https://hooks.slack.com/services/...',
  });
  const emailKeyInput = input({
    id: 'p-email-key',
    type: 'password',
    placeholder: extras.email?.key_set ? 'tersimpan, kosongkan bila tidak diubah' : 're_... dari Resend',
  });
  const emailFromInput = input({ id: 'p-email-from', value: extras.email?.from ?? '', placeholder: 'Pesat <notif@domainanda.com>' });
  const emailToInput = input({ id: 'p-email-to', value: extras.email?.to ?? '', placeholder: 'anda@domainanda.com' });

  const metaAppIdInput = input({
    id: 'p-meta-app-id',
    value: extras.meta?.meta_app_id ?? '',
    placeholder: 'Contoh: 123456789012345',
  });
  const metaConfigIdInput = input({
    id: 'p-meta-config-id',
    value: extras.meta?.meta_config_id ?? '',
    placeholder: 'Contoh: 987654321098765',
  });

  const rateInputs = {
    rate_input_per_million: input({ id: 'p-rate-in', type: 'number', min: '0', value: extras.rates?.input ?? '' }),
    rate_output_per_million: input({ id: 'p-rate-out', type: 'number', min: '0', value: extras.rates?.output ?? '' }),
    rate_embedding_per_million: input({ id: 'p-rate-emb', type: 'number', min: '0', value: extras.rates?.embedding ?? '' }),
  };
  for (const control of Object.values(rateInputs)) control.step = 'any';

  const settingsError = h('div', {});
  const saveSettings = button({ label: 'Simpan default platform', variant: 'primary', type: 'submit' });

  const settingsForm = h(
    'form',
    {
      onSubmit: async (event) => {
        event.preventDefault();
        settingsError.replaceChildren();
        setLoading(saveSettings, true);
        try {
          const payload = {
            notify_webhook: webhookInput.value.trim(),
            email_from: emailFromInput.value.trim(),
            email_to: emailToInput.value.trim(),
            meta_app_id: metaAppIdInput.value.trim(),
            meta_config_id: metaConfigIdInput.value.trim(),
          };
          if (emailKeyInput.value.trim()) payload.email_key = emailKeyInput.value.trim();
          for (const [key, control] of Object.entries(rateInputs)) {
            payload[key] = control.value === '' ? '' : Number(control.value);
          }
          const saved = await endpoints.updatePlatformSettings(payload);
          emailKeyInput.value = '';
          emailKeyInput.placeholder = saved.email?.key_set
            ? 'tersimpan, kosongkan bila tidak diubah'
            : 're_... dari Resend';
          toast('Default platform disimpan.', 'success');
        } catch (error) {
          settingsError.replaceChildren(notice(error.message, 'danger'));
        } finally {
          setLoading(saveSettings, false);
        }
      },
    },
    card(
      cardHead('Default platform'),
      cardBody(
        h(
          'div',
          { class: 'col', style: { gap: '16px' } },
          notice(
            'Tarif di sini dipakai setiap tenant yang belum mengisi tarifnya sendiri, supaya angka biaya dan margin di halaman Pemakaian tidak kosong untuk client baru.',
            'info',
          ),
          field({
            label: 'URL notifikasi (webhook)',
            id: 'p-webhook',
            control: webhookInput,
            hint: 'Permintaan beta baru dan handover dikirim ke URL ini. Cocok untuk Slack, Discord, n8n, atau relay WhatsApp. Kosongkan untuk mematikan.',
          }),
          h(
            'div',
            { class: 'col', style: { gap: '10px' } },
            h(
              'div',
              { class: 'row' },
              h('span', { class: 'strong t-sm', text: 'Notifikasi email' }),
              h('span', { class: 'push' }, extras.email?.ready ? badge('aktif', 'success', true) : badge('belum aktif')),
            ),
            notice(
              'Worker tidak bisa mengirim email sendiri, jadi dipakai Resend. Buat akun di resend.com, verifikasi domain pengirim, lalu tempel API key-nya di sini. Selama key kosong, notifikasi email tidak dikirim dan webhook tetap jalan.',
              'info',
            ),
            h(
              'div',
              { class: 'grid form' },
              field({ label: 'Resend API key', id: 'p-email-key', control: emailKeyInput, hint: 'Disimpan di database platform, tidak pernah ditampilkan lagi.' }),
              field({ label: 'Pengirim', id: 'p-email-from', control: emailFromInput, hint: 'Harus domain yang sudah diverifikasi di Resend.' }),
              field({ label: 'Penerima', id: 'p-email-to', control: emailToInput, hint: 'Boleh beberapa email dipisah koma.' }),
            ),
          ),
          h(
            'div',
            { class: 'col', style: { gap: '10px' } },
            h(
              'div',
              { class: 'row' },
              h('span', { class: 'strong t-sm', text: 'Meta & WhatsApp Embedded Signup' }),
              h('span', { class: 'push' }, extras.meta?.embedded_signup_ready ? badge('siap digunakan', 'success', true) : badge('belum lengkap', 'warn')),
              button({
                label: 'Panduan aktivasi',
                iconName: 'info',
                size: 'sm',
                onClick: () => openPlatformMetaGuide(),
              }),
            ),
            notice(
              'Dengan Meta App ID dan Configuration ID, klien cukup klik "Hubungkan WhatsApp via Facebook" untuk menyambungkan nomor mereka secara instan tanpa perlu masuk ke Meta Developer Console.',
              'info',
            ),
            h(
              'div',
              { class: 'grid form' },
              field({
                label: 'Meta App ID',
                id: 'p-meta-app-id',
                control: metaAppIdInput,
                hint: 'App ID dari developers.facebook.com/apps.',
              }),
              field({
                label: 'Configuration ID (Embedded Signup)',
                id: 'p-meta-config-id',
                control: metaConfigIdInput,
                hint: 'Dibuat di Meta App Dashboard > WhatsApp > Quickstart / Configuration.',
              }),
            ),
          ),
          h(
            'div',
            { class: 'grid form' },
            field({ label: 'Biaya per juta token input (Rp)', id: 'p-rate-in', control: rateInputs.rate_input_per_million }),
            field({ label: 'Biaya per juta token output (Rp)', id: 'p-rate-out', control: rateInputs.rate_output_per_million }),
            field({ label: 'Biaya per juta token embedding (Rp)', id: 'p-rate-emb', control: rateInputs.rate_embedding_per_million }),
          ),
          h('div', { class: 'row' }, saveSettings),
          settingsError,
        ),
      ),
    ),
  );

  return h(
    'div',
    {},
    pageHead(
      'Pengaturan platform',
      'Provider dan API key model yang dipakai seluruh platform.',
      [],
      'Platform',
    ),
    h(
      'div',
      { class: 'grid split' },
      form,
      h(
        'div',
        { class: 'col', style: { gap: '16px' } },
        card(cardHead('Status saat ini'), cardBody(statusSlot)),
        settingsForm,
        card(
          cardHead('Cara kerjanya'),
          cardBody(
            h(
              'div',
              { class: 'col', style: { gap: '12px' } },
              h('p', {
                class: 'muted',
                text: 'Urutan yang dipakai bot saat membalas: key milik tenant bila ada, kalau tidak ada baru key platform di halaman ini, dan kalau halaman ini kosong barulah nilai dari deployment.',
              }),
              kvList([
                ['Model deployment', current.env_default.model ?? '-', { mono: true }],
                ['Endpoint deployment', current.env_default.base_url ?? '-', { mono: true }],
                [
                  'Key deployment',
                  current.env_default.key_set ? badge('terpasang', 'success') : badge('kosong', 'warn'),
                ],
              ]),
              notice(
                'Perubahan berlaku dalam waktu paling lama satu menit karena konfigurasi di-cache. Tekan Tes koneksi setelah menyimpan.',
                'info',
              ),
            ),
          ),
        ),
      ),
    ),
  );
}
