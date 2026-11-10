# Menjalankan bot lewat WAHA

Jalur ini memakai sesi WhatsApp Web, jadi tidak perlu App Meta, tidak perlu
verifikasi bisnis, dan tidak perlu menunggu persetujuan siapa pun. Nomor
disambungkan sekali dengan scan QR.

Konsekuensinya: cara ini tidak resmi. WhatsApp bisa memblokir nomor yang
dipakai, terutama kalau dipakai mengirim pesan massal. Cocok untuk demo dan
uji coba; untuk client berbayar sebaiknya tetap jalur resmi.

## Yang dibutuhkan

Satu server Linux yang menyala terus, karena sesi WhatsApp harus hidup.
Cloudflare tidak bisa dipakai untuk ini, sebab hanya menjalankan fungsi sesaat.

- **RAM 2 GB** kalau bisa. 1 GB masih jalan dengan mesin NOWEB dan swap, tapi
  tidak ada ruang lebih; percobaan pertama di server 1 GB mati total karena
  kehabisan memori saat menjalankan Chromium.
- Port **3000** terbuka dari internet, dan port **22** untuk SSH.

## Langkah

1. **Salin folder `waha/` ini ke server.**

2. **Buat tenant memakai mesin WAHA.** Di console: Pengaturan tenant →
   *Mesin WhatsApp* → pilih **WAHA, server sendiri** → Simpan. Sistem akan
   membuat token webhook untuk tenant itu, dan alamat webhooknya langsung
   muncul di bawah pilihan tadi.

3. **Isi rahasianya.** Di server, salin `.env.example` jadi `.env`, lalu isi:

   ```bash
   cp .env.example .env
   nano .env
   ```

   - `WAHA_API_KEY` — karang sendiri, acak dan panjang
   - `WAHA_HOOK_URL` — alamat webhook dari langkah 2
   - `WAHA_DASHBOARD_PASSWORD` — password dashboard WAHA

   File `.env` sengaja tidak ikut masuk repo.

4. **Nyalakan.** Di server yang masih kosong, satu perintah ini memasang swap,
   memasang Docker, dan menjalankan WAHA sekaligus:

   ```bash
   sudo bash install.sh
   ```

   Kalau Docker sudah siap, cukup `docker compose up -d`.

5. **Sambungkan nomor.** Buka `http://<alamat-server>:3000`, masuk sebagai
   `admin` dengan password dari langkah 3, klik **Start** pada session
   `default`, lalu scan QR-nya dari WhatsApp: **Perangkat tertaut → Tautkan
   perangkat**.

6. **Lengkapi setelan tenant di console**: isi *Alamat server WAHA*
   (`https://<domain-server>` atau `http://<alamat-server>:3000`), *Nama sesi* (`default`), dan *API key
   server WAHA* (sama persis dengan `WAHA_API_KEY` di langkah 3). Simpan.

## Mengaktifkan HTTPS Aman (SSL / TLS) Otomatis

Secara default, panggilan API ke WAHA melalui HTTP mengirimkan API key dalam teks polos. Anda dapat mengaktifkan HTTPS gratis dengan sertifikat Let's Encrypt otomatis via Caddy:

1. Di server VPS Anda, jalankan:
   ```bash
   sudo bash setup-https.sh
   # atau tentukan domain sendiri:
   sudo bash setup-https.sh waha.domainanda.com
   ```
2. Caddy akan otomatis mengurus sertifikat SSL untuk IP/domain Anda (misal `https://43.156.119.49.nip.io`).
3. Buka Dashboard Pengaturan Tenant di Sapa Bot, dan ubah **Alamat server WAHA** menjadi:
   `https://43.156.119.49.nip.io`
   Sekarang seluruh komunikasi webhook dan pengiriman pesan terlindungi enkripsi TLS!


7. **Uji.** Chat ke nomor yang tadi discan. Bot akan membalas. Kalau belum,
   buka Pengaturan → **Cek koneksi WhatsApp**; di situ terlihat langkah mana
   yang gagal, termasuk status sesi WAHA saat ini.

## Catatan

- Mesin yang dipakai adalah **NOWEB**, yang bicara langsung ke protokol
  WhatsApp tanpa menjalankan Chromium. Itu bedanya ratusan MB memori. Ganti ke
  WEBJS hanya kalau ada fitur yang tidak jalan, dan servernya sudah 2 GB.
- Container dibatasi 700 MB. Kalau WAHA mengamuk, yang mati container-nya saja
  dan Docker menyalakannya lagi; server tetap bisa di-SSH.
- Pilihan jawaban dikirim sebagai daftar bernomor, karena sesi WhatsApp Web
  tidak mengenal tombol. Customer cukup membalas angkanya.
- Jangan pakai nomor pribadi: semua chat yang masuk ke nomor itu akan dijawab
  bot, termasuk dari teman dan keluarga.
- Chat grup sengaja diabaikan, supaya bot tidak menyahut di grup dan nomornya
  tidak dilaporkan orang.
- Kalau server dipindah atau container dihapus tanpa menyimpan folder
  `sessions/`, nomor harus discan ulang.
