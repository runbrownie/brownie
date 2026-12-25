#!/usr/bin/env bash
# Smoke tests for ghcr.io/usebrownie/brownie/base (spec §7).
# Usage: smoke.sh IMAGE_REF CLAUDE_VERSION
#   IMAGE_REF            local tag, or repo@sha256:... (pulled first)
#   SMOKE_SKIP_OWNERSHIP=1   skip the home volume ownership checks
#   SMOKE_SECTIONS="..."     subset of: tools mise contract entrypoint ownership docker (default: all)
#   SMOKE_NAME=prefix        prefix for the names of the containers this script starts (default: brownie-smoke)
set -euo pipefail

image="${1:?usage: smoke.sh IMAGE_REF CLAUDE_VERSION}"
claude_version="${2:?usage: smoke.sh IMAGE_REF CLAUDE_VERSION}"
sections="${SMOKE_SECTIONS:-tools mise contract entrypoint ownership docker}"
name_prefix="${SMOKE_NAME:-brownie-smoke}"
name_seq=0
# A fresh container name for this run.
cname() {
  name_seq=$((name_seq + 1))
  echo "${name_prefix}-$1-$$-${name_seq}"
}
agent_browser_version="$(tr -d '\n' <"$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/agent-browser-version")"
agy_version="$(tr -d '\n' <"$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/agy-version")"
cli_version="$(jq -r .version "$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)/package.json")"

# Never let a Claude credential reach a container: CI must not talk to a live model.
unset ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN

containers=()
volumes=()

cleanup() {
  local c v
  for c in "${containers[@]+"${containers[@]}"}"; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  for v in "${volumes[@]+"${volumes[@]}"}"; do docker volume rm "$v" >/dev/null 2>&1 || true; done
}
trap cleanup EXIT

step() { printf '\n== %s\n' "$*"; }
fail() {
  echo "SMOKE FAIL: $*" >&2
  exit 1
}
want() { # want LABEL PATTERN TEXT  -> TEXT has a line matching extended regex PATTERN
  grep -Eq -- "$2" <<<"$3" || fail "$1: expected /$2/ in output:"$'\n'"$3"
}
reject() { # reject LABEL PATTERN TEXT -> TEXT has no line matching PATTERN
  if grep -Eq -- "$2" <<<"$3"; then fail "$1: unexpected /$2/ in output:"$'\n'"$3"; fi
}
want_fixed() { # want_fixed LABEL TEXT OUTPUT -> OUTPUT contains TEXT literally
  grep -Fq -- "$2" <<<"$3" || fail "$1: expected '$2' in output:"$'\n'"$3"
}
reject_fixed() { # reject_fixed LABEL TEXT OUTPUT -> OUTPUT does not contain TEXT literally
  if grep -Fq -- "$2" <<<"$3"; then fail "$1: unexpected '$2' in output:"$'\n'"$3"; fi
}

# Run a bash snippet as the image's user (1000:1000, no entrypoint work).
run_agent() {
  docker run --rm --name "$(cname run)" "$image" bash -c "$1"
}

# A fresh home volume in $home_vol, created from the image's /home/agent on its first mount (what the factory's home
# volume is). Not called in a subshell, so the cleanup list keeps it.
new_home() {
  home_vol="$(cname home)"
  docker volume create "$home_vol" >/dev/null
  volumes+=("$home_vol")
}

# The factory's /run/brownie (container-spec.ts TMPFS): root's, 0755, nothing to run.
RUN_BROWNIE_TMPFS=/run/brownie:rw,nosuid,nodev,noexec,size=16m,mode=0755
# The Docker-inside start the factory makes: root, BROWNIE_DOCKER_INSIDE=1, the root entrypoint, then the drop.
INSIDE_ARGS=(--user 0:0 -e BROWNIE_DOCKER_INSIDE=1 --entrypoint /usr/bin/tini)
INSIDE_CMD=(-- /usr/local/bin/brownie-entrypoint /usr/bin/sleep infinity)

wait_exec() { # wait_exec CONTAINER: a plain container is ready once an exec as the agent answers
  local c="$1" _
  for _ in $(seq 1 60); do
    if docker exec -u 1000:1000 "$c" /usr/bin/true 2>/dev/null; then return 0; fi
    sleep 0.5
  done
  docker logs "$c" >&2 || true
  fail "$c: no exec answered after 30s"
}

# The ids of the process the root entrypoint execs (tini's child, once it is the command): its real, effective, saved
# and filesystem ids, read as root with absolute paths and a system-only PATH.
# shellcheck disable=SC2016 # the snippet must expand inside the container, not on the host
MAIN_IDS_PROBE='for s in /proc/[0-9]*/status; do
  /usr/bin/grep -q "^PPid:[[:space:]]*1\$" "$s" 2>/dev/null && /usr/bin/grep -q "^Name:[[:space:]]*sleep\$" "$s" 2>/dev/null &&
    /usr/bin/grep -E "^(Uid|Gid):" "$s"
done; true'
want_agent_main() { # want_agent_main CONTAINER: the Docker-inside start's agent process runs as 1000:1000
  local c="$1" out="" _
  for _ in $(seq 1 60); do
    out="$(docker exec -u root -e PATH=/usr/sbin:/usr/bin:/sbin:/bin "$c" /bin/sh -c "$MAIN_IDS_PROBE" 2>/dev/null | tr -d '\000')"
    [ -n "$out" ] && break
    sleep 0.5
  done
  echo "$out"
  want "$c: the agent process's uids" '^Uid:[[:space:]]+1000[[:space:]]+1000[[:space:]]+1000[[:space:]]+1000$' "$out"
  want "$c: the agent process's gids" '^Gid:[[:space:]]+1000[[:space:]]+1000[[:space:]]+1000[[:space:]]+1000$' "$out"
}

wait_ready() { # wait_ready CONTAINER [ITERATIONS=60]  (0.5s each): a Docker-inside container's daemon answers, or failed
  local c="$1" n="${2:-60}" _
  for _ in $(seq 1 "$n"); do
    # The factory's own check (DOCKER_INSIDE_ANSWER_CHECK): as the agent, absolute binaries and a system-only PATH.
    if docker exec -u 1000:1000 -e PATH=/usr/sbin:/usr/bin:/sbin:/bin "$c" /bin/sh -c \
      '/usr/bin/test -e /run/brownie/docker-failed || /usr/bin/env -u DOCKER_HOST -u DOCKER_CONTEXT /usr/bin/docker -H unix:///var/run/docker.sock version >/dev/null 2>&1' \
      2>/dev/null; then return 0; fi
    if [ "$(docker inspect -f '{{.State.Running}}' "$c")" != true ]; then
      docker logs "$c" >&2 || true
      fail "$c exited before its Docker answered or failed"
    fi
    sleep 0.5
  done
  docker logs "$c" >&2 || true
  fail "$c: Docker neither answered nor failed after $((n / 2))s"
}

check_tools() {
  step "tools (as the image's user)"
  local out
  # shellcheck disable=SC2016 # the snippet must expand inside the container, not on the host
  out="$(run_agent '
    set -e
    node -v; npm -v; npx -v; pnpm -v
    python3.12 -V
    python3 -c "import sys; print(\"prefix=\" + sys.prefix)"
    uv --version; poetry --version
    mise --version
    claude --dangerously-skip-permissions --version
    agent-browser --version
    echo "bwn=$(bwn --version) at $(command -v bwn)"
    test -x /usr/local/bin/codex-code-mode-host && echo codex-code-mode-host=ok
    gh --version; git --version; rg --version; fd --version; jq --version; yq --version
    tmux -V; setpriv --version
    echo "uid=$(id -u)"
    echo "shell=$(getent passwd agent | cut -d: -f7) SHELL=$SHELL"
    for d in /opt /opt/brownie /opt/brownie/bin /usr/local/bin /usr/local/share/mise /usr/local/share/mise/shims \
      /usr/local/share/mise/installs /usr/local/lib/node_modules /etc/mise; do
      if touch "$d/.w" 2>/dev/null; then echo "writable=$d"; rm -f "$d/.w"; fi
    done
    echo "world-writable=$(find /opt /usr/local /etc/mise -xdev -perm -0002 ! -type l 2>/dev/null | head -n 3 | tr "\n" " ")"
    touch "$HOME/.w" && echo home=writable
  ')"
  echo "$out"
  want "node 24" '^v24\.' "$out"
  want "python3 is the mise system install" '^prefix=/usr/local/share/mise/installs/python/3\.12\.' "$out"
  want "bash is the shell" '^shell=/bin/bash SHELL=/bin/bash$' "$out"
  reject "an image folder outside the home is writable by the agent" '^writable=' "$out"
  want "nothing in /opt, /usr/local or /etc/mise is world-writable" '^world-writable=$' "$out"
  want "the home belongs to the agent" '^home=writable$' "$out"
  want "python3.12" '^Python 3\.12\.' "$out"
  want "claude version" "$claude_version" "$out"
  want "agent-browser version" "^agent-browser ${agent_browser_version//./\\.}\$" "$out"
  want "the bwn CLI is the repo's version, in /usr/local/bin" "^bwn=${cli_version//./\\.} at /usr/local/bin/bwn\$" "$out"
  want "codex code-mode host next to codex" '^codex-code-mode-host=ok$' "$out"
  want "yq is mikefarah's" 'mikefarah' "$out"
  want "runs as 1000" '^uid=1000$' "$out"
  reject "not root" '^uid=0$' "$out"
  out="$(docker run --rm --name "$(cname offline)" --network none "$image" pnpm -v 2>&1)" ||
    fail "pnpm native binary pre-warm is broken: pnpm -v failed offline:"$'\n'"$out"
  want "pnpm native binary pre-warm is broken (no version line offline)" '^[0-9]+\.[0-9]+\.[0-9]+' "$out"
  reject "pnpm native binary pre-warm is broken (downloads at runtime)" 'Downloading' "$out"

  step "agy (Antigravity CLI): the pin, root-owned, no self-update, nothing written to the home"
  # shellcheck disable=SC2016 # the snippet must expand inside the container, not on the host
  out="$(run_agent '
    list_home() { find "$HOME" -mindepth 1 -printf "%P\n" | LC_ALL=C sort; }
    before="$(list_home)"
    echo "agy=$(agy --version 2>&1 | head -n 1) at $(command -v agy)"
    after="$(list_home)"
    echo "agy-file=$(stat -c "%a %U:%G" /usr/local/bin/agy)"
    echo "auto-update-off=${AGY_CLI_DISABLE_AUTO_UPDATE:-unset}"
    echo "new-home-files=$(comm -13 <(echo "$before") <(echo "$after") | head -n 5 | tr "\n" " ")"
  ' 2>&1)" || fail "agy --version failed:"$'\n'"$out"
  echo "$out"
  want "agy --version prints the pin, from /usr/local/bin" "^agy=(.*[^0-9.])?${agy_version//./\\.}([^0-9.].*)? at /usr/local/bin/agy\$" "$out"
  want "/usr/local/bin/agy is 0755 and root's" '^agy-file=755 root:root$' "$out"
  want "AGY_CLI_DISABLE_AUTO_UPDATE is 1 in the image" '^auto-update-off=1$' "$out"
  want "agy --version leaves no new files in the home" '^new-home-files=$' "$out"
}

# The image defaults run offline from a folder with no version file; a repo's pin is installed on first use into the
# home and is still there in a new container with the same home volume (what a recreate or an upgrade does).
check_mise() {
  step "mise: image defaults offline, outside any pinned repo"
  local out home
  # shellcheck disable=SC2016 # the snippet must expand inside the container, not on the host
  out="$(docker run --rm --name "$(cname mise-offline)" --network none \
    "$image" bash -c 'cd /tmp && node -v && python3 -V && pnpm -v && echo "tools=$(ls -A "$MISE_DATA_DIR" 2>/dev/null | tr "\n" " ")"' 2>&1)" ||
    fail "the image defaults don't run offline:"$'\n'"$out"
  echo "$out"
  want "default node 24 offline" '^v24\.' "$out"
  want "default python 3.12 offline" '^Python 3\.12\.' "$out"
  want "default pnpm offline" '^[0-9]+\.[0-9]+\.[0-9]+$' "$out"
  reject "the defaults installed something into the home" '^tools=.*(installs|node|python)' "$out"

  step "mise: a repo pinning Node 20 gets Node 20, kept in the home volume"
  new_home
  home="$home_vol"
  # shellcheck disable=SC2016 # the snippet must expand inside the container, not on the host
  out="$(docker run --rm --name "$(cname mise-pin)" -v "$home:/home/agent" "$image" bash -c '
      mkdir -p /tmp/repo-a /tmp/repo-b && echo 20 >/tmp/repo-a/.nvmrc && printf "[tools]\nnode = \"20\"\n" >/tmp/repo-b/mise.toml
      cd /tmp/repo-a && echo "nvmrc=$(node -v)"
      cd /tmp/repo-b && echo "mise.toml=$(node -v)"
      cd /tmp && echo "outside=$(node -v)"' 2>&1)" || fail "pinned node failed:"$'\n'"$out"
  echo "$out"
  want ".nvmrc 20" '^nvmrc=v20\.' "$out"
  want "mise.toml node 20" '^mise.toml=v20\.' "$out"
  want "outside the repo, the default" '^outside=v24\.' "$out"
  # shellcheck disable=SC2016 # the snippet must expand inside the container, not on the host
  out="$(docker run --rm --name "$(cname mise-kept)" --network none -v "$home:/home/agent" "$image" \
    bash -c 'mkdir -p /tmp/r && echo 20 >/tmp/r/.nvmrc && cd /tmp/r && echo "kept=$(node -v)"; echo "owner=$(stat -c %u "$MISE_DATA_DIR")"' 2>&1)" ||
    fail "node 20 is not kept in the home volume:"$'\n'"$out"
  echo "$out"
  want "node 20 is kept in the home volume (offline, new container)" '^kept=v20\.' "$out"
  want "the home's mise data belongs to the agent" '^owner=1000$' "$out"
}

check_contract() {
  step "runtime contract (detached + docker exec -u 1000:1000, the factory's path)"
  local c out agent_out root_out
  c="$(cname contract)"
  docker run -d --name "$c" --tmpfs "$RUN_BROWNIE_TMPFS" "$image" >/dev/null
  containers+=("$c")
  wait_exec "$c"

  out="$(docker exec -u 1000:1000 "$c" bash -c '
    node -v
    echo "uid=$(id -u)"
    echo "user=$(id -un)"
    sudo -n true && echo sudo=ok
    claude --dangerously-skip-permissions --version
  ')"
  echo "$out"
  want "non-interactive node" '^v24\.' "$out"
  want "exec uid" '^uid=1000$' "$out"
  reject "exec not root" '^uid=0$' "$out"
  want "exec user name" '^user=agent$' "$out"
  want "passwordless sudo" '^sudo=ok$' "$out"
  want "claude --version as agent" "$claude_version" "$out"
  [ "$(docker exec -e PATH=/usr/sbin:/usr/bin:/sbin:/bin "$c" /usr/bin/cat /proc/1/comm)" = tini ] || fail "PID 1 is not tini"

  step "the first process is the agent (no root entrypoint)"
  out="$(docker exec -u 0 -e PATH=/usr/sbin:/usr/bin:/sbin:/bin "$c" /bin/sh -c \
    'for p in /proc/[0-9]*; do /usr/bin/awk -v p="$p" '"'"'/^Uid:/ { print p, $2 }'"'"' "$p/status" 2>/dev/null; done')"
  echo "$out"
  want "PID 1 runs as 1000" '^/proc/1 1000$' "$out"

  step "non-root proof (Claude's own root check)"
  agent_out="$(timeout 120 docker exec -u 1000:1000 "$c" claude --dangerously-skip-permissions -p x 2>&1 || true)"
  root_out="$(timeout 120 docker exec -u 0 -e PATH=/usr/sbin:/usr/bin:/sbin:/bin "$c" /usr/local/bin/claude --dangerously-skip-permissions -p x 2>&1 || true)"
  echo "agent: $agent_out"
  echo "root:  $root_out"
  reject "agent is not refused as root (Claude Code output may have changed wording; check the root-refusal text)" 'cannot be used with root' "$agent_out"
  want "agent reached the auth check (Claude Code output may have changed wording; check the 'Not logged in' text)" 'Not logged in' "$agent_out"
  want "root is refused, so the probe is real (Claude Code output may have changed wording; check the root-refusal text)" 'cannot be used with root' "$root_out"
}

check_entrypoint() {
  step "the image runs as 1000:1000 with no entrypoint work"
  local out
  # shellcheck disable=SC2016 # the snippet must expand inside the container, not on the host
  out="$(docker run --rm --name "$(cname ids)" "$image" bash -c 'echo "ids=$(id -u):$(id -g)"' 2>&1)"
  echo "$out"
  want "default ids" '^ids=1000:1000$' "$out"
  reject "no entrypoint output" '^brownie-entrypoint: ' "$out"
  [ "$(docker image inspect -f '{{.Config.User}}' "$image")" = 1000:1000 ] || fail "the image's USER is not 1000:1000"

  step "a root start without BROWNIE_DOCKER_INSIDE drops to the agent"
  # shellcheck disable=SC2016 # the snippet must expand inside the container, not on the host
  out="$(docker run --rm --name "$(cname drop)" --user 0:0 --entrypoint /usr/bin/tini "$image" -- \
    /usr/local/bin/brownie-entrypoint bash -c 'echo "ids=$(id -u):$(id -g)"' 2>&1)"
  echo "$out"
  want "dropped" '^ids=1000:1000$' "$out"

  check_root_path
}

# Root (the Docker-inside entrypoint at every start, the factory's root execs) must never run a file the agent put on
# the image's PATH: the shim and bin folders in its home are writable by the agent and come before the system folders.
# Every command the entrypoint runs as root before the drop, by name, plus what dockerd starts (containerd, runc).
ROOT_PATH_NAMES="bash env setpriv id mkdir rm touch test seq sleep kill chgrp chmod tail cat dockerd docker containerd
  containerd-shim-runc-v2 runc"
# Every folder on the image's PATH the agent can write: mise's shims and the tool bin folders in its home.
AGENT_PATH_DIRS="/home/agent/.local/share/mise/shims /home/agent/.local/bin /home/agent/.local/npm/bin
  /home/agent/.local/share/pnpm /home/agent/.local/cargo/bin /home/agent/.local/go/bin"
check_root_path() {
  step "root never runs a command the agent put on PATH"
  local c b d out
  c="$(cname path)"
  containers+=("$c")
  # The Docker-inside start; under runc dockerd can't start, so this covers its failure path. The Sysbox check
  # (sysbox-check/run-check.sh) covers the path where dockerd comes up.
  docker run -d --name "$c" --tmpfs "$RUN_BROWNIE_TMPFS" "${INSIDE_ARGS[@]}" "$image" "${INSIDE_CMD[@]}" >/dev/null
  wait_ready "$c" 120
  step "the Docker-inside start's agent process runs as 1000:1000 after the root entrypoint"
  want_agent_main "$c"
  # Each command placed in the home logs who ran it, then runs the real one: the agent's own commands find these first
  # on its PATH and must keep working.
  for d in $AGENT_PATH_DIRS; do
    for b in $ROOT_PATH_NAMES; do
      docker exec -u 1000:1000 "$c" /bin/sh -c \
        '/bin/mkdir -p "$2" && printf "#!/bin/sh\necho %s ran as \$(/usr/bin/id -u) from %s >>/tmp/path-probe.log\nPATH=/usr/sbin:/usr/bin:/sbin:/bin exec %s \"\$@\"\n" "$1" "$2" "$1" >"$2/$1" && /bin/chmod 755 "$2/$1"' \
        sh "$b" "$d"
    done
  done
  docker restart -t 2 "$c" >/dev/null # the entrypoint runs again as root
  wait_ready "$c" 120
  docker exec -u root -e PATH=/usr/sbin:/usr/bin:/sbin:/bin "$c" /usr/bin/test -f /run/brownie/docker-failed ||
    fail "$c: the entrypoint did not reach the dockerd start (no docker-failed marker)"
  out="$(docker exec -u root -e PATH=/usr/sbin:/usr/bin:/sbin:/bin "$c" /bin/sh -c '/usr/bin/cat /tmp/path-probe.log 2>/dev/null; echo end')"
  echo "$out"
  reject "a command placed in the home ran as root" ' ran as 0 ' "$out"
  # The command the entrypoint starts as agent gets the image's PATH back.
  # shellcheck disable=SC2016 # $PATH expands inside the container
  out="$(run_agent 'echo "path=$PATH"' 2>/dev/null)"
  want "the agent keeps the image PATH" '^path=/opt/brownie/bin:/home/agent/\.local/share/mise/shims:/usr/local/share/mise/shims:' "$out"
}

check_ownership() {
  if [ "${SMOKE_SKIP_OWNERSHIP:-}" = 1 ]; then
    step "home volume ownership: SKIPPED (SMOKE_SKIP_OWNERSHIP=1)"
    return 0
  fi
  local home out
  step "home volume ownership"
  new_home
  home="$home_vol"
  # shellcheck disable=SC2016 # the snippet must expand inside the container, not on the host
  out="$(docker run --rm --name "$(cname own)" -v "$home:/home/agent" "$image" bash -c '
    touch "$HOME/f" && echo "f=$(stat -c %u:%g "$HOME/f")"
    echo "home=$(stat -c %u:%g "$HOME")"
    echo "not-agent=$(find "$HOME" ! -uid 1000 -print -quit)"
    id -un; sudo -n true && echo sudo=ok')"
  echo "$out"
  want "a new home volume belongs to the agent" '^home=1000:1000$' "$out"
  want "nothing in the home is someone else's" '^not-agent=$' "$out"
  want "a file the agent writes is 1000:1000" '^f=1000:1000$' "$out"
  want "user name" '^agent$' "$out"
  want "sudo" '^sudo=ok$' "$out"
}

expect_standin() { # expect_standin DESC MESSAGE [docker-run-args...] -> docker ps exits 1 with MESSAGE
  local desc="$1" msg="$2" out rc=0
  shift 2
  out="$(docker run --rm --name "$(cname standin)" "$@" "$image" bash -c 'docker ps' 2>&1)" || rc=$?
  [ "$rc" -eq 1 ] || fail "$desc: expected exit 1 from docker ps, got $rc: $out"
  want_fixed "$desc message" "$msg" "$out"
  echo "$desc: $out"
}

check_docker() {
  local base_dir pinned docker_v label out rc=0 c1 c2 _
  base_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  pinned="$(tr -d '\n' <"$base_dir/docker-version")"
  docker_v="${pinned#5:}"
  docker_v="${docker_v%%-1~*}"

  step "docker: pinned tools (docker, compose, buildx, dockerd)"
  out="$(docker run --rm --name "$(cname bin)" --entrypoint /usr/bin/docker "$image" --version 2>&1)" || fail "docker --version failed: $out"
  echo "$out"
  want_fixed "docker version is the pinned upstream" "$docker_v" "$out"
  out="$(docker run --rm --name "$(cname bin)" --entrypoint /usr/bin/docker "$image" compose version 2>&1)" || fail "docker compose version failed: $out"
  echo "$out"
  out="$(docker run --rm --name "$(cname bin)" --entrypoint /usr/bin/docker "$image" buildx version 2>&1)" || fail "docker buildx version failed: $out"
  echo "$out"
  out="$(docker run --rm --name "$(cname bin)" --entrypoint dockerd "$image" --version 2>&1)" || fail "dockerd --version failed: $out"
  echo "$out"
  want_fixed "dockerd version is the pinned upstream" "$docker_v" "$out"
  label="$(docker image inspect -f '{{index .Config.Labels "io.brownie.docker-engine"}}' "$image")" ||
    fail "cannot inspect $image"
  [ "$label" = "$pinned" ] || fail "label io.brownie.docker-engine is '$label', want '$pinned'"

  step "docker: agent is in the docker group; primary group is 1000"
  # shellcheck disable=SC2016 # the snippet must expand inside the container, not on the host
  out="$(run_agent 'echo "groups=$(id -nG agent)"; echo "gid=$(id -g)"')"
  echo "$out"
  want "agent is in the docker group" '^groups=([^ ]+ )*docker( |$)' "$out"
  want "primary group is 1000" '^gid=1000$' "$out"

  step "docker: stand-in messages (BROWNIE_DOCKER_INSIDE unset, unavailable:no_sysbox, unavailable:unknown)"
  expect_standin "BROWNIE_DOCKER_INSIDE unset" \
    "Docker isn't enabled for this agent. Ask for it with the request_access tool (capability docker); a human can approve it."
  expect_standin "unavailable:no_sysbox" \
    "Docker inside is on for this agent, but this host can't run it (no Sysbox). A human has to fix the host." \
    -e BROWNIE_DOCKER_INSIDE=unavailable:no_sysbox
  expect_standin "unavailable:unknown" \
    "Docker inside is on for this agent, but this host can't run it right now (Docker couldn't be checked). A human has to look at the host." \
    -e BROWNIE_DOCKER_INSIDE=unavailable:unknown
  # Needs the default runtime to be runc (true on CI runners): under a Sysbox default, dockerd starts and this fails.

  step "docker: dockerd failure path (runc, no privileged: dockerd cannot start and must say so)"
  c1="$(cname dockerd)"
  docker run -d --name "$c1" --tmpfs "$RUN_BROWNIE_TMPFS" "${INSIDE_ARGS[@]}" "$image" "${INSIDE_CMD[@]}" >/dev/null
  containers+=("$c1")
  wait_ready "$c1" 120
  docker exec -e PATH=/usr/sbin:/usr/bin:/sbin:/bin "$c1" /usr/bin/test -f /run/brownie/docker-failed || fail "$c1: no docker-failed marker"
  out="$(docker exec -u 1000:1000 "$c1" docker ps 2>&1 | tr -d '\000')" || rc=$?
  echo "$out"
  [ "$rc" -eq 1 ] || fail "docker ps after a failed dockerd: expected exit 1, got $rc"
  want_fixed "docker ps after a failed dockerd" "Docker inside didn't start; see /var/log/dockerd.log." "$out"
  docker exec -e PATH=/usr/sbin:/usr/bin:/sbin:/bin "$c1" /usr/bin/test -s /var/log/dockerd.log || fail "$c1: /var/log/dockerd.log is missing or empty"

  step "docker: stand-in does not hijack a live socket (python3 serves a fake /var/run/docker.sock)"
  c2="$(cname sock)"
  docker run -d --name "$c2" --tmpfs "$RUN_BROWNIE_TMPFS" "$image" >/dev/null
  containers+=("$c2")
  wait_exec "$c2"
  # Root runs the image's Python by its absolute path, never through the mise shim on the agent's PATH.
  docker exec -d -u 0 -e PATH=/usr/sbin:/usr/bin:/sbin:/bin "$c2" /bin/sh -c 'exec /usr/local/share/mise/installs/python/3.12.*/bin/python3 -c "$0"' '
import os, socket
p = "/var/run/docker.sock"
if os.path.exists(p):
    os.unlink(p)
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.bind(p)
s.listen(16)
while True:
    conn, _ = s.accept()
    conn.close()
'
  for _ in $(seq 1 20); do
    if docker exec -e PATH=/usr/sbin:/usr/bin:/sbin:/bin "$c2" /usr/bin/test -S /var/run/docker.sock 2>/dev/null; then break; fi
    sleep 0.5
  done
  docker exec -e PATH=/usr/sbin:/usr/bin:/sbin:/bin "$c2" /usr/bin/test -S /var/run/docker.sock || fail "$c2: fake docker socket did not appear"
  rc=0
  out="$(docker exec -u 1000:1000 "$c2" docker version --format x 2>&1 | tr -d '\000')" || rc=$?
  echo "exit=$rc: $out"
  reject_fixed "stand-in is bypassed when a socket exists" "isn't enabled" "$out"
  reject_fixed "stand-in is bypassed when a socket exists" "Docker inside" "$out"
  grep -Eiq 'docker|Cannot connect|error|EOF|permission' <<<"$out" ||
    fail "docker version against the fake socket: no connection error in output:"$'\n'"$out"
}

if [[ "$image" == *@sha256:* ]]; then
  step "pull $image"
  docker pull "$image"
fi

for s in $sections; do
  case "$s" in
  tools) check_tools ;;
  mise) check_mise ;;
  contract) check_contract ;;
  entrypoint) check_entrypoint ;;
  ownership) check_ownership ;;
  docker) check_docker ;;
  *) fail "unknown section: $s" ;;
  esac
done
step "all smoke checks passed"
