#!/bin/bash
# brownie base image entrypoint, for Docker inside only (runners spec §8.3). A plain agent container runs as 1000:1000
# from its first process with no entrypoint work (`/usr/bin/tini -- /usr/bin/sleep infinity`). A Docker-inside
# container (Sysbox) starts as root with BROWNIE_DOCKER_INSIDE=1: this starts dockerd, gives its socket to the agent's
# group, writes the ready marker, then drops to the agent (1000:1000) with setpriv and runs the command.
set -euo pipefail

# Root looks commands up in system folders only. The image's PATH has folders the agent can write (in its home);
# the agent's command gets that PATH back at the drop.
readonly AGENT_PATH="${PATH:-/usr/local/bin:/usr/bin:/bin}"
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

readonly AGENT_UID=1000
readonly AGENT_GID=1000
readonly AGENT_HOME=/home/agent
readonly READY_DIR=/run/brownie
readonly READY="$READY_DIR/ready"

log() { echo "brownie-entrypoint: $*" >&2; }

# 1. Not root, or not Docker inside: nothing to do as root.
if [ "$(/usr/bin/id -u)" -ne 0 ] || [ "${BROWNIE_DOCKER_INSIDE:-}" != 1 ]; then
  if [ "$(/usr/bin/id -u)" -eq 0 ]; then
    log "started as root without BROWNIE_DOCKER_INSIDE=1; dropping to the agent"
    exec /usr/bin/setpriv --reuid="$AGENT_UID" --regid="$AGENT_GID" --init-groups \
      /usr/bin/env PATH="$AGENT_PATH" HOME="$AGENT_HOME" USER=agent LOGNAME=agent SHELL=/bin/bash "$@"
  fi
  export PATH="$AGENT_PATH"
  exec "$@"
fi

# 2. A partial run must never look complete.
/usr/bin/mkdir -p "$READY_DIR"
/usr/bin/rm -f "$READY"

# 3. dockerd. Never fatal: on failure, leave a marker for the docker stand-in and continue, so the agent still starts.
# A socket or pid file left by an earlier start (the container filesystem survives a stop) must never pass for a live daemon.
/usr/bin/rm -f "$READY_DIR/docker-failed" /var/run/docker.sock /var/run/docker.pid
/usr/bin/rm -rf /var/run/docker /run/containerd # stale containerd pid and state from an unclean stop
/usr/bin/dockerd --group docker >/var/log/dockerd.log 2>&1 &
dockerd_pid=$!
dockerd_up=0
for _ in $(/usr/bin/seq 1 90); do
  if /usr/bin/env -u DOCKER_HOST -u DOCKER_CONTEXT /usr/bin/docker -H unix:///var/run/docker.sock info >/dev/null 2>&1; then
    dockerd_up=1
    break
  fi
  if ! kill -0 "$dockerd_pid" 2>/dev/null; then
    break
  fi
  /usr/bin/sleep 0.5
done
if [ "$dockerd_up" -eq 1 ]; then
  log "dockerd is up"
  # The server execs by the numeric 1000:1000, which carries no supplementary groups, so the socket belongs to the
  # agent's primary group.
  /usr/bin/chgrp "$AGENT_GID" /var/run/docker.sock && /usr/bin/chmod 0660 /var/run/docker.sock
else
  /usr/bin/touch "$READY_DIR/docker-failed" || true
  kill -9 "$dockerd_pid" 2>/dev/null || true # a hung dockerd must not come up after we said it failed
  wait "$dockerd_pid" 2>/dev/null || true
  /usr/bin/rm -f /var/run/docker.sock # dockerd may have bound it before it died; the stand-in trusts the socket
  log "dockerd did not start; last lines of /var/log/dockerd.log:"
  /usr/bin/tail -n 20 /var/log/dockerd.log >&2 || true
fi

/usr/bin/touch "$READY"

# 4. Drop to the agent with explicit ids. BROWNIE_DOCKER_INSIDE is not cleared: the docker stand-in reads it.
exec /usr/bin/setpriv --reuid="$AGENT_UID" --regid="$AGENT_GID" --init-groups \
  /usr/bin/env PATH="$AGENT_PATH" HOME="$AGENT_HOME" USER=agent LOGNAME=agent SHELL=/bin/bash "$@"
