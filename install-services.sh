#!/usr/bin/env bash
# (ทางเลือก) รันเป็น systemd service พร้อม "เพดาน" RAM/CPU — แอปนี้ใช้เกินเพดานไม่ได้
# ถ้าเกิน kernel จะฆ่าเฉพาะใน live-th เท่านั้น โปรเจกต์อื่น ไม่โดน
# ใช้:  sudo bash install-services.sh        ถอน: sudo bash install-services.sh remove
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "ต้องรันด้วย sudo"; exit 1; }
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_USER="${SUDO_USER:-$(stat -c %U "$APP_DIR")}"
RUN_HOME="$(getent passwd "$RUN_USER" | cut -d: -f6)"

if [ "${1:-}" = "remove" ]; then
  systemctl disable --now live-th-tunnel.service live-th.service 2>/dev/null || true
  rm -f /etc/systemd/system/live-th.service /etc/systemd/system/live-th-tunnel.service
  systemctl daemon-reload
  echo "ถอน service ของ live-th แล้ว (service อื่นไม่ถูกแตะ)"; exit 0
fi

cat > /etc/systemd/system/live-th.service <<EOF
[Unit]
Description=live-th Gemini live translate (isolated)
After=network-online.target
Wants=network-online.target

[Service]
User=$RUN_USER
WorkingDirectory=$APP_DIR
Environment=PATH=$RUN_HOME/.deno/bin:$APP_DIR/.venv/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=$APP_DIR/.venv/bin/python $APP_DIR/server.py
Restart=on-failure
RestartSec=5
# ---- เพดานทรัพยากร (รวม ffmpeg / yt-dlp / deno ที่เป็น process ลูก) ----
MemoryHigh=280M
MemoryMax=350M
MemorySwapMax=256M
CPUQuota=60%
CPUWeight=50
Nice=5
OOMScoreAdjust=300
TasksMax=64
KillMode=control-group
TimeoutStopSec=10

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/live-th-tunnel.service <<EOF
[Unit]
Description=live-th cloudflared quick tunnel
After=live-th.service network-online.target
Wants=live-th.service

[Service]
User=$RUN_USER
ExecStart=/bin/bash $APP_DIR/tunnel.sh
Restart=on-failure
RestartSec=10
MemoryMax=150M
CPUQuota=25%
Nice=5
OOMScoreAdjust=300

[Install]
WantedBy=multi-user.target
EOF

# daemon-reload แค่อ่านไฟล์ unit ใหม่ ไม่ restart service อื่น
systemctl daemon-reload
systemctl enable --now live-th.service
sleep 2
systemctl enable --now live-th-tunnel.service
echo "รอลิงก์ tunnel ..."; sleep 8
journalctl -u live-th-tunnel -n 80 --no-pager | grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' | tail -1 || \
  echo "ยังไม่เห็นลิงก์ — รัน: bash $APP_DIR/check.sh"
