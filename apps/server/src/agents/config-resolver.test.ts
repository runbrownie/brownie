import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { capabilityChanges, describeChanges } from "@brownie/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { fakeKits } from "../kits/testing/fake-kits.ts";
import { skillDirsInUse } from "../library/library-sweep.ts";
import type { AgentRecord } from "../principals/principal-store.ts";
import { createTestDb } from "../test/helpers.ts";
import { ConfigResolver, effectiveHash } from "./config-resolver.ts";
import type { AgentConfigStore } from "./config-store.ts";
import { AgentStartError } from "./errors.ts";
import { testConfigStore } from "./testing/config-agents.ts";

let t: Awaited<ReturnType<typeof createTestDb>>;
let home: string;
let store: AgentConfigStore;
let warm: number;

const library = {
  resolveSkill: async (name: string) =>
    name === "tdd"
      ? { ok: true as const, name, dir: "/x/tdd", ref: "github:abc" }
      : { ok: false as const, reason: "not_added" as const },
};
const resolver = (kits = fakeKits()) =>
  new ConfigResolver({
    configs: store,
    library,
    kits,
    serverImage: "img:1",
    warmWindowMinutes: () => warm,
  });
const SESSION_PARENT = "boss";
const sessionResolver = (kits = fakeKits()) =>
  new ConfigResolver({
    configs: store,
    library,
    kits,
    serverImage: "img:1",
    warmWindowMinutes: () => warm,
    parentOf: async (b) => (b.reportsTo === SESSION_PARENT ? rec(SESSION_PARENT) : undefined),
  });
const rec = (ref: string, over: Partial<AgentRecord> = {}) =>
  ({ id: ref, ref, handle: ref, kind: "persistent", ...over }) as AgentRecord;

/** An agent whose principal id is its ref (as `rec` names it), with these documents. */
const create = async (
  ref: string,
  ...rest: Parameters<AgentConfigStore["create"]> extends [unknown, ...infer R] ? R : never
) => {
  await t.db
    .insert(schema.principals)
    .values({ id: ref, kind: "agent", handle: ref, ref })
    .onConflictDoNothing();
  await store.create({ id: ref, ref }, ...rest);
};

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t.close());
beforeEach(async () => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "cfg-res-")));
  store = testConfigStore(t.db, home);
  await t.sql`delete from config_documents`;
  warm = 70;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("ConfigResolver.effective", () => {
  test("an agent with no model or effort resolves with neither set", async () => {
    await create("ana", {
      "agent.yaml": "harness: claude\nrunner: this-machine-docker\ncredential: team\n",
    });
    const e = await resolver().effective(rec("ana"));
    expect(e.config.model).toBeUndefined();
    expect(e.config.effort).toBeUndefined();
    expect(e.doc.yaml).not.toHaveProperty("model");
    expect(e.doc.yaml).not.toHaveProperty("effort");
  });

  test("an unset image resolves to the server image", async () => {
    await create("ana", {
      "agent.yaml": "harness: claude\nrunner: this-machine-docker\ncredential: team\n",
    });
    const e = await resolver().effective(rec("ana"));
    expect(e.config.image).toBe("img:1");
    expect(e.doc.yaml).toMatchObject({ image: "img:1" });
    expect(e.sources.image).toBe("default");
  });

  test("an unset warm window follows the team setting live", async () => {
    await create("ana", {
      "agent.yaml": "harness: claude\nrunner: this-machine-docker\ncredential: team\n",
    });
    await create("bo", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nwarm_window_minutes: 5\n",
    });
    const r = resolver();
    const one = await r.effective(rec("ana"));
    expect(one.config.warmWindowMinutes).toBe(70);
    expect(one.doc.yaml).toMatchObject({ warm_window_minutes: 70 });
    expect(one.sources.warmWindowMinutes).toBe("default");
    warm = 90;
    const two = await r.effective(rec("ana"));
    expect(two.config.warmWindowMinutes).toBe(90);
    expect(two.sources.warmWindowMinutes).toBe("default");
    const own = await r.effective(rec("bo"));
    expect(own.config.warmWindowMinutes).toBe(5);
    expect(own.sources.warmWindowMinutes).toBe("agent");
  });

  test("an agent's own model wins", async () => {
    await create("ana", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nmodel: haiku\n",
    });
    const e = await resolver().effective(rec("ana"));
    expect(e.config.model).toBe("haiku");
    expect(e.doc.yaml).toMatchObject({ model: "haiku" });
  });

  test("an invalid agent.yaml throws the invalid-config message", async () => {
    await create("ana", { "agent.yaml": "runtime: [x" });
    const err = await resolver()
      .effective(rec("ana"))
      .catch((e) => e);
    expect(err).toBeInstanceOf(AgentStartError);
    expect(err.message).toBe("The configuration of @ana is invalid. Fix it in Configure.");
    expect(err.fix).toBe("config");
  });

  test.each(["LD_PRELOAD", "BROWNIE_URL", "ANTHROPIC_API_KEY", "PATH"])(
    "a hand-edited yaml env naming %s throws the invalid-config message",
    async (name) => {
      await create("ana", {
        "agent.yaml": `harness: claude\nrunner: this-machine-host\nenv:\n  ${name}: x\n`,
      });
      const err = await resolver()
        .effective(rec("ana"))
        .catch((e) => e);
      expect(err).toBeInstanceOf(AgentStartError);
      expect(err.message).toBe("The configuration of @ana is invalid. Fix it in Configure.");
      expect(err.fix).toBe("config");
    },
  );

  test("a spawned agent without a credential of its own takes its spawner's, and its spawner's projects", async () => {
    await create("boss", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: boss-cred\nprojects: [p1]\n",
    });
    await create("kid", {
      "agent.yaml": "harness: claude\nrunner: this-machine-docker\nprojects: [p2]\n",
    });
    const boss = rec("boss");
    const e = await resolver().effective(rec("kid", { kind: "ephemeral" }), boss);
    expect(e.config.credential).toBe("boss-cred");
    expect(e.config.projects).toEqual(["p1"]);
  });

  test("a spawned agent whose yaml names a credential keeps it (spec §9.4), and still takes its spawner's projects", async () => {
    await create("boss", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: boss-cred\nprojects: [p1]\n",
    });
    await create("kid", {
      "agent.yaml":
        "harness: codex\nrunner: this-machine-docker\ncredential: own\nprojects: [p2]\n",
    });
    const e = await resolver().effective(rec("kid", { kind: "ephemeral" }), rec("boss"));
    expect(e.config.credential).toBe("own");
    expect(e.config.projects).toEqual(["p1"]);
  });

  test("a spawned agent of another harness with no credential of its own fails with the no-credential copy", async () => {
    await create("boss", {
      "agent.yaml": "harness: claude\nrunner: this-machine-docker\ncredential: boss-cred\n",
    });
    await create("kid", { "agent.yaml": "harness: codex\nrunner: this-machine-docker\n" });
    await expect(
      resolver().effective(rec("kid", { kind: "ephemeral" }), rec("boss")),
    ).rejects.toThrow("@kid has no credential for Codex. Set one on the profile.");
  });

  test.each(["LD_PRELOAD", "BROWNIE_URL", "ANTHROPIC_API_KEY", "PATH"])(
    "a hand-edited secrets: entry naming %s throws the invalid-config message",
    async (name) => {
      await create("ana", {
        "agent.yaml": `harness: claude\nrunner: this-machine-host\nsecrets:\n  ${name}: gh-work\n`,
      });
      const err = await resolver()
        .effective(rec("ana"))
        .catch((e) => e);
      expect(err).toBeInstanceOf(AgentStartError);
      expect(err.message).toBe("The configuration of @ana is invalid. Fix it in Configure.");
      expect(err.fix).toBe("config");
    },
  );

  test("a spawned agent's secrets are its own map, never its spawner's", async () => {
    await create("boss", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: boss-cred\nsecrets:\n  BOSS_ONLY: boss-key\n",
    });
    await create("kid", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nsecrets:\n  GH_TOKEN: gh-work\n  GITHUB_TOKEN: gh-work\n",
    });
    const e = await resolver().effective(rec("kid", { kind: "ephemeral" }), rec("boss"));
    expect(e.config.secrets).toEqual({ GH_TOKEN: "gh-work", GITHUB_TOKEN: "gh-work" });
  });

  test("an ephemeral agent without a spawner throws and never uses its own yaml", async () => {
    await create("kid", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: own\nprojects: [p2]\n",
    });
    await expect(resolver().effective(rec("kid", { kind: "ephemeral" }))).rejects.toBeInstanceOf(
      AgentStartError,
    );
  });

  test("an ephemeral spawner without its own spawner throws", async () => {
    await create("boss", {
      "agent.yaml": "harness: claude\nrunner: this-machine-docker\ncredential: boss-cred\n",
    });
    await create("kid", {
      "agent.yaml": "harness: claude\nrunner: this-machine-docker\ncredential: team\n",
    });
    await expect(
      resolver().effective(rec("kid", { kind: "ephemeral" }), rec("boss", { kind: "ephemeral" })),
    ).rejects.toBeInstanceOf(AgentStartError);
  });

  test("doc.yaml carries no undefined-valued keys", async () => {
    await create("ana", {
      "agent.yaml": "harness: claude\nrunner: this-machine-docker\ncredential: team\n",
    });
    const e = await resolver().effective(rec("ana"));
    expect(Object.values(e.doc.yaml)).not.toContain(undefined);
    expect(Object.values(e.config)).not.toContain(undefined);
  });

  test("a persistent agent without a credential fails its start", async () => {
    await create("ana", { "agent.yaml": "harness: claude\nrunner: this-machine-docker\n" });
    const err = await resolver()
      .effective(rec("ana"))
      .catch((e) => e);
    expect(err).toBeInstanceOf(AgentStartError);
    expect(err.message).toBe("No credential: pick one in Configure.");
    expect(err.fix).toBe("config");
  });

  test("library resolves the own skills, skillsOf reads doc.yaml.skills; effectiveHash changes with persona", async () => {
    await create("ana", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nskills: [tdd, nope]\n",
      "persona.md": "a",
    });
    const r = resolver();
    const e = await r.effective(rec("ana"));
    expect(e.library.skills).toEqual({ tdd: "github:abc", nope: "missing" });
    expect(await r.skillsOf(rec("ana"), undefined)).toEqual(["tdd", "nope"]);
    expect(await r.skillsOf(rec("ana"), e)).toEqual(["tdd", "nope"]);
    expect(effectiveHash(e)).toBe(effectiveHash(await r.effective(rec("ana"))));
    expect(effectiveHash({ ...e, persona: "b" })).not.toBe(effectiveHash(e));
  });

  test("effectiveHash ignores a default written out; a real change still moves it", async () => {
    await create("ana", {
      "agent.yaml": "harness: claude\nrunner: this-machine-docker\ncredential: team\n",
    });
    await create("bo", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\npermission_mode: auto\nprojects: []\n",
    });
    await create("cy", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\npermission_mode: bypass\n",
    });
    const r = resolver();
    const ana = effectiveHash(await r.effective(rec("ana")));
    expect(effectiveHash(await r.effective(rec("bo")))).toBe(ana);
    expect(effectiveHash(await r.effective(rec("cy")))).not.toBe(ana);
  });
});

describe("ConfigResolver.effective: capabilities (default kit, kits in order, own)", () => {
  const MISSING = "A kit this agent carries is missing. Fix it in Configure.";
  const KIT_ERRORS = "A kit this agent carries has errors. Fix it in Kits.";
  const sources = (e: { capabilities: { env: { key: string; source: unknown }[] } }) =>
    Object.fromEntries(e.capabilities.env.map((x) => [x.key, x.source]));

  test("default first, then the kits in their order, then the agent's own", async () => {
    await create("ana", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nkits: [alpha, beta]\nenv:\n  OWN: o\n  B: own\n",
    });
    const kits = fakeKits({
      default: { env: { D: "d", A: "default" } },
      alpha: { env: { A: "alpha", B: "alpha" } },
      beta: { env: { A: "beta" } },
    });
    const e = await resolver(kits).effective(rec("ana"));
    expect(e.capabilities.env.map((x) => x.key)).toEqual(["D", "A", "B", "OWN"]);
    expect(sources(e)).toEqual({
      D: { kind: "default" },
      A: { kind: "kit", name: "beta" },
      B: { kind: "own" },
      OWN: { kind: "own" },
    });
    const a = e.capabilities.env.find((x) => x.key === "A");
    expect(a?.value).toEqual({ kind: "literal", value: "beta" });
    expect(a?.overridden.map((o) => o.source)).toEqual([
      { kind: "default" },
      { kind: "kit", name: "alpha" },
    ]);
  });

  test("Review Focus 1 through the resolver: the later kit wins, and a reorder flips it", async () => {
    const kits = fakeKits({
      github: { secrets: { GH_TOKEN: "personal-token" } },
      acme: { secrets: { GH_TOKEN: "acme-bot-token" } },
    });
    await create("ana", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nkits: [github, acme]\n",
    });
    await create("bo", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nkits: [acme, github]\n",
    });
    const before = await resolver(kits).effective(rec("ana"));
    expect(before.capabilities.env).toEqual([
      {
        key: "GH_TOKEN",
        value: { kind: "secret", key: "acme-bot-token" },
        source: { kind: "kit", name: "acme" },
        overridden: [
          {
            source: { kind: "kit", name: "github" },
            value: { kind: "secret", key: "personal-token" },
          },
        ],
      },
    ]);
    const after = await resolver(kits).effective(rec("bo"));
    expect(after.capabilities.env[0]?.source).toEqual({ kind: "kit", name: "github" });
    expect(capabilityChanges(before.capabilities, after.capabilities)).toEqual(["GH_TOKEN"]);
  });

  test("the own layer: agent.yaml env, secrets, skills and projects, mcp.json and config/skills/", async () => {
    await create("ana", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nenv:\n  LOG: debug\nsecrets:\n  GH_TOKEN: gh-work\nskills: [tdd]\nprojects: [app]\n",
      "mcp.json": JSON.stringify({ mcpServers: { figma: { command: "figma" } } }),
    });
    const skillDir = path.join(home, "agents", "ana", "config", "skills", "mine");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(path.join(skillDir, "SKILL.md"), "x");
    const kits = fakeKits({
      default: { projects: ["shared"], mcpServers: { linear: { command: "linear" } } },
    });
    const e = await resolver(kits).effective(rec("ana"));
    expect(e.capabilities.env.map((x) => [x.key, x.value])).toEqual([
      ["GH_TOKEN", { kind: "secret", key: "gh-work" }],
      ["LOG", { kind: "literal", value: "debug" }],
    ]);
    expect(e.capabilities.mcpServers.map((x) => [x.key, x.source])).toEqual([
      ["linear", { kind: "default" }],
      ["figma", { kind: "own" }],
    ]);
    expect(e.capabilities.skills.map((x) => [x.key, x.value])).toEqual([
      ["mine", { kind: "bundled", dir: skillDir }],
      ["tdd", { kind: "library" }],
    ]);
    expect(e.capabilities.projects.map((x) => x.key)).toEqual(["shared", "app"]);
  });

  test("a session resolves its parent's config, credential and projects, and has no config of its own", async () => {
    const parentFiles =
      "harness: claude\nrunner: this-machine-docker\ncredential: boss-cred\nprojects: [p1]\nenv:\n  LOG: debug\nskills: [tdd]\nmodel: sonnet\n";
    await create("boss", { "agent.yaml": parentFiles });
    const skillDir = path.join(home, "agents", "boss", "config", "skills", "mine");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(path.join(skillDir, "SKILL.md"), "x");
    const session = rec("br-1", { kind: "session", reportsTo: SESSION_PARENT });
    const r = sessionResolver();
    const own = await r.effective(rec("boss"));
    const e = await r.effective(session);
    expect(e.config).toMatchObject({
      harness: "claude",
      credential: "boss-cred",
      projects: ["p1"],
      model: "sonnet",
    });
    expect(effectiveHash(e)).toBe(effectiveHash(own));
    expect(e.capabilities.skills.map((x) => [x.key, x.value])).toEqual([
      ["mine", { kind: "bundled", dir: skillDir }],
      ["tdd", { kind: "library" }],
    ]);
    // The view Configure draws, the harness and the skills follow the parent too; a changed parent applies at the next resolve.
    expect(await r.harnessOf(session, undefined)).toBe("claude");
    expect((await r.viewOf(session))?.capabilities.projects.map((x) => x.key)).toEqual(["p1"]);
    expect(await r.skillsOf(session, undefined)).toEqual(await r.skillsOf(rec("boss"), undefined));
  });

  test("a session whose parent can't be found fails loudly rather than resolving its own (missing) config", async () => {
    await expect(
      sessionResolver().effective(rec("br-2", { kind: "session", reportsTo: "nobody" })),
    ).rejects.toThrow(/no parent/);
    expect(
      await sessionResolver().harnessOf(
        rec("br-2", { kind: "session", reportsTo: "nobody" }),
        undefined,
      ),
    ).toBeUndefined();
  });

  test("a spawned agent's projects are its spawner's, even when its kit lists acme-web", async () => {
    const kits = fakeKits({
      web: { projects: ["acme-web", "app"] },
      boss: { projects: ["infra"] },
    });
    await create("boss", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: boss-cred\nkits: [boss]\nprojects: [app]\n",
    });
    await create("kid", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nkits: [web]\nprojects: [zeta]\n",
    });
    const e = await resolver(kits).effective(rec("kid", { kind: "ephemeral" }), rec("boss"));
    expect(e.capabilities.projects.map((p) => p.key).sort()).toEqual(["app", "infra"]);
    expect(e.config.projects.sort()).toEqual(["app", "infra"]);
  });

  test("Review Focus 3: a missing kit fails with the constant copy, which names no kit", async () => {
    await create("ana", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nkits: [githubkit]\n",
    });
    const err = await resolver()
      .effective(rec("ana"))
      .catch((e) => e);
    expect(err).toBeInstanceOf(AgentStartError);
    expect(err.message).toBe(MISSING);
    expect(err.fix).toBe("config");
    expect(`${err.message} ${err.diagnosis}`).not.toContain("githubkit");
  });

  test("an invalid kit, or an invalid default, fails with the kit-errors copy", async () => {
    await create("ana", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nkits: [brokenkit]\n",
    });
    await create("bo", {
      "agent.yaml": "harness: claude\nrunner: this-machine-docker\ncredential: team\n",
    });
    const err = await resolver(fakeKits({ brokenkit: "invalid" }))
      .effective(rec("ana"))
      .catch((e) => e);
    expect(err).toBeInstanceOf(AgentStartError);
    expect(err.message).toBe(KIT_ERRORS);
    expect(err.message).not.toContain("brokenkit");
    const def = await resolver(fakeKits({ default: "invalid" }))
      .effective(rec("bo"))
      .catch((e) => e);
    expect(def).toBeInstanceOf(AgentStartError);
    expect(def.message).toBe(KIT_ERRORS);
  });

  test("effectiveHash moves with a kit's capabilities, a secret's key included (start.test.ts: never its value)", async () => {
    await create("ana", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nkits: [tools]\n",
    });
    const one = await resolver(fakeKits({ tools: { env: { MODE: "a" } } })).effective(rec("ana"));
    const two = await resolver(fakeKits({ tools: { env: { MODE: "b" } } })).effective(rec("ana"));
    expect(effectiveHash(one)).not.toBe(effectiveHash(two));
    const three = await resolver(fakeKits({ tools: { secrets: { MODE: "k1" } } })).effective(
      rec("ana"),
    );
    const four = await resolver(fakeKits({ tools: { secrets: { MODE: "k2" } } })).effective(
      rec("ana"),
    );
    expect(effectiveHash(three)).not.toBe(effectiveHash(four));
  });
});

describe("ConfigResolver.effective: the Library over the effective winners", () => {
  test("a Library skill listed only by a kit is in Effective.library", async () => {
    await create("ana", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nkits: [tools]\nskills: [nope]\n",
    });
    const kits = fakeKits({ tools: { skills: [{ name: "tdd", kind: "library" }] } });
    const e = await resolver(kits).effective(rec("ana"));
    expect(e.library.skills).toEqual({ tdd: "github:abc", nope: "missing" });
  });

  test("a default-kit Library skill is in Effective.library; one a bundled own skill overrides is not", async () => {
    await create("ana", {
      "agent.yaml": "harness: claude\nrunner: this-machine-docker\ncredential: team\n",
    });
    const skillDir = path.join(home, "agents", "ana", "config", "skills", "tdd");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(path.join(skillDir, "SKILL.md"), "x");
    await create("bo", {
      "agent.yaml": "harness: claude\nrunner: this-machine-docker\ncredential: team\n",
    });
    const kits = fakeKits({ default: { skills: [{ name: "tdd", kind: "library" }] } });
    expect((await resolver(kits).effective(rec("bo"))).library.skills).toEqual({
      tdd: "github:abc",
    });
    expect((await resolver(kits).effective(rec("ana"))).library.skills).toEqual({});
  });

  test("a Library update to a kit-only skill is a change line, and its cache dir stays in use", async () => {
    await create("ana", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nkits: [tools]\n",
    });
    const kits = fakeKits({ tools: { skills: [{ name: "tdd", kind: "library" }] } });
    const at = (sha: string) =>
      new ConfigResolver({
        configs: store,
        library: {
          resolveSkill: async (name) => ({
            ok: true as const,
            name,
            dir: "/x",
            ref: `github:${sha}`,
          }),
        },
        kits,
        serverImage: "img:1",
        warmWindowMinutes: () => warm,
      });
    const before = await at("aaaaaaa1").effective(rec("ana"));
    const after = await at("bbbbbbb2").effective(rec("ana"));
    expect(describeChanges(before, after)).toEqual(["skill tdd updated aaaaaaa → bbbbbbb"]);
    const root = path.join(home, "gh");
    mkdirSync(path.join(root, "src1"), { recursive: true });
    expect(await skillDirsInUse(root, [before])).toEqual([path.join(root, "src1", "aaaaaaa1")]);
  });

  test("a kit adding a Library skill gives one added line, not two", async () => {
    await create("ana", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nkits: [tools]\n",
    });
    const before = await resolver(fakeKits({ tools: {} })).effective(rec("ana"));
    const after = await resolver(
      fakeKits({ tools: { skills: [{ name: "tdd", kind: "library" }] } }),
    ).effective(rec("ana"));
    expect(describeChanges(before, after)).toEqual(["added skill tdd"]);
    expect(describeChanges(after, before)).toEqual(["removed skill tdd"]);
  });
});

describe("effectiveHash hashes effective values only", () => {
  test("reordering kits with the same winners, an empty kit, or an overridden kit edit leave it unchanged", async () => {
    const kits = fakeKits({
      alpha: { env: { A: "a" }, skills: [{ name: "tdd", kind: "library" }] },
      beta: { env: { B: "b" }, projects: ["p"] },
      blank: {},
      over: { env: { OWN: "kit-1" } },
      overtwo: { env: { OWN: "kit-2" } },
    });
    await create("ab", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nkits: [alpha, beta]\n",
    });
    await create("ba", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nkits: [beta, alpha]\n",
    });
    await create("abe", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nkits: [alpha, beta, blank]\n",
    });
    await create("o1", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nkits: [over]\nenv:\n  OWN: own\n",
    });
    await create("o2", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nkits: [overtwo]\nenv:\n  OWN: own\n",
    });
    const r = resolver(kits);
    const ab = effectiveHash(await r.effective(rec("ab")));
    expect(effectiveHash(await r.effective(rec("ba")))).toBe(ab);
    expect(effectiveHash(await r.effective(rec("abe")))).toBe(ab);
    expect(effectiveHash(await r.effective(rec("o2")))).toBe(
      effectiveHash(await r.effective(rec("o1"))),
    );
  });

  test("a real winner change flips it", async () => {
    await create("ana", {
      "agent.yaml":
        "harness: claude\nrunner: this-machine-docker\ncredential: team\nkits: [alpha, beta]\n",
    });
    const one = await resolver(
      fakeKits({ alpha: { env: { X: "a" } }, beta: { env: { X: "b" } } }),
    ).effective(rec("ana"));
    const two = await resolver(
      fakeKits({ alpha: { env: { X: "b" } }, beta: { env: { X: "a" } } }),
    ).effective(rec("ana"));
    expect(effectiveHash(one)).not.toBe(effectiveHash(two));
  });
});
