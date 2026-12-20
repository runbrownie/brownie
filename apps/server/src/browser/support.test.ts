import { describe, expect, test, vi } from "vitest";
import { browserSupport } from "./support.ts";

const docker = (rootless: boolean) => ({
  info: vi.fn(async () => ({ rootless, runtimes: [], rootDir: "/var/lib/docker" })),
});

describe("browserSupport", () => {
  test.each([
    ["rootless Docker", true, {}, 1000, "rootless"],
    ["tcp DOCKER_HOST", false, { DOCKER_HOST: "tcp://h:2375" }, 1000, "remote"],
    ["ssh DOCKER_HOST", false, { DOCKER_HOST: "ssh://u@h" }, 1000, "remote"],
    ["a unix socket", false, { DOCKER_HOST: "unix:///var/run/docker.sock" }, 1000, undefined],
    ["a named pipe", false, { DOCKER_HOST: "npipe:////./pipe/docker_engine" }, 1000, undefined],
    ["DOCKER_HOST unset", false, {}, 1000, undefined],
  ] as const)("%s", async (_n, rootless, env, uid, reason) => {
    const r = await browserSupport({ docker: docker(rootless), env, uid });
    expect(r).toEqual(reason ? { ok: false, reason } : { ok: true });
  });

  test("uid 0 is root, checked before Docker is asked", async () => {
    const d = docker(false);
    expect(await browserSupport({ docker: d, env: {}, uid: 0 })).toEqual({
      ok: false,
      reason: "root",
    });
    expect(d.info).not.toHaveBeenCalled();
  });
});
