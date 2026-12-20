import { expect, test } from "vitest";
import type { ContainerCreateOptions } from "../runtime/docker/client.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { runThrowaway, sweepThrowaways, THROWAWAY_KEEP_SCRIPT } from "./throwaway.ts";

const SECRET = '{"tokens":{"refresh_token":"rt-FAKE-secret"}}';

test("throwaway containers run hardened with no drive", async () => {
  const docker = new FakeDockerClient();
  let input: string | undefined;
  docker.helperRun = (_opts, stdin) => {
    input = stdin;
    return { code: 0, stdout: "done\n" };
  };
  const r = await runThrowaway(docker, {
    image: "brownie-base:test",
    serverId: "server-1",
    cmd: ["/bin/sh", "-c", "/usr/bin/cat", "sh"],
    env: ["CODEX_HOME=/run/throwaway"],
    stdin: SECRET,
    timeoutMs: 5_000,
  });
  expect(r).toEqual({ code: 0, stdout: "done\n" });
  // The input reaches the process on stdin, never in the create options (an inspect would show them).
  expect(input).toBe(SECRET);
  const opts = docker.calls.find((c) => c.op === "runToExit")?.args[0] as ContainerCreateOptions;
  expect(JSON.stringify(opts)).not.toContain("rt-FAKE-secret");
  expect(opts.User).toBe("1000:1000");
  const host = opts.HostConfig ?? {};
  expect(host.CapDrop).toEqual(["ALL"]);
  expect(host.CapAdd).toBeUndefined();
  expect(host.SecurityOpt).toContain("no-new-privileges:true");
  expect(host.ReadonlyRootfs).toBe(true);
  expect(host.Privileged).toBeFalsy();
  // No drive: nothing bound or mounted, and Docker's default bridge, never the drive's network.
  expect(host.Binds ?? []).toEqual([]);
  expect(host.Mounts ?? []).toEqual([]);
  expect(opts.Volumes ?? {}).toEqual({});
  expect(host.NetworkMode).toBe("bridge");
  expect(opts.NetworkingConfig).toBeUndefined();
  expect(Object.keys(host.Tmpfs ?? {})).toEqual(["/run/throwaway"]);
  // A fixed PATH, never the image's: the image's root-owned mise shims (Node for `bwn`), then system folders.
  expect(opts.Env).toContain(
    "PATH=/usr/local/share/mise/shims:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  );
  expect(opts.Cmd?.[0]).toBe("/bin/sh");
  // Its output (a refreshed account file) is never kept by Docker: no logs, read from the attach stream.
  expect(host.LogConfig).toEqual({ Type: "none", Config: {} });
  expect(opts.Labels).toEqual({ "io.brownie.throwaway": "1", "io.brownie.server": "server-1" });
});

test("a throwaway that names files hands them back after its exit, read before its removal", async () => {
  const docker = new FakeDockerClient();
  docker.helperRun = () => ({
    code: 3,
    stdout: "answer",
    files: { "/run/throwaway/auth.json": "refreshed\n" },
  });
  const r = await runThrowaway(docker, {
    image: "brownie-base:test",
    serverId: "server-1",
    cmd: ["/bin/sh", "-c", "/usr/bin/true"],
    stdin: SECRET,
    timeoutMs: 5_000,
    files: ["/run/throwaway/auth.json", "/run/throwaway/missing"],
  });
  expect(r.result).toEqual({ code: 3, stdout: "answer" });
  expect([...r.files]).toEqual([["/run/throwaway/auth.json", Buffer.from("refreshed\n")]]);
  // The command runs after the keeper script and its mark; the files are read as the agent, then it is removed.
  const opts = docker.calls.find((c) => c.op === "runAttached")?.args[0] as ContainerCreateOptions;
  expect(opts.Cmd?.slice(0, 3)).toEqual(["/bin/sh", "-c", THROWAWAY_KEEP_SCRIPT]);
  expect(opts.Cmd?.[4]).toMatch(/^--brownie-done-[0-9a-f]{16}--$/);
  expect(opts.Cmd?.slice(5)).toEqual(["/bin/sh", "-c", "/usr/bin/true"]);
  expect(opts.User).toBe("1000:1000");
  expect(opts.HostConfig?.CapDrop).toEqual(["ALL"]);
  expect(JSON.stringify(opts)).not.toContain("rt-FAKE-secret");
  const cat = docker.calls.find((c) => c.op === "execRun")?.args[1];
  expect(cat).toEqual({
    cmd: ["/bin/cat", "/run/throwaway/auth.json"],
    user: "1000:1000",
    env: ["PATH=/usr/local/share/mise/shims:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"],
  });
  expect(docker.ops().at(-1)).toBe("remove");
  expect(docker.containers.size).toBe(0);
});

test("a throwaway that names files finds its exit in output that comes a byte at a time", async () => {
  // Every character and the mark split across chunks, a multi-byte character included.
  const docker = new FakeDockerClient();
  docker.helperRun = () => ({ code: 7, stdout: "héllo wörld\nline two", chunkBytes: 1 });
  const r = await runThrowaway(docker, {
    image: "brownie-base:test",
    serverId: "server-1",
    cmd: ["/usr/bin/true"],
    timeoutMs: 5_000,
    files: ["/run/throwaway/auth.json"],
  });
  expect(r.result).toEqual({ code: 7, stdout: "héllo wörld\nline two" });
});

test("a throwaway that names files and times out still hands them back", async () => {
  const docker = new FakeDockerClient();
  docker.helperRun = () => ({ delayMs: 60_000, files: { "/run/throwaway/auth.json": "new" } });
  const r = await runThrowaway(docker, {
    image: "brownie-base:test",
    serverId: "server-1",
    cmd: ["/usr/bin/true"],
    timeoutMs: 20,
    files: ["/run/throwaway/auth.json"],
  });
  expect(r.result).toBe("timeout");
  expect(r.files.get("/run/throwaway/auth.json")?.toString()).toBe("new");
  expect(docker.containers.size).toBe(0);
});

test("a throwaway that runs past its time is reported as a timeout", async () => {
  const docker = new FakeDockerClient();
  docker.helperRun = () => ({ delayMs: 50, code: 0, stdout: "late" });
  const r = await runThrowaway(docker, {
    image: "brownie-base:test",
    serverId: "server-1",
    cmd: ["/usr/bin/true"],
    timeoutMs: 10,
  });
  expect(r).toBe("timeout");
});

test("the boot sweep removes this server's leftover throwaways and nothing else", async () => {
  const docker = new FakeDockerClient();
  const put = (name: string, labels: Record<string, string>) =>
    docker.containers.set(name, { id: name, name, running: true, labels, opts: { name } });
  put("ours", { "io.brownie.throwaway": "1", "io.brownie.server": "server-1" });
  put("theirs", { "io.brownie.throwaway": "1", "io.brownie.server": "server-2" });
  put("agent", { "io.brownie.server": "server-1", "io.brownie.agent-id": "a1" });
  const warned: string[] = [];

  await sweepThrowaways(docker, "server-1", { warn: (_o, msg) => void warned.push(msg) });

  expect([...docker.containers.keys()].sort()).toEqual(["agent", "theirs"]);
  expect(warned).toEqual([]);
});

test("the boot sweep logs an unreachable Docker and never throws", async () => {
  const docker = new FakeDockerClient();
  docker.listByLabel = async () => {
    throw Object.assign(new Error("connect ENOENT"), { code: "ENOENT" });
  };
  const warned: string[] = [];
  await sweepThrowaways(docker, "server-1", { warn: (_o, msg) => void warned.push(msg) });
  expect(warned).toEqual(["listing leftover throwaway containers failed"]);
});
