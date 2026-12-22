import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Db, schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import { afterEach, expect, test, vi } from "vitest";
import { parse } from "yaml";
import { ConfigDocuments } from "../config-docs/documents.ts";
import { mcpCall } from "../mcp/testing/mcp-client.ts";
import { agentRecords } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { writeProfileFiles } from "../profiles/testing/profile-files.ts";
import { makeTestApp } from "../test/helpers.ts";
import { seedTestUser } from "../test/principals.ts";
import { asRunning } from "../test/running.ts";
import { dbConfigChangeAgents } from "./config-changes.ts";
import { agentDoc, docAt } from "./testing/config-agents.ts";
import { ev, FakeDriver } from "./testing/fake-driver.ts";

type T = Awaited<ReturnType<typeof makeTestApp>>;
let t: T | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await t?.close();
  t = undefined;
});

const HUMAN = { kind: "human", ref: "k7x2m9qd", handle: "or" } as const;
const writeProfile = (
  app: { db: Db; brownieHome: string },
  name: string,
  y: string,
  files: Record<string, string> = {},
) =>
  writeProfileFiles(app.db, app.brownieHome, name, {
    "profile.yaml": y,
    "AGENTS.md": `# ${name}\n`,
    ...files,
  });

/** Projects app and docs, credentials `work` and `spare`, profiles lead, dev, designer (bundles frontend-design) and ghost. */
async function setup() {
  const driver = new FakeDriver();
  t = await makeTestApp({ harnesses: { claude: { driver } } });
  await seedTestUser(t.db, "or");
  const app = t;
  for (const name of ["app", "docs"])
    await app.db.insert(schema.projects).values({
      id: randomUUID(),
      name,
      hostPath: mkdtempSync(path.join(tmpdir(), `bwn-${name}-`)),
    });
  for (const name of ["work", "spare"]) {
    const id = randomUUID();
    await app.db.insert(schema.credentials).values({
      id,
      name,
      harness: "claude",
      kind: "oauth_token",
      valueEnc: app.app.vault.seal(`${name}-token`, `credentials:${id}`),
    });
  }
  await writeProfile(
    app,
    "lead",
    "display_name: Lead\ndescription: Leads.\nharness: claude\nrunner: this-machine-host\n",
  );
  await writeProfile(
    app,
    "dev",
    "display_name: Dev\ndescription: Builds.\nharness: claude\nrunner: this-machine-host\n",
  );
  await writeProfile(
    app,
    "designer",
    "display_name: Designer\ndescription: Reviews\n  UI.\nharness: claude\nrunner: this-machine-host\n",
    { "skills/frontend-design/SKILL.md": "---\nname: frontend-design\ndescription: x\n---\n" },
  );
  await writeProfile(
    app,
    "ghost",
    "description: Haunts.\nharness: claude\nrunner: this-machine-host\n",
  );
  await app.app.profiles.scan();
  return { t: app, driver };
}

async function row(app: T, handle: string) {
  const [r] = await agentRecords(app.db, SYSTEM, eq(schema.principals.handle, handle));
  if (!r) throw new Error(`no agent ${handle}`);
  return r;
}

/** A human's save of agent.yaml (Configure), on the current hash. */
async function saveYaml(app: T, handle: string, edit: (text: string) => string) {
  const ref = await app.refOf(handle);
  const { files } = await app.app.configs.getConfig(ref, SYSTEM);
  const current = files["agent.yaml"];
  await app.app.configs.save(
    ref,
    { "agent.yaml": { content: edit(current.content ?? ""), baseHash: current.hash } },
    HUMAN,
  );
}

/** Wakes `handle` with a human message and ends its turn; returns the tools its live process sees. */
async function toolsOf(app: T, driver: FakeDriver, handle: string, cookie: string) {
  await app.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [await app.refOf(handle)], body: "hi" },
  });
  const rt = await app.app.runtimes.load((await row(app, handle)).id);
  await rt?.settled();
  const p = driver.startsOf(handle).at(-1);
  if (!p) throw new Error(`${handle} not started`);
  p.emit(...ev.fullTurn());
  await rt?.settled();
  const r = await mcpCall(
    `http://127.0.0.1:${app.app.agentListener.port}`,
    p.spec.env.BROWNIE_AGENT_TOKEN as string,
    "tools/list",
    {},
  );
  return {
    proc: p,
    tools: r.json.result.tools as {
      name: string;
      inputSchema: { properties: Record<string, { enum?: string[] }> };
    }[],
  };
}

test("done-when 4: a new agent has no spawn_agent; after a human saves may_spawn and it restarts, it has it", async () => {
  const { t, driver } = await setup();
  await t.app.agents.create(
    {
      profile: "lead",
      handle: "lead",
      displayName: "Lead",
      description: "",
      reportsTo: "or",
      credential: "work",
    },
    HUMAN,
  );
  const ref = await t.refOf("lead");
  expect(parse(await agentDoc(docAt(t.db, ref, "agent.yaml")))).not.toHaveProperty("may_spawn");
  const { cookie } = await t.signUpUser();
  const first = await toolsOf(t, driver, "lead", cookie);
  const names = first.tools.map((x) => x.name);
  expect(names).not.toContain("spawn_agent");
  expect(names).not.toContain("terminate_agent");

  await saveYaml(t, "lead", (y) => `${y}may_spawn:\n  - designer\n`);
  // The save restarts the idle agent: its process stops and the next message starts it on the new config.
  await (await t.app.runtimes.load((await row(t, "lead")).id))?.settled();
  await vi.waitFor(() => expect(first.proc.stopped).toBe(true));
  const next = await toolsOf(t, driver, "lead", cookie);
  expect(next.proc).not.toBe(first.proc);
  const spawn = next.tools.find((x) => x.name === "spawn_agent");
  expect(spawn?.inputSchema.properties.profile?.enum).toEqual(["designer"]);
  expect(next.tools.map((x) => x.name)).toContain("terminate_agent");
});

test("Review Focus 4: may_spawn names a profile that is deleted by hand: the enum skips it, a direct spawn is refused", async () => {
  const { t, driver } = await setup();
  await t.app.agents.create(
    {
      profile: "lead",
      handle: "lead",
      description: "",
      reportsTo: "or",
      credential: "work",
      maySpawn: ["designer", "ghost"],
    },
    HUMAN,
  );
  await new ConfigDocuments(t.db).removeOwner({ kind: "profile", id: "ghost" });
  await t.app.profiles.scan();
  const { cookie } = await t.signUpUser();
  const { tools } = await toolsOf(t, driver, "lead", cookie);
  const spawn = tools.find((x) => x.name === "spawn_agent") as
    | ((typeof tools)[number] & { description: string })
    | undefined;
  expect(spawn?.inputSchema.properties.profile?.enum).toEqual(["designer"]);
  // The description lists the profile on one line, with its bundled skill.
  expect(spawn?.description).toContain(
    "Your profiles:\n- designer (Claude Code): Reviews UI. Skills: frontend-design",
  );
  expect(spawn?.description).not.toContain("ghost");
  const lead = await row(t, "lead");
  expect(
    await t.app.spawner.spawn(
      lead.id,
      { profile: "ghost", description: "Haunts", prompt: "Boo" },
      null,
    ),
  ).toEqual({
    ok: false,
    message: "Profile ghost is missing or invalid; ask your manager to fix it.",
  });
});

test("a spawned child's agent.yaml is a profile copy without projects or credential; both follow its spawner live", async () => {
  const { t } = await setup();
  await t.app.agents.create(
    {
      profile: "lead",
      handle: "lead",
      displayName: "Lead",
      description: "",
      reportsTo: "or",
      credential: "work",
      projects: ["app", "docs"],
      maySpawn: ["dev"],
    },
    HUMAN,
  );
  const lead = await row(t, "lead");
  await asRunning(t.app, lead);
  const r = await t.app.spawner.spawn(
    lead.id,
    { profile: "dev", description: "Does the work", prompt: "Do it", suffix: "c1" },
    null,
  );
  if (!r.ok) throw new Error(r.message);
  const child = await row(t, r.handle);
  const yaml = parse(await agentDoc(docAt(t.db, child.ref, "agent.yaml")));
  expect(yaml).toEqual({ harness: "claude", runner: "this-machine-host" });
  expect(await agentDoc(docAt(t.db, child.ref, "persona.md"))).toBe("# dev\n");

  const effective = () => t.app.resolver.effective(child, lead);
  expect((await effective()).config).toMatchObject({
    credential: "work",
    projects: ["app", "docs"],
  });
  // The spawner's own save reaches the child's next start: nothing was copied into the child.
  await saveYaml(t, "lead", (y) =>
    y.replace("credential: work", "credential: spare").replace(/projects:\n(\s+- \w+\n)+/, ""),
  );
  expect((await effective()).config).toMatchObject({ credential: "spare", projects: [] });
});

test("an agent a session spawned shows, and follows, the session's parent's credential and projects (I3)", async () => {
  const { t } = await setup();
  await t.app.agents.create(
    {
      profile: "lead",
      handle: "lead",
      displayName: "Lead",
      description: "",
      reportsTo: "or",
      credential: "work",
      projects: ["app", "docs"],
      maySpawn: ["dev"],
    },
    HUMAN,
  );
  const lead = await row(t, "lead");
  await asRunning(t.app, lead);
  const spawn = async (suffix: string) => {
    const r = await t.app.spawner.spawn(
      lead.id,
      { profile: "dev", description: "Does the work", prompt: "Do it", suffix },
      null,
    );
    if (!r.ok) throw new Error(r.message);
    return row(t, r.handle);
  };
  // A session of lead (it has no config of its own), and a child it spawned.
  const session = await spawn("b1");
  await t.sql`update agents set kind = 'session', started_by = ${lead.id} where id = ${session.id}`;
  const child = await spawn("c1");
  await t.sql`update agents set reports_to = ${session.id} where id = ${child.id}`;
  expect(await t.app.agents.summary(child.ref, SYSTEM)).toMatchObject({
    credential: "work",
    projects: ["app", "docs"],
  });
  // A change to lead's credential or projects reaches it like lead's own children.
  const changes = dbConfigChangeAgents(t.db, t.app.resolver, t.app.configStore);
  expect(await changes.liveChildren(lead.id)).toContain(child.id);
  expect(await changes.liveChildren(lead.id, { followingCredential: true })).toContain(child.id);
});
