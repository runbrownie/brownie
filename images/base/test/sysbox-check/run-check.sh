#!/usr/bin/env bash
# Sysbox must-pass check for T-11 (Docker inside sandboxed agents).
# Run on a host where Sysbox is ALREADY installed (see README.md). It never installs anything,
# never edits /etc/docker and never restarts a daemon. It creates only containers and volumes named
# sbxchk-*, images tagged sbxchk-*, and files under $ROOT; cleanup removes exactly those.
#
# Usage: BASE=<image ref> run-check.sh single   # one agent, every need, ~15 min (CI runs this)
#        N=20 MINUTES=20 run-check.sh parallel   # N agents at once, watching for the #1018 hang
#        run-check.sh cleanup
# No pipefail on purpose: `cmd | grep -q` would turn grep's early exit (SIGPIPE upstream) into a false FAIL.
# `A && pass || fail` is the report idiom here: pass and fail only echo, so SC2015 does not apply.
# shellcheck disable=SC2015
set -u
ROOT="${ROOT:-/tmp/docker-inside-check}"
BASE="${BASE:-ghcr.io/runbrownie/brownie/base:latest}"
IMG=sbxchk-agent:latest
N="${N:-20}"
MINUTES="${MINUTES:-20}"
AGENT_UID=1000 # the image's agent, from the first process (no remap)
AGENT_GID=1000
STOP_T=5 # the factory's agent container stop
LOG="$ROOT/results.log"
T() { timeout "${TMO:-180}" "$@"; } # every docker call is bounded: a hang shows as a timeout, not a stuck script
pass() { echo "PASS  $*" | tee -a "$LOG"; }
fail() { echo "FAIL  $*" | tee -a "$LOG"; FAILS=$((FAILS + 1)); }
info() { echo "INFO  $*" | tee -a "$LOG"; }
# A known issue is logged and flagged on GitHub, but doesn't fail the run; its check fails when the result changes.
known() {
  echo "KNOWN ISSUE  $*" | tee -a "$LOG"
  if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::warning title=KNOWN ISSUE::$*"; fi
}
FAILS=0

[ "$(id -u)" -ne 0 ] || { echo "run as the factory's non-root user (it must be in the docker group)"; exit 2; }

# The Docker-inside agent container as the factory's container spec builds it (runners spec §8.3): sysbox-runc, root
# with BROWNIE_DOCKER_INSIDE=1 and the root entrypoint (which drops to 1000:1000), the home volume at /home/agent and
# the Docker data volume at /var/lib/docker.
start_agent() { # start_agent NAME
  local n="$1"
  T docker volume create --label io.brownie.check=sbxchk "sbxchk-home-$n" >/dev/null || return 1
  T docker volume create --label io.brownie.check=sbxchk "sbxchk-docker-$n" >/dev/null || return 1
  T docker run -d --name "sbxchk-$n" \
    --runtime=sysbox-runc \
    --security-opt no-new-privileges:true \
    --tmpfs /run/brownie:rw,nosuid,nodev,noexec,size=16m,mode=0755 \
    --user 0:0 -e BROWNIE_DOCKER_INSIDE=1 \
    --mount "type=volume,src=sbxchk-home-$n,dst=/home/agent" \
    --mount "type=volume,src=sbxchk-docker-$n,dst=/var/lib/docker" \
    --label io.brownie.check=sbxchk \
    --entrypoint /usr/bin/tini \
    "$IMG" -- /usr/local/bin/brownie-entrypoint /usr/bin/sleep infinity >/dev/null || return 1 # by path: step 9a puts a sleep on PATH
  # A failure marker ends the wait at once instead of waiting for the info probe to time out.
  for _ in $(seq 1 120); do
    if docker exec "sbxchk-$n" /usr/bin/test -e /run/brownie/docker-failed 2>/dev/null; then
      echo "dockerd failed in sbxchk-$n:"
      docker logs --tail 50 "sbxchk-$n" 2>&1 | tr -d '\000'
      docker exec "sbxchk-$n" /usr/bin/cat /var/log/dockerd.log 2>/dev/null | tr -d '\000' || true
      return 1
    fi
    docker exec -u 0 "sbxchk-$n" "${DROP[@]}" /bin/mkdir -p "$WS" &&
      docker exec -u 0 "sbxchk-$n" "${DROP[@]}" docker info >/dev/null 2>&1 && return 0
    sleep 0.5
  done
  docker logs --tail 50 "sbxchk-$n" 2>&1 | tr -d '\000'
  return 1
}
# The agent's work folder, in its home volume (where it clones and builds).
WS=/home/agent/work
# Exec as root and drop the way the entrypoint does, so the agent keeps its docker group (a numeric `-u 1000:1000`
# exec carries no supplementary groups; step 3 checks that path too).
# Root calls setpriv and env by absolute path: the image's PATH starts with folders the agent can write.
DROP=(/usr/bin/setpriv --reuid="$AGENT_UID" --regid="$AGENT_GID" --init-groups /usr/bin/env HOME=/home/agent USER=agent LOGNAME=agent SHELL=/bin/bash)
# Every command the entrypoint runs as root before the drop, by name, plus what dockerd starts (as in smoke.sh).
ROOT_PATH_NAMES="bash env setpriv id mkdir rm touch test seq sleep kill chgrp chmod tail cat dockerd docker containerd
  containerd-shim-runc-v2 runc"
# Every folder on the image's PATH the agent can write (as in smoke.sh): mise's shims and the bin folders in its home.
AGENT_PATH_DIRS="/home/agent/.local/share/mise/shims /home/agent/.local/bin /home/agent/.local/npm/bin
  /home/agent/.local/share/pnpm /home/agent/.local/cargo/bin /home/agent/.local/go/bin"
# The ids of the process the root entrypoint execs (tini's child, once it is the command), as in smoke.sh.
# shellcheck disable=SC2016 # the snippet must expand inside the container, not on the host
MAIN_IDS_PROBE='for s in /proc/[0-9]*/status; do
  /usr/bin/grep -q "^PPid:[[:space:]]*1\$" "$s" 2>/dev/null && /usr/bin/grep -q "^Name:[[:space:]]*sleep\$" "$s" 2>/dev/null &&
    /usr/bin/grep -E "^(Uid|Gid):" "$s"
done; true'
ax() { local n="$1"; shift; T docker exec -u 0 -w "$WS" "sbxchk-$n" "${DROP[@]}" bash -lc "$*" 2>&1 | tr -d '\000'; }

preflight() {
  mkdir -p "$ROOT"; : >"$LOG"
  info "kernel $(uname -r); $(nproc) vCPU; $(free -g | awk '/Mem:/{print $2}') GB RAM"
  info "docker $(docker version -f '{{.Server.Version}}'); inner engine version printed per agent"
  docker info -f '{{json .Runtimes}}' | grep -q sysbox-runc && pass "sysbox-runc is a registered runtime" ||
    { fail "sysbox-runc not registered"; exit 1; }
  info "$(sysbox-runc --version 2>&1 | head -3 | tr '\n' ' ')"
  for s in sysbox-mgr sysbox-fs; do systemctl is-active --quiet "$s" && pass "$s active" || fail "$s not active"; done
  info "apparmor_restrict_unprivileged_userns=$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>&1) (#1035)"
  grep -q '^sysbox:' /etc/subuid && pass "subuid range for sysbox present" || fail "no sysbox subuid range"
}

# The image under test is already the real base (Engine and entrypoint included): tag it, don't derive from it.
build() {
  docker tag "$BASE" "$IMG" && pass "check image tagged" || { fail "check image tag from $BASE"; exit 1; }
}

single() {
  preflight; build
  local a=a1 t0
  t0=$(date +%s)
  start_agent $a && pass "agent container up under sysbox-runc with inner dockerd ($(( $(date +%s) - t0 )) s)" ||
    { fail "agent container start"; return; }

  # Diagnostics: what the agent sees, so a FAIL below can be read from the log alone.
  # shellcheck disable=SC2016 # $PWD expands inside the container
  info "inside: $(ax $a 'id; cat /proc/self/uid_map | tr -s " " | tr "\n" ";"; stat -c "ws=%u:%g:%a" .; grep " $PWD " /proc/self/mountinfo | cut -c1-160' | tr '\n' '|')"
  info "entrypoint log: $(docker logs "sbxchk-$a" 2>&1 | tr -d '\000' | grep -v '^time=' | head -8 | cut -c1-200 | tr '\n' '|')"
  info "agent entry: $(ax $a 'getent passwd agent; printenv BROWNIE_DOCKER_INSIDE; sed -n 1,3p /etc/passwd' | tr '\n' '|')"
  info "inside docker: $(ax $a 'command -v docker; docker version -f "{{.Client.Version}}/{{.Server.Version}}" 2>&1 | head -2' | tr '\n' '|')"
  info "inside mkdir: $(ax $a 'mkdir -p fixtures && echo data > fixtures/hello.txt && echo ok' | tr '\n' '|')"
  # 1. The hardening we keep
  [ "$(ax $a 'id -u')" = "$AGENT_UID" ] && pass "harness user is agent (1000)" || fail "agent uid"
  for _ in $(seq 1 20); do # the drop follows the socket's chgrp, so give it a moment
    main_ids="$(T docker exec -u 0 -e PATH=/usr/sbin:/usr/bin:/sbin:/bin "sbxchk-$a" /bin/sh -c "$MAIN_IDS_PROBE" 2>&1 | tr -d '\000')"
    [ -n "$main_ids" ] && break
    sleep 0.5
  done
  info "the entrypoint's agent process: $(tr '\n' '|' <<<"$main_ids")"
  grep -Eq '^Uid:[[:space:]]+1000[[:space:]]+1000[[:space:]]+1000[[:space:]]+1000$' <<<"$main_ids" &&
    grep -Eq '^Gid:[[:space:]]+1000[[:space:]]+1000[[:space:]]+1000[[:space:]]+1000$' <<<"$main_ids" &&
    pass "the entrypoint's agent process runs as 1000:1000" || fail "the entrypoint's agent process is not 1000:1000"
  ax $a 'grep NoNewPrivs /proc/self/status' | grep -q '1$' && pass "no-new-privileges holds" || fail "NoNewPrivs"
  # The agent process the entrypoint starts (not an exec): sudo must be refused under no-new-privileges.
  sudo_out="$(T docker run --rm --runtime=sysbox-runc --security-opt no-new-privileges:true --tmpfs /run/brownie:rw,nosuid,nodev,noexec,size=16m,mode=0755 \
    --user 0:0 -e BROWNIE_DOCKER_INSIDE=1 --entrypoint /usr/bin/tini "$IMG" -- /usr/local/bin/brownie-entrypoint bash -c 'grep NoNewPrivs /proc/self/status; id -u; sudo -n true && echo SUDO_OK || echo SUDO_REFUSED' 2>&1 | tr -d '\000' | tr '\n' '|')"
  info "entrypoint-started agent: $sudo_out"
  case "$sudo_out" in *SUDO_REFUSED*) pass "sudo refused for the entrypoint-started agent";; *) fail "sudo works for the entrypoint-started agent (should not under no-new-privileges)";; esac
  info "exec-path sudo (root exec + setpriv, not the harness path): $(ax $a 'sudo -n true && echo SUDO_OK || echo SUDO_REFUSED' | tr '\n' '|')"
  ax $a 'cat /proc/self/uid_map' | awk '{exit !($1==0 && $2!=0)}' && pass "container root is not host root (userns)" ||
    fail "no user namespace"

  # 2. The home volume belongs to the agent
  ax $a 'echo hi > from-agent' >/dev/null
  [ "$(ax $a "stat -c %u:%g from-agent /home/agent | sort -u")" = "$AGENT_UID:$AGENT_GID" ] &&
    pass "the home and what the agent writes are the agent's" || fail "home owner"

  # 3. Inner daemon shape
  # The harness execs by the numeric 1000:1000 (no supplementary groups), so the socket is the primary group's.
  T docker exec -u "$AGENT_UID:$AGENT_GID" "sbxchk-$a" docker info >/dev/null 2>&1 &&
    pass "docker info works for a numeric uid:gid exec (no supplementary groups)" || fail "docker info for a numeric uid:gid exec"
  [ "$(T docker exec "sbxchk-$a" /usr/bin/stat -c %g /var/run/docker.sock 2>/dev/null)" = "$AGENT_GID" ] &&
    pass "the docker socket's group is the agent's" || fail "socket group is not the agent's"
  info "inner storage driver: $(ax $a "docker info -f '{{.Driver}}'")"
  ax $a "docker info -f '{{.Driver}}'" | grep -q overlay && pass "inner overlay storage" || fail "inner storage is not overlay (vfs is slow and huge)"

  # Pull inner images up front, 3 tries each: shared runner IPs hit registry rate limits (images come from the ECR public mirror of Docker official images). Only pulls are retried.
  for img in public.ecr.aws/docker/library/postgres:18 public.ecr.aws/docker/library/alpine; do
    for try in 1 2 3; do ax $a "docker pull -q $img" >/dev/null && break; sleep $((try * 5)); done
  done
  # 4. Postgres on localhost:5432 inside, while the host's own :5432 stays untouched
  ax $a 'docker run -d --name pg -e POSTGRES_PASSWORD=x -p 5432:5432 public.ecr.aws/docker/library/postgres:18' >/dev/null
  # shellcheck disable=SC2016 # the loop runs inside the container
  ax $a 'for i in $(seq 60); do docker exec pg pg_isready -h 127.0.0.1 -q && break; sleep 1; done
         timeout 3 bash -c "</dev/tcp/127.0.0.1/5432"' >/dev/null && pass "postgres reachable on the sandbox's localhost:5432" ||
    fail "postgres on localhost"
  ax $a 'docker run --rm --network host -e PGPASSWORD=x public.ecr.aws/docker/library/postgres:18 psql -h 127.0.0.1 -U postgres -tAc "select 1"' | grep -q '^1$' &&
    pass "psql select 1 via localhost" || fail "psql via localhost"
  [ -z "$(docker port sbxchk-$a)" ] && pass "nothing published on the host" || fail "a port reached the host"

  # 5. Own-file mounts from the home: read, write as inner root
  ax $a 'mkdir -p fixtures && echo data > fixtures/hello.txt' >/dev/null
  ax $a 'docker run --rm -v ./fixtures:/data public.ecr.aws/docker/library/alpine cat /data/hello.txt' | grep -q '^data$' && pass "-v ./fixtures:/data reads" || fail "-v read"
  ax $a 'docker run --rm -v ./fixtures:/data public.ecr.aws/docker/library/alpine sh -c "echo w > /data/by-inner-root"' >/dev/null
  info "inner-root file in the home: $(ax $a 'stat -c "%u:%g %a" fixtures/by-inner-root' 2>&1)"

  # 6. docker build (classic and buildx) from the workspace
  ax $a 'mkdir -p img && printf "FROM public.ecr.aws/docker/library/alpine\nRUN echo built > /b\nCMD cat /b\n" > img/Dockerfile &&
         docker build -q -t sbx/b img >/dev/null && docker run --rm sbx/b' | grep -q built && pass "docker build" || fail "docker build"
  ax $a 'docker buildx build -q --load -t sbx/bx img >/dev/null && docker run --rm sbx/bx' | grep -q built && pass "buildx" || fail "buildx"

  # 7. compose, with service-name and alias DNS (#1063: Engine 28+ alias DNS)
  ax $a 'mkdir -p cmp && cat > cmp/compose.yaml <<Y
services:
  db:
    image: public.ecr.aws/docker/library/postgres:18
    environment: { POSTGRES_PASSWORD: x }
    networks: { default: { aliases: [database] } }
    healthcheck: { test: ["CMD","pg_isready"], interval: 1s, retries: 60 }
  app:
    image: public.ecr.aws/docker/library/postgres:18
    depends_on: { db: { condition: service_healthy } }
    environment: { PGPASSWORD: x }
    command: ["sh","-c","psql -h db -U postgres -tAc \"select 1\" && psql -h database -U postgres -tAc \"select 2\""]
Y
cd cmp && docker compose up --abort-on-container-exit --exit-code-from app' >"$ROOT/compose.out"
  grep -q '^app-1 *| 1$\|app-1  | 1' "$ROOT/compose.out" && pass "compose: service name DNS" || fail "compose service DNS (see compose.out)"
  grep -q '| 2$' "$ROOT/compose.out" && pass "compose: alias DNS" || fail "compose alias DNS (#1063?)"
  ax $a 'cd cmp && docker compose down -v' >/dev/null

  # 8. Testcontainers + Ryuk (Node), as an agent's test suite would run it
  ax $a 'mkdir -p tc && cd tc && npm init -y >/dev/null && npm i -s testcontainers @testcontainers/postgresql pg >/dev/null &&
    cat > t.mjs <<J
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
const c = await new PostgreSqlContainer("public.ecr.aws/docker/library/postgres:18").start();
const cl = new pg.Client({ connectionString: c.getConnectionUri() }); await cl.connect();
console.log("TC", (await cl.query("select 1 as x")).rows[0].x); await cl.end();
console.log("RYUK", (await import("node:child_process")).execSync("docker ps --filter label=org.testcontainers.ryuk=true -q").toString().trim() ? "up" : "missing");
process.exit(0); // no stop(): Ryuk must reap it
J
node t.mjs' >"$ROOT/tc.out"
  grep -q '^TC 1' "$ROOT/tc.out" && pass "testcontainers postgres" || fail "testcontainers (see tc.out)"
  grep -q '^RYUK up' "$ROOT/tc.out" && pass "ryuk running" || fail "ryuk not running"
  sleep 20
  [ -z "$(ax $a 'docker ps -q --filter ancestor=public.ecr.aws/docker/library/postgres:18 --filter label=org.testcontainers=true')" ] &&
    pass "ryuk reaped the container after exit" || fail "ryuk did not reap"

  # 9. Hibernate: outer stop with the factory's 5 s, then wake; cache kept, inner containers stopped
  ax $a 'docker run -d --name keep public.ecr.aws/docker/library/alpine sleep infinity' >/dev/null
  # 9a. Root never runs a command the agent put on PATH, here where dockerd comes up (smoke.sh covers its failure path):
  # the agent places the names on its PATH now, and the wake below runs the entrypoint again as root. ax runs bash by
  # name, so these commands are made and removed with direct execs, and ax is used again only after they are gone.
  # Each one logs who ran it, then runs the real command, so the agent's own commands keep working. One that can't be
  # written fails the step: a check with nothing placed would pass without testing anything.
  # shellcheck disable=SC2016 # expands inside the container
  T docker exec -u "$AGENT_UID:$AGENT_GID" -e NAMES="$ROOT_PATH_NAMES" -e DIRS="$AGENT_PATH_DIRS" "sbxchk-$a" /bin/sh -c \
    'set -e; for d in $DIRS; do /bin/mkdir -p "$d"; for b in $NAMES; do
       printf "#!/bin/sh\necho %s ran as \$(/usr/bin/id -u) from %s >>/tmp/path-probe.log\nPATH=/usr/sbin:/usr/bin:/sbin:/bin exec %s \"\$@\"\n" "$b" "$d" "$b" >"$d/$b"
       /bin/chmod 755 "$d/$b"; done; done' || fail "could not place the names on the agent's PATH"
  # shellcheck disable=SC2016 # expands inside the container
  n_placed="$(T docker exec -u 0 -e PATH=/usr/sbin:/usr/bin:/sbin:/bin -e NAMES="$ROOT_PATH_NAMES" -e DIRS="$AGENT_PATH_DIRS" "sbxchk-$a" \
    /bin/sh -c 'n=0; for d in $DIRS; do for b in $NAMES; do [ -x "$d/$b" ] && n=$((n + 1)); done; done; echo $n' | tr -d '\000')"
  n_want=$(( $(echo "$ROOT_PATH_NAMES" | wc -w) * $(echo "$AGENT_PATH_DIRS" | wc -w) ))
  [ "$n_placed" = "$n_want" ] && pass "placed $n_placed names on the agent's PATH" ||
    fail "placed $n_placed of $n_want names on the agent's PATH"
  t0=$(date +%s); T docker stop -t $STOP_T sbxchk-$a >/dev/null
  info "outer stop took $(( $(date +%s) - t0 )) s (STOP_T=$STOP_T; over ~$STOP_T means SIGKILL of inner dockerd)"
  T docker start sbxchk-$a >/dev/null
  for _ in $(seq 60); do T docker exec -u "$AGENT_UID:$AGENT_GID" "sbxchk-$a" /usr/bin/docker info >/dev/null 2>&1 && break; sleep 1; done
  T docker exec -u "$AGENT_UID:$AGENT_GID" "sbxchk-$a" /usr/bin/docker info >/dev/null 2>&1 &&
    pass "dockerd came up on the wake with the names placed" || fail "dockerd did not come up on the wake with the names placed"
  probe="$(T docker exec -u 0 -e PATH=/usr/sbin:/usr/bin:/sbin:/bin "sbxchk-$a" /bin/sh -c '/usr/bin/cat /tmp/path-probe.log 2>/dev/null; echo end' | tr -d '\000')"
  info "probe log: $(echo "$probe" | tr '\n' '|')"
  echo "$probe" | grep -q ' ran as 0 ' && fail "root ran a command the agent put on PATH" ||
    pass "root never ran a command the agent put on PATH (dockerd start included)"
  # shellcheck disable=SC2016 # expands inside the container
  T docker exec -u "$AGENT_UID:$AGENT_GID" -e NAMES="$ROOT_PATH_NAMES" -e DIRS="$AGENT_PATH_DIRS" "sbxchk-$a" /bin/sh -c \
    'for d in $DIRS; do for b in $NAMES; do /bin/rm -f "$d/$b"; done; done'
  ax $a 'docker image ls -q public.ecr.aws/docker/library/postgres:18' | grep -q . && pass "image cache kept across hibernate" || fail "cache lost"
  ax $a 'docker ps -q --filter name=keep' | grep -q . && fail "inner container still running after wake" || pass "inner containers stopped by hibernate"
  ax $a 'docker start keep && docker rm -f keep' >/dev/null && pass "inner container restartable after unclean stop" || fail "inner state broken after stop"

  # 9b. Re-create over the kept volumes: the factory re-creates a container whenever its spec hash changes (#1021)
  T docker rm -f sbxchk-$a >/dev/null
  start_agent $a && ax $a 'docker run --rm public.ecr.aws/docker/library/postgres:18 true && docker image ls -q | wc -l' | grep -q '[1-9]' &&
    pass "re-created container reuses the kept Docker data" || fail "re-create over kept data broken (#1021?)"

  # 10. Disk use and deletion of the volumes through the Docker API (the factory never reads them as files)
  info "inner docker system df: $(ax $a 'docker system df --format "{{.Type}}={{.Size}}"' | tr '\n' ' ')"
  T docker rm -f sbxchk-$a >/dev/null
  T docker volume rm "sbxchk-home-$a" "sbxchk-docker-$a" >/dev/null && pass "the home and Docker data volumes are removed" ||
    fail "volumes not removable"
  findmnt -rn | grep -c "sbxchk\|$ROOT" | { read -r c; [ "$c" = 0 ] && pass "no leftover mounts on host" || fail "$c leftover mounts"; }
  echo "single: $FAILS failure(s)" | tee -a "$LOG"
}

# The #1018 watch: hung tasks in dmesg, D-state processes, sysbox daemons' errors, memory. Every 10 s.
watch_host() {
  local out="$ROOT/watch.log"; : >"$out"
  while [ -f "$ROOT/watching" ]; do
    {
      date +%T
      echo "load $(cut -d' ' -f1-3 /proc/loadavg) mem_avail_mb $(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)"
      echo "dstate $(ps -eo stat,pid,comm | awk '$1 ~ /^D/' | tr '\n' ';')"
      # shellcheck disable=SC2012 # only counts entries
      echo "fuse_conns $(ls /sys/fs/fuse/connections 2>/dev/null | wc -l) fuse_waiting $(cat /sys/fs/fuse/connections/*/waiting 2>/dev/null | awk '$1>0{c++} END{print c+0}')"
    } >>"$out"
    sleep 10
  done
}

parallel() {
  preflight; build
  info "parallel: N=$N for $MINUTES min"
  sudo -n dmesg >/dev/null 2>&1 && DM="sudo -n dmesg" || DM="journalctl -k --no-pager"
  $DM >"$ROOT/dmesg.before" 2>&1
  local since; since="$(date '+%F %T')"
  touch "$ROOT/watching"; watch_host & local wp=$!
  local i up=0
  for i in $(seq 1 "$N"); do start_agent "p$i" && up=$((up + 1)) || fail "agent p$i did not start"; done
  info "$up/$N agents up"
  # Each agent: postgres up, then build/run/compose churn (overlay mounts, /proc and /sys through sysbox-fs) until time is up.
  local end=$(( $(date +%s) + MINUTES * 60 ))
  for i in $(seq 1 "$N"); do
    ( ax "p$i" "docker run -d --name pg -e POSTGRES_PASSWORD=x -p 5432:5432 public.ecr.aws/docker/library/postgres:18 >/dev/null
       printf 'FROM public.ecr.aws/docker/library/alpine\nRUN apk add --no-cache curl >/dev/null; echo \$RANDOM > /r\n' > Dockerfile
       n=0; while [ \$(date +%s) -lt $end ]; do
         docker build -q --no-cache -t churn . >/dev/null || echo BUILD_FAIL
         docker run --rm -v ./:/w churn sh -c 'cat /proc/meminfo >/dev/null; ls /w >/dev/null' || echo RUN_FAIL
         docker exec pg pg_isready -q || echo PG_FAIL
         n=\$((n+1)); done; echo ROUNDS \$n" >"$ROOT/p$i.out" 2>&1 ) &
  done
  # shellcheck disable=SC2046 # one pid per word is intended
  wait $(jobs -p | grep -v "^$wp$") 2>/dev/null
  rm -f "$ROOT/watching"; wait "$wp" 2>/dev/null
  local hung; hung="$(journalctl -k --no-pager --since "$since" 2>/dev/null | grep -Ec 'blocked for more than|hung_task|INFO: task')"
  [ "${hung:-0}" = 0 ] && pass "no hung-task messages in the kernel log" || fail "$hung hung-task lines (see journalctl -k)"
  journalctl -u sysbox-fs -u sysbox-mgr --no-pager --since "$since" 2>/dev/null | grep -iE 'error|fail|timeout' >"$ROOT/sysbox-errors.log"
  info "sysbox daemon error lines: $(wc -l <"$ROOT/sysbox-errors.log")"
  local d; d="$(grep -c 'dstate .*[a-z]' "$ROOT/watch.log")"
  info "samples with D-state processes: $d (a process in D for 3+ samples in a row is a hang suspect; see watch.log)"
  grep -h ROUNDS "$ROOT"/p*.out | awk '{s+=$2; c++} END {print "INFO  rounds total", s, "over", c, "agents"}' | tee -a "$LOG"
  local f; f="$(cat "$ROOT"/p*.out | grep -c '_FAIL')"; [ "$f" = 0 ] && pass "no failed build/run/pg in churn" || fail "$f churn failures"
  grep -h 'mem_avail_mb' "$ROOT/watch.log" | awk '{print $6}' | sort -n | head -1 | xargs -I{} echo "INFO  lowest MemAvailable {} MB" | tee -a "$LOG"
  # Teardown also exercises the stop path #1018 tends to wedge on
  local t0; t0=$(date +%s)
  for i in $(seq 1 "$N"); do T docker stop -t $STOP_T "sbxchk-p$i" >/dev/null || fail "stop p$i timed out"; done
  info "stopping $N agents took $(( $(date +%s) - t0 )) s"
  echo "parallel: $FAILS failure(s)" | tee -a "$LOG"
}

cleanup() {
  docker ps -aq --filter label=io.brownie.check=sbxchk | xargs -r docker rm -f >/dev/null
  docker volume ls -q --filter label=io.brownie.check=sbxchk | xargs -r docker volume rm >/dev/null
  docker image rm "$IMG" >/dev/null 2>&1 || true
  [ -d "$ROOT" ] && rm -rf "$ROOT"
  echo "cleaned $ROOT"
}

case "${1:-}" in
  single) single ;;
  parallel) parallel ;;
  cleanup) cleanup ;;
  *) sed -n 2,9p "$0"; exit 2 ;;
esac
[ "$FAILS" = 0 ]
