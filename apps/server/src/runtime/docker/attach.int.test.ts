import { randomBytes } from "node:crypto";
import Docker from "dockerode";
import { afterAll, describe, expect, test } from "vitest";
import { runThrowaway } from "../../harnesses/throwaway.ts";
import { dockerodeClient } from "./client.ts";

/**
 * `runAttached` against a real daemon: stdin in, stdout and stderr apart, the exit code, a file read while it runs,
 * and an abort that kills it; and a throwaway of the base image (`BROWNIE_TEST_BASE_IMAGE`, default `brownie-base:test`)
 * handing back a file after its exit and after a timeout. Gated: `BROWNIE_DOCKER_TESTS=1`. The image is `BROWNIE_TEST_SMALL_IMAGE` (default the
 * official busybox), present already (never pulled here). Its containers are named `<BROWNIE_CONTAINER_PREFIX>-attach-…`
 * (default prefix `bwn-int`) and removed by exact name in `afterAll`.
 */

const enabled = process.env.BROWNIE_DOCKER_TESTS === "1";
const IMAGE =
  process.env.BROWNIE_TEST_SMALL_IMAGE ?? "public.ecr.aws/docker/library/busybox:latest";
const PREFIX = process.env.BROWNIE_CONTAINER_PREFIX ?? "bwn-int";
const BASE_IMAGE = process.env.BROWNIE_TEST_BASE_IMAGE ?? "brownie-base:test";
const names: string[] = [];
const docker = dockerodeClient(new Docker());

/** The throwaway hardening, on a small image: the agent user, no capabilities, a read-only root, a tmpfs. */
const hardened = (cmd: string[]) => {
  const name = `${PREFIX}-attach-${randomBytes(4).toString("hex")}`;
  names.push(name);
  return {
    name,
    Image: IMAGE,
    Cmd: cmd,
    User: "1000:1000",
    Env: ["PATH=/usr/sbin:/usr/bin:/sbin:/bin"],
    HostConfig: {
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      ReadonlyRootfs: true,
      NetworkMode: "none",
      Tmpfs: { "/run/t": "rw,nosuid,nodev,size=1m,mode=0700,uid=1000,gid=1000" },
      LogConfig: { Type: "none", Config: {} },
    },
  };
};

const text = async (r: AsyncIterable<Buffer | string>) => {
  let s = "";
  for await (const c of r) s += c.toString();
  return s;
};

describe.skipIf(!enabled)("runAttached (real Docker)", () => {
  afterAll(async () => {
    for (const name of names) {
      const c = await docker.findContainer(name).catch(() => undefined);
      if (c) await docker.remove(c.id, { force: true }).catch(() => {});
    }
  }, 60_000);

  test("streams stdin in and stdout and stderr out apart, then the exit code", async () => {
    const run = await docker.runAttached(
      hardened(["/bin/sh", "-c", 'read l; echo "got $l"; echo oops >&2; exit 4']),
    );
    const out = text(run.stdout);
    const err = text(run.stderr);
    run.stdin.write("hello\n");
    run.closeStdin();
    expect(await run.exit).toBe(4);
    expect(await out).toBe("got hello\n");
    expect(await err).toBe("oops\n");
    await docker.remove(run.id, { force: true });
    expect(await docker.findContainer(names.at(-1) ?? "")).toBeUndefined();
  }, 60_000);

  test("a file it wrote is read while it runs, and an abort kills it", async () => {
    const ac = new AbortController();
    const run = await docker.runAttached(
      hardened(["/bin/sh", "-c", "echo secret > /run/t/f; echo ready; exec /bin/sleep 600"]),
      { signal: ac.signal },
    );
    run.closeStdin();
    const reader = run.stdout[Symbol.asyncIterator]();
    expect(String((await reader.next()).value)).toBe("ready\n");
    const r = await docker.execRun(run.id, {
      cmd: ["/bin/cat", "/run/t/f"],
      user: "1000:1000",
      env: ["PATH=/usr/sbin:/usr/bin:/sbin:/bin"],
    });
    expect(r).toEqual({ code: 0, stdout: "secret\n" });
    ac.abort();
    expect(await run.exit).toBe(137);
    await docker.remove(run.id, { force: true });
  }, 60_000);

  const named = () => {
    const name = `${PREFIX}-attach-${randomBytes(4).toString("hex")}`;
    names.push(name);
    return name;
  };

  test("a throwaway of the base image hands back a file it wrote, after its exit", async () => {
    const r = await runThrowaway(docker, {
      name: named(),
      image: BASE_IMAGE,
      serverId: "00000000-0000-4000-8000-000000000000",
      cmd: ["/bin/sh", "-c", '/usr/bin/cat > "$HOME/auth.json"; echo out'],
      stdin: "refreshed\n",
      timeoutMs: 30_000,
      network: "none",
      files: ["/run/throwaway/auth.json"],
    });
    expect(r.result).toEqual({ code: 0, stdout: "out\n" });
    expect(r.files.get("/run/throwaway/auth.json")?.toString()).toBe("refreshed\n");
    expect(await docker.findContainer(names.at(-1) ?? "")).toBeUndefined();
  }, 60_000);

  test("a throwaway of the base image that times out still hands back the file", async () => {
    const r = await runThrowaway(docker, {
      name: named(),
      image: BASE_IMAGE,
      serverId: "00000000-0000-4000-8000-000000000000",
      cmd: ["/bin/sh", "-c", '/usr/bin/cat > "$HOME/auth.json"; exec /usr/bin/sleep 600'],
      stdin: "refreshed\n",
      timeoutMs: 3_000,
      network: "none",
      files: ["/run/throwaway/auth.json"],
    });
    expect(r.result).toBe("timeout");
    expect(r.files.get("/run/throwaway/auth.json")?.toString()).toBe("refreshed\n");
    expect(await docker.findContainer(names.at(-1) ?? "")).toBeUndefined();
  }, 60_000);
});
