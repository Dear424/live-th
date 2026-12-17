#!/usr/bin/env bash
# เปิด HTTPS ชั่วคราวด้วย cloudflared quick tunnel (ลิงก์เปลี่ยนทุกครั้งที่รันใหม่)
set -euo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="$(grep -E '^PORT=' "$APP_DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2 | tr -d '[:space:]')"
PORT="${PORT:-8000}"
echo "▶ tunnel -> http://127.0.0.1:$PORT  (มองหาบรรทัด https://xxxx.trycloudflare.com)"
exec nice -n 5 cloudflared tunnel --no-autoupdate --url "http://127.0.0.1:$PORT"
