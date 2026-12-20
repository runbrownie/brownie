# Relay image

The relay of a Docker runner (spec §9.2): a minimal Alpine image with `socat`. Brownie runs one container per runner, `brownie-<sid6>-relay`, and gives it the command line; the image holds no script and no configuration.

## Contents

- `socat` (Alpine's package), at `/usr/bin/socat`
- a non-root user, `relay` (10001)

## Contract

- Entrypoint: `/usr/bin/socat`. The factory passes the arguments.
- It runs as the server's own uid:gid (so it can open the server's 0600 sockets), with `CapDrop ALL`, a read-only root and `no-new-privileges`.
- The drive half: on the runner's drive network it answers as `drive` and forwards port 7070, and only that port, with `TCP-LISTEN:7070,fork,reuseaddr,bind=drive UNIX-CONNECT:/run/brownie/drive.sock` (its main process). On macOS it forwards to `TCP:host.docker.internal:<drive port>` instead.
- The agent half: it joins each agent network with the alias `brownie`, and the factory starts `/usr/bin/socat TCP-LISTEN:7000,fork,reuseaddr,bind=<its address there> UNIX-CONNECT:/run/brownie/agent.sock` in it for that network (an exec, as the relay's user). On macOS it forwards to `TCP:host.docker.internal:<agent port>` instead. Each port is bound to its own network's address, so it is offered there alone.
- Tag: `ghcr.io/usebrownie/brownie/relay:<tag>`, the same tag as the other Brownie images (`BROWNIE_RELAY_IMAGE` overrides it).

## Run it by hand

```sh
docker build -t brownie-relay:test images/relay
docker run --rm brownie-relay:test -V | head -n 2
```
