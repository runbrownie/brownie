import { describe, expect, it } from "vitest";
import { findAgyCustomization } from "./repo-check.ts";

/** A tree of files (`/a/b.json`) and folders (`/a/b/`, written with a trailing slash), as the check's fs. */
function tree(entries: string[], links: string[] = []) {
  const linkSet = new Set(links);
  const files = new Set(entries.filter((e) => !e.endsWith("/")));
  const dirs = new Set<string>();
  for (const e of entries) {
    const parts = e.split("/").filter(Boolean);
    const n = e.endsWith("/") ? parts.length : parts.length - 1;
    for (let i = 1; i <= n; i++) dirs.add(`/${parts.slice(0, i).join("/")}`);
  }
  return {
    exists: async (p: string) => files.has(p) || dirs.has(p) || linkSet.has(p),
    isDir: async (p: string) => dirs.has(p),
    isLink: async (p: string) => linkSet.has(p),
  };
}

describe("findAgyCustomization", () => {
  it("cwd/.agents/hooks.json refuses with hooks", async () => {
    const fs = tree(["/repo/.git/", "/repo/pkg/.agents/hooks.json"]);
    expect(await findAgyCustomization("/repo/pkg", fs)).toEqual({
      path: ".agents/hooks.json",
      adds: "hooks",
    });
  });

  it("repo/.agent/mcp_config.json above cwd refuses with MCP servers", async () => {
    const fs = tree(["/repo/.git/", "/repo/.agent/mcp_config.json", "/repo/pkg/src/x.ts"]);
    expect(await findAgyCustomization("/repo/pkg/src", fs)).toEqual({
      path: ".agent/mcp_config.json",
      adds: "MCP servers",
    });
  });

  it("finds agents/, plugins/ and the _agents spellings, and .gemini/config.json", async () => {
    expect(await findAgyCustomization("/r", tree(["/r/_agents/agents/"]))).toEqual({
      path: "_agents/agents",
      adds: "agents",
    });
    expect(await findAgyCustomization("/r", tree(["/r/_agent/plugins/"]))).toEqual({
      path: "_agent/plugins",
      adds: "plugins",
    });
    expect(await findAgyCustomization("/r", tree(["/r/.gemini/config.json"]))).toEqual({
      path: ".gemini/config.json",
      adds: "environment variables",
    });
  });

  it("a hooks.json above the repo root is ignored", async () => {
    const fs = tree(["/top/.agents/hooks.json", "/top/repo/.git/", "/top/repo/pkg/x"]);
    expect(await findAgyCustomization("/top/repo/pkg", fs)).toBeUndefined();
  });

  it("no repo: only cwd is checked", async () => {
    const fs = tree(["/top/.agents/hooks.json", "/top/work/x"]);
    expect(await findAgyCustomization("/top/work", fs)).toBeUndefined();
    const own = tree(["/top/work/.agents/plugins/"]);
    expect((await findAgyCustomization("/top/work", own))?.adds).toBe("plugins");
  });

  it("a hit between cwd and the repo root is relative to the root", async () => {
    const fs = tree(["/repo/.git/", "/repo/a/.agents/hooks.json", "/repo/a/b/x"]);
    expect((await findAgyCustomization("/repo/a/b", fs))?.path).toBe("a/.agents/hooks.json");
  });

  it("a colocated .jj with .git stops at that folder, a lone .jj is a root", async () => {
    const co = tree(["/top/.agents/hooks.json", "/top/r/.jj/", "/top/r/.git/", "/top/r/p/x"]);
    expect(await findAgyCustomization("/top/r/p", co)).toBeUndefined();
    const fs = tree(["/top/.agents/hooks.json", "/top/r/.jj/", "/top/r/p/x"]);
    expect(await findAgyCustomization("/top/r/p", fs)).toBeUndefined();
  });

  it("a lone .jj root still checks the folders between cwd and it", async () => {
    const fs = tree(["/top/r/.jj/", "/top/r/a/.agents/hooks.json", "/top/r/a/b/x"]);
    expect((await findAgyCustomization("/top/r/a/b", fs))?.path).toBe("a/.agents/hooks.json");
  });

  it("a hooks file above a lone .jj root is ignored", async () => {
    const fs = tree(["/top/.agents/hooks.json", "/top/r/.jj/", "/top/r/p/x"]);
    expect(await findAgyCustomization("/top/r/p", fs)).toBeUndefined();
  });

  it("a link named agents/ or plugins/ counts as a hit", async () => {
    const fs = tree(["/r/.git/"], ["/r/.agents/agents", "/r/_agent/plugins"]);
    expect(await findAgyCustomization("/r", fs)).toEqual({
      path: ".agents/agents",
      adds: "agents",
    });
    const p = tree(["/r/.git/"], ["/r/_agent/plugins"]);
    expect((await findAgyCustomization("/r", p))?.adds).toBe("plugins");
  });

  it("rules/, skills/, AGENTS.md and GEMINI.md are allowed", async () => {
    const fs = tree([
      "/r/.git/",
      "/r/.agents/rules/",
      "/r/.agents/skills/",
      "/r/AGENTS.md",
      "/r/GEMINI.md",
    ]);
    expect(await findAgyCustomization("/r", fs)).toBeUndefined();
  });

  it("the message is the CPO copy with the relative path", async () => {
    const { agyCustomizationMessage } = await import("./repo-check.ts");
    expect(agyCustomizationMessage({ path: ".agents/hooks.json", adds: "hooks" })).toBe(
      "Antigravity won't start: the workspace has .agents/hooks.json, which would add hooks Brownie doesn't control. Remove it, then Restart.",
    );
  });
});
