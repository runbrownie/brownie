import { describe, expect, it, test } from "vitest";
import {
  capabilityChanges,
  capabilityView,
  capabilityViewSchema,
  type Layer,
  resolveCapabilities,
} from "./capabilities.ts";

const layer = (source: Layer["source"], p: Partial<Layer> = {}): Layer => ({
  source,
  env: {},
  secrets: {},
  git: {},
  mcpServers: {},
  skills: [],
  projects: [],
  ...p,
});
const kit = (name: string, p: Partial<Layer> = {}) => layer({ kind: "kit", name }, p);

describe("resolveCapabilities", () => {
  const a = kit("a", { secrets: { GH_TOKEN: "key-a" } });
  const b = kit("b", { secrets: { GH_TOKEN: "key-b" } });

  it("last layer wins for a shared env name, in both orders", () => {
    const ab = resolveCapabilities([a, b]).env;
    expect(ab).toEqual([
      {
        key: "GH_TOKEN",
        value: { kind: "secret", key: "key-b" },
        source: { kind: "kit", name: "b" },
        overridden: [
          { source: { kind: "kit", name: "a" }, value: { kind: "secret", key: "key-a" } },
        ],
      },
    ]);
    const ba = resolveCapabilities([b, a]).env;
    expect(ba[0]?.value).toEqual({ kind: "secret", key: "key-a" });
    expect(ba[0]?.overridden[0]?.source).toEqual({ kind: "kit", name: "b" });
  });

  it("a literal beats a secret and the loser is the secret", () => {
    const own = layer({ kind: "own" }, { env: { GH_TOKEN: "x" } });
    const [e] = resolveCapabilities([a, own]).env;
    expect(e?.value).toEqual({ kind: "literal", value: "x" });
    expect(e?.source).toEqual({ kind: "own" });
    expect(e?.overridden).toEqual([
      { source: { kind: "kit", name: "a" }, value: { kind: "secret", key: "key-a" } },
    ]);
  });

  it("a value in the default layer can be overridden", () => {
    const d = layer({ kind: "default" }, { env: { GH_TOKEN: "d" } });
    const [e] = resolveCapabilities([d, a]).env;
    expect(e?.value).toEqual({ kind: "secret", key: "key-a" });
    expect(e?.overridden).toEqual([
      { source: { kind: "default" }, value: { kind: "literal", value: "d" } },
    ]);
  });

  it("within one layer secrets come after env (defensive; validated elsewhere)", () => {
    const l = kit("l", { env: { A: "1" }, secrets: { A: "k" } });
    const [e] = resolveCapabilities([l]).env;
    expect(e?.value).toEqual({ kind: "secret", key: "k" });
  });

  it("replaces an MCP entry whole, with no deep merge", () => {
    const x = kit("x", { mcpServers: { s: { command: "a", args: ["1"], env: { K: "1" } } } });
    const y = kit("y", { mcpServers: { s: { command: "b" } } });
    const [e] = resolveCapabilities([x, y]).mcpServers;
    expect(e?.value).toEqual({ command: "b" });
    expect(e?.overridden).toHaveLength(1);
  });

  it("a bundled gh in kit 2 overrides a Library gh in kit 1", () => {
    const k1 = kit("k1", { skills: [{ name: "gh", kind: "library", dir: "lib/gh" }] });
    const k2 = kit("k2", { skills: [{ name: "gh", kind: "bundled" }] });
    const [s] = resolveCapabilities([k1, k2]).skills;
    expect(s?.value).toEqual({ kind: "bundled" });
    expect(s?.source).toEqual({ kind: "kit", name: "k2" });
    expect(s?.overridden).toEqual([
      { source: { kind: "kit", name: "k1" }, value: { kind: "library", dir: "lib/gh" } },
    ]);
  });

  it("unions projects; a duplicate lists the earlier layer as overridden", () => {
    const k1 = kit("k1", { projects: ["p", "q"] });
    const own = layer({ kind: "own" }, { projects: ["p"] });
    const r = resolveCapabilities([k1, own]).projects;
    expect(r.map((e) => [e.key, e.source.kind])).toEqual([
      ["q", "kit"],
      ["p", "own"],
    ]);
    expect(r[1]?.overridden).toEqual([{ source: { kind: "kit", name: "k1" }, value: true }]);
  });

  it("orders by the winner's layer, then key; default first", () => {
    const d = layer({ kind: "default" }, { env: { Z: "1" } });
    const k = kit("k", { env: { A: "1", B: "1" } });
    const own = layer({ kind: "own" }, { env: { C: "1" } });
    expect(resolveCapabilities([d, k, own]).env.map((e) => e.key)).toEqual(["Z", "A", "B", "C"]);
  });
});

describe("capabilityChanges", () => {
  it("names only: the reorder changes GH_TOKEN", () => {
    const a = kit("a", { secrets: { GH_TOKEN: "key-a" }, env: { SAME: "1" } });
    const b = kit("b", { secrets: { GH_TOKEN: "key-b" } });
    expect(capabilityChanges(resolveCapabilities([a, b]), resolveCapabilities([b, a]))).toEqual([
      "GH_TOKEN",
    ]);
  });

  it("includes added and removed keys, sorted, across kinds, without values", () => {
    const before = resolveCapabilities([kit("a", { env: { B: "secret-v" }, projects: ["p"] })]);
    const after = resolveCapabilities([
      kit("a", {
        env: { B: "other-v" },
        mcpServers: { m: { c: 1 } },
        skills: [{ name: "s", kind: "bundled" }],
      }),
    ]);
    const out = capabilityChanges(before, after);
    expect(out).toEqual(["B", "m", "p", "s"]);
    expect(out).not.toContain("secret-v");
    expect(out).not.toContain("other-v");
  });

  it("is empty when nothing changed, even if a loser changed", () => {
    const x = resolveCapabilities([kit("a", { env: { A: "1" } }), kit("b", { env: { A: "2" } })]);
    const y = resolveCapabilities([kit("c", { env: { A: "9" } }), kit("b", { env: { A: "2" } })]);
    expect(capabilityChanges(x, y)).toEqual([]);
  });

  it("ignores a source-only change: equal values, reordered", () => {
    const a = kit("a", { env: { A: "1" }, secrets: { S: "k" } });
    const b = kit("b", { env: { A: "1" }, secrets: { S: "k" } });
    expect(capabilityChanges(resolveCapabilities([a, b]), resolveCapabilities([b, a]))).toEqual([]);
  });

  it("ignores a project duplicated across kits when reordered", () => {
    const a = kit("a", { projects: ["p"] });
    const b = kit("b", { projects: ["p"] });
    expect(capabilityChanges(resolveCapabilities([a, b]), resolveCapabilities([b, a]))).toEqual([]);
  });

  it("adding a kit that merely duplicates an existing project changes nothing", () => {
    const a = kit("a", { projects: ["p"] });
    const b = kit("b", { projects: ["p"] });
    expect(capabilityChanges(resolveCapabilities([a]), resolveCapabilities([a, b]))).toEqual([]);
  });
});

test("capabilityView: secrets by key and display name (missing marked), MCP summarised with env names only, no skill dirs", () => {
  const caps = resolveCapabilities([
    {
      source: { kind: "kit", name: "github" },
      env: {},
      secrets: { GH_TOKEN: "personal-token" },
      git: {},
      mcpServers: { gh: { command: "gh-mcp", args: ["serve"], env: { TOKEN: "LITERAL-VALUE" } } },
      skills: [{ name: "rel", kind: "bundled", dir: "/host/kits/github/skills/rel" }],
      projects: ["app"],
    },
    {
      source: { kind: "own" },
      env: { GH_TOKEN: "plain" },
      secrets: { NOPE: "no-such-key" },
      git: {},
      mcpServers: {},
      skills: [],
      projects: [],
    },
  ]);
  const v = capabilityView(
    caps,
    [{ name: "github", source: { kind: "kit", name: "github" } }],
    new Map([["personal-token", "Personal"]]),
  );
  expect(v.env).toEqual([
    {
      key: "GH_TOKEN",
      value: { kind: "literal", value: "plain" },
      source: { kind: "own" },
      overridden: [
        {
          source: { kind: "kit", name: "github" },
          value: { kind: "secret", key: "personal-token", displayName: "Personal" },
        },
      ],
    },
    {
      key: "NOPE",
      value: { kind: "secret", key: "no-such-key", displayName: null },
      source: { kind: "own" },
      overridden: [],
      missing: "secret",
    },
  ]);
  expect(v.mcpServers[0]?.value).toEqual({
    command: "gh-mcp",
    args: ["serve"],
    envNames: ["TOKEN"],
  });
  expect(v.skills[0]?.value).toEqual({ kind: "bundled" });
  expect(JSON.stringify(v)).not.toContain("LITERAL-VALUE");
  expect(JSON.stringify(v)).not.toContain("/host/");
  expect(capabilityViewSchema.parse(v)).toEqual(v);
});
