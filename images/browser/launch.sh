#!/bin/sh
# The browser container's entrypoint (after tini). Spec §3.
set -eu

rm -f /profile/Singleton* /tmp/.X99-lock /tmp/.X11-unix/X99

Xvfb :99 -screen 0 1280x800x24 -nolisten tcp &

# Wait for the X socket: 100 x 50 ms = 5 s.
n=0
while [ ! -e /tmp/.X11-unix/X99 ]; do
  n=$((n + 1))
  if [ "$n" -gt 100 ]; then
    echo "launch: Xvfb did not start" >&2
    exit 1
  fi
  sleep 0.05
done

# The server writes the token, the TLS key and certificate and proxy.conf into /run/browser (a tmpfs) by an exec
# after the start; the token comes last. Wait for it: 600 x 50 ms = 30 s.
n=0
while [ ! -s /run/browser/token ]; do
  n=$((n + 1))
  if [ "$n" -gt 600 ]; then
    echo "launch: no forwarder token" >&2
    exit 1
  fi
  sleep 0.05
done

# The token is read from the file into a variable; it never appears on a command line. The config holding it stays
# in the tmpfs.
umask 077
token=$(tr -d '\r\n' < /run/browser/token)
sed "s|__TOKEN__|$token|" /etc/nginx/browser.conf.template > /run/browser/nginx.conf
unset token
nginx -c /run/browser/nginx.conf

if [ "${BROWSER_PROXY:-}" = "1" ]; then
  tinyproxy -c /run/browser/proxy.conf
  set -- --proxy-server=http://127.0.0.1:8118 --webrtc-ip-handling-policy=disable_non_proxied_udp
else
  set --
fi

lang=${LANG:-en-US.UTF-8}

exec chromium \
  --user-data-dir=/profile \
  --remote-debugging-port=9222 \
  --no-first-run --no-default-browser-check \
  --window-position=0,0 --window-size=1280,800 --start-maximized \
  --restore-last-session \
  --lang="${lang%%.*}" \
  "$@"
