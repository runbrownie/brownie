import { describe, expect, test, vi } from "vitest";
import { browserSupport } from "./support.ts";

const docker = (rootless: boolean) => ({
  info: vi.fn(async () => ({ rootless, runtimes: [], rootDir: "/var/lib/docker" })),
});

describe("browserSupport", () => {
  test.each([
    ["rootless Docker", true, "rootless"],
    ["a rootful Docker", false, undefined],
  ] as const)("%s", async (_n, rootless, reason) => {
    const r = await browserSupport({ docker: docker(rootless), uid: 1000 });
    expect(r).toEqual(reason ? { ok: false, reason } : { ok: true });
  });

  test("uid 0 is root, checked before Docker is asked", async () => {
    const d = docker(false);
    expect(await browserSupport({ docker: d, uid: 0 })).toEqual({ ok: false, reason: "root" });
    expect(d.info).not.toHaveBeenCalled();
  });
});
