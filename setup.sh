#!/usr/bin/env bash
# live-th setup — ติดตั้งแบบแยกขาดจากโปรเจกต์อื่น (โฟลเดอร์ + venv + พอร์ตของตัวเอง)
# ไม่แตะโปรเจกต์อื่น: ไม่ apt upgrade, ไม่ใช้ pip ระบบ, ไม่ restart service อื่น
# ใช้:  bash setup.sh
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_DIR"
SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"

echo "== 0) เช็กทรัพยากรก่อนติดตั้ง =="
free -h
swapon --show || true
df -h "$APP_DIR" | tail -1
AVAIL_MB=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
echo "RAM ว่าง (MemAvailable): ${AVAIL_MB} MB"
if [ "$AVAIL_MB" -lt 250 ] && ! swapon --show | grep -q .; then
  echo "⚠️  RAM ว่างน้อยและยังไม่มี swap — แนะนำรัน: sudo bash make-swap.sh 1G  ก่อน แล้วค่อยรัน setup.sh อีกครั้ง"
fi

echo "== 1) apt (ติดตั้งเฉพาะแพ็กเกจที่ขาด ไม่ upgrade ระบบ) =="
NEED=()
for p in python3-venv python3-pip curl ca-certificates; do
  dpkg -s "$p" >/dev/null 2>&1 || NEED+=("$p")
done
if [ "${#NEED[@]}" -gt 0 ]; then
  $SUDO apt-get update
  $SUDO apt-get install -y --no-install-recommends "${NEED[@]}"
else
  echo "แพ็กเกจครบแล้ว"
fi

echo "== 2) cloudflared =="
if command -v cloudflared >/dev/null 2>&1; then
  echo "มี cloudflared อยู่แล้ว: $(cloudflared --version 2>/dev/null | head -1)"
else
  ARCH="$(dpkg --print-architecture)"   # amd64 / arm64
  curl -fL --retry 3 -o /tmp/cloudflared.deb \
    "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH}.deb"
  $SUDO dpkg -i /tmp/cloudflared.deb
  rm -f /tmp/cloudflared.deb
fi

echo "== 3) Python venv แยก (.venv ในโฟลเดอร์นี้เท่านั้น) =="
if [ ! -x "$APP_DIR/.venv/bin/python" ]; then
  python3 -m venv "$APP_DIR/.venv"
fi
"$APP_DIR/.venv/bin/pip" install --no-cache-dir -U pip wheel
"$APP_DIR/.venv/bin/pip" install --no-cache-dir -U -r "$APP_DIR/requirements.txt"
"$APP_DIR/.venv/bin/python" - <<'PY'
from google.genai import types
import google.genai as g
ok = hasattr(types, "TranslationConfig")
print("google-genai", g.__version__, "| TranslationConfig:", "OK" if ok else "ไม่มี — ต้องอัปเดต")
PY

echo "== 4) .env =="
if [ ! -f "$APP_DIR/.env" ]; then
  cp "$APP_DIR/env.example" "$APP_DIR/.env"
  # หาพอร์ตว่าง เริ่มที่ 8000 (ไม่ชนกับโปรเจกต์อื่น)
  PORT_PICK=""
  for p in 8000 8010 8020 8765 18000 18080; do
    if ! ss -ltn "( sport = :$p )" | grep -q LISTEN; then PORT_PICK=$p; break; fi
  done
  sed -i "s/^PORT=.*/PORT=${PORT_PICK:-18000}/" "$APP_DIR/.env"
  TOKEN="$("$APP_DIR/.venv/bin/python" -c 'import secrets;print(secrets.token_urlsafe(12))')"
  sed -i "s/^ACCESS_TOKEN=.*/ACCESS_TOKEN=${TOKEN}/" "$APP_DIR/.env"
  chmod 600 "$APP_DIR/.env"
  echo "สร้าง .env แล้ว — PORT=${PORT_PICK:-18000}  ACCESS_TOKEN=${TOKEN}"
else
  echo ".env มีอยู่แล้ว (ไม่เขียนทับ)"
fi
git -C "$APP_DIR" config core.fileMode false 2>/dev/null || true
chmod +x "$APP_DIR"/*.sh

echo
echo "✅ เสร็จ ขั้นต่อไป:"
echo "   1) nano $APP_DIR/.env   แล้วใส่ GEMINI_API_KEY"
echo "   2) sudo bash $APP_DIR/install-services.sh   แล้วเปิดลิงก์ https://....trycloudflare.com บน iPad/iPhone"
