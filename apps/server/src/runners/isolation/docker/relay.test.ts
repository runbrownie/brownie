import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { FakeDockerClient } from "../../../runtime/docker/testing/fake-docker.ts";
import { ensureRelay, joinRelay, leaveRelay } from "./relay.ts";

const IMAGE = "ghcr.io/runbrownie/brownie/relay:test";
let docker: FakeDockerClient;
let dir: string;
let socket: string;
let agentSocket: string;

beforeEach(() => {
  docker = new FakeDockerClient();
  docker.images.set(IMAGE, { id: "sha256:relay1", labels: {} });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-test-"));
  socket = path.join(dir, "drive.sock");
  fs.writeFileSync(socket, ""); // only its identity matters here
  agentSocket = path.join(dir, "agent.sock");
  fs.writeFileSync(agentSocket, "");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const base = () => ({
  sid6: "abc123",
  serverId: "srv-1",
  serverUid: 1234,
  serverGid: 5678,
  driveSocket: socket,
  drivePort: 7070,
  agentSocket,
  agentPort: 3001,
  image: IMAGE,
  platform: "linux" as NodeJS.Platform,
});
const creates = () => docker.calls.filter((c) => c.op === "create").map((c) => c.args[0]);

describe("ensureRelay", () => {
  test("the relay is created once, as the server's user, with no capabilities", async () => {
    await ensureRelay(docker, base());
    await ensureRelay(docker, base());

    expect(creates()).toHaveLength(1);
    const o = creates()[0] as unknown as {
      name: string;
      User: string;
      Image: string;
      Cmd: string[];
      Labels: Record<string, string>;
      HostConfig: Record<string, unknown>;
      NetworkingConfig: { EndpointsConfig: Record<string, { Aliases: string[] }> };
    };
    expect(o.name).toBe("brownie-abc123-relay");
    expect(o.User).toBe("1234:5678");
    expect(o.Image).toBe("sha256:relay1");
    // Bound to its own address on the drive network: never offered on an agent network it joins, and taken only
    // from the drive network's own sources.
    const driveSubnet = (await docker.networkInfo("brownie-abc123-drive"))?.subnet;
    expect(o.Cmd).toEqual([
      `TCP-LISTEN:7070,fork,reuseaddr,bind=drive,range=${driveSubnet}`,
      "UNIX-CONNECT:/run/brownie/drive.sock",
    ]);
    expect(o.Labels["io.brownie.server"]).toBe("srv-1");
    expect(o.HostConfig).toMatchObject({
      CapDrop: ["ALL"],
      ReadonlyRootfs: true,
      SecurityOpt: ["no-new-privileges:true"],
      // It forwards no packet between its networks.
      Sysctls: { "net.ipv4.ip_forward": "0", "net.ipv4.conf.all.forwarding": "0" },
      RestartPolicy: { Name: "unless-stopped" },
      NetworkMode: "brownie-abc123-drive",
      Mounts: [
        { Type: "bind", Source: socket, Target: "/run/brownie/drive.sock" },
        { Type: "bind", Source: agentSocket, Target: "/run/brownie/agent.sock" },
      ],
    });
    expect(o.NetworkingConfig.EndpointsConfig["brownie-abc123-drive"]?.Aliases).toEqual(["drive"]);
    expect(docker.containers.get("brownie-abc123-relay")?.running).toBe(true);
    // The drive network reaches nothing outside it: the sidecars reach the relay and only the relay (spec §9.4).
    expect(docker.networks.get("brownie-abc123-drive")).toEqual({
      iccOff: false,
      labels: { "io.brownie.server": "srv-1" },
      internal: true,
    });
  });

  test("a stopped relay of the same spec is started, not recreated", async () => {
    await ensureRelay(docker, base());
    const c = docker.containers.get("brownie-abc123-relay");
    if (!c) throw new Error("no relay");
    docker.exit(c.id);

    await ensureRelay(docker, base());

    expect(creates()).toHaveLength(1);
    expect(c.running).toBe(true);
  });

  test("a relay with a different spec is recreated", async () => {
    await ensureRelay(docker, base());
    const first = docker.containers.get("brownie-abc123-relay")?.id;

    await ensureRelay(docker, { ...base(), serverUid: 4321 });

    expect(creates()).toHaveLength(2);
    expect(docker.containers.size).toBe(1);
    const now = docker.containers.get("brownie-abc123-relay");
    expect(now?.id).not.toBe(first);
    expect(now?.opts.User).toBe("4321:5678");
    expect(now?.running).toBe(true);
  });

  test("a relay bound to a replaced socket file is recreated", async () => {
    await ensureRelay(docker, base());
    // The new file exists before the old one goes, so the filesystem can't hand the old inode back.
    fs.writeFileSync(`${socket}.new`, "");
    fs.renameSync(`${socket}.new`, socket);

    await ensureRelay(docker, base());

    expect(creates()).toHaveLength(2);
  });

  test("a relay bound to a replaced agent socket file is recreated", async () => {
    await ensureRelay(docker, base());
    fs.writeFileSync(`${agentSocket}.new`, "");
    fs.renameSync(`${agentSocket}.new`, agentSocket);

    await ensureRelay(docker, base());

    expect(creates()).toHaveLength(2);
  });

  test("on macOS the relay forwards the drive over TCP to host.docker.internal", async () => {
    await ensureRelay(docker, { ...base(), platform: "darwin", drivePort: 7071 });

    const o = creates()[0] as unknown as { Cmd: string[]; HostConfig: { Mounts?: unknown[] } };
    const driveSubnet = (await docker.networkInfo("brownie-abc123-drive"))?.subnet;
    expect(o.Cmd).toEqual([
      `TCP-LISTEN:7070,fork,reuseaddr,bind=drive,range=${driveSubnet}`,
      "TCP:host.docker.internal:7071",
    ]);
    expect(o.HostConfig.Mounts).toBeUndefined();
    // Its way out to the host is its own network, the one that isn't internal.
    expect(docker.networks.get("brownie-abc123-relay-out")?.internal).toBeUndefined();
    expect(docker.networks.get("brownie-abc123-drive")?.internal).toBe(true);
    const connect = docker.calls.find((c) => c.op === "networkConnect");
    expect(connect?.args.slice(1)).toEqual(["brownie-abc123-relay-out", undefined]);
    // The connect happens before the relay starts, so it never runs without its way out.
    expect(docker.ops().indexOf("networkConnect")).toBeLessThan(docker.ops().indexOf("start"));
  });

  test("a relay named like ours that another server made is never removed", async () => {
    docker.containers.set("brownie-abc123-relay", {
      id: "c-theirs",
      name: "brownie-abc123-relay",
      running: true,
      labels: { "io.brownie.server": "srv-other", "io.brownie.relay-spec": "theirs" },
      opts: {},
    });

    await expect(ensureRelay(docker, base())).rejects.toThrow("another server");
    expect(docker.containers.get("brownie-abc123-relay")?.id).toBe("c-theirs");
    expect(docker.ops()).not.toContain("stop");
    expect(docker.ops()).not.toContain("remove");
  });

  test("a relay another process created meanwhile is used, not refused", async () => {
    // Another process of this server creates the same relay between this one's look and its create.
    const create = docker.create.bind(docker);
    docker.create = async (opts) => {
      if (opts.name === "brownie-abc123-relay" && !docker.containers.has(opts.name))
        docker.containers.set(opts.name, {
          id: "c-other",
          name: opts.name,
          running: false,
          labels: opts.Labels ?? {},
          opts,
        });
      return create(opts);
    };

    const id = await ensureRelay(docker, base());

    expect(id).toBe("c-other");
    expect(docker.containers.get("brownie-abc123-relay")?.running).toBe(true);
  });

  test("a drive network that isn't internal is recreated when only the relay is on it", async () => {
    // A network from before it was internal, with the relay of the same spec on it.
    await ensureRelay(docker, base());
    const net = docker.networks.get("brownie-abc123-drive");
    if (!net) throw new Error("no drive network");
    delete net.internal;
    const first = docker.containers.get("brownie-abc123-relay")?.id;

    await ensureRelay(docker, base());

    expect(docker.networks.get("brownie-abc123-drive")?.internal).toBe(true);
    const relay = docker.containers.get("brownie-abc123-relay");
    expect(relay?.id).not.toBe(first);
    expect(relay?.running).toBe(true);
    expect(relay?.networks).toHaveProperty("brownie-abc123-drive");
  });

  test("a drive network that isn't internal is kept with a warning while a sidecar is on it", async () => {
    const warned: string[] = [];
    const log = { warn: (_: object, msg: string) => warned.push(msg) };
    await ensureRelay(docker, base());
    const net = docker.networks.get("brownie-abc123-drive");
    if (!net) throw new Error("no drive network");
    delete net.internal;
    const sidecar = await docker.create({
      name: "brownie-abc123-x-mount",
      Image: "sha256:mm",
      HostConfig: { NetworkMode: "brownie-abc123-drive" },
    });
    await docker.start(sidecar);
    docker.calls = [];

    await ensureRelay(docker, { ...base(), log });

    expect(docker.networks.get("brownie-abc123-drive")?.internal).toBeUndefined();
    expect(docker.ops()).not.toContain("networkRemove");
    expect(docker.ops()).not.toContain("remove");
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("isn't internal");

    // Once no sidecar is attached, the next ensure recreates it.
    await docker.stop(sidecar, 1);
    await docker.remove(sidecar);
    await ensureRelay(docker, { ...base(), log });
    expect(docker.networks.get("brownie-abc123-drive")?.internal).toBe(true);
  });
});

describe("the agent half", () => {
  const RELAY = "brownie-abc123-relay";
  const agentNet = async (name: string, subnet: string) =>
    docker.networkCreate(name, { labels: {}, subnet });
  const detached = () =>
    docker.calls
      .filter((c) => c.op === "execDetached")
      .map((c) => c.args[1] as { cmd: string[]; user: string });

  test("the relay joins an agent network as brownie and offers 7000 on its address there alone", async () => {
    await agentNet("brownie-abc123-net-a", "10.213.0.0/28");

    const address = await joinRelay(docker, { ...base(), network: "brownie-abc123-net-a" });

    const relay = docker.containers.get(RELAY);
    expect(relay?.running).toBe(true);
    const connect = docker.calls.find(
      (c) => c.op === "networkConnect" && c.args[1] === "brownie-abc123-net-a",
    );
    expect(connect?.args).toEqual([relay?.id, "brownie-abc123-net-a", { aliases: ["brownie"] }]);
    // The address is read after the join: the relay's own on that network.
    expect(address).toBe(relay?.networks?.["brownie-abc123-net-a"]);
    expect(address).toMatch(/^10\.213\.0\./);
    expect(detached()).toEqual([
      {
        cmd: [
          "/usr/bin/socat",
          // From that network's own sources alone.
          `TCP-LISTEN:7000,fork,reuseaddr,bind=${address},range=10.213.0.0/28`,
          "UNIX-CONNECT:/run/brownie/agent.sock",
        ],
        user: "1234:5678",
      },
    ]);
  });

  test("each agent network gets its own listener, on the relay's address there", async () => {
    await agentNet("brownie-abc123-net-a", "10.213.0.0/28");
    await agentNet("brownie-abc123-net-b", "10.213.0.16/28");

    const a = await joinRelay(docker, { ...base(), network: "brownie-abc123-net-a" });
    const b = await joinRelay(docker, { ...base(), network: "brownie-abc123-net-b" });

    expect(a).not.toBe(b);
    // The second join listens on A again too (every ensure does); that one exits, as A's address is taken.
    expect([...new Set(detached().map((d) => d.cmd[1]))]).toEqual([
      `TCP-LISTEN:7000,fork,reuseaddr,bind=${a},range=10.213.0.0/28`,
      `TCP-LISTEN:7000,fork,reuseaddr,bind=${b},range=10.213.0.16/28`,
    ]);
    expect(creates()).toHaveLength(1);
  });

  test("a second join of the same network doesn't connect again", async () => {
    await agentNet("brownie-abc123-net-a", "10.213.0.0/28");
    await joinRelay(docker, { ...base(), network: "brownie-abc123-net-a" });
    await joinRelay(docker, { ...base(), network: "brownie-abc123-net-a" });

    expect(docker.calls.filter((c) => c.op === "networkConnect")).toHaveLength(1);
    // The listener is started again; one already on that address keeps it, and the new one exits.
    expect(new Set(detached().map((d) => d.cmd[1])).size).toBe(1);
  });

  test("on macOS the relay forwards 7000 over TCP to host.docker.internal", async () => {
    await agentNet("brownie-abc123-net-a", "10.213.0.0/28");

    const address = await joinRelay(docker, {
      ...base(),
      platform: "darwin",
      agentPort: 4555,
      network: "brownie-abc123-net-a",
    });

    expect(detached().map((d) => d.cmd)).toEqual([
      [
        "/usr/bin/socat",
        `TCP-LISTEN:7000,fork,reuseaddr,bind=${address},range=10.213.0.0/28`,
        "TCP:host.docker.internal:4555",
      ],
    ]);
    // No unix socket crosses into Docker's VM.
    const o = creates()[0] as unknown as { HostConfig: { Mounts?: unknown[] } };
    expect(o.HostConfig.Mounts).toBeUndefined();
  });

  test("a recreated relay joins its agent networks again and listens there", async () => {
    await agentNet("brownie-abc123-net-a", "10.213.0.0/28");
    await joinRelay(docker, { ...base(), network: "brownie-abc123-net-a" });
    docker.calls = [];

    await ensureRelay(docker, { ...base(), serverUid: 4321 });

    const relay = docker.containers.get(RELAY);
    expect(relay?.networks).toHaveProperty("brownie-abc123-net-a");
    expect(detached()).toEqual([
      expect.objectContaining({
        cmd: expect.arrayContaining([
          `TCP-LISTEN:7000,fork,reuseaddr,bind=${relay?.networks?.["brownie-abc123-net-a"]},range=10.213.0.0/28`,
        ]),
        user: "4321:5678",
      }),
    ]);
  });

  test("a stopped relay started again listens on its agent networks again", async () => {
    await agentNet("brownie-abc123-net-a", "10.213.0.0/28");
    await joinRelay(docker, { ...base(), network: "brownie-abc123-net-a" });
    const relay = docker.containers.get(RELAY);
    if (!relay) throw new Error("no relay");
    docker.exit(relay.id);
    docker.calls = [];

    await ensureRelay(docker, base());

    expect(docker.ops()).not.toContain("create");
    expect(detached()).toHaveLength(1);
  });

  test("a running relay of the same spec listens on its agent networks again", async () => {
    // At boot, or after a listener died: the relay runs and is kept, and each agent network gets its listener back.
    await agentNet("brownie-abc123-net-a", "10.213.0.0/28");
    await agentNet("brownie-abc123-net-b", "10.213.0.16/28");
    const a = await joinRelay(docker, { ...base(), network: "brownie-abc123-net-a" });
    const b = await joinRelay(docker, { ...base(), network: "brownie-abc123-net-b" });
    docker.calls = [];

    await ensureRelay(docker, base());

    expect(docker.ops()).not.toContain("create");
    expect(docker.ops()).not.toContain("start");
    expect(detached().map((d) => d.cmd[1])).toEqual([
      `TCP-LISTEN:7000,fork,reuseaddr,bind=${a},range=10.213.0.0/28`,
      `TCP-LISTEN:7000,fork,reuseaddr,bind=${b},range=10.213.0.16/28`,
    ]);
  });

  test("on macOS a relay whose listeners target another agent port is recreated", async () => {
    await agentNet("brownie-abc123-net-a", "10.213.0.0/28");
    const darwin = { ...base(), platform: "darwin" as NodeJS.Platform };
    await joinRelay(docker, { ...darwin, agentPort: 4555, network: "brownie-abc123-net-a" });
    docker.calls = [];

    await ensureRelay(docker, { ...darwin, agentPort: 4556 });

    expect(creates()).toHaveLength(1);
    expect(detached().map((d) => d.cmd[2])).toEqual(["TCP:host.docker.internal:4556"]);
  });

  test("leaving stops the network's listener, then disconnects the relay", async () => {
    await agentNet("brownie-abc123-net-a", "10.213.0.0/28");
    const address = await joinRelay(docker, { ...base(), network: "brownie-abc123-net-a" });
    docker.calls = [];

    await leaveRelay(docker, {
      sid6: "abc123",
      serverId: "srv-1",
      network: "brownie-abc123-net-a",
    });

    const relay = docker.containers.get(RELAY);
    const kill = docker.calls.find((c) => c.op === "execRun")?.args[1] as { cmd: string[] };
    expect(kill.cmd).toEqual([
      "/usr/bin/pkill",
      "-f",
      `TCP-LISTEN:7000,fork,reuseaddr,bind=${address.replace(/\./g, "\\.")},`,
    ]);
    expect(docker.ops().indexOf("execRun")).toBeLessThan(docker.ops().indexOf("networkDisconnect"));
    expect(relay?.networks).not.toHaveProperty("brownie-abc123-net-a");
    // Docker can remove the network now.
    await docker.networkRemove("brownie-abc123-net-a");
    expect(docker.networks.has("brownie-abc123-net-a")).toBe(false);
  });

  test("leaving with no relay, or another server's, touches nothing", async () => {
    await leaveRelay(docker, { sid6: "abc123", serverId: "srv-1", network: "n" });
    docker.containers.set(RELAY, {
      id: "c-theirs",
      name: RELAY,
      running: true,
      labels: { "io.brownie.server": "srv-other" },
      opts: {},
      networks: { n: "10.0.0.2" },
    });
    await leaveRelay(docker, { sid6: "abc123", serverId: "srv-1", network: "n" });
    expect(docker.ops()).not.toContain("execRun");
    expect(docker.ops()).not.toContain("networkDisconnect");
  });
});

describe("relays of different runners", () => {
  test("a slow runner's relay doesn't hold up another runner's", async () => {
    // The relay's name is the same on every runner of this server; only its daemon differs.
    const slow = new FakeDockerClient();
    slow.images.set(IMAGE, { id: "sha256:relay1", labels: {} });
    slow.findContainer = () => new Promise(() => undefined); // never answers
    void ensureRelay(slow, { ...base(), chainKey: "runner-slow" });

    const other = ensureRelay(docker, { ...base(), chainKey: "runner-other" });
    const settled = await Promise.race([
      other.then(() => "done"),
      new Promise((r) => setTimeout(() => r("waiting"), 1000)),
    ]);

    expect(settled).toBe("done");
  });
});

describe("on an SSH runner", () => {
  const RELAY = "brownie-abc123-relay";
  // The tunnel's sockets on the runner's host: not on this machine, so their identity is read there.
  const remote = (identities: Record<string, string>) => ({
    ...base(),
    serverUid: 1001,
    serverGid: 1002,
    driveSocket: "/home/ubuntu/.brownie/run/abc123/drive.sock",
    agentSocket: "/home/ubuntu/.brownie/run/abc123/agent.sock",
    socketIdentity: async (p: string) => identities[p] ?? "",
  });
  const typed = (tls: boolean) => ({
    kind: "typed" as const,
    host: "brownie.example.com",
    port: tls ? 443 : 80,
    tls,
  });
  const detached = () =>
    docker.calls
      .filter((c) => c.op === "execDetached")
      .map((c) => c.args[1] as { cmd: string[]; user: string });

  test("the relay binds the tunnel's sockets and runs as the SSH user", async () => {
    await docker.networkCreate("brownie-abc123-net-a", { labels: {}, subnet: "10.213.0.0/28" });

    await joinRelay(docker, { ...remote({}), network: "brownie-abc123-net-a" });

    const o = creates()[0] as unknown as { User: string; HostConfig: { Mounts?: unknown[] } };
    expect(o.User).toBe("1001:1002");
    expect(o.HostConfig.Mounts).toEqual([
      expect.objectContaining({
        Source: "/home/ubuntu/.brownie/run/abc123/drive.sock",
        Target: "/run/brownie/drive.sock",
      }),
      expect.objectContaining({
        Source: "/home/ubuntu/.brownie/run/abc123/agent.sock",
        Target: "/run/brownie/agent.sock",
      }),
    ]);
    expect(detached()).toEqual([
      expect.objectContaining({
        cmd: expect.arrayContaining(["UNIX-CONNECT:/run/brownie/agent.sock"]),
        user: "1001:1002",
      }),
    ]);
  });

  test("the relay's spec hash changes when a remote socket's identity changes", async () => {
    const ids = {
      "/home/ubuntu/.brownie/run/abc123/drive.sock": "tunnel-1",
      "/home/ubuntu/.brownie/run/abc123/agent.sock": "tunnel-1",
    };
    await ensureRelay(docker, remote(ids));
    await ensureRelay(docker, remote(ids));
    expect(creates()).toHaveLength(1);

    // A reconnect made the tunnel's sockets again: the relay's binds of the old ones are stale.
    await ensureRelay(
      docker,
      remote({ ...ids, "/home/ubuntu/.brownie/run/abc123/agent.sock": "tunnel-2" }),
    );
    expect(creates()).toHaveLength(2);
  });

  test("a typed address sends the relay out on its own network", async () => {
    await docker.networkCreate("brownie-abc123-net-a", { labels: {}, subnet: "10.213.0.0/28" });

    const address = await joinRelay(docker, {
      ...remote({}),
      agentUpstream: typed(true),
      network: "brownie-abc123-net-a",
    });

    // Its way out is its own network, connected before it starts.
    expect(docker.networks.get("brownie-abc123-relay-out")?.internal).toBeUndefined();
    const connect = docker.calls.find(
      (c) => c.op === "networkConnect" && c.args[1] === "brownie-abc123-relay-out",
    );
    expect(connect).toBeDefined();
    expect(docker.ops().indexOf("networkConnect")).toBeLessThan(docker.ops().indexOf("start"));
    expect(docker.containers.get(RELAY)?.networks).toHaveProperty("brownie-abc123-relay-out");
    // The agent half goes to the typed address; no agent socket is bound. The drive still comes through the tunnel.
    expect(detached().map((d) => d.cmd)).toEqual([
      [
        "/usr/bin/socat",
        `TCP-LISTEN:7000,fork,reuseaddr,bind=${address},range=10.213.0.0/28`,
        "OPENSSL:brownie.example.com:443,verify=1,cafile=/etc/ssl/certs/ca-certificates.crt",
      ],
    ]);
    const o = creates()[0] as unknown as { Cmd: string[]; HostConfig: { Mounts?: unknown[] } };
    expect(o.HostConfig.Mounts).toEqual([
      expect.objectContaining({
        Source: "/home/ubuntu/.brownie/run/abc123/drive.sock",
        Target: "/run/brownie/drive.sock",
      }),
    ]);
    expect(o.Cmd[1]).toBe("UNIX-CONNECT:/run/brownie/drive.sock");
    // Every hardening is kept.
    expect(o.HostConfig).toMatchObject({
      CapDrop: ["ALL"],
      ReadonlyRootfs: true,
      SecurityOpt: ["no-new-privileges:true"],
      Sysctls: { "net.ipv4.ip_forward": "0", "net.ipv4.conf.all.forwarding": "0" },
    });
  });

  test("a plain http address is forwarded over TCP, and a changed address makes a new relay", async () => {
    await docker.networkCreate("brownie-abc123-net-a", { labels: {}, subnet: "10.213.0.0/28" });
    await joinRelay(docker, {
      ...remote({}),
      agentUpstream: typed(false),
      network: "brownie-abc123-net-a",
    });
    expect(detached().map((d) => d.cmd[2])).toEqual(["TCP:brownie.example.com:80"]);
    docker.calls = [];

    await ensureRelay(docker, { ...remote({}), agentUpstream: typed(true) });

    expect(creates()).toHaveLength(1);
    expect(detached().map((d) => d.cmd[2])).toEqual([
      "OPENSSL:brownie.example.com:443,verify=1,cafile=/etc/ssl/certs/ca-certificates.crt",
    ]);
  });
});
