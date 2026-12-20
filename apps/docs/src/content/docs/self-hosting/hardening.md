---
title: Hardening
---

A Docker runner keeps each agent in a hardened container on its own network. This page covers what you add as the machine's operator: the firewall rules that keep agents off your local network and the host, the size of the agent network pool, and what the runner page's checks look at. Everything here needs root, and Brownie never does it for you.

## What agents can reach

Each agent gets its own bridge network. Its bridge interface is named `brn` and 10 hex characters, so firewall rules can match every agent network as `brn+`. The agent, its browser and Brownie's relay are on it; two agents share no network, so they can't reach each other. Agents reach Brownie through the relay at `http://brownie:7000` on their own network, so the rules below need no exception for Brownie.

Without the rules, an agent can reach the internet, and also your local network, private ranges such as a cloud's metadata address, and services on the host itself. With them, the internet stays open, and private ranges and the host are blocked.

The rules cover an agent's browser too: its traffic leaves through the agent's `brn` bridge. A Host agent's browser (on this machine) isn't on a `brn` bridge and has the machine's own network access, like its agent.

## Firewall rules

Add the `DOCKER-USER` rules in this order, then the `INPUT` rule. Replace `10.213.0.0/16` with your `BROWNIE_AGENT_SUBNETS` if you changed it.

IPv4:

```sh
# 1. Traffic inside an agent's own network (to the relay and its browser) passes.
sudo /usr/sbin/iptables -I DOCKER-USER 1 -i brn+ -d 10.213.0.0/16 -j RETURN
# 2. Private ranges, link-local and shared address space are dropped.
sudo /usr/sbin/iptables -I DOCKER-USER 2 -i brn+ -d 10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16,100.64.0.0/10 -j DROP
# Replies to connections the server itself opens (to an agent's browser) pass.
sudo /usr/sbin/iptables -I INPUT 1 -i brn+ -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
# Anything else from an agent network to the host itself is dropped.
sudo /usr/sbin/iptables -I INPUT 2 -i brn+ -j DROP
```

IPv6:

```sh
# Unique local and link-local addresses are dropped.
sudo /usr/sbin/ip6tables -I DOCKER-USER 1 -i brn+ -d fc00::/7,fe80::/10 -j DROP
# The host itself is dropped.
sudo /usr/sbin/ip6tables -I INPUT 1 -i brn+ -j DROP
```

The IPv6 rules have no first rule: agent networks are IPv4 only, so there is no agent range to let through. Docker's own isolation rules still drop traffic between two agent networks; rule 1 only lets each network's own traffic pass.

The rules don't survive a reboot on their own. Save them with your distribution's tool, for example `sudo netfilter-persistent save` on Debian and Ubuntu.

### Checking them

Run the runner's checks again from Settings → Runners. The LAN row starts a probe container on a `brn` network and, all at once, connects to the bridge's gateway (an address of the host) on port 1, to the machine's default-route gateway (your router) on ports 53 and 80, and to the cloud metadata address `169.254.169.254` on port 80:

- **Without the rules,** at least one of them refuses or accepts the connection, and the row reads "LAN not blocked".
- **With the rules,** every connection times out, and the row passes.

The probe checks both the host's `INPUT` chain and the traffic it forwards, so a host that drops everything coming in still warns while agents can reach the LAN. A pass is not proof, though: a router that silently drops ports 53 and 80, on a machine with no metadata address, times out like the rules do, so the row can pass without them.

## The agent network pool

Each agent network takes a /28 from `BROWNIE_AGENT_SUBNETS` (default `10.213.0.0/16`), recorded in Postgres. Docker's own address pools run out at about 30 networks, so Brownie never uses them for agents.

- A /16 holds 4096 networks, a /20 256, a /24 16. Agents that share a workspace share its network, and the runner check takes one while it runs.
- Pick a range nothing else on the machine or your network uses. If Docker reports an overlap with an existing network, Brownie skips to the next free /28.
- The value must be an IPv4 range of /28 or wider. When every /28 is taken, an agent's start fails with "This runner has no free network left for another agent. Stop an agent on it, or ask whoever runs the server to widen BROWNIE_AGENT_SUBNETS."

If you change the range, change rule 1 above to match.

## The runner's checks

The runner page checks this machine's Docker runner in this order.

- **FUSE.** The drive mounts in a sidecar container through `/dev/fuse`. If it's missing: `sudo apt install fuse3 && sudo modprobe fuse`.
- **Shared mounts.** The drive's mount reaches the agent's container through mount propagation, which needs the host's `/` to be a shared mount. `findmnt -no PROPAGATION /` prints `shared` on systemd machines by default. If it doesn't, `sudo mount --make-rshared /` fixes it until the next reboot. Either find out why `/` isn't shared (most systemd machines share it by default), or make the fix persistent with a systemd unit such as `/etc/systemd/system/make-root-shared.service`:

  ```ini
  [Unit]
  Description=Make / a shared mount
  DefaultDependencies=no
  After=local-fs.target
  Before=docker.service

  [Service]
  Type=oneshot
  ExecStart=/usr/bin/mount --make-rshared /

  [Install]
  WantedBy=multi-user.target
  ```

  Then run `sudo systemctl enable --now make-root-shared.service`.
- **Docker storage.** A Docker-inside agent's files live under Docker's storage roots: Docker's own (`DockerRootDir` from `docker info`, usually `/var/lib/docker`), `/var/lib/containerd` and `/var/lib/sysbox`. The file model relies on other users of the machine being unable to open them. A helper container tries to traverse each one as the unprivileged `nobody` user, and the row warns with the folder's name if it can. The stock permissions pass; if one fails, remove their access with one command listing every flagged folder, for example `sudo chmod o-rwx /var/lib/docker /var/lib/containerd`.
- **Sysbox.** Without it, agents here can't use Docker inside. See [Docker inside](/self-hosting/docker-inside/) to install it. This row is only a warning.
- **Server address.** A probe container on its own network asks Brownie, through the relay, for this server's id.
- **LAN.** The probe described in [Checking them](#checking-them).

## macOS

On macOS, Docker runs in a virtual machine, and the rules would have to live inside it, so there are none to add. Agents on a Mac can reach your local network and the Mac itself: the LAN row always reads "LAN not blocked". Use a Linux machine for agents that must not.

The FUSE, shared root and storage rows aren't run on a Mac: they describe Docker's virtual machine, which the Mac's users can't reach. Each agent start checks the drive's mount instead.
