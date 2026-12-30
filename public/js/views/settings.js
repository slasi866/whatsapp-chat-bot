import { h, mount } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { isAdmin, store } from '../core/store.js';
import { go } from '../core/router.js';
import { toast } from '../core/toast.js';
import { confirmDialog, infoDialog, typeToConfirmDialog } from '../core/modal.js';
import { icon } from '../components/icon.js';
import { pageHead } from '../components/shell.js';
import { skeletonTable } from '../components/feedback.js';
import { openMetaGuide } from '../components/meta-guide.js';
import { openClientAccess } from '../components/client-access.js';
import { hoursEditor } from '../components/hours-editor.js';
import { wahaConnectCard } from '../components/waha-connect.js';
import { launchWhatsAppSignup } from '../components/meta-embedded.js';
import { bindDraft } from '../core/draft.js';
import { fmtDateTime, fmtNumber } from '../core/format.js';
import {
  badge,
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
  { value: 'penjualan', label: 'Jualan — bot mengarahkan pelanggan untuk membeli' },
  { value: 'layanan', label: 'Layanan — bot menjawab pertanyaan pelanggan' },
];

const CHANNELS = [
  { value: 'cloud', label: 'WhatsApp resmi (Meta Cloud API)' },
  { value: 'waha', label: 'WAHA, server sendiri' },
];

const BOT_MODES = [
  { value: 'knowledge', label: 'Jawab pelanggan — berdasarkan info bisnis yang diisi' },
  { value: 'advisor', label: 'Hybrid Advisor + Knowledge Base — diagnosa interaktif 5 langkah' },
];

const PLANS = [
  { value: 'trial', label: 'Trial (100 chat / bln)' },
  { value: 'starter', label: 'Starter (1.000 chat / bln)' },
  { value: 'growth', label: 'Growth (5.000 chat / bln)' },
  { value: 'scale', label: 'Scale (25.000 chat / bln)' },
];

const STATUSES = [
  { value: 'active', label: 'aktif' },
  { value: 'suspended', label: 'suspend' },
];
const PLAN_DEFAULTS = { trial: 100, starter: 1000, pro: 5000, enterprise: 50000, growth: 5000, scale: 25000 };

export function skeleton() {
  return h('div', {}, pageHead('Pengaturan', 'Memuat...'), skeletonTable(6, 2));
}


/**
 * What a client sees about their WhatsApp connection: the fact of it, and
 * nothing they could break. The QR lives on the platform side.
 */
function wahaStatusForClient(tenant) {
  const slot = h('div', { class: 'col', style: { gap: '8px' } });
  const fill = (state) => {
    const connected = state?.status === 'WORKING';
    mount(
      slot,
      h(
        'div',
        { class: 'col', style: { gap: '8px' } },
        h(
          'div',
          { class: 'row', style: { gap: '10px', alignItems: 'center' } },
          h('span', { class: 'strong', text: 'Nomor WhatsApp' }),
          connected ? badge('tersambung', 'success', true) : badge('belum tersambung', 'warn', true),
          connected && state.number ? h('span', { class: 't-sm', text: `+${state.number}` }) : null,
        ),
        h('p', {
          class: 'muted t-sm',
          text: connected
            ? 'Bot aktif menerima dan membalas pesan di nomor ini.'
            : 'Nomor belum terhubung. Hubungi tim kami untuk proses koneksi — hanya butuh sekitar 1 menit dan Anda cukup siapkan HP-nya.',
        }),
      ),
    );
  };
  mount(slot, h('p', { class: 'muted t-sm', text: 'Memeriksa status nomor...' }));
  endpoints.wahaSession(tenant.id).then(fill).catch(() => fill(null));
  return card(cardHead('Status nomor WhatsApp'), cardBody(slot));
}

export async function render({ isCurrent = () => true } = {}) {
  const tenant = store.tenant;
  const tenantId = tenant.id;
  const admin = isAdmin();
  const { providers, platform_default: platformDefault } = await endpoints.listProviders();
  if (!isCurrent()) return h('div');
  let draft;
  let clearProviderKey = false;
  const readinessSlot = h('div');
  async function readiness() {
    try { const data = await endpoints.readiness(tenantId); if (!isCurrent()) return;
      mount(readinessSlot, card(cardHead(data.ready ? 'Semua siap!' : 'Persiapan sebelum mulai'), cardBody(
        h('ul', { style: { listStyle: 'none', padding: 0, margin: '8px 0', display: 'flex', flexDirection: 'column', gap: '8px' } }, data.checks.map((check) => h('li', { style: { display: 'inline-flex', alignItems: 'center', gap: '8px', color: check.ok ? 'var(--c-brand)' : 'var(--c-text-muted)' } }, [
          check.ok ? icon('check', 14) : icon('alert', 14),
          h('span', { text: check.label, style: { color: 'var(--c-text)' } }),
        ]))),
        h('p', { class: 'hint', text: 'Setelah mengubah pengaturan, sebaiknya tes ulang bot untuk memastikan semuanya berjalan.' }))));
    } catch (error) { mount(readinessSlot, notice(error.message, 'warn')); }
  }

  const fields = {
    name: input({ id: 's-name', value: tenant.name, required: true }),
    escalationTemplate: input({ id: 's-escalation-template', value: tenant.escalation_template ?? '' }),
    escalationLanguage: input({ id: 's-escalation-language', value: tenant.escalation_template_language ?? 'id' }),
    language: select({ id: 's-lang', value: tenant.language, options: LANGUAGES }),
    botMode: select({
      id: 's-bot-mode',
      value: tenant.bot_mode ?? 'knowledge',
      options: BOT_MODES,
    }),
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
    channel: select({ id: 's-channel', value: tenant.channel ?? 'cloud', options: CHANNELS }),
    wahaBaseUrl: input({ id: 's-waha-url', value: tenant.waha_base_url ?? '', placeholder: 'https://waha.domainanda.com' }),
    wahaSession: input({ id: 's-waha-session', value: tenant.waha_session ?? 'default', placeholder: 'default' }),
    wahaKey: input({
      id: 's-waha-key',
      type: 'password',
      placeholder: tenant.waha_key_set ? 'tersimpan, kosongkan bila tidak diubah' : 'X-Api-Key server WAHA',
    }),
    appSecret: input({
      id: 's-app-secret',
      type: 'password',
      placeholder: tenant.wa_app_secret_set ? 'tersimpan, kosongkan bila tidak diubah' : 'hanya untuk Meta App sendiri',
    }),
  };

  // Opening hours: stored as JSON by the API, edited as seven rows here.
  const hours = hoursEditor(tenant.business_hours);

  // Commercial fields exist only for the platform owner. A tenant sending them
  // is refused by the API, so they are not rendered at all.
  const adminFields = admin
    ? {
        plan: select({ id: 's-plan', value: tenant.plan, options: PLANS }),
        quota: input({ id: 's-quota', type: 'number', value: tenant.monthly_quota, min: '0' }),
        status: select({ id: 's-status', value: tenant.status, options: STATUSES }),
      }
    : null;
  const commercialRates = admin ? Object.fromEntries(['monthly_revenue','input_cost_per_million','output_cost_per_million','embedding_cost_per_million']
    .map((key) => [key, input({ id: `s-${key}`, type: 'number', min: '0', value: tenant[key] ?? '' })])) : {};
  for (const control of Object.values(commercialRates)) control.step = 'any';
  const quotaHint = h('span', { class: 'hint' });
  const syncQuotaHint = () => {
    if (!adminFields) return;
    const standard = PLAN_DEFAULTS[adminFields.plan.value] ?? 1000;
    quotaHint.textContent = Number(adminFields.quota.value) === standard
      ? `Default paket ${adminFields.plan.value}: ${standard.toLocaleString('id-ID')} pesan.`
      : `Kuota custom; default paket ${adminFields.plan.value} adalah ${standard.toLocaleString('id-ID')} pesan.`;
  };
  adminFields?.plan.addEventListener('change', () => { adminFields.quota.value = PLAN_DEFAULTS[adminFields.plan.value] ?? 1000; syncQuotaHint(); });
  adminFields?.quota.addEventListener('input', syncQuotaHint);
  syncQuotaHint();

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
    placeholder: tenant.llm_key_set ? 'tersimpan, kosongkan bila tidak diubah' : 'API key milik Anda',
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
      ? `Contoh model: ${chosen.example_models.join(', ')}. ${chosen.id === 'pesat' ? 'Kosongkan untuk default platform.' : 'Wajib isi model yang tersedia di akun Anda.'}`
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

  /**
   * Template names have to match an approved template in the client's own
   * WhatsApp Business account exactly. Typing them from memory is how an
   * escalation notification silently stops working, so they are picked from
   * Meta's own list instead.
   */
  const templatePicker = button({
    label: 'Ambil daftar template dari Meta',
    iconName: 'refresh',
    onClick: async () => {
      setLoading(templatePicker, true);
      try {
        const { templates } = await endpoints.listTemplates(store.tenantId);
        const approved = templates.filter((template) => template.status === 'APPROVED');
        if (!approved.length) {
          await infoDialog({
            title: 'Belum ada template disetujui',
            description: 'Akun WhatsApp Business ini belum punya template berstatus APPROVED. Buat dan ajukan dulu di Meta Business Manager.',
            content: templates.length
              ? notice(`Template terdaftar: ${templates.map((t) => `${t.name} (${t.status})`).join(', ')}`, 'info')
              : null,
          });
          return;
        }

        const rows = approved.map((template) =>
          h(
            'button',
            {
              class: 'palette-item',
              type: 'button',
              onClick: () => {
                fields.escalationTemplate.value = template.name;
                fields.escalationLanguage.value = template.language;
                form.dispatchEvent(new Event('input'));
                toast(`Template ${template.name} dipilih. Simpan perubahan untuk menerapkannya.`, 'success');
                document.querySelector('.modal-scrim')?.remove();
              },
            },
            h('span', { class: 'nav-chip' }, icon('message', 15)),
            h(
              'span',
              { class: 'col', style: { gap: '2px', minWidth: '0' } },
              h('span', { class: 'truncate', text: `${template.name} · ${template.language}` }),
              h('span', {
                class: 'sub truncate',
                text: `${template.placeholders} parameter · ${template.body ? template.body.slice(0, 70) : 'tanpa body'}`,
              }),
            ),
          ),
        );

        await infoDialog({
          title: 'Template disetujui Meta',
          description: 'Pilih satu untuk mengisi nama dan kode bahasa. Urutan parameter tetap: nama company, nomor customer, alasan.',
          wide: true,
          content: h('div', { class: 'col', style: { gap: '4px' } }, rows),
          closeLabel: 'Tutup',
        });
      } catch (error) {
        toast(error.message, 'error');
      } finally {
        setLoading(templatePicker, false);
      }
    },
  });

  /**
   * Subscribing the platform's Meta App to this client's WhatsApp Business
   * Account is what makes inbound messages arrive at all. Meta exposes it as
   * an API call, so it is a button here instead of a manual trip through the
   * Meta dashboard for every client.
   */
  const subscribeButton = button({
    label: 'Daftarkan webhook ke Meta',
    iconName: 'zap',
    onClick: async () => {
      setLoading(subscribeButton, true);
      try {
        const result = await endpoints.subscribeWhatsapp(tenantId);
        await infoDialog({
          title: 'Webhook terdaftar',
          description: result.note,
          content: result.apps?.length
            ? notice(`App yang berlangganan: ${result.apps.join(', ')}`, 'info')
            : null,
        });
        await readiness();
      } catch (error) {
        await infoDialog({
          title: 'Pendaftaran webhook gagal',
          description: 'Nomor ini belum akan menerima pesan sampai langkah ini berhasil.',
          content: notice(error.message, 'danger'),
        });
      } finally {
        setLoading(subscribeButton, false);
      }
    },
  });

  const whatsappSlot = h('div', { class: 'col' });

  /**
   * Names the step that is broken, so the owner can see it without asking an
   * engineer to read a log: configuration, the token Meta holds, or whether
   * Meta delivers inbound messages here at all.
   */
  const waDiagButton = button({
    label: 'Cek koneksi WhatsApp',
    iconName: 'zap',
    size: 'sm',
    onClick: async () => {
      setLoading(waDiagButton, true);
      try {
        const result = await endpoints.diagnoseWhatsApp(tenantId);
        await infoDialog({
          title: result.ready ? 'WhatsApp siap menerima pesan' : 'Ada yang menghambat WhatsApp',
          description: result.ready
            ? 'Ketiga syarat terpenuhi: nomor tersimpan, token diterima Meta, dan pesan masuk sampai ke server.'
            : 'Langkah yang gagal ditandai di bawah, beserta cara memperbaikinya.',
          wide: true,
          content: h(
            'div',
            { class: 'col', style: { gap: '12px' } },
            result.checks.map((check) => h(
              'div',
              { class: 'col', style: { gap: '4px' } },
              h('div', { class: 'row', style: { gap: '8px' } },
                badge(check.ok ? 'OK' : 'GAGAL', check.ok ? 'success' : 'danger', true),
                h('span', { class: 'strong', text: check.label })),
              h('div', { class: 'muted t-sm', text: check.detail }),
              check.hint ? notice(check.hint, check.ok ? 'info' : 'warn') : null,
            )),
            result.recent_errors.length
              ? h(
                  'div',
                  { class: 'col', style: { gap: '6px' } },
                  h('div', { class: 'section-title' }, h('h2', { text: 'Kejadian terakhir' })),
                  result.recent_errors.map((event) => h('div', { class: 'muted t-sm',
                    text: `${fmtDateTime(event.at)} · ${event.kind} · ${event.detail}` })),
                )
              : null,
          ),
        });
      } catch (error) {
        toast(error.message, 'error');
      } finally {
        setLoading(waDiagButton, false);
      }
    },
  });

  // The console used to assume Meta: it offered a Facebook button, a phone
  // number id and an App Secret whatever the tenant actually used. Each engine
  // now shows only what it needs, and hides what would mislead.
  let wahaUrlField;
  let wahaSessionField;
  let wahaKeyField;
  let appSecretField;
  let metaBlock;
  let metaManual;
  let wahaConnect;
  let hookField;

  function syncChannel() {
    const channel = fields.channel.value;
    const show = (node, on) => { if (node) node.hidden = !on; };
    show(metaBlock, channel === 'cloud');
    show(appSecretField, channel === 'cloud');
    show(metaManual, channel === 'cloud');
    show(wahaUrlField, channel === 'waha');
    show(wahaSessionField, channel === 'waha');
    show(wahaKeyField, channel === 'waha');
    show(hookField, channel !== 'cloud');
    show(wahaConnect, channel === 'waha');
  }

  function renderWhatsappSection() {
    const isConnected = Boolean(tenant.wa_phone_number_id);

    const connectFbButton = button({
      label: isConnected ? 'Ganti nomor via Facebook' : 'Hubungkan WhatsApp via Facebook',
      iconName: 'facebook',
      variant: isConnected ? 'default' : 'primary',
      onClick: async () => {
        setLoading(connectFbButton, true);
        try {
          const meta = await endpoints.metaConfig();
          if (!meta.meta_app_id) {
            await infoDialog({
              title: 'Meta App Belum Dikonfigurasi',
              description: 'Platform owner belum mengisi Meta App ID di Platform > Pengaturan.',
              content: notice(
                'Gunakan opsi "Input Token Manual" di bawah sementara ini atau hubungi admin.',
                'info',
              ),
            });
            return;
          }

          await launchWhatsAppSignup({
            appId: meta.meta_app_id,
            configId: meta.meta_config_id,
            onComplete: async ({ code, accessToken, phoneNumberId, wabaId }) => {
              try {
                toast('Menghubungkan WhatsApp...', 'info');
                const result = await endpoints.embeddedSignup(tenantId, {
                  code,
                  access_token: accessToken,
                  phone_number_id: phoneNumberId,
                  waba_id: wabaId,
                });
                store.tenant = result.tenant;
                Object.assign(tenant, result.tenant);
                fields.phone.value = result.tenant.wa_phone_number_id || '';
                toast('WhatsApp berhasil terhubung!', 'success');
                renderWhatsappSection();
  // A re-render, not just a visibility flip: the card's header button is
  // Meta-only too, and it is built by the renderer.
  fields.channel.addEventListener('change', () => renderWhatsappSection());
                await readiness();
              } catch (err) {
                toast(err.message, 'error');
              }
            },
            onError: (errMsg) => {
              const friendly = /already registered|already in use|sudah dipakai/i.test(String(errMsg))
                ? 'Nomor ini sudah terdaftar di aplikasi WhatsApp HP/Business lain. Untuk pakai nomor aktif tanpa hapus WA di HP, ubah cara sambung ke WAHA (scan QR).'
                : errMsg;
              toast(friendly, 'error');
            },
          });
        } catch (err) {
          const msg = err?.message || String(err);
          const friendly = /already registered|already in use|sudah dipakai/i.test(msg)
            ? 'Nomor ini sudah terdaftar di aplikasi WhatsApp HP/Business lain. Untuk pakai nomor aktif tanpa hapus WA di HP, ubah cara sambung ke WAHA (scan QR).'
            : msg;
          toast(friendly, 'error');
        } finally {
          setLoading(connectFbButton, false);
        }
      },
    });

    const disconnectBtn = isConnected
      ? button({
          label: 'Putuskan sambungan',
          variant: 'danger',
          size: 'sm',
          onClick: async () => {
            const confirmed = await confirmDialog({
              title: 'Putuskan sambungan WhatsApp?',
              description:
                'Bot akan berhenti membalas pesan masuk pada nomor ini sampai nomor baru dihubungkan.',
              confirmLabel: 'Ya, putuskan',
              danger: true,
            });
            if (!confirmed) return;

            setLoading(disconnectBtn, true);
            try {
              const res = await endpoints.disconnectWhatsapp(tenantId);
              store.tenant = res.tenant;
              Object.assign(tenant, res.tenant);
              fields.phone.value = '';
              toast('Sambungan WhatsApp diputuskan.', 'info');
              renderWhatsappSection();
              await readiness();
            } catch (err) {
              toast(err.message, 'error');
            } finally {
              setLoading(disconnectBtn, false);
            }
          },
        })
      : null;

    const statusBanner = isConnected
      ? h(
          'div',
          {
            class: 'col',
            style: {
              gap: '12px',
              padding: '16px',
              borderRadius: 'var(--radius-md)',
              background: 'var(--color-surface-2)',
              border: '1px solid rgba(16, 185, 129, 0.3)',
            },
          },
          h(
            'div',
            { class: 'row', style: { justifyContent: 'space-between', alignItems: 'center' } },
            h(
              'div',
              { class: 'row', style: { gap: '10px', alignItems: 'center' } },
              badge('WhatsApp Terhubung', 'success', true),
              h('span', { class: 't-sm strong', text: `ID: ${tenant.wa_phone_number_id}` }),
            ),
            disconnectBtn,
          ),
          h(
            'div',
            { class: 'row', style: { gap: '16px', fontSize: '13px', color: 'var(--color-text-muted)' } },
            tenant.wa_business_id ? h('span', { text: `WABA ID: ${tenant.wa_business_id}` }) : null,
            h('span', {
              text: tenant.wa_verified_at
                ? `Terverifikasi ${fmtDateTime(tenant.wa_verified_at)}`
                : 'Nomor aktif dan siap menerima pesan',
            }),
          ),
        )
      : h(
          'div',
          {
            class: 'col',
            style: {
              gap: '14px',
              padding: '18px',
              borderRadius: 'var(--radius-md)',
              background: 'var(--color-surface-2)',
              border: '1px solid var(--color-border)',
            },
          },
          h(
            'div',
            { class: 'col', style: { gap: '4px' } },
            h('span', { class: 'strong', text: 'Koneksi 1-Klik via Meta Facebook Login' }),
            h('p', {
              class: 'sub',
              text: 'Klien tidak perlu repot mencari token atau membuka developer portal. Cukup klik tombol di bawah untuk login Facebook dan memilih nomor WhatsApp bisnis Anda.',
            }),
          ),
          h('div', { class: 'row', style: { gap: '10px' } }, connectFbButton),
        );
    metaBlock = statusBanner;

    const manualFields = metaManual = !admin ? null : h(
      'details',
      {
        style: {
          marginTop: '4px',
          padding: '12px 16px',
          borderRadius: 'var(--radius-md)',
          border: '1px dashed var(--color-border)',
        },
      },
      h(
        'summary',
        { style: { cursor: 'pointer', fontWeight: '500', fontSize: '13px', color: 'var(--color-text-muted)' } },
        'Opsi Pengembang: Input Token Meta Secara Manual / Nomor Uji Coba',
      ),
      h(
        'div',
        { class: 'col', style: { gap: '14px', marginTop: '14px' } },
        notice(
          'Gunakan bagian ini hanya jika Anda ingin memasukkan Phone Number ID dan Access Token uji coba Meta secara manual.',
          'info',
        ),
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
            hint: 'Token lama tidak ditampilkan karena disimpan terenkripsi.',
          }),
          appSecretField = field({
            label: 'App Secret Meta App ini',
            id: 's-app-secret',
            control: fields.appSecret,
            hint: 'Isi hanya bila nomor berada di Meta App milik Anda sendiri. Tanpa ini, pesan masuk dari app tersebut ditolak karena tanda tangannya tidak cocok. Kosongkan bila nomor disambungkan lewat tombol Facebook.',
          }),
        ),
        h(
          'div',
          { class: 'row', style: { gap: '10px' } },
          subscribeButton,
          button({
            label: 'Buka panduan manual token',
            iconName: 'info',
            size: 'sm',
            onClick: () => openMetaGuide(),
          }),
        ),
      ),
    );

    // The engine picker used to sit inside the developer details box, next to
    // the Meta token fields — so a client on WAHA had to open a drawer named
    // "token Meta" to fill in their own server. It belongs in the open, above
    // everything Meta-specific.
    // Which engine a tenant runs on, and the address and key of the server it
    // runs on, are ours to decide and ours to hold: the key can send as any
    // tenant on that server. The client's whole job here is scanning the QR,
    // so everything else is hidden from them rather than merely unexplained.
    const engineFields = !admin ? null : h(
      'div',
      { class: 'col', style: { gap: '14px' } },
      h(
        'div',
        { class: 'grid form' },
        field({
          label: 'Cara sambung WhatsApp',
          id: 's-channel',
          control: fields.channel,
          hint: 'Cloud API: resmi dari Meta, perlu persetujuan. WAHA: cukup scan QR, lebih cepat dipakai.',
        }),
        wahaUrlField = field({
          label: 'Alamat server WAHA',
          id: 's-waha-url',
          control: fields.wahaBaseUrl,
          hint: 'Alamat server tempat WAHA berjalan. Contoh: https://waha.domainanda.com',
        }),
        wahaSessionField = field({
          label: 'Nama sesi WAHA',
          id: 's-waha-session',
          control: fields.wahaSession,
          hint: 'Sama dengan nama sesi di dashboard WAHA. Biasanya "default".',
        }),
        wahaKeyField = field({
          label: 'API key server WAHA',
          id: 's-waha-key',
          control: fields.wahaKey,
          hint: 'Sama dengan WAHA_API_KEY di server Anda.',
        }),
      ),
      hookField = h(
        'div',
        { class: 'field' },
        h('label', { text: 'Alamat webhook untuk mesin ini' }),
        tenant.waha_hook_token
          ? copyField(`${location.origin}/webhook/waha/${tenant.waha_hook_token}`)
          : notice('Pilih mesin lalu Simpan, alamatnya akan muncul di sini.', 'info'),
        h('span', {
          class: 'hint',
          text: 'Tempel alamat ini di pengaturan webhook server WAHA, dengan event "message". Tanpa itu, pesan customer tidak sampai ke bot.',
        }),
      ),
    );

    mount(
      whatsappSlot,
      card(
        cardHead(
          'Sambungan WhatsApp',
          admin && isConnected && fields.channel.value === 'cloud' ? connectFbButton : null,
          admin ? waDiagButton : null,
        ),
        cardBody(
          h(
            'div',
            { class: 'col', style: { gap: '16px' } },
            engineFields,
            !admin
              ? notice(
                  tenant.wa_phone_number_id || (tenant.channel === 'waha' && tenant.waha_base_url)
                    ? 'Sambungan WhatsApp dikelola oleh admin platform dan sudah terkonfigurasi.'
                    : 'Sambungan WhatsApp dikelola oleh admin platform. Hubungi admin untuk menghubungkan nomor bisnis Anda.',
                  'info',
                )
              : null,
            wahaConnect = !admin || tenant.channel !== 'waha' || !tenant.waha_base_url
              ? null
              : wahaConnectCard(tenant.id),
            admin ? statusBanner : null,
            manualFields,
          ),
        ),
      ),
    );
    syncChannel();
  }

  renderWhatsappSection();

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
          business_hours: hours.value(),
          bot_mode: fields.botMode.value,
          model: modelInput.value,
          llm_provider: providerSelect.value,
          llm_base_url: providerSelect.value === 'custom' ? baseUrlInput.value : '',
          escalation_number: fields.escalation.value,
          persona: fields.persona.value,
          greeting: fields.greeting.value,
          fallback_message: fields.fallback.value,
          wa_phone_number_id: fields.phone.value,
          escalation_template: fields.escalationTemplate.value,
          escalation_template_language: fields.escalationLanguage.value || 'id',
        };
        if (fields.token.value) body.wa_access_token = fields.token.value;
        // Only we may move a tenant between engines or repoint its server, so
        // a client's save never carries those fields at all.
        if (admin) {
          body.channel = fields.channel.value;
          body.waha_base_url = fields.wahaBaseUrl.value;
          body.waha_session = fields.wahaSession.value;
          if (fields.wahaKey.value) body.waha_api_key = fields.wahaKey.value;
        }
        if (fields.appSecret.value) body.wa_app_secret = fields.appSecret.value;
        // Sent only when touched, so saving the form does not wipe a stored key.
        if (llmKeyInput.value) body.llm_api_key = llmKeyInput.value;
        else if (clearProviderKey) body.llm_api_key = '';
        if (adminFields) {
          body.plan = adminFields.plan.value;
          body.monthly_quota = Number(adminFields.quota.value);
          body.status = adminFields.status.value;
          for (const [key, control] of Object.entries(commercialRates)) body[key] = control.value === '' ? null : Number(control.value);
        }

        try {
          const result = await endpoints.updateTenant(tenantId, body);
          store.tenant = result.tenant;
          Object.assign(tenant, result.tenant);
          draft?.clear(); clearProviderKey = false;
          renderWhatsappSection();
          await readiness();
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
              field({
                label: 'Mode bot',
                id: 's-bot-mode',
                control: fields.botMode,
                hint: 'Advisor: bot mengajukan 5 pertanyaan, lalu membuatkan proposal otomatis.',
              }),
              field({
                label: 'Tujuan bot',
                id: 's-objective',
                control: fields.objective,
                hint: 'Jualan: bot mengarahkan pelanggan untuk membeli. Layanan: bot cukup menjawab pertanyaan.',
              }),
              field({
                label: 'Nomor HP tim Anda',
                id: 's-esc',
                control: fields.escalation,
                hint: 'Bot menghubungi nomor ini saat perlu bantuan manusia.',
              }),
            ),
            field({
              label: 'Deskripsi bisnis',
              id: 's-persona',
              control: fields.persona,
              hint: 'Ceritakan tentang bisnis ini. Info yang sering berubah (harga, promo) lebih baik diisi di Info bisnis.',
            }),
            field({ label: 'Sapaan pertama', id: 's-greeting', control: fields.greeting, hint: 'Pesan pembuka saat pelanggan pertama kali chat.' }),
            h(
              'div',
              { class: 'field' },
              h('label', { text: 'Jam operasional' }),
              hours.element,
            ),
            field({
              label: 'Pesan darurat',
              id: 's-fallback',
              control: fields.fallback,
              hint: 'Dikirim ke pelanggan saat bot tidak bisa membalas (kuota habis atau gangguan teknis).',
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
              'Gunakan PesatRouter (gratis, tanpa API key) atau masukkan API key sendiri dari DeepSeek, Claude, atau OpenAI. Simpan dulu sebelum mengecek koneksi.',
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
            button({ label: 'Gunakan key platform PesatRouter', onClick: () => {
              providerSelect.value = 'pesat'; modelInput.value = ''; llmKeyInput.value = ''; baseUrlInput.value = '';
              clearProviderKey = true; syncProvider(); form.dispatchEvent(new Event('input'));
              toast('Pilihan siap. Simpan perubahan untuk menghapus key sendiri.', 'info');
            } }),
          ),
        ),
      ),

      whatsappSlot,

      adminFields &&
        card(
          cardHead('Komersial'),
          cardBody(
            h(
              'div',
              { class: 'col', style: { gap: '16px' } },
              notice('Hanya admin platform yang bisa melihat dan mengubah bagian ini.', 'info'),
              h(
                'div',
                { class: 'grid form' },
                field({ label: 'Paket', id: 's-plan', control: adminFields.plan }),
                field({
                  label: 'Kuota pesan per bulan',
                  id: 's-quota',
                  control: adminFields.quota,
                  hint: quotaHint,
                }),
                field({
                  label: 'Status',
                  id: 's-status',
                  control: adminFields.status,
                  hint: 'Kalau di-suspend, bot tidak akan membalas pesan sama sekali.',
                }),
              ),
            ),
          ),
        ),

      h('div', { class: 'row' }, saveButton),
      errorSlot,
    ),
  );
  // Meta templates and webhook subscription only apply to Cloud API tenants.
  // A WAHA tenant has no Meta App, so showing these would only confuse.
  if (admin && (tenant.channel ?? 'cloud') === 'cloud') {
    form.insertBefore(card(cardHead('Notifikasi eskalasi'), cardBody(
      field({ label: 'Nama template Meta yang disetujui', control: fields.escalationTemplate, id: 's-escalation-template', hint: 'Parameter body: nama company, nomor customer, alasan. Kosong: notifikasi teks hanya saat jendela agent terbuka.' }),
      h('div', { class: 'row' }, templatePicker),
      field({ label: 'Kode bahasa template', control: fields.escalationLanguage, id: 's-escalation-language' }),
      h(
        'div',
        { class: 'row wrap' },
        button({ label: 'Periksa nomor dan token WhatsApp', onClick: async () => {
          try { const result = await endpoints.diagnoseWhatsapp(tenantId); await infoDialog({ title: 'Pemeriksaan WhatsApp', description: result.note }); await readiness(); }
          catch (error) { toast(error.message, 'error'); }
        } }),
        subscribeButton,
      ),
    )), form.firstChild);
  }
  if (admin) form.append(billingCard(tenantId, tenant));
  if (admin) form.append(card(cardHead('Estimasi ekonomi — semua nilai dalam rupiah'), cardBody(
    ...Object.entries(commercialRates).map(([key, control]) => field({ label: ({ monthly_revenue: 'Pendapatan bulanan tenant', input_cost_per_million: 'Biaya per juta token input', output_cost_per_million: 'Biaya per juta token output', embedding_cost_per_million: 'Biaya per juta token embedding' })[key], control, id: control.id })),
    notice('Biarkan kosong bila belum diketahui. Estimasi belum memasukkan biaya Meta dan infrastruktur.', 'info'),
  )));
  draft = bindDraft(form, `settings.${tenantId}`);
  await readiness();

  const dangerCard = admin
    ? card(
        cardHead('Tindakan admin'),
        cardBody(
          h(
            'div',
            { class: 'col', style: { gap: '14px' } },
            h('p', {
              class: 'muted t-sm',
              text: 'Hati-hati: rotasi key langsung mencabut akses login lama. Penghapusan company bersifat permanen.',
            }),
            h(
              'div',
              { class: 'row wrap' },
              button({
                label: 'Akses login client',
                iconName: 'key',
                onClick: () => openClientAccess(tenant),
              }),
              button({
                label: 'Hapus company',
                iconName: 'trash',
                variant: 'danger',
                onClick: async () => {
                  const confirmed = await typeToConfirmDialog({
                    title: `Hapus ${tenant.name}?`,
                    description:
                      'Bot langsung berhenti membalas. Semua pesan, dokumen, dan data pelanggan disembunyikan. Masih bisa dipulihkan dalam 30 hari.',
                    phrase: tenant.slug,
                    hint: 'Ketik ID singkat company untuk konfirmasi',
                    confirmLabel: 'Hapus tenant',
                  });
                  if (!confirmed) return;
                  try {
                    await endpoints.deleteTenant(store.tenantId, tenant.slug);
                    store.tenant = null;
                    store.tenantId = null;
                    toast('Company dihapus. Masih bisa dipulihkan dalam 30 hari.', 'success');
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
    readinessSlot,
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
      ['Eskalasi mengusulkan tool valid', result.checks?.escalate_to_human ? 'lulus' : 'gagal'],
      ['Capture lead mengusulkan tool valid', result.checks?.capture_lead ? 'lulus' : 'gagal'],
      ['Tool yang dipanggil', (result.tools_called ?? []).join(', ') || '-'],
      ['Waktu respons', `${result.elapsed_ms} ms`],
      ['Token input/output', `${result.input_tokens} / ${result.output_tokens}`],
    ];
    return infoDialog({
      title: 'Diagnosa provider tenant',
      description: result.tool_calling
        ? 'Model mengusulkan kedua tool dengan format yang sesuai. Pengiriman WhatsApp dan penyimpanan lead nyata perlu diuji terpisah.'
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


/**
 * Billing record for one tenant.
 *
 * There is no payment provider wired in: these rows exist so an unpaid month is
 * visible and chase-able instead of living in someone's memory. Marking paid is
 * a human confirming a transfer landed.
 */
function billingCard(tenantId, tenant) {
  const list = h('div', { class: 'col', style: { gap: '8px' } });
  const amountInput = input({ id: 's-invoice-amount', type: 'number', min: '0', value: tenant.monthly_revenue ?? '' });
  amountInput.step = 'any';
  const periodInput = input({ id: 's-invoice-period', value: new Date().toISOString().slice(0, 7), placeholder: 'YYYY-MM' });

  const STATUS = { draft: 'draft', sent: 'terkirim', paid: 'lunas', void: 'dibatalkan' };
  const TONE = { draft: null, sent: 'warn', paid: 'success', void: null };

  async function refresh() {
    try {
      const { invoices, outstanding } = await endpoints.invoices(tenantId);
      if (!invoices.length) {
        list.replaceChildren(notice('Belum ada tagihan tercatat untuk tenant ini.', 'info'));
        return;
      }
      list.replaceChildren(
        h(
          'div',
          { class: 'row', style: { marginBottom: '4px' } },
          h('span', { class: 'muted t-sm', text: 'Belum dibayar' }),
          h('span', { class: 'push strong num', text: `Rp ${fmtNumber(outstanding)}` }),
        ),
        ...invoices.map((invoice) => {
          const mark = select({
            value: invoice.status,
            options: Object.entries(STATUS).map(([value, label]) => ({ value, label })),
            onChange: async (event) => {
              try {
                await endpoints.updateInvoice(tenantId, invoice.id, event.target.value);
                toast('Status tagihan diperbarui.', 'success');
                await refresh();
              } catch (error) {
                toast(error.message, 'error');
              }
            },
          });
          return h(
            'div',
            { class: 'row', style: { gap: '10px' } },
            h('span', { class: 'mono', text: invoice.period }),
            h('span', { class: 'strong num', text: `Rp ${fmtNumber(invoice.amount)}` }),
            badge(STATUS[invoice.status] ?? invoice.status, TONE[invoice.status]),
            invoice.due_at
              ? h('span', { class: 't-xs faint', text: `jatuh tempo ${fmtDateTime(invoice.due_at)}` })
              : null,
            h('span', { class: 'push' }, mark),
          );
        }),
      );
    } catch (error) {
      list.replaceChildren(notice(error.message, 'danger'));
    }
  }

  const create = button({
    label: 'Catat tagihan',
    iconName: 'plus',
    onClick: async () => {
      setLoading(create, true);
      try {
        await endpoints.createInvoice(tenantId, {
          period: periodInput.value.trim(),
          amount: amountInput.value === '' ? 0 : Number(amountInput.value),
        });
        toast('Tagihan tercatat.', 'success');
        await refresh();
      } catch (error) {
        toast(error.message, 'error');
      } finally {
        setLoading(create, false);
      }
    },
  });

  refresh();

  return card(
    cardHead('Tagihan'),
    cardBody(
      h(
        'div',
        { class: 'col', style: { gap: '16px' } },
        notice(
          'Pencatatan saja: belum ada payment gateway, jadi penagihan dan pembayaran tetap di luar sistem. Tandai lunas setelah transfer masuk.',
          'info',
        ),
        h(
          'div',
          { class: 'grid form' },
          field({ label: 'Periode (YYYY-MM)', id: 's-invoice-period', control: periodInput }),
          field({ label: 'Jumlah (Rp)', id: 's-invoice-amount', control: amountInput, hint: 'Kosong memakai pendapatan bulanan tenant.' }),
        ),
        h('div', { class: 'row' }, create),
        list,
      ),
    ),
  );
}
