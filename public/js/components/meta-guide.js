import { h } from '../core/dom.js';
import { infoDialog } from '../core/modal.js';
import { notice } from './ui.js';

/**
 * In-product walkthrough for getting a Meta access token.
 *
 * This lives in the console rather than only in the repo README because the
 * person who needs it is the client filling in the form, and they will never
 * open a README. Meta's dashboard wording shifts, so the steps describe what
 * to look for rather than exact button labels.
 */
const STEPS = [
  {
    title: 'Buat App di Meta for Developers',
    body: 'Buka developers.facebook.com, masuk dengan akun Facebook, lalu buat App baru. Pilih tipe Business. Beri nama apa saja, misalnya nama perusahaan Anda.',
  },
  {
    title: 'Tambahkan produk WhatsApp',
    body: 'Di halaman App, cari daftar produk lalu tambahkan WhatsApp. Setelah ditambahkan, menu WhatsApp akan muncul di sidebar kiri.',
  },
  {
    title: 'Buka WhatsApp lalu API Setup',
    body: 'Di halaman ini Meta memberi nomor tes gratis. Anda akan melihat Phone number ID dan sebuah access token sementara. Salin keduanya, itu yang diminta form di console ini.',
  },
  {
    title: 'Daftarkan nomor Anda sebagai penerima',
    body: 'Masih di halaman yang sama, ada bagian untuk menambah nomor penerima. Masukkan nomor WhatsApp Anda sendiri lalu verifikasi dengan kode yang dikirim. Tanpa langkah ini nomor tes Meta tidak boleh mengirim pesan ke Anda, jadi bot akan terlihat tidak membalas.',
  },
  {
    title: 'Salin App Secret',
    body: 'Buka Settings lalu Basic di sidebar. Di sana ada App Secret, klik Show untuk melihatnya. Nilai ini dipakai memverifikasi bahwa pesan masuk benar dari Meta, dan dipasang oleh admin platform, bukan lewat form ini.',
  },
  {
    title: 'Pasang webhook',
    body: 'Di WhatsApp lalu Configuration, isi Callback URL dan Verify token yang diberikan admin platform, klik Verify and Save, lalu subscribe ke field messages. Kalau langkah subscribe terlewat, webhook tersimpan tapi tidak ada pesan yang pernah terkirim ke sistem.',
  },
];

export function openMetaGuide() {
  return infoDialog({
    title: 'Cara mendapatkan token WhatsApp dari Meta',
    description: 'Enam langkah, sekitar 15 menit kalau akun Facebook Anda sudah ada.',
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
        'Access token dari API Setup kedaluwarsa dalam 24 jam, jadi cocok untuk uji coba tapi tidak untuk produksi. Untuk permanen, buat System User di Business Settings lalu terbitkan token tanpa masa berlaku.',
        'warn',
      ),
      notice(
        'Nomor yang didaftarkan ke WhatsApp Cloud API harus dilepas dari aplikasi WhatsApp biasa, dan setelah terdaftar tidak bisa dipakai chat pribadi lagi. Siapkan nomor khusus untuk bisnis.',
        'danger',
      ),
    ),
  });
}
