import { expect, test } from "vitest";
import type { ContainerCreateOptions } from "../../../runtime/docker/client.ts";
import {
  FakeDockerClient,
  TEST_SERVER_ID,
  testImageLabels,
  testServerId,
} from "../../../runtime/docker/testing/fake-docker.ts";
import { ContainerManager } from "./agent-container.ts";
import {
  AGENT_SYSTEM_PATH,
  containerSpec,
  hashOf,
  IMAGE_MISE_SHIMS,
  mapThrough,
  ROOT_EXEC_ENV,
  specHash,
  workloadNames,
} from "./container-spec.ts";

const names = workloadNames({ sid6: "abc123", ref: "p3dh8vcn" });
const base = { imageId: "sha256:img1", names, drive: true };

test("a workload's names carry the server's sid6, and a test prefix replaces brownie", () => {
  expect(names).toEqual({
    container: "brownie-abc123-p3dh8vcn",
    mount: "brownie-abc123-mount-p3dh8vcn",
    home: "brownie-abc123-home-p3dh8vcn",
    docker: "brownie-abc123-docker-p3dh8vcn",
    downloads: "brownie-abc123-downloads-p3dh8vcn",
    browser: "brownie-abc123-browser-p3dh8vcn",
    share: "/var/lib/docker/brownie-share/abc123/p3dh8vcn",
    shareParent: "/var/lib/docker/brownie-share/abc123",
    driveNetwork: "brownie-abc123-drive",
    network: "brownie-abc123-net-p3dh8vcn",
  });
  expect(
    workloadNames({ sid6: "abc123", ref: "x1", prefix: "tl-t", shareRoot: "/s" }),
  ).toMatchObject({
    container: "tl-t-abc123-x1",
    mount: "tl-t-abc123-mount-x1",
    share: "/s/abc123/x1",
  });
});

test("off: the agent from the first process, tini and sleep, the home and downloads volumes, the share folder rslave, the hardening", () => {
  const spec = containerSpec({ ...base, dockerInside: "off" });
  expect(spec).toEqual({
    Image: "sha256:img1",
    User: "1000:1000",
    Entrypoint: ["/usr/bin/tini", "--", "/usr/bin/sleep", "infinity"],
    Env: [],
    HostConfig: {
      NetworkMode: "brownie-abc123-net-p3dh8vcn",
      Mounts: [
        { Type: "volume", Source: names.home, Target: "/home/agent", ReadOnly: false },
        {
          Type: "volume",
          Source: names.downloads,
          Target: "/home/agent/downloads",
          ReadOnly: false,
        },
      ],
      Binds: ["/var/lib/docker/brownie-share/abc123/p3dh8vcn:/home/agent/.drive:rslave"],
      Tmpfs: {
        "/tmp": "rw,nosuid,nodev,exec,size=1g",
        "/run/brownie": "rw,nosuid,nodev,noexec,size=16m,mode=0755",
      },
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      ReadonlyRootfs: true,
    },
  });
  // No bind of anything on the server's machine but the share folder: no data folder, no tools, no CLI bundle.
  expect(JSON.stringify(spec)).not.toMatch(/HOST_UID|opt\/brownie\/tools|bwn/);
});

test("without the drive there is no share folder bind", () => {
  expect(containerSpec({ ...base, drive: false }).HostConfig?.Binds).toBeUndefined();
  expect(specHash({ ...base, drive: false })).not.toBe(specHash(base));
});

test("on: Sysbox, the root entrypoint with BROWNIE_DOCKER_INSIDE=1, and the Docker data volume", () => {
  const spec = containerSpec({ ...base, dockerInside: "on" });
  expect(spec.HostConfig?.Runtime).toBe("sysbox-runc");
  expect(spec.User).toBe("0:0");
  expect(spec.Entrypoint).toEqual([
    "/usr/bin/tini",
    "--",
    "/usr/local/bin/brownie-entrypoint",
    "/usr/bin/sleep",
    "infinity",
  ]);
  expect(spec.Env).toEqual(["BROWNIE_DOCKER_INSIDE=1"]);
  expect(spec.HostConfig?.Mounts).toContainEqual({
    Type: "volume",
    Source: names.docker,
    Target: "/var/lib/docker",
    ReadOnly: false,
  });
  expect(spec.HostConfig?.Mounts).toHaveLength(3);
  expect(spec.HostConfig?.Privileged).toBeUndefined();
});

const unavailableCase = (reason: "no_sysbox" | "unknown") => {
  const spec = containerSpec({ ...base, dockerInside: `unavailable:${reason}` });
  expect(spec.HostConfig?.Runtime).toBeUndefined();
  expect(spec.User).toBe("1000:1000");
  expect(spec.Env).toEqual([`BROWNIE_DOCKER_INSIDE=unavailable:${reason}`]);
  expect(spec.HostConfig?.Mounts?.map((m) => m.Target)).not.toContain("/var/lib/docker");
  expect(spec.HostConfig?.Privileged).toBeUndefined();
  expect(JSON.stringify(spec)).not.toContain("docker.sock");
};

test("unavailable:no_sysbox: no runtime and no data volume, never Privileged", () => {
  unavailableCase("no_sysbox");
});

test("unavailable:unknown: no runtime and no data volume, never Privileged", () => {
  unavailableCase("unknown");
});

test("the four modes hash differently, the two unavailable reasons too; the image id and the names count", () => {
  const hashes = [
    specHash({ ...base, dockerInside: "off" }),
    specHash({ ...base, dockerInside: "on" }),
    specHash({ ...base, dockerInside: "unavailable:no_sysbox" }),
    specHash({ ...base, dockerInside: "unavailable:unknown" }),
  ];
  expect(new Set(hashes).size).toBe(4);
  expect(specHash({ ...base, imageId: "sha256:img2" })).not.toBe(specHash(base));
  expect(specHash({ ...base, names: workloadNames({ sid6: "def456", ref: "p3dh8vcn" }) })).not.toBe(
    specHash(base),
  );
});

test("the agent's id maps through a user namespace's map, and the identity map keeps it", () => {
  expect(mapThrough("         0     165536      65536\n", 1000)).toBe(166536);
  expect(mapThrough("         0          0 4294967295\n", 1000)).toBe(1000);
  expect(mapThrough("0 100000 500\n500 200000 1000\n", 1000)).toBe(200500);
  expect(() => mapThrough("0 165536 999\n", 1000)).toThrow(/isn't mapped/);
});

// ---------- PR6 Task 1: the hardened container spec (spec §8.2, §8.3) ----------

const tmpfsOptions = (spec: ReturnType<typeof containerSpec>, target: string) =>
  (spec.HostConfig?.Tmpfs?.[target] ?? "").split(",");

test("the agent's PATH puts the image's mise shims before the system folders; a root exec's has nothing from mise", () => {
  const agent = AGENT_SYSTEM_PATH.slice("PATH=".length).split(":");
  expect(agent[0]).toBe(IMAGE_MISE_SHIMS);
  expect(agent.slice(1)).toEqual(["/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"]);
  // Never a folder in the agent's home, where the agent could put its own node.
  expect(agent.filter((d) => d.startsWith("/home"))).toEqual([]);
  expect(ROOT_EXEC_ENV).toEqual(["PATH=/usr/sbin:/usr/bin:/sbin:/bin"]);
  expect(ROOT_EXEC_ENV.join(":")).not.toContain("mise");
});

test("a plain agent runs as 1000 with no capabilities, no new privileges and a read-only root", () => {
  for (const dockerInside of ["off", "unavailable:no_sysbox", "unavailable:unknown"] as const) {
    const spec = containerSpec({ ...base, dockerInside });
    expect(spec.User).toBe("1000:1000");
    expect(spec.Entrypoint).toEqual(["/usr/bin/tini", "--", "/usr/bin/sleep", "infinity"]);
    expect(spec.HostConfig?.CapDrop).toEqual(["ALL"]);
    expect(spec.HostConfig?.CapAdd).toBeUndefined();
    expect(spec.HostConfig?.SecurityOpt).toEqual(["no-new-privileges:true"]);
    expect(spec.HostConfig?.ReadonlyRootfs).toBe(true);
    expect(spec.HostConfig?.Privileged).toBeUndefined();
    // The agent reaches Brownie on its own network (spec §9.1), never through the host's gateway.
    expect(spec.HostConfig?.ExtraHosts).toBeUndefined();
    expect(JSON.stringify(spec)).not.toContain("host.docker.internal");
  }
});

test("/run/brownie is nosuid, nodev, noexec and root's 0755 in every mode", () => {
  for (const dockerInside of [
    "off",
    "on",
    "unavailable:no_sysbox",
    "unavailable:unknown",
  ] as const) {
    const opts = tmpfsOptions(containerSpec({ ...base, dockerInside }), "/run/brownie");
    expect(opts).toEqual(expect.arrayContaining(["rw", "nosuid", "nodev", "noexec", "mode=0755"]));
    expect(opts).not.toContain("exec");
    // No uid= or gid=: the tmpfs is root's, so only the root entrypoint writes its markers there.
    expect(opts.some((o) => o.startsWith("uid=") || o.startsWith("gid="))).toBe(false);
  }
});

test("/tmp allows exec and is nosuid, nodev", () => {
  for (const dockerInside of ["off", "on"] as const) {
    const opts = tmpfsOptions(containerSpec({ ...base, dockerInside }), "/tmp");
    expect(opts).toEqual(expect.arrayContaining(["rw", "nosuid", "nodev", "exec"]));
    expect(opts).not.toContain("noexec");
    expect(opts.some((o) => o.startsWith("size="))).toBe(true);
  }
});

test("Docker inside keeps no-new-privileges and has a writable root", () => {
  const spec = containerSpec({ ...base, dockerInside: "on" });
  expect(spec.HostConfig?.Runtime).toBe("sysbox-runc");
  expect(spec.HostConfig?.SecurityOpt).toEqual(["no-new-privileges:true"]);
  // Read-only, Sysbox mounts the cgroup tree read-only and inner containers can't start (check 6).
  expect(spec.HostConfig?.ReadonlyRootfs).toBe(false);
  // dockerd needs its (namespaced) capabilities; the root entrypoint drops to the agent with setpriv.
  expect(spec.HostConfig?.CapDrop).toBeUndefined();
  expect(spec.User).toBe("0:0");
  expect(spec.HostConfig?.Mounts?.map((m) => m.Target)).toContain("/var/lib/docker");
  expect(spec.HostConfig?.ExtraHosts).toBeUndefined();
  expect(spec.HostConfig?.Privileged).toBeUndefined();
});

test("a spec change changes the hash and recreates the container", async () => {
  const docker = new FakeDockerClient();
  docker.images.set("brownie-base:dev", { id: "sha256:img1", labels: {} });
  const mgr = new ContainerManager({
    docker,
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    imageLabels: testImageLabels,
    serverId: testServerId,
  });
  const agentId = "0123456789abcdef-agent";
  // A container made before the hardening: same inputs, the earlier options.
  const before = containerSpec(base);
  const { CapDrop: _c, ReadonlyRootfs: _r, ...earlierHost } = before.HostConfig ?? {};
  const earlier = {
    ...before,
    HostConfig: {
      ...earlierHost,
      Tmpfs: { "/run/brownie": "" },
      ExtraHosts: ["host.docker.internal:host-gateway"],
    },
  };
  expect(hashOf(earlier)).not.toBe(specHash(base));
  const old = await docker.create({
    name: names.container,
    ...earlier,
    Labels: {
      "io.brownie.server": TEST_SERVER_ID,
      "io.brownie.agent-id": agentId,
      "io.brownie.spec-hash": hashOf(earlier),
      "io.brownie.image-id": "sha256:img1",
    },
  });
  docker.calls = [];
  const r = await mgr.ensure({
    agentId,
    ref: "p3dh8vcn",
    image: "brownie-base:dev",
    names,
    drive: true,
  });
  expect(r.action).toBe("recreated");
  expect(docker.calls.find((c) => c.op === "remove")?.args[0]).toBe(old);
  const create = docker.calls.find((c) => c.op === "create")?.args[0] as ContainerCreateOptions;
  expect(create.HostConfig?.CapDrop).toEqual(["ALL"]);
  expect(create.HostConfig?.ReadonlyRootfs).toBe(true);
  expect(create.Labels?.["io.brownie.spec-hash"]).toBe(specHash(base));
});
