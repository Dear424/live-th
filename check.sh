#!/usr/bin/env bash
# ดูสถานะเร็ว ๆ: RAM, swap, พอร์ต, process ของ live-th, ลิงก์ tunnel
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="$(grep -E '^PORT=' "$APP_DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2 | tr -d '[:space:]')"
echo "== RAM =="; free -h
echo "== Top RAM processes =="; ps -eo pid,rss,pcpu,comm --sort=-rss | head -8 | awk 'NR==1{print;next}{printf "%-7s %6.0f MB %5s%% %s\n",$1,$2/1024,$3,$4}'
echo "== live-th processes =="; pgrep -af 'server:app|server.py|ffmpeg|yt_dlp|cloudflared' || echo "(ไม่มี)"
echo "== พอร์ต ${PORT:-8000} =="; ss -ltnp "( sport = :${PORT:-8000} )" 2>/dev/null || true
echo "== health =="; curl -s "http://127.0.0.1:${PORT:-8000}/health" || echo "(เซิร์ฟเวอร์ไม่ตอบ)"; echo
if systemctl is-active --quiet live-th-tunnel 2>/dev/null; then
  echo "== tunnel URL =="; journalctl -u live-th-tunnel -n 200 --no-pager | grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' | tail -1
  echo "== cgroup memory =="; systemctl show live-th -p MemoryCurrent -p MemoryMax
fi
