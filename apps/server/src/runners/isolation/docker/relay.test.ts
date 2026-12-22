import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { FakeDockerClient } from "../../../runtime/docker/testing/fake-docker.ts";
import { ensureRelay } from "./relay.ts";

const IMAGE = "ghcr.io/usebrownie/brownie/relay:test";
let docker: FakeDockerClient;
let dir: string;
let socket: string;

beforeEach(() => {
  docker = new FakeDockerClient();
  docker.images.set(IMAGE, { id: "sha256:relay1", labels: {} });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-test-"));
  socket = path.join(dir, "drive.sock");
  fs.writeFileSync(socket, ""); // only its identity matters here
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const base = () => ({
  sid6: "abc123",
  serverId: "srv-1",
  serverUid: 1234,
  serverGid: 5678,
  driveSocket: socket,
  drivePort: 7070,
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
    expect(o.Cmd).toEqual([
      "TCP-LISTEN:7070,fork,reuseaddr",
      "UNIX-CONNECT:/run/brownie/drive.sock",
    ]);
    expect(o.Labels["io.brownie.server"]).toBe("srv-1");
    expect(o.HostConfig).toMatchObject({
      CapDrop: ["ALL"],
      ReadonlyRootfs: true,
      SecurityOpt: ["no-new-privileges:true"],
      RestartPolicy: { Name: "unless-stopped" },
      NetworkMode: "brownie-abc123-drive",
      Mounts: [{ Type: "bind", Source: socket, Target: "/run/brownie/drive.sock" }],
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

  test("on macOS the relay forwards the drive over TCP to host.docker.internal", async () => {
    await ensureRelay(docker, { ...base(), platform: "darwin", drivePort: 7071 });

    const o = creates()[0] as unknown as { Cmd: string[]; HostConfig: { Mounts?: unknown[] } };
    expect(o.Cmd).toEqual(["TCP-LISTEN:7070,fork,reuseaddr", "TCP:host.docker.internal:7071"]);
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
});
