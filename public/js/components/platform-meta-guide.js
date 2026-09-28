import { h } from '../core/dom.js';
import { infoDialog } from '../core/modal.js';
import { notice } from './ui.js';

/**
 * How the platform owner switches on one-click onboarding.
 *
 * Embedded Signup is what makes the product sellable: a client connects their
 * own number by logging into Facebook, and never sees a token, an App Secret
 * or a callback URL. Every number then sits under our Meta app, which is what
 * lets one webhook and one App Secret serve every tenant. This guide names the
 * two values the console needs and the Meta approvals that gate them.
 */
const STEPS = [
  {
    title: 'Buka Meta App milik platform',
    body: 'developers.facebook.com, masuk dengan akun Facebook milik platform, lalu pilih App yang dipakai bot ini. Kalau belum ada, buat App baru bertipe Business.',
  },
  {
    title: 'Salin App ID',
    body: 'Di Settings lalu Basic, nilai App ID ada di bagian paling atas. Tempel ke kolom Meta App ID di halaman ini.',
  },
  {
    title: 'Pasang webhook App ini',
    body: 'Di WhatsApp lalu Configuration, isi Callback URL dengan alamat worker ini diakhiri /webhook/whatsapp, isi Verify token sama persis dengan META_VERIFY_TOKEN di server, lalu subscribe field messages. Ini dilakukan sekali untuk semua client.',
  },
  {
    title: 'Buat konfigurasi Embedded Signup',
    body: 'Di dashboard App, buka WhatsApp lalu Embedded Signup, buat konfigurasi baru. Meta memberi Configuration ID, tempel ke kolom Configuration ID di halaman ini.',
  },
  {
    title: 'Verifikasi bisnis dan App Review',
    body: 'Di business.facebook.com, selesaikan Business Verification. Lalu ajukan App Review untuk izin whatsapp_business_messaging dan whatsapp_business_management. Tanpa keduanya, client hanya bisa memakai nomor tes.',
  },
  {
    title: 'Ubah App ke mode Live',
    body: 'Masih di Settings lalu Basic, geser App Mode dari Development ke Live. Selama Development, hanya akun yang terdaftar sebagai tester yang bisa menyambungkan nomor.',
  },
];

export function openPlatformMetaGuide() {
  return infoDialog({
    title: 'Mengaktifkan koneksi 1 klik untuk client',
    description: 'Dua nilai dari Meta App platform, lalu client cukup login Facebook dan verifikasi OTP.',
    wide: true,
    closeLabel: 'Tutup panduan',
    content: h(
      'div',
      { class: 'col', style: { gap: '16px' } },
      h(
        'ol',
        { class: 'guide-steps' },
        STEPS.map((step) =>
          h(
            'li',
            {},
            h('div', { class: 'strong', text: step.title }),
            h('div', { class: 'muted t-sm', text: step.body }),
          ),
        ),
      ),
      notice(
        'Semua nomor client menempel ke Meta App platform ini, sehingga satu webhook dan satu App Secret melayani semua tenant. Client yang memakai Meta App sendiri tidak akan berfungsi: pesannya ditandatangani dengan App Secret milik mereka dan ditolak server.',
        'warn',
      ),
      notice(
        'Business Verification biasanya memakan waktu beberapa hari sampai beberapa minggu, jadi mulailah lebih awal daripada tanggal jualan yang ditargetkan.',
        'info',
      ),
    ),
  });
}
