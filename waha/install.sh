#!/usr/bin/env bash
#
# Menyiapkan WAHA di server Ubuntu yang masih kosong, sekali jalan.
#
#   curl -fsSL <alamat-skrip-ini> | sudo bash
# atau, kalau foldernya sudah disalin ke server:
#   sudo bash waha/install.sh
#
# Skrip ini sengaja dibuat idempotent: aman dijalankan ulang kalau gagal
# di tengah jalan.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Jalankan dengan sudo: sudo bash $0" >&2
  exit 1
fi

# --- 1. Swap ---------------------------------------------------------------
# Server 1 GB kehabisan memori saat WAHA start, lalu mati total sampai harus
# di-reboot lewat konsol. Swap 2 GB membuatnya melambat, bukan mati.
if ! swapon --show | grep -q '/swapfile'; then
  echo "==> Membuat swap 2 GB"
  fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
else
  echo "==> Swap sudah ada, dilewati"
fi

# --- 2. Docker -------------------------------------------------------------
if ! command -v docker >/dev/null 2>&1; then
  echo "==> Memasang Docker"
  apt-get update -y
  apt-get install -y ca-certificates curl gnupg
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
    | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
  chmod a+r /etc/apt/keyrings/docker.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] \
https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -y
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
  systemctl enable --now docker
else
  echo "==> Docker sudah terpasang"
fi

# --- 3. Nyalakan WAHA ------------------------------------------------------
cd "$(dirname "$0")"
echo "==> Menarik image dan menyalakan WAHA"
docker compose pull
docker compose up -d

echo
echo "Selesai. Tunggu sekitar satu menit, lalu buka:"
echo "  http://$(curl -s --max-time 5 ifconfig.me || echo '<alamat-server>'):3000"
echo "Masuk dengan user dan password dashboard di docker-compose.yml,"
echo "klik Start pada sesi 'default', lalu scan QR-nya dari WhatsApp."
