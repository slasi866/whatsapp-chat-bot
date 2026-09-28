# Alur Produk Sapa AI

Dokumen ini menjelaskan cara kerja produk dari sisi orang, bukan dari sisi kode:
siapa memakai apa, urutan dari nol sampai bot melayani customer, dan di mana
letak setiap halaman.

## 1. Siapa saja pemakainya

| Peran | Siapa | Masuk pakai | Melihat apa |
|---|---|---|---|
| Pemilik platform | Pesat (Pak Nell) dan developer | `ADMIN_API_KEY` | Semua tenant, tagihan, pengaturan platform |
| Client (tenant) | Perusahaan yang berlangganan, misalnya sebuah klinik | API key milik tenant itu | Hanya datanya sendiri |
| Customer | Orang yang chat ke nomor WhatsApp client | — | Hanya WhatsApp, tidak pernah membuka console |

Satu deployment melayani banyak client sekaligus. Setiap client punya nomor
WhatsApp, dokumen, kuota, dan percakapan sendiri yang tidak bisa saling dilihat.

## 2. Halaman yang ada

### Publik, tanpa login
| Alamat | Isi |
|---|---|
| `/` | Landing page jualan: fitur, cara kerja, harga, FAQ. Form di sini masuk ke menu **Permintaan beta** |
| `/demo/?t=<kode>` | Demo chat Pesat Advisor, untuk memperlihatkan bot tanpa WhatsApp |
| `/panduan/` | Panduan mengambil token Meta untuk pemula |
| `/legal/` | Kebijakan privasi, ketentuan layanan, prosedur penghapusan data. Dipakai juga sebagai URL wajib saat mendaftarkan App di Meta |

### Console, `/app`
Menu berubah mengikuti siapa yang login.

**Pemilik platform**
- Ringkasan platform — kesehatan semua tenant
- Daftar tenant dan Tenant baru
- Permintaan beta — calon client dari landing page
- Model & API key platform — provider AI yang dipakai semua tenant
- Riwayat perubahan — siapa mengubah apa

**Client**
- Inbox — semua percakapan, bisa diambil alih manusia
- Coba bot — simulator, tidak mengirim apa pun ke customer
- Knowledge base — dokumen yang dibaca bot
- Lead — calon pembeli yang ditangkap bot
- Pemakaian — kuota dan biaya
- Operasional — error dan kejadian
- Pengaturan — nomor WhatsApp, persona, mode bot, provider AI

## 3. Urutan dari nol sampai melayani

1. **Deal.** Pemilik platform membuat tenant di console, lalu mengirim API key ke client.
2. **Client login** ke `/app` memakai key itu. Di halaman pertama muncul panduan **Mulai di sini** berisi langkah yang belum selesai.
3. **Sambungkan WhatsApp.** Client menekan "Hubungkan WhatsApp via Facebook", login Facebook, memasukkan nomor, lalu verifikasi OTP. Client tidak pernah menyentuh token.
4. **Isi knowledge base.** Unggah daftar layanan, harga, jam buka.
5. **Uji di Coba bot.** Perbaiki dokumen bila jawaban meleset.
6. **Isi nomor agent** untuk eskalasi.
7. **Tes dari HP lain**, lalu pantau di Inbox.

Panduan "Mulai di sini" hilang sendiri setelah semua langkah beres.

## 4. Perjalanan satu pesan

```
Customer chat ke nomor WhatsApp client
        ↓
Meta mengirim ke webhook: /webhook/whatsapp
        ↓
Tanda tangan diperiksa, pesan disimpan, masuk antrean
        ↓
Bot menjawab sesuai mode tenant:
  • Customer service → jawab dari knowledge base, angka wajib ada di dokumen
  • Pesat Advisor    → wawancara 5 pertanyaan, lalu rekap dan link proposal
        ↓
Balasan dikirim ke customer dan tercatat di Inbox
```

Bila bot tidak menemukan jawaban, atau menyebut angka rupiah yang tidak ada di
dokumen, balasan ditahan dan percakapan diserahkan ke agent. Nomor agent
mendapat notifikasi.

## 5. Dua mode bot

| | Customer service | Pesat Advisor |
|---|---|---|
| Untuk siapa | Client yang berlangganan | Pesat sendiri, untuk menjaring calon client |
| Sumber jawaban | Dokumen milik client | Wawancara terstruktur |
| Akhir percakapan | Selesai atau diserahkan ke agent | Rekap diagnosa dan link proposal di web |

Mode diatur per tenant di halaman Pengaturan.

## 6. Syarat dari Meta

Satu Meta App milik platform melayani semua client. Nomor client menempel ke app
itu lewat Embedded Signup, sehingga satu webhook dan satu App Secret cukup.

Yang harus beres sebelum bisa menerima client dengan nomor bisnis asli:

1. Business Verification di business.facebook.com
2. App Review untuk `whatsapp_business_messaging` dan `whatsapp_business_management`
3. App diubah dari Development ke **Live**, yang mensyaratkan URL kebijakan privasi (tersedia di `/legal/`)
4. Meta App ID dan Configuration ID diisi di console, menu Platform

Client yang memakai Meta App sendiri hanya bisa berjalan bila App Secret-nya
diisi di Pengaturan tenant tersebut, karena tanda tangan webhook dibuat dengan
secret app pemilik nomor.
