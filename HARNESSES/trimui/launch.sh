#!/bin/sh
# SP Architect on the TrimUI Brick Pro. The stock menu has already exited when
# this runs, so the framebuffer is free. Everything changed on the system
# (swap, CPU governor) is put back on exit.
HERE="$(cd "$(dirname "$0")" && pwd)"

# Chromium's profile needs symlinks and file locks, which FAT/exFAT cannot do:
# keep it on the internal storage. Exports go to /mnt/SDCARD/SP-Architect.
if [ -d /mnt/UDISK ] && [ -w /mnt/UDISK ]; then
  DATA=/mnt/UDISK/sp-architect
else
  DATA=/tmp/sp-architect
fi
mkdir -p "$DATA/profile" "$DATA/tmp" "$DATA/cache"

LOG="$HERE/log.txt"
{
  date
  uname -a
  echo "data: $DATA"
  echo "fb0: $(cat /sys/class/graphics/fb0/virtual_size) stride $(cat /sys/class/graphics/fb0/stride) pan $(cat /sys/class/graphics/fb0/pan)"
  ls /lib/libc[.-]* /lib64/libc[.-]*
  if [ -d /sys/bus/usb/drivers/cdc_acm ]; then echo "cdc_acm: yes"; else echo "cdc_acm: no (SP-404 MK2 USB link unavailable)"; fi
  grep -E 'MemTotal|MemAvailable|SwapTotal' /proc/meminfo
} > "$LOG" 2>&1

if [ ! -e /lib/ld-linux-aarch64.so.1 ]; then
  echo "This firmware has no 64-bit userspace: cannot run." >> "$LOG"
  exit 1
fi

# 1 GB of RAM and no swap on the stock firmware: large sets need some headroom.
# Create an empty file named "noswap" next to this script to opt out.
SWAP=
if [ "$DATA" = /mnt/UDISK/sp-architect ] && [ ! -e "$HERE/noswap" ] &&
   [ "$(wc -l < /proc/swaps)" -le 1 ]; then
  FILE="$DATA/swapfile"
  FREE_KB="$(df -k /mnt/UDISK | awk 'END { print $(NF-2) }')"
  if [ ! -f "$FILE" ] && [ "${FREE_KB:-0}" -gt 1572864 ]; then
    if dd if=/dev/zero of="$FILE.new" bs=1M count=512 && chmod 600 "$FILE.new" && mkswap "$FILE.new"; then
      mv "$FILE.new" "$FILE"
    else
      rm -f "$FILE.new"
    fi
  fi >> "$LOG" 2>&1
  [ -f "$FILE" ] && swapon "$FILE" >> "$LOG" 2>&1 && SWAP="$FILE"
fi

# The stock governor takes seconds to ramp up, which makes the pointer stutter.
GOV=/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor
OLD_GOV="$(cat "$GOV" 2>/dev/null)"
[ -w "$GOV" ] && echo performance > "$GOV"

restore() {
  [ -n "$OLD_GOV" ] && echo "$OLD_GOV" > "$GOV" 2>/dev/null
  [ -n "$SWAP" ] && swapoff "$SWAP" 2>/dev/null
}
trap restore EXIT
trap 'exit 1' INT TERM HUP

LIBS="$HERE/lib:$HERE/electron"
# Prefer the firmware's ALSA: it knows its own volume and mixing plugins.
[ -e /usr/lib/libasound.so.2 ] || [ -e /lib/libasound.so.2 ] || LIBS="$LIBS:$HERE/lib-fallback"

sed "s|@FONTS@|$HERE/fonts|; s|@CACHE@|$DATA/cache|" "$HERE/fonts.conf" > "$DATA/fonts.conf"

SHM=
[ -d /dev/shm ] && [ -w /dev/shm ] || SHM=--disable-dev-shm-usage

export HOME="$DATA" TMPDIR="$DATA/tmp"
export XDG_CONFIG_HOME="$DATA" XDG_CACHE_HOME="$DATA/cache" XDG_DATA_HOME="$DATA"
export FONTCONFIG_FILE="$DATA/fonts.conf" DBUS_SESSION_BUS_ADDRESS=disabled:
export SPA_TRIMUI=1 SPA_TRIMUI_DATA="$DATA" SPA_TRIMUI_CONTROLS="$HERE/controls.json"

# --no-sandbox: the firmware runs everything as root. The app only loads its
# own local files. EXTRA_FLAGS is for debugging over SSH/adb.
LD_LIBRARY_PATH="$LIBS" "$HERE/electron/electron" \
  --no-sandbox --ozone-platform=headless --disable-gpu --disable-software-rasterizer --force-device-scale-factor=1 \
  --alsa-output-device=default $SHM $EXTRA_FLAGS >> "$LOG" 2>&1
STATUS=$?
echo "exit status: $STATUS" >> "$LOG"
exit "$STATUS"
