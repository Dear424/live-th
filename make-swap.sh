#!/usr/bin/env bash
# เปิด swap (ไม่ restart อะไร ไม่กระทบ process ที่รันอยู่) — ใช้: sudo bash make-swap.sh 1G   หรือ 2G
set -euo pipefail
SIZE="${1:-1G}"
SWAPFILE=/swapfile
[ "$(id -u)" -eq 0 ] || { echo "ต้องรันด้วย sudo"; exit 1; }

if swapon --show | grep -q .; then
  echo "มี swap อยู่แล้ว ไม่ต้องสร้างเพิ่ม:"; swapon --show; free -h; exit 0
fi
if [ -e "$SWAPFILE" ]; then
  echo "มีไฟล์ $SWAPFILE อยู่แล้วแต่ไม่ได้เปิด — ลอง: swapon $SWAPFILE"; exit 1
fi
NEED_MB=$(( ${SIZE%G} * 1024 + 512 ))
FREE_MB=$(df -m / | awk 'NR==2 {print $4}')
[ "$FREE_MB" -gt "$NEED_MB" ] || { echo "ดิสก์ว่างไม่พอ (${FREE_MB} MB)"; exit 1; }

fallocate -l "$SIZE" "$SWAPFILE" || dd if=/dev/zero of="$SWAPFILE" bs=1M count=$(( ${SIZE%G} * 1024 )) status=progress
chmod 600 "$SWAPFILE"
mkswap "$SWAPFILE"
swapon "$SWAPFILE"
grep -q "^$SWAPFILE " /etc/fstab || echo "$SWAPFILE none swap sw 0 0" >> /etc/fstab
# ใช้ swap เฉพาะตอนจำเป็น (ลดการหน่วงของโปรเจกต์หลัก)
echo "vm.swappiness=10" > /etc/sysctl.d/99-live-th-swap.conf
sysctl -q vm.swappiness=10
echo "✅ เปิด swap $SIZE แล้ว"; swapon --show; free -h
