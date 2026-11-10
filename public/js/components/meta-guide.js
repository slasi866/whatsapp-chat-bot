import { h } from '../core/dom.js';
import { infoDialog } from '../core/modal.js';
import { notice } from './ui.js';

const FAST_STEPS = [
  {
    title: '1. Klik tombol "Hubungkan WhatsApp via Facebook"',
    body: 'Di menu Pengaturan > Sambungan WhatsApp, klik tombol resmi Facebook.',
  },
  {
    title: '2. Login dan pilih akun bisnis Anda',
    body: 'Jendela popup resmi Facebook akan terbuka. Masuk dengan akun Facebook Anda, lalu pilih atau buat profil bisnis.',
  },
  {
    title: '3. Masukkan nomor HP dan verifikasi kode SMS OTP',
    body: 'Ketik nomor WhatsApp yang ingin dipakai, lalu masukkan 6 digit kode OTP yang dikirimkan Meta via SMS.',
  },
  {
    title: '4. Selesai dan bot langsung aktif',
    body: 'Jendela tertutup sendiri dan status berubah menjadi hijau (WhatsApp Terhubung). Bot siap menjawab pelanggan!',
  },
];

const MANUAL_STEPS = [
  {
    title: 'Ambil nomor tes Meta Developer',
    body: 'Buka developers.facebook.com > App Anda > WhatsApp > API Setup. Salin Phone number ID dan token sementara.',
  },
  {
    title: 'Daftarkan nomor penerima',
    body: 'Di halaman yang sama, daftarkan nomor HP Anda di bagian "To" agar nomor tes diizinkan mengirim pesan ke HP Anda.',
  },
  {
    title: 'Tempel di menu lipat Opsi Pengembang',
    body: 'Di Pengaturan Pesat Dashboard, buka menu lipat "Opsi Pengembang" lalu tempel Phone Number ID dan Token.',
  },
];

export function openMetaGuide() {
  return infoDialog({
    title: 'Panduan Sambungan WhatsApp',
    description: 'Pilih cara termudah untuk menyambungkan nomor WhatsApp ke chatbot Anda.',
    wide: true,
    closeLabel: 'Tutup panduan',
    content: h(
      'div',
      { class: 'col', style: { gap: '16px' } },
      notice(
        'Cara Tercepat (1 Menit): Gunakan tombol "Hubungkan WhatsApp via Facebook". Klien tidak perlu membuat App atau menyalin token sama sekali.',
        'success',
      ),
      h(
        'div',
        { class: 'col', style: { gap: '8px' } },
        h('span', { class: 'strong', text: 'Langkah Koneksi 1-Klik Resmi:' }),
        h(
          'ol',
          { class: 'guide-steps' },
          FAST_STEPS.map((step) =>
            h(
              'li',
              {},
              h('div', { class: 'strong', text: step.title }),
              h('div', { class: 'muted t-sm', text: step.body }),
            ),
          ),
        ),
      ),
      h(
        'details',
        { style: { marginTop: '8px', borderTop: '1px solid var(--color-border)', paddingTop: '12px' } },
        h('summary', { style: { cursor: 'pointer', fontWeight: '500', fontSize: '13px' } }, 'Opsi Manual (Untuk Developer / Staging)'),
        h(
          'ol',
          { class: 'guide-steps', style: { marginTop: '10px' } },
          MANUAL_STEPS.map((step) =>
            h(
              'li',
              {},
              h('div', { class: 'strong', text: step.title }),
              h('div', { class: 'muted t-sm', text: step.body }),
            ),
          ),
        ),
      ),
    ),
  });
}
