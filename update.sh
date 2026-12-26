#!/usr/bin/env bash
# อัปเดตเป็นเวอร์ชันล่าสุดจาก GitHub แล้วรีสตาร์ท — ใช้:  cd ~/live-th && bash update.sh
# ไม่แตะคีย์และรหัสใน .env และลิงก์ trycloudflare ไม่เปลี่ยน (รีสตาร์ทเฉพาะตัวแอป)
set -euo pipefail

main() {
  cd "$(dirname "${BASH_SOURCE[0]}")"
  local SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"
  local BRANCH; BRANCH="$(git rev-parse --abbrev-ref HEAD)"

  echo "== 1) ดึงโค้ดล่าสุดจาก GitHub =="
  git config core.fileMode false
  git fetch -q origin "$BRANCH"
  git reset -q --hard "origin/$BRANCH"
  git log -1 --format='   %h  %cd  %s' --date=format:'%d/%m/%Y %H:%M'

  echo "== 2) อัปเดตไลบรารี (ราว 1 นาที) =="
  [ -x .venv/bin/python ] || { echo "ยังไม่ได้ติดตั้ง — รัน: bash setup.sh"; exit 1; }
  .venv/bin/pip install -q --no-cache-dir -U -r requirements.txt

  echo "== 3) เติมค่าตั้งใหม่ใน .env (ของเดิมไม่เปลี่ยน) =="
  [ -f .env ] || { echo "ไม่พบ .env — รัน: bash setup.sh"; exit 1; }
  [ -z "$(tail -c1 .env)" ] || echo >> .env
  sed -i 's/^INSIGHT_FALLBACKS=gemini-3.1-flash-lite,gemini-2.5-flash-lite$/INSIGHT_FALLBACKS=gemini-3.1-flash-lite,gemini-helium/' .env
  local line key
  while IFS= read -r line; do
    key="${line%%=*}"
    grep -q "^${key}=" .env || { echo "$line" >> .env; echo "   + $line"; }
  done < <(grep -E '^[A-Z_]+=' env.example)

  echo "== 4) รีสตาร์ท =="
  if ! systemctl cat live-th >/dev/null 2>&1; then
    echo "ยังไม่ได้ตั้งเป็น service — รัน: ${SUDO:+sudo }bash install-services.sh"; exit 0
  fi
  $SUDO systemctl restart live-th
  local PORT H=""; PORT="$(grep -E '^PORT=' .env | tail -1 | cut -d= -f2 | tr -d '[:space:]')"
  for _ in $(seq 1 30); do
    H="$(curl -fs "http://127.0.0.1:${PORT:-8000}/health" 2>/dev/null || true)"
    [ -n "$H" ] && break
    sleep 1
  done
  if [ -z "$H" ]; then
    echo "❌ แอปยังไม่ขึ้น ดูสาเหตุ:"; $SUDO journalctl -u live-th -n 25 --no-pager; exit 1
  fi
  echo "✅ อัปเดตเสร็จ: $(echo "$H" | grep -o '"version":"[^"]*"' | cut -d'"' -f4)"
  echo "   ลิงก์: $($SUDO journalctl -u live-th-tunnel -n 300 --no-pager 2>/dev/null | grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' | tail -1 || true)"
  echo "   รีเฟรชหน้าเว็บ 1 ครั้ง แล้วดูท้ายหน้าว่าขึ้นเลขเวอร์ชันใหม่"
}
main "$@"
exit
