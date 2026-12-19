import { expect, test } from "vitest";
import type { ContainerCreateOptions } from "../runtime/docker/client.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { runThrowaway } from "./throwaway.ts";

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
  // A fixed PATH of system folders, never the image's.
  expect(opts.Env).toContain("PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
  expect(opts.Cmd?.[0]).toBe("/bin/sh");
});

test("a throwaway that runs past its time is reported as a timeout", async () => {
  const docker = new FakeDockerClient();
  docker.helperRun = () => ({ delayMs: 50, code: 0, stdout: "late" });
  const r = await runThrowaway(docker, {
    image: "brownie-base:test",
    cmd: ["/usr/bin/true"],
    timeoutMs: 10,
  });
  expect(r).toBe("timeout");
});
