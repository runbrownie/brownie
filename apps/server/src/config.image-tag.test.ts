import { describe, expect, test, vi } from "vitest";

// A release build: the bundle was made at v0.0.3, so its own images default to :0.0.3.
vi.mock("./version.ts", () => ({ BROWNIE_VERSION: "0.0.3", BROWNIE_IMAGE_TAG: "0.0.3" }));

const { loadConfig } = await import("./config.ts");

const ok = { DATABASE_URL: "postgres://u:p@localhost:5432/db", BROWNIE_SECRET_KEY: "x".repeat(32) };

describe("BROWNIE_IMAGE_TAG", () => {
  test("unset: the build's tag makes both default images", () => {
    const c = loadConfig(ok);
    expect(c.imageTag).toBe("0.0.3");
    expect(c.defaultImage).toBe("ghcr.io/runbrownie/brownie/base:0.0.3");
    expect(c.browserImage).toBe("ghcr.io/runbrownie/brownie/browser:0.0.3");
    expect(c.relayImage).toBe("ghcr.io/runbrownie/brownie/relay:0.0.3");
  });

  test("main: a release build tracks the :main images", () => {
    const c = loadConfig({ ...ok, BROWNIE_IMAGE_TAG: "main" });
    expect(c.imageTag).toBe("main");
    expect(c.defaultImage).toBe("ghcr.io/runbrownie/brownie/base:main");
    expect(c.browserImage).toBe("ghcr.io/runbrownie/brownie/browser:main");
  });

  test("an explicit image wins over the tag, each on its own", () => {
    const c = loadConfig({
      ...ok,
      BROWNIE_IMAGE_TAG: "main",
      BROWNIE_DEFAULT_IMAGE: "ghcr.io/acme/agent:7",
    });
    expect(c.defaultImage).toBe("ghcr.io/acme/agent:7");
    expect(c.browserImage).toBe("ghcr.io/runbrownie/brownie/browser:main");
    expect(
      loadConfig({ ...ok, BROWNIE_BROWSER_IMAGE: "ghcr.io/acme/browser:2" }).browserImage,
    ).toBe("ghcr.io/acme/browser:2");
  });

  test("a value that isn't a Docker tag is a config error (an empty one is unset)", () => {
    for (const bad of ["-main", ".x", "a/b", "v0.0.3:x", "a b", "x".repeat(129)])
      expect(() => loadConfig({ ...ok, BROWNIE_IMAGE_TAG: bad }), bad).toThrow(/BROWNIE_IMAGE_TAG/);
    expect(loadConfig({ ...ok, BROWNIE_IMAGE_TAG: "0.0.2" }).imageTag).toBe("0.0.2");
  });
});
