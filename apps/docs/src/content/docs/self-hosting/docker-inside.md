---
title: Docker inside
---

Docker inside gives a Docker agent its own Docker Engine, so it can run containers for tests, builds and services such as Postgres. The inner containers run inside the agent's own container, under [Sysbox](https://github.com/nestybox/sysbox), a container runtime that lets a container run Docker without privileges on the host. The agent's container is not privileged, and the host's Docker socket is never mounted into it.

## Install Sysbox on the host

Docker inside needs Sysbox on Brownie's host, next to Docker. It works only on Linux. It is tested with Sysbox CE v0.7.2.

1. Check the host's architecture with `uname -m`. `x86_64` needs the amd64 package and `aarch64` needs the arm64 package: Sysbox ships them separately, and an arm64 host can't use the amd64 one.
2. Download the package for your architecture from the v0.7.2 release, and check it against its sha256 before you install it:

   ```sh
   # amd64 (x86_64)
   curl -fsSLO https://github.com/nestybox/sysbox/releases/download/v0.7.2/sysbox-ce_0.7.2.linux_amd64.deb
   echo "50cde0e1124c2f028792ca66ab6b3949730ec38768dca1ef93d669802275ddd9  sysbox-ce_0.7.2.linux_amd64.deb" | sha256sum -c -

   # arm64 (aarch64)
   curl -fsSLO https://github.com/nestybox/sysbox/releases/download/v0.7.2/sysbox-ce_0.7.2.linux_arm64.deb
   echo "b565c1ae4fbd4df4892e771edf121e4308db5b4699402b45768d00cda52ea2e9  sysbox-ce_0.7.2.linux_arm64.deb" | sha256sum -c -
   ```

   `sha256sum` must print `OK` for the file. For a newer version, take the package and its sha256 from the [Sysbox release page](https://github.com/nestybox/sysbox/releases).
3. Install it with `sudo apt install ./<package>.deb`.
4. The installer registers `sysbox-runc` with Docker and restarts the Docker daemon, which stops running containers. Do it while no agent is running. The installer may also add `bip` and `default-address-pools` to `/etc/docker/daemon.json` and restart Docker. These set the address ranges for Docker's networks. If your own network already uses those ranges, change the values before you install.
5. Check that Docker lists the runtime: `docker info --format '{{json .Runtimes}}'` should include `sysbox-runc`.

Brownie checks for `sysbox-runc` when it starts an agent. Without it, the agent still starts, without Docker inside, and its Configuration and Agent details say so.

## Turn it on

Docker inside is off by default, and only people can change it. Use the **Docker inside** checkbox in the agent's Configuration (or in a profile's Configuration tab), or write `docker: { enabled: true }` in the agent's `agent.yaml` or a profile's `profile.yaml`. The setting is per agent: a profile's setting is copied into an agent when the agent is created from it, so editing the profile later changes no existing agent.

An agent can't turn it on for itself, but it can ask with the `request_access` tool (capability `docker`). A person approves the request from chat or the Inbox, and the setting is turned on the same way. See [Requesting access](../../concepts/form-requests/#requesting-access).

Turning the setting on or off re-creates the agent's container when it is idle, and the Docker data is kept. The setting is ignored while the agent runs Local, so saving it is allowed; Local agents use this machine's Docker.

## What the agent gets

The agent runs `docker` as usual, and its inner containers, images and volumes are kept in a Docker volume of that agent's own, mounted into the container at `/var/lib/docker`. The agent's home never contains it.

If the agent can't have Docker inside at start, it still starts without it. These are the cases:

- Sysbox is not installed on the host, or Docker couldn't be checked. Config says so.
- The agent's image has no Docker Engine, so there is no daemon to start. Config says so, and the agent's image is the thing to change.
- The inner Docker daemon fails to start. The notice points at `/var/log/dockerd.log` in the sandbox.

## Hibernate, wake and terminate

- When the agent hibernates, its container stops, and that stops the inner containers. The image cache and the volumes are kept. The inner containers are not started again on wake, so start them again when the agent needs them.
- The Docker data stays until the agent is terminated. Turning the setting off keeps it as well, and the Configuration shows its size. Terminating the agent removes the data.

## Log in to Docker Hub

To pull private images, or to avoid anonymous pull limits, log in with a Docker Hub access token. Keep the token in a team secret, and grant it to the agent with the `ENV: key` map:

```yaml
secrets:
  DOCKERHUB_TOKEN: dockerhub-token
```

Then the agent runs the login through `bwn run`, which gives the command the secret without putting it in the shell's environment:

```sh
bwn run -- sh -c 'printf %s "$DOCKERHUB_TOKEN" | docker login -u <user> --password-stdin'
```

The login is stored in `/home/agent`, the agent's home volume, so it is kept across re-creations (see [Docker runtime](../docker-runtime/)).

## Known limits

- Sysbox shares the host's kernel. The inner containers run on the same kernel as Brownie, so a kernel problem is a host problem.
- Sysbox can hang under heavy container churn across several agents (Sysbox issue #1018). A hang blocks every Sysbox container, and the fix is a restart of Docker on the host. This setup has not yet been run with many agents churning containers at once.
- Alias DNS to outer containers is a known gap (Sysbox issue #1063).
- Docker inside is not available on macOS.
