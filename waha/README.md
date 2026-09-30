# Menjalankan bot lewat WAHA

Jalur ini memakai sesi WhatsApp Web, jadi tidak perlu App Meta, tidak perlu
verifikasi bisnis, dan tidak perlu menunggu persetujuan siapa pun. Nomor
disambungkan sekali dengan scan QR.

Konsekuensinya: cara ini tidak resmi. WhatsApp bisa memblokir nomor yang
dipakai, terutama kalau dipakai mengirim pesan massal. Cocok untuk demo dan
uji coba; untuk client berbayar sebaiknya tetap jalur resmi.

## Yang dibutuhkan

Satu server yang menyala terus, karena sesi WhatsApp harus hidup. Cloudflare
tidak bisa dipakai untuk ini, sebab hanya menjalankan fungsi sesaat.

- VPS mana pun dengan 1 GB RAM sudah cukup (kisaran Rp30–50 ribu/bulan), atau
- Komputer sendiri dengan Docker, selama komputernya menyala dan alamatnya
  bisa dijangkau dari internet

## Langkah

1. **Siapkan Docker di server**, lalu salin folder `waha/` ini ke sana.

2. **Buat tenant memakai mesin WAHA.** Di console: Pengaturan tenant →
   *Mesin WhatsApp* → pilih **WAHA, server sendiri** → Simpan. Sistem akan
   membuat token webhook untuk tenant itu.

3. **Ambil alamat webhook tenant tersebut**, bentuknya:

   ```
   https://pesat-wa-bot.pesat-wa-bot.workers.dev/webhook/waha/<token>
   ```

4. **Sunting `docker-compose.yml`**: isi `WAHA_API_KEY` dengan kunci acak
   buatan sendiri, `WHATSAPP_HOOK_URL` dengan alamat dari langkah 3, dan ganti
   password dashboard.

5. **Nyalakan**:

   ```bash
   docker compose up -d
   ```

6. **Sambungkan nomor.** Buka `http://<alamat-server>:3000`, masuk dengan user
   dan password dashboard, klik **Start** pada session `default`, lalu scan
   QR-nya dari WhatsApp: **Perangkat tertaut → Tautkan perangkat**.

7. **Lengkapi setelan tenant di console**: isi *Alamat server WAHA*
   (`http://<alamat-server>:3000`), *Nama sesi* (`default`), dan *API key
   server WAHA* (sama dengan `WAHA_API_KEY` di langkah 4). Simpan.

8. **Uji.** Chat ke nomor yang tadi discan. Bot akan membalas. Kalau belum,
   buka Pengaturan → **Cek koneksi WhatsApp**, di situ terlihat langkah mana
   yang gagal.

## Catatan

- Pilihan jawaban dikirim sebagai daftar bernomor, karena sesi WhatsApp Web
  tidak mengenal tombol. Customer cukup membalas angkanya.
- Jangan pakai nomor pribadi: semua chat yang masuk ke nomor itu akan dijawab
  bot, termasuk dari teman dan keluarga.
- Chat grup sengaja diabaikan, supaya bot tidak menyahut di grup dan nomornya
  tidak dilaporkan orang.
- Kalau server dipindah atau container dihapus tanpa menyimpan folder
  `sessions/`, nomor harus discan ulang.
