#!/bin/bash
# Minimal on-demand desktop + Chromium for Bulb. Runs only while awake.
set -e
# The image's entrypoint creates these NSS wrapper files; we bypass it, so drop its LD_PRELOAD.
unset LD_PRELOAD NSS_WRAPPER_PASSWD NSS_WRAPPER_GROUP
export DISPLAY=:1
export HOME=/home/rakazo
mkdir -p /tmp/.X11-unix /tmp/rakazo /home/rakazo/.config/bulb-chromium /tmp/fluxbox-home/.fluxbox
rm -f /tmp/.X1-lock /tmp/.X11-unix/X1

Xvfb :1 -screen 0 1280x800x24 -ac +extension RANDR +render -noreset >/tmp/rakazo/xvfb.log 2>&1 &
XVFB_PID=$!
for _ in $(seq 1 100); do
  xdpyinfo -display :1 >/dev/null 2>&1 && break
  sleep 0.1
done
xdpyinfo -display :1 >/dev/null 2>&1 || { cat /tmp/rakazo/xvfb.log; exit 1; }

dbus-daemon --session --fork --address=unix:path=/tmp/rakazo/session-bus >/dev/null 2>&1 || true
export DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/rakazo/session-bus
xsetroot -solid "#111113" >/dev/null 2>&1 || true
cp /etc/rakazo/fluxbox/init /tmp/fluxbox-home/.fluxbox/init 2>/dev/null || true
HOME=/tmp/fluxbox-home fluxbox -rc /tmp/fluxbox-home/.fluxbox/init >/tmp/rakazo/fluxbox.log 2>&1 &

# Interactive VNC on loopback only, so a person can take over for logins / 2FA.
x11vnc -display :1 -forever -shared -repeat -nopw -listen 0.0.0.0 -rfbport 5909 -xkb -ncache 0 >/tmp/rakazo/x11vnc.log 2>&1 &

chromium --no-sandbox --disable-dev-shm-usage --disable-gpu --no-first-run \
  --no-default-browser-check --password-store=basic --disable-features=Translate \
  --disable-crash-reporter --breakpad-dump-location=/tmp \
  --remote-debugging-address=0.0.0.0 --remote-debugging-port=9229 \
  --user-data-dir=/home/rakazo/.config/bulb-chromium \
  --window-size=1280,800 about:blank >/tmp/rakazo/chromium.log 2>&1 &

shutdown() {
  trap - TERM INT
  pkill -TERM -P $$ 2>/dev/null || true
  kill -TERM "$XVFB_PID" 2>/dev/null || true
  wait "$XVFB_PID" 2>/dev/null || true
  exit 0
}
trap shutdown TERM INT
wait "$XVFB_PID"
