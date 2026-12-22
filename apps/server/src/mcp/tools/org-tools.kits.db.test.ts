import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { schema } from "@brownie/db";
import type { Actor } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import { parse } from "yaml";
import { agentDoc, docAt, setAgentDoc } from "../../agents/testing/config-agents.ts";
import { kitDoc } from "../../kits/testing/kit-files.ts";
import { agentRecords } from "../../principals/principal-store.ts";
import { SYSTEM } from "../../principals/viewer.ts";
import { writeProfileFiles } from "../../profiles/testing/profile-files.ts";
import { makeTestApp } from "../../test/helpers.ts";
import { seedTestUser } from "../../test/principals.ts";
import { callTool, mcpCall } from "../testing/mcp-client.ts";

/** Plan Task 11: the kit org tools and `get_agent`'s capability sources and collisions. Needs Postgres. */

const KIT_TOOLS = ["list_kits", "get_kit", "create_kit", "write_kit_file", "delete_kit"];
const TOKEN = "sk-ant-oat01-kits";
// Distinctive secret values: no tool result may ever hold one (the value scan).
const FIGMA_VALUE = "figd_KIT-TOOL-FIGMA-VALUE-83z";
const ACME_VALUE = "ghp_KIT-TOOL-ACME-VALUE-41k";
const PERSONAL_VALUE = "ghp_KIT-TOOL-PERSONAL-VALUE-66m";
const VALUES = [FIGMA_VALUE, ACME_VALUE, PERSONAL_VALUE, TOKEN];
const GRANT =
  "assigning a secret in a kit grants its value to every agent that carries the kit (and every agent spawned from a profile that carries it)";

let t: Awaited<ReturnType<typeof makeTestApp>>;
let url: string;
const human: Actor = { kind: "human", ref: "k7x2m9qd", handle: "or" };
const tok: Record<string, string> = {};
/** Every tool result text of this file, for the value scan. */
const results: { name: string; text: string }[] = [];

const row = async (handle: string) => {
  const [r] = await agentRecords(t.db, SYSTEM, eq(schema.principals.handle, handle));
  if (!r) throw new Error(`no agent ${handle}`);
  return r;
};
/** A kit document's stored text; null when absent. */
const kitText = async (name: string, file = "kit.yaml") =>
  (await kitDoc(t.db, name, file))?.content ?? null;
const call = async (who: string, name: string, args: object) => {
  const r = await callTool(url, tok[who] as string, name, args);
  const text = r.content[0]?.text ?? "";
  results.push({ name, text });
  return { err: r.isError === true, text, json: r.isError ? undefined : JSON.parse(text) };
};
const tools = async (who: string) =>
  (await mcpCall(url, tok[who] as string, "tools/list", {})).json.result.tools as {
    name: string;
    description: string;
  }[];
const hashOf = async (name: string, file = "kit.yaml") =>
  (await call("hr-bot", "get_kit", { name })).json.files[file]?.hash as string | null;
/** A kit written by a human (a local agent may carry it, so an agent couldn't write it). */
const humanKit = async (name: string, yaml: string) => {
  await t.app.kits.create({ name }, human);
  const base = (await t.app.kits.detail(name, SYSTEM)).files.find(
    (f) => f.file === "kit.yaml",
  )?.hash;
  await t.app.kits.writeFile(name, "kit.yaml", yaml, base ?? null, human);
};

beforeAll(async () => {
  t = await makeTestApp();
  await seedTestUser(t.db, "or");
  url = `http://127.0.0.1:${t.app.agentListener.port}`;
  const credId = randomUUID();
  await t.db.insert(schema.credentials).values({
    id: credId,
    name: "work",
    harness: "claude",
    kind: "oauth_token",
    valueEnc: t.app.vault.seal(TOKEN, `credentials:${credId}`),
  });
  for (const [key, displayName, value] of [
    ["figma-bot-token", "Figma bot", FIGMA_VALUE],
    ["acme-bot-token", "Acme bot", ACME_VALUE],
    ["personal-token", "Personal", PERSONAL_VALUE],
  ] as const)
    await t.app.secrets.create({ key, displayName, value }, SYSTEM);
  await writeProfileFiles(t.db, t.brownieHome, "dev", {
    "profile.yaml": "description: Dev\nharness: claude\nrunner: this-machine-docker\n",
    "AGENTS.md": "# dev\n",
  });
  await t.app.profiles.scan();
  for (const handle of ["hr-bot", "plain"])
    await t.app.agents.create(
      {
        profile: "dev",
        handle,
        displayName: handle,
        description: "",
        reportsTo: "or",
        credential: "work",
      },
      human,
    );
  // Chiefs of Staff list the org tools: one of the enabled owner "or", and two whose owners are disabled ("gone",
  // "hr-gone"), which are plain agent actors again. hr-bot is the last: the agent the refusals below are asserted on.
  for (const handle of ["cos", "cos-gone"])
    await t.app.agents.create(
      {
        profile: "dev",
        handle,
        displayName: handle,
        description: "",
        reportsTo: "or",
        credential: "work",
      },
      human,
    );
  await seedTestUser(t.db, "gone");
  await t.sql`update agents set reports_to = (select id from principals where handle = 'gone') where id = (select id from principals where handle = 'cos-gone')`;
  await seedTestUser(t.db, "hr-gone");
  await t.sql`update agents set reports_to = (select id from principals where handle = 'hr-gone') where id = (select id from principals where handle = 'hr-bot')`;
  for (const h of ["cos", "cos-gone", "hr-bot"])
    await t.sql`update agents set chief_of_staff = true where id = (select id from principals where handle = ${h})`;
  await t.sql`update users set disabled_at = now() where id in (select id from principals where handle in ('gone', 'hr-gone'))`;
  for (const s of ["hr-bot", "plain", "cos", "cos-gone"])
    tok[s] = t.app.agentTokens.mint((await row(s)).id).token;

  // Two kits mapping GH_TOKEN to different secrets, carried in order by a (local) agent: a collision.
  await humanKit("github", "secrets:\n  GH_TOKEN: personal-token\nenv:\n  GH_HOST: github.com\n");
  await humanKit("acme", "secrets:\n  GH_TOKEN: acme-bot-token\n");
  await t.seedAgent({
    handle: "acme-dev",
    yaml: { kits: ["github", "acme"], env: { GH_HOST: "ghe.acme.test", MINE: "1" } },
  });
});
afterAll(() => t.close());

test("only a Chief of Staff lists the kit tools; there is no rename", async () => {
  const plain = (await tools("plain")).map((x) => x.name);
  for (const n of KIT_TOOLS) expect(plain).not.toContain(n);
  const hr = (await tools("hr-bot")).map((x) => x.name);
  for (const n of KIT_TOOLS) expect(hr).toContain(n);
  expect(hr.filter((n) => /kit/.test(n)).sort()).toEqual([...KIT_TOOLS].sort());
});

test("the kit tools say that assigning a secret in a kit grants its value to every carrier", async () => {
  const all = await tools("hr-bot");
  const of = (n: string) => all.find((x) => x.name === n)?.description ?? "";
  for (const n of ["create_kit", "write_kit_file"]) expect(of(n), n).toContain(GRANT);
  expect(of("get_agent")).toContain("collisions");
});

test("a Chief of Staff creates kit design and maps FIGMA_TOKEN to a vault secret", async () => {
  const created = await call("hr-bot", "create_kit", {
    name: "design",
    display_name: "Design",
    description: "Figma access",
  });
  expect(created.err, created.text).toBe(false);
  expect(created.json).toEqual({ name: "design", issues: [] });
  const base = await hashOf("design");
  expect(base).toEqual(expect.any(String));
  const yaml =
    "display_name: Design\ndescription: Figma access\nsecrets:\n  FIGMA_TOKEN: figma-bot-token\n";
  const w = await call("hr-bot", "write_kit_file", {
    name: "design",
    file: "kit.yaml",
    content: yaml,
    base_hash: base,
  });
  expect(w.err, w.text).toBe(false);
  expect(w.json).toMatchObject({ hash: expect.any(String), issues: [] });
  expect(await kitText("design")).toBe(yaml);
  expect(await hashOf("design")).toBe(w.json.hash);

  const list = await call("hr-bot", "list_kits", {});
  expect(list.json[0]).toMatchObject({ name: "default" });
  expect(list.json).toContainEqual({
    name: "design",
    display_name: "Design",
    description: "Figma access",
    valid: true,
    carried_by: { agents: 0, profiles: 0 },
  });
  expect(list.json).toContainEqual(
    expect.objectContaining({ name: "acme", carried_by: { agents: 1, profiles: 0 } }),
  );

  const got = await call("hr-bot", "get_kit", { name: "design" });
  expect(got.json).toMatchObject({
    name: "design",
    display_name: "Design",
    valid: true,
    files: { "kit.yaml": { content: yaml, hash: w.json.hash }, "mcp.json": null },
    issues: [],
    config: { secrets: { FIGMA_TOKEN: "figma-bot-token" } },
    bundled_skills: [],
    carried_by: { agents: [], profiles: [] },
  });
  expect(got.json).not.toHaveProperty("path");
  expect(got.text).not.toContain(t.brownieHome);

  // The secret's used_by now counts the kit mapping it.
  const res = await call("hr-bot", "list_org_resources", {});
  expect(res.json.secrets).toContainEqual({
    display_name: "Figma bot",
    key: "figma-bot-token",
    used_by: 1,
  });
});

test("create_kit from a kit copies it; a taken or reserved name is refused", async () => {
  const copy = await call("hr-bot", "create_kit", { name: "design-2", from: "design" });
  expect(copy.err, copy.text).toBe(false);
  expect(await kitText("design-2")).toContain("FIGMA_TOKEN: figma-bot-token");
  const taken = await call("hr-bot", "create_kit", { name: "design" });
  expect(taken).toMatchObject({ err: true, text: "name: A kit with this name exists." });
  const reserved = await call("hr-bot", "create_kit", { name: "default" });
  expect(reserved.err).toBe(true);
});

test("write_kit_file: a stale hash names the file; a missing secret key is refused; nothing is written", async () => {
  const before = await kitText("design");
  const stale = await call("hr-bot", "write_kit_file", {
    name: "design",
    file: "kit.yaml",
    content: "description: Stale\n",
    base_hash: "stale",
  });
  expect(stale).toMatchObject({
    err: true,
    text: "kit.yaml changed since you read it; call get_kit again.",
  });
  const missing = await call("hr-bot", "write_kit_file", {
    name: "design",
    file: "kit.yaml",
    content: "secrets:\n  NOPE: no-such-key\n",
    base_hash: await hashOf("design"),
  });
  expect(missing.err).toBe(true);
  expect(missing.text).not.toContain("no-such-key");
  expect(await kitText("design")).toBe(before);
});

test("delete_kit default is refused; a carried kit names its carriers; a free kit is deleted", async () => {
  const def = await call("hr-bot", "delete_kit", { name: "default" });
  expect(def).toMatchObject({ err: true, text: "The default kit can't be deleted." });
  expect((await kitText("default")) !== null).toBe(true);

  // acme is carried by a local agent: the local-runtime rule refuses an agent first.
  const local = await call("hr-bot", "delete_kit", { name: "acme" });
  expect(local).toMatchObject({
    err: true,
    text: "Only people can change a kit whose profiles run on a Host runner.",
  });

  // A kit a docker profile carries: refused, naming the profile.
  await writeProfileFiles(t.db, t.brownieHome, "designer", {
    "profile.yaml":
      "description: Designs\nharness: claude\nrunner: this-machine-docker\nkits: [design-2]\n",
    "AGENTS.md": "# designer\n",
  });
  await t.app.profiles.scan();
  const busy = await call("hr-bot", "delete_kit", { name: "design-2" });
  expect(busy.err).toBe(true);
  expect(busy.text).toContain("Kit design-2 is in use.");
  expect(busy.text).toContain("profile designer");
  expect((await kitText("design-2")) !== null).toBe(true);

  await call("hr-bot", "create_kit", { name: "scratch" });
  const ok = await call("hr-bot", "delete_kit", { name: "scratch" });
  expect(ok.json).toEqual({ name: "scratch", deleted: true });
  expect((await kitText("scratch")) !== null).toBe(false);
});

test("Review Focus 5: with a local agent present, an agent's write_kit_file to default is refused; a human's succeeds", async () => {
  const before = await kitText("default");
  const base = await hashOf("default");
  const r = await call("hr-bot", "write_kit_file", {
    name: "default",
    file: "kit.yaml",
    content: `${before}env:\n  TEAM_WIDE: "1"\n`,
    base_hash: base,
  });
  expect(r).toMatchObject({
    err: true,
    text: "Only people can change a kit whose profiles run on a Host runner.",
  });
  expect(await kitText("default")).toBe(before);

  const ok = await t.app.kits.writeFile(
    "default",
    "kit.yaml",
    `${before}env:\n  TEAM_WIDE: "1"\n`,
    base ?? null,
    human,
  );
  expect(ok.issues.filter((i) => i.severity === "error")).toEqual([]);
  expect(await kitText("default")).toContain("TEAM_WIDE");
});

test("get_agent shows each capability's source and the collision of two kits setting GH_TOKEN", async () => {
  const r = await call("hr-bot", "get_agent", { target: "acme-dev" });
  expect(r.err, r.text).toBe(false);
  const eff = r.json.effective;
  expect(eff.sources.kits).toEqual([{ name: "default" }, { name: "github" }, { name: "acme" }]);
  expect(eff.sources.secrets).toContainEqual({
    env: "GH_TOKEN",
    key: "acme-bot-token",
    display_name: "Acme bot",
    source: "kit:acme",
  });
  expect(eff.sources.env).toMatchObject({ GH_HOST: "agent", MINE: "agent" });
  expect(eff.collisions.secrets).toEqual([
    {
      env: "GH_TOKEN",
      key: "acme-bot-token",
      display_name: "Acme bot",
      source: "kit:acme",
      overridden: [{ source: "kit:github", key: "personal-token", display_name: "Personal" }],
    },
  ]);
  expect(eff.collisions.env).toEqual([
    { name: "GH_HOST", source: "agent", overridden: [{ source: "kit:github" }] },
  ]);
  // Names only: the sources and collisions hold no literal env value (agent.yaml itself is in files) and no secret value.
  expect(JSON.stringify(eff)).not.toContain("ghe.acme.test");
  expect(JSON.stringify(eff)).not.toContain("github.com");
  expect(r.text).not.toContain(ACME_VALUE);
  expect(r.text).not.toContain(PERSONAL_VALUE);
  // The run settings keep their own sources: the warm window is the only one that can fall back.
  expect(eff.values).toMatchObject({ runner: { name: "this-machine-host" } });
  expect(eff.sources).toHaveProperty("warmWindowMinutes");
});

test("get_agent with a missing kit marks it and still shows the sources", async () => {
  await t.seedAgent({ handle: "lost-dev", yaml: { kits: ["ghost"] } });
  const r = await call("hr-bot", "get_agent", { target: "lost-dev" });
  expect(r.err, r.text).toBe(false);
  expect(r.json.effective.values).toBeNull();
  expect(r.json.effective.sources.kits).toEqual([
    { name: "default" },
    { name: "ghost", missing: "kit" },
  ]);
});

test("the value scan: no kit tool result holds a secret value, a credential token or a host path", async () => {
  for (const [name, args] of [
    ["list_kits", {}],
    ["get_kit", { name: "design" }],
    ["get_kit", { name: "acme" }],
    ["get_kit", { name: "github" }],
    ["get_kit", { name: "default" }],
    ["get_agent", { target: "acme-dev" }],
    ["list_org_resources", {}],
    ["create_kit", { name: "scan-kit", from: "design" }],
    ["get_kit", { name: "scan-kit" }],
    ["delete_kit", { name: "scan-kit" }],
    ["get_kit", { name: "ghost" }],
  ] as const)
    await call("hr-bot", name, args);
  expect(results.length).toBeGreaterThan(25);
  for (const r of results)
    for (const bad of [...VALUES, t.brownieHome, homedir()])
      expect(r.text, `${r.name} leaked ${bad}`).not.toContain(bad);
});

// The human-only kit rules: a regular agent (hr-bot) is refused with today's sentence, a Chief of Staff of an enabled
// owner passes, and one whose owner is disabled is refused like a regular agent.
const kitWriters = [
  ["regular agent refused", "hr-bot", false],
  ["Chief of Staff allowed", "cos", true],
  ["Chief of Staff of a disabled owner refused", "cos-gone", false],
] as const;

test.each(kitWriters)(
  "write_kit_file to a kit a local-runtime agent carries: %s",
  async (_who, caller, allowed) => {
    const before = await kitText("default");
    const r = await call(caller, "write_kit_file", {
      name: "default",
      file: "kit.yaml",
      content: `${before}
# touched by ${caller}
`,
      base_hash: await hashOf("default"),
    });
    if (allowed) {
      expect(r.err, r.text).toBe(false);
      expect(await kitText("default")).not.toBe(before);
    } else {
      expect(r).toMatchObject({
        err: true,
        text: "Only people can change a kit whose profiles run on a Host runner.",
      });
      expect(await kitText("default")).toBe(before);
    }
  },
);

test.each(kitWriters)(
  "write_kit_file of a key an agent may not set: %s",
  async (_who, caller, allowed) => {
    const name = `keys-${caller}`;
    await t.app.kits.create({ name }, human);
    const base = (await t.app.kits.detail(name, SYSTEM)).files.find(
      (f) => f.file === "kit.yaml",
    )?.hash;
    const before = await kitText(name);
    const r = await call(caller, "write_kit_file", {
      name,
      file: "kit.yaml",
      content: "description: keys\nenv:\n  HTTPS_PROXY: http://p.example.com\n",
      base_hash: base,
    });
    if (allowed) expect(r.err, r.text).toBe(false);
    else {
      expect(r.err).toBe(true);
      expect(r.text).toContain("HTTPS_PROXY can only be set by a human.");
      expect(await kitText(name)).toBe(before);
    }
  },
);

test("vis row 18: delete_kit by an agent that can't see the Chief of Staff carrying it is refused, naming it by its owner's label", async () => {
  await humanKit("private-kit", "description: Carried by one Chief of Staff.\n");
  const cos = await row("cos");
  const file = docAt(t.db, cos.ref, "agent.yaml");
  // JSON is YAML: the kit is added to its kits list and written back as JSON.
  const doc = parse(await agentDoc(file)) as { kits?: string[] };
  await setAgentDoc(file, JSON.stringify({ ...doc, kits: [...(doc.kits ?? []), "private-kit"] }));
  // hr-bot is a Chief of Staff of a disabled owner: it sees no other Chief of Staff, so not cos.
  const r = await call("hr-bot", "delete_kit", { name: "private-kit" });
  expect(r).toMatchObject({
    err: true,
    text: "Kit private-kit is in use. Remove it from the agents and profiles that carry it first. Carried by: Or's Chief of Staff.",
  });
  expect(r.text).not.toContain(cos.ref);
  expect((await kitText("private-kit")) !== null).toBe(true);
});
