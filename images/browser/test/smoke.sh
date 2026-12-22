#!/usr/bin/env bash
# Smoke test for the browser image (spec §3). Usage: smoke.sh <image>
# Runs it as a uid with no passwd entry (4242:4242) and as 501:20 (Mac-style), under the
# committed seccomp profile with every capability dropped. Needs docker, curl and node 24.
set -euo pipefail

image="${1:?usage: smoke.sh <image>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
seccomp="$here/../seccomp/chromium.json"
tmp="$(mktemp -d)"
c=""

cleanup() {
  [ -z "$c" ] || docker rm -f "$c" >/dev/null 2>&1 || true
  # The profiles are owned by the uids the container ran as: clear them as root.
  docker run --rm --user 0 --entrypoint sh -v "$tmp:/t" "$image" -c 'rm -rf /t/*' >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT

ok() { echo "ok $*"; }
fail() {
  echo "FAIL: $*" >&2
  [ -z "$c" ] || docker logs "$c" 2>&1 | tail -30 >&2 || true
  exit 1
}

# What the factory's exec runs after the start (apps/server/src/browser/forwarder-secrets.ts): the token on stdin, the
# key and certificate made in the tmpfs, the certificate printed.
# Single-quoted on purpose: its $ expressions expand in the container, not here.
# shellcheck disable=SC2016
provision='set -eu
umask 077
cd /run/browser
/usr/bin/openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 -subj /CN=brownie-browser -addext subjectAltName=DNS:brownie-browser -keyout key.pem -out cert.pem 2>/dev/null
IFS= read -r t
printf "%s" "$t" > token.tmp
unset t
/bin/cat > proxy.conf.tmp
if [ -s proxy.conf.tmp ]; then /bin/mv proxy.conf.tmp proxy.conf; else /bin/rm -f proxy.conf.tmp; fi
/bin/mv token.tmp token
/bin/cat cert.pem'

run_as() {
  local user="$1" token port code status cert
  echo "== run as $user"
  token="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  mkdir -p "$tmp/${user%%:*}/profile"
  chmod 0777 "$tmp/${user%%:*}/profile"
  cert="$tmp/${user%%:*}/cert.pem"
  c="browser-smoke-${user%%:*}-$$"
  docker run -d --name "$c" --user "$user" \
    --security-opt "seccomp=$seccomp" --cap-drop ALL --security-opt no-new-privileges \
    --init --shm-size 1g -p 127.0.0.1::9410 \
    --tmpfs "/run/browser:rw,nosuid,nodev,noexec,size=1m,mode=0700,uid=${user%%:*},gid=${user##*:}" \
    -v "$tmp/${user%%:*}/profile:/profile" \
    "$image" >/dev/null
  printf '%s\n' "$token" | docker exec -i --user "$user" -e PATH=/usr/sbin:/usr/bin:/sbin:/bin "$c" /bin/sh -c "$provision" >"$cert" ||
    fail "provisioning the token"
  ok "run_as $user"

  port="$(docker port "$c" 9410/tcp | head -1 | sed 's/.*://')"
  tls=(--cacert "$cert" --resolve "brownie-browser:$port:127.0.0.1")
  [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/json/version" || true)" != 401 ] ||
    fail "the forwarder answers plain http"
  for _ in $(seq 1 100); do
    code="$(curl -s "${tls[@]}" -o /dev/null -w '%{http_code}' "https://brownie-browser:$port/json/version" || true)"
    [ "$code" = 401 ] && break
    sleep 0.2
  done
  [ "$code" = 401 ] || fail "no token: want 401, got $code"
  ok "401 without the token"

  # Chromium may take a moment after the forwarder is up.
  for _ in $(seq 1 100); do
    version="$(curl -s "${tls[@]}" -H "Authorization: Bearer $token" "https://brownie-browser:$port/json/version" || true)"
    echo "$version" | grep -q webSocketDebuggerUrl && break
    sleep 0.2
  done
  echo "$version" | jq -e '(.Browser | startswith("Chrome/")) and (.webSocketDebuggerUrl | length > 0)' >/dev/null ||
    fail "/json/version: $version"
  ok "version $(echo "$version" | jq -r .Browser)"

  [ "$(NODE_TLS_REJECT_UNAUTHORIZED=0 node "$here/cdp.mjs" "$port" "$token" load about:blank)" = loaded ] ||
    fail "about:blank did not load"
  ok "page load"

  NODE_TLS_REJECT_UNAUTHORIZED=0 node "$here/cdp.mjs" "$port" "$token" close >/dev/null || fail "Browser.close"
  status="$(timeout 5 docker wait "$c")" || fail "container still running 5 s after Browser.close"
  [ "$status" = 0 ] || fail "exit code $status"
  ok "Browser.close exits 0"

  docker rm -f "$c" >/dev/null
  c=""
}

run_as 4242:4242
run_as 501:20
echo "smoke passed"
