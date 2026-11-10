#!/usr/bin/env bash
#
# setup-https.sh: Mengaktifkan HTTPS / SSL otomatis (Let's Encrypt) untuk server WAHA.
#
# Penggunaan di VPS:
#   sudo bash setup-https.sh [domain_anda]
#
# Contoh:
#   sudo bash setup-https.sh 43.156.119.49.nip.io
#   sudo bash setup-https.sh waha.bisnisanda.com
#
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Jalankan dengan sudo: sudo bash $0" >&2
  exit 1
fi

DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"

PUBLIC_IP=$(curl -s --max-time 5 ifconfig.me || echo "127.0.0.1")
DEFAULT_DOMAIN="${PUBLIC_IP}.nip.io"
DOMAIN="${1:-${WAHA_DOMAIN:-$DEFAULT_DOMAIN}}"

echo "=========================================================="
echo "  PENGATURAN HTTPS OTOMATIS (CADDY + LET'S ENCRYPT)      "
echo "=========================================================="
echo "Domain yang digunakan : $DOMAIN"
echo "Public IP             : $PUBLIC_IP"
echo ""

# Pastikan file .env ada
if [ ! -f .env ]; then
  echo "==> File .env belum ditemukan, menyalin dari .env.example..."
  cp .env.example .env
fi

# Update WAHA_DOMAIN di .env
if grep -q "^WAHA_DOMAIN=" .env; then
  sed -i "s|^WAHA_DOMAIN=.*|WAHA_DOMAIN=$DOMAIN|" .env
else
  echo "WAHA_DOMAIN=$DOMAIN" >> .env
fi

# Buka firewall 80 dan 443 jika ufw aktif
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  echo "==> Membuka port 80 dan 443 di firewall UFW..."
  ufw allow 80/tcp || true
  ufw allow 443/tcp || true
fi

echo "==> Menjalankan WAHA dan Caddy reverse proxy HTTPS..."
docker compose pull
docker compose up -d

echo ""
echo "=========================================================="
echo "  BERHASIL DIAKTIFKAN!                                   "
echo "=========================================================="
echo "Server WAHA Anda sekarang terlindungi HTTPS di:"
echo "  https://$DOMAIN"
echo ""
echo "API endpoint WAHA:"
echo "  https://$DOMAIN/api/sessions/default"
echo ""
echo "Langkah selanjutnya:"
echo "1. Buka Dashboard Sapa/Pesat Bot > Pengaturan Tenant"
echo "2. Ubah kolom 'Alamat server WAHA' menjadi: https://$DOMAIN"
echo "3. Simpan perubahan. Sekarang seluruh lalu lintas API terenkripsi aman!"
echo "=========================================================="

