#!/bin/bash
# docker stand-in, installed as /opt/brownie/bin/docker (shadows /usr/bin/docker on PATH).
# With a working daemon it runs the real CLI; otherwise it says why Docker is not available.
set -u

if [ -e /run/brownie/docker-failed ]; then
  echo "Docker inside didn't start; see /var/log/dockerd.log." >&2
  exit 1
fi

if [ -S /var/run/docker.sock ]; then
  exec /usr/bin/docker "$@"
fi

if [ "${BROWNIE_DOCKER_INSIDE:-}" = unavailable:no_sysbox ]; then
  echo "Docker inside is on for this agent, but this host can't run it (no Sysbox). A human has to fix the host." >&2
  exit 1
fi

if [ "${BROWNIE_DOCKER_INSIDE:-}" = unavailable:unknown ]; then
  echo "Docker inside is on for this agent, but this host can't run it right now (Docker couldn't be checked). A human has to look at the host." >&2
  exit 1
fi

if [ "${BROWNIE_DOCKER_INSIDE:-}" = 1 ]; then
  echo "Docker inside is on for this agent, but its daemon isn't running; see /var/log/dockerd.log." >&2
  exit 1
fi

echo "Docker isn't enabled for this agent. Ask for it with the request_access tool (capability docker); a human can approve it." >&2
exit 1
