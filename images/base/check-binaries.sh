#!/usr/bin/env bash
# Usage: check-binaries.sh <image>
# Runs `claude --version`, `codex --version` and `agy --version` inside the image and compares
# them with the pins in claude-code-version, codex-version and agy-version. Also checks the Docker Engine pin
# (docker-version) and its parts (dockerd, compose, buildx). No daemon is started.
set -euo pipefail
image="${1:?usage: check-binaries.sh <image>}"
dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
want_claude="$(tr -d '\n' < "$dir/claude-code-version")"
want_codex="$(tr -d '\n' < "$dir/codex-version")"
want_agy="$(tr -d '\n' < "$dir/agy-version")"
want_docker_apt="$(tr -d '\n' < "$dir/docker-version")"
# 5:29.10.1-1~ubuntu.24.04~noble -> 29.10.1 (the upstream version `docker --version` prints)
docker_upstream="${want_docker_apt#5:}"
docker_upstream="${docker_upstream%%-1~*}"
want_cli="$(jq -r .version "$dir/../../package.json")"
fail=0
# first_version <text>: the first x.y.z token in the text, or nothing.
first_version() {
  [[ "$1" =~ (^|[^0-9.])([0-9]+\.[0-9]+\.[0-9]+)([^0-9.]|$) ]] && echo "${BASH_REMATCH[2]}"
  return 0
}
check() {
  local bin="$1" want="$2" got raw
  raw="$(docker run --rm --entrypoint "$bin" "$image" --version)"
  got="$raw"
  # agy prints more than its version: compare the first x.y.z token.
  [[ "$bin" == agy ]] && got="$(first_version "$raw")"
  if [[ "$got" == "$want" || "$got" == "$want "* || "$got" == "$bin-cli $want" ]]; then
    echo "ok: $bin $want"
  else
    echo "FAIL: $bin reports '$raw', pinned $want" >&2
    fail=1
  fi
}
# expect <label> <wanted substring> <entrypoint> <args...>: runs a command in the image and
# checks that its first output line contains the wanted substring.
expect() {
  local label="$1" want="$2" ep="$3" got first
  shift 3
  if got="$(docker run --rm --entrypoint "$ep" "$image" "$@" 2>&1)" && [[ "$got" == *"$want"* ]]; then
    first="$(head -n 1 <<< "$got")"
    echo "ok: $label: $first"
  else
    first="$(head -n 1 <<< "${got:-}")"
    echo "FAIL: $label reports '${first:-no output}', expected it to contain '$want'" >&2
    fail=1
  fi
}
check claude "$want_claude"
check codex "$want_codex"
check agy "$want_agy"
check bwn "$want_cli"
# The stand-in shadows docker on PATH, so the real CLI is called by its full path.
expect "docker $docker_upstream" "Docker version $docker_upstream," /usr/bin/docker --version
expect "dockerd $docker_upstream" "Docker version $docker_upstream," dockerd --version
expect "docker compose" "Docker Compose version" /usr/bin/docker compose version
expect "docker buildx" "buildx" /usr/bin/docker buildx version
exit "$fail"
