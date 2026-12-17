#!/usr/bin/env bash
# รันเซิร์ฟเวอร์แบบ foreground (กด Ctrl+C เพื่อหยุด) — ฟังเฉพาะ 127.0.0.1
set -euo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_DIR"
PORT="$(grep -E '^PORT=' .env 2>/dev/null | tail -1 | cut -d= -f2 | tr -d '[:space:]')"
PORT="${PORT:-8000}"

if ss -ltn "( sport = :$PORT )" | grep -q LISTEN; then
  echo "❌ พอร์ต $PORT ถูกใช้อยู่แล้ว:"; ss -ltnp "( sport = :$PORT )" || true
  echo "   แก้ PORT ใน .env เป็นพอร์ตอื่น (เช่น 8010) แล้วรันใหม่ — อย่าไปปิดโปรแกรมที่ใช้พอร์ตนั้น"
  exit 1
fi
free -h | head -2
echo "▶ live-th ที่ http://127.0.0.1:$PORT  (nice 5, worker เดียว)"
export PATH="$HOME/.deno/bin:$PATH"
exec nice -n 5 "$APP_DIR/.venv/bin/uvicorn" server:app \
  --host 127.0.0.1 --port "$PORT" --workers 1 \
  --no-access-log --ws-max-size 65536 --timeout-graceful-shutdown 5
