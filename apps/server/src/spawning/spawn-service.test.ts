import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Db, schema } from "@brownie/db";
import type { ServerMessage } from "@brownie/shared";
import { mentionOf } from "@brownie/shared/mentions";
import { and, asc, eq } from "drizzle-orm";
import { afterEach, expect, test, vi } from "vitest";
import { parse } from "yaml";
import { agentDoc, docAt, setAgentDoc, testConfigStore } from "../agents/testing/config-agents.ts";
import { FakeDriver } from "../agents/testing/fake-driver.ts";
import { ConfigDocuments } from "../config-docs/documents.ts";
import { writeKitFiles } from "../kits/testing/kit-files.ts";
import { type AgentRecord, principalsByHandles } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { writeProfileFiles } from "../profiles/testing/profile-files.ts";
import { agentRowOf, makeTestApp } from "../test/helpers.ts";
import { seedTestPrincipal, testRef } from "../test/principals.ts";
import { asRunning } from "../test/running.ts";
import { SpawnService } from "./spawn-service.ts";

type T = Awaited<ReturnType<typeof makeTestApp>>;
let t: T | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await t?.close();
  t = undefined;
});

const writeProfile = (app: { db: Db; brownieHome: string }, name: string, y: string) =>
  writeProfileFiles(app.db, app.brownieHome, name, {
    "profile.yaml": y,
    "AGENTS.md": `# ${name}\n`,
  });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/**
 * An app with projects app/web/docs, secrets gh-work/npm, a spawner `lead` (projects app, web; GH_TOKEN: gh-work;
 * may spawn tech-lead and dev) and `pm`, which reports to it.
 */
async function setup() {
  const driver = new FakeDriver();
  t = await makeTestApp({ harnesses: { claude: { driver } } });
  const app = t;
  for (const name of ["app", "web", "docs"]) {
    await app.db.insert(schema.projects).values({
      id: randomUUID(),
      name,
      hostPath: mkdtempSync(path.join(tmpdir(), `bwn-${name}-`)),
    });
  }
  for (const key of ["gh-work", "npm"]) {
    const id = randomUUID();
    await app.db
      .insert(schema.secrets)
      .values({ id, key, displayName: key, valueEnc: app.app.vault.seal("v", `secrets:${id}`) });
  }
  await writeProfile(
    app,
    "tech-lead",
    "display_name: Tech Lead\ndescription: Plans.\nharness: claude\nrunner: this-machine-host\nsecrets:\n  GH_TOKEN: gh-work\n  NPM_TOKEN: npm\n",
  );
  await writeProfile(
    app,
    "dev",
    "display_name: Dev\ndescription: Builds.\nharness: claude\nrunner: this-machine-host\n",
  );
  const lead = await app.seedAgent({ handle: "lead", yaml: LEAD });
  // I2 §6.2: spawning follows what the spawner's running process started with.
  await asRunning(app.app, lead);
  const pm = await app.seedAgent({ handle: "pm", reportsTo: lead.id });
  return { t: app, driver, lead, pm };
}

const LEAD = {
  may_spawn: ["tech-lead", "dev"],
  secrets: { GH_TOKEN: "gh-work" },
  projects: ["app", "web"],
};
/** Hand-edits an agent's agent.yaml: its current config (the running process keeps what it started with). */
async function writeYaml(app: T, a: AgentRecord, text: string) {
  await setAgentDoc(docAt(app.db, a.ref, "agent.yaml"), text);
}
/** The lead's agent.yaml: `harness: claude\nrunner: this-machine-host`, its credential (kept from the seed) and `yaml`. */
async function writeLead(app: T, lead: AgentRecord, yaml: Record<string, unknown>) {
  const file = docAt(app.db, lead.ref, "agent.yaml");
  const { credential } = parse(await agentDoc(file));
  await setAgentDoc(
    file,
    JSON.stringify({ harness: "claude", runner: "this-machine-host", credential, ...yaml }),
  );
}
const childYaml = async (app: T, ref: string) =>
  parse(await agentDoc(docAt(app.db, ref, "agent.yaml")));

const args = (o: Partial<{ profile: string; suffix: string }> = {}) => ({
  profile: "tech-lead",
  description: "Plans the work",
  prompt: "Write a plan",
  ...o,
});

async function events(app: T, agentId: string) {
  const rows = await app.db
    .select()
    .from(schema.sessionEvents)
    .where(eq(schema.sessionEvents.agentId, agentId))
    .orderBy(asc(schema.sessionEvents.seq));
  return rows.map((r) => ({ seq: r.seq, event: { ...(r.payload as object), type: r.type } }));
}
async function peerRowsTo(app: T, agentId: string) {
  return app.db
    .select()
    .from(schema.messages)
    .where(and(eq(schema.messages.toId, agentId), eq(schema.messages.kind, "peer_joined")));
}
async function messagesTo(app: T, agentId: string) {
  return app.db
    .select()
    .from(schema.messages)
    .where(and(eq(schema.messages.toId, agentId), eq(schema.messages.kind, "message")));
}
const folders = (app: T) => readdirSync(path.join(app.brownieHome, "agents")).sort();
const agentCount = async (app: T) => (await app.db.select().from(schema.agents)).length;

/** A spawned child row inserted directly (no folder): seeds children to show a spawn isn't refused for them. */
async function seedChild(
  app: T,
  lead: AgentRecord,
  handle: string,
  o: { terminated?: boolean } = {},
) {
  const principal = await seedTestPrincipal(app.db, "agent", handle);
  await app.db.insert(schema.agents).values({
    id: principal.id,
    displayName: handle,
    kind: "ephemeral",
    reportsTo: lead.id,
    ...(o.terminated ? { terminatedAt: new Date() } : {}),
  });
}

test("spawn: child row, a config copy without projects or credential, brief, spawned event, peer rows (spawner excluded), no note", async () => {
  const { t, lead, pm } = await setup();
  const r = await fixed(t).spawn(lead.id, args({ suffix: "x1" }), "toolu_1");
  expect(r).toMatchObject({
    ok: true,
    handle: "tech-lead-x1-abcde",
    status: "hibernated",
  });
  const child = await agentRowOf(t.app, "tech-lead-x1-abcde");
  expect(r.ok && r.agentId).toBe(child?.id);
  expect(child).toMatchObject({
    kind: "ephemeral",
    reportsTo: lead.id,
    // Spec §5.2: a profile's display name labels the profile; a spawned agent's is its handle.
    displayName: "tech-lead-x1-abcde",
    description: "Plans the work",
  });
  if (!child) throw new Error("no child");
  // The profile copied, display_name and description out; projects and credential follow the spawner live (spec §9).
  // The profile's own secrets map, NPM_TOKEN included though the spawner doesn't hold it (spec §9).
  expect(r.ok && "note" in r).toBe(false);
  expect(await childYaml(t, child.ref)).toEqual({
    harness: "claude",
    runner: "this-machine-host",
    secrets: { GH_TOKEN: "gh-work", NPM_TOKEN: "npm" },
  });
  expect((await t.app.resolver.effective(child, lead)).config.secrets).toEqual({
    GH_TOKEN: "gh-work",
    NPM_TOKEN: "npm",
  });
  expect(await agentDoc(docAt(t.db, child.ref, "persona.md"))).toBe("# tech-lead\n");
  // Every project the spawner holds (a profile lists none); its credential.
  const leadNow = await t.app.resolver.effective(lead);
  expect((await t.app.resolver.effective(child, lead)).config).toMatchObject({
    projects: ["app", "web"],
    credential: leadNow.config.credential,
  });
  // The brief is a message from the spawner (it may already be delivered: the hand-off is not awaited).
  expect(await messagesTo(t, child.id)).toEqual([
    expect.objectContaining({
      fromId: lead.id,
      body: "Write a plan",
      fromToolUseId: "toolu_1",
    }),
  ]);
  expect((await events(t, child.id))[0]).toMatchObject({
    seq: 1,
    event: { type: "spawned", by: mentionOf(testRef(lead.id)), profile: "tech-lead" },
  });
  expect(await peerRowsTo(t, pm.id)).toEqual([
    expect.objectContaining({ kind: "peer_joined", subjectAgentId: child.id, notice: "peer" }),
  ]);
  expect(await peerRowsTo(t, lead.id)).toEqual([]);
});

test("a spawned agent runs on its spawner's runner whatever its profile says", async () => {
  const { t, lead } = await setup();
  await writeProfile(t, "plain", "harness: claude\ndescription: Plain.\n");
  await writeProfile(
    t,
    "boxed",
    "harness: claude\ndescription: Boxed.\nrunner: this-machine-docker\n",
  );
  const runnerOf = async (profile: string, suffix: string) => {
    const r = await fixed(t).spawn(lead.id, args({ profile, suffix }), null);
    if (!r.ok) throw new Error(r.message);
    const child = await agentRowOf(t.app, r.handle);
    return (await childYaml(t, child?.ref ?? "")).runner;
  };
  // A spawner on Host: a profile naming no runner, Docker or Host, the child's copy names Host.
  await writeLead(t, lead, { ...LEAD, may_spawn: ["plain", "boxed", "tech-lead"] });
  await asRunning(t.app, lead);
  expect(await runnerOf("plain", "a")).toBe("this-machine-host");
  expect(await runnerOf("boxed", "b")).toBe("this-machine-host");
  // A spawner on Docker: a profile naming Host gives a child on Docker.
  await writeLead(t, lead, {
    ...LEAD,
    may_spawn: ["plain", "boxed", "tech-lead"],
    runner: "this-machine-docker",
  });
  await asRunning(t.app, lead);
  expect(await runnerOf("tech-lead", "c")).toBe("this-machine-docker");
  expect(await runnerOf("plain", "d")).toBe("this-machine-docker");
});

test("a bypass profile is refused for a spawner whose runner isn't sandboxed, and spends nothing", async () => {
  const { t, lead } = await setup();
  await writeProfile(
    t,
    "free",
    "harness: claude\ndescription: Free.\nrunner: this-machine-docker\npermission_mode: bypass\n",
  );
  await writeLead(t, lead, { ...LEAD, may_spawn: ["free"] });
  await asRunning(t.app, lead);
  const before = { folders: folders(t), agents: await agentCount(t) };
  expect(await fixed(t).spawn(lead.id, args({ profile: "free" }), null)).toEqual({
    ok: false,
    message:
      "Profile free runs in bypass mode, which needs a sandboxed runner. Spawned agents run on your runner, which isn't sandboxed, so you can't spawn it.",
  });
  expect(folders(t)).toEqual(before.folders);
  expect(await agentCount(t)).toBe(before.agents);
  // On a sandboxed runner the same profile spawns.
  await writeLead(t, lead, { ...LEAD, may_spawn: ["free"], runner: "this-machine-docker" });
  await asRunning(t.app, lead);
  expect(await fixed(t).spawn(lead.id, args({ profile: "free" }), null)).toMatchObject({
    ok: true,
  });
});

test("spawn copies the profile's harness into the child's agent.yaml", async () => {
  const { t, lead } = await setup();
  await writeProfile(t, "plain", "harness: claude\ndescription: Plain.\n");
  await writeLead(t, lead, { ...LEAD, may_spawn: ["plain"] });
  await asRunning(t.app, lead);
  const r = await fixed(t).spawn(lead.id, args({ profile: "plain", suffix: "h" }), null);
  if (!r.ok) throw new Error(r.message);
  const child = await agentRowOf(t.app, r.handle);
  expect((await childYaml(t, child?.ref ?? "")).harness).toBe("claude");
});

test("a successful spawn publishes principal_updated for the new agent, a refused one doesn't", async () => {
  const { t, lead } = await setup();
  const seen: ServerMessage[] = [];
  t.app.bus.subscribeAll((m) => seen.push(m));
  await fixed(t).spawn(lead.id, args({ profile: "ghost", suffix: "no" }), null);
  expect(seen.filter((m) => m.type === "principal_updated")).toEqual([]);
  await fixed(t).spawn(lead.id, args({ suffix: "p1" }), null);
  expect(seen.filter((m) => m.type === "principal_updated")).toEqual([
    {
      type: "principal_updated",
      principal: expect.objectContaining({
        handle: "tech-lead-p1-abcde",
        kind: "agent",
        state: "live",
      }),
    },
  ]);
});

test("the handle is <profile>-<5 random>, or <profile>-<suffix>-<5 random>; the mention carries it, and its display name is the handle", async () => {
  const { t, lead } = await setup();
  await writeProfile(
    t,
    "designer",
    "display_name: Designer\ndescription: Designs.\nharness: claude\nrunner: this-machine-host\n",
  );
  await writeLead(t, lead, { ...LEAD, may_spawn: ["designer"] });
  await asRunning(t.app, lead);
  const r = await fixed(t).spawn(lead.id, args({ profile: "designer" }), null);
  if (!r.ok) throw new Error(r.message);
  expect(r.handle).toMatch(/^designer-[a-z0-9]{5}$/);
  expect(r.mention).toMatch(new RegExp(`\\|${r.handle}>$`));
  expect(r.note).toBeUndefined();
  const withSuffix = await t.app.spawner.spawn(
    lead.id,
    args({ profile: "designer", suffix: "ux" }),
    null,
  );
  if (!withSuffix.ok) throw new Error(withSuffix.message);
  expect(withSuffix.handle).toMatch(/^designer-ux-[a-z0-9]{5}$/);
  expect(withSuffix.mention).toContain(`|${withSuffix.handle}>`);
  const child = await agentRowOf(t.app, r.handle);
  expect(child?.displayName).toBe(r.handle);
});

test("refusals spend nothing: profile not allowed, bad suffix, shutdown", async () => {
  const { t, lead } = await setup();
  await writeProfile(
    t,
    "other",
    "description: Other.\nharness: claude\nrunner: this-machine-host\n",
  );
  const solo = await t.seedAgent({ handle: "solo" });
  const before = { folders: folders(t), agents: await agentCount(t) };
  const unchanged = async () => {
    expect(folders(t)).toEqual(before.folders);
    expect(await agentCount(t)).toBe(before.agents);
  };
  const spawn = (a: Parameters<typeof args>[0], id = lead.id) => fixed(t).spawn(id, args(a), null);

  expect(await spawn({ profile: "other" })).toEqual({
    ok: false,
    message: "You can't spawn profile other.",
  });
  await unchanged();
  expect(await spawn({ suffix: "a".repeat(40) })).toEqual({
    ok: false,
    message: "That suffix is too long for profile tech-lead; use a shorter one.",
  });
  await unchanged();
  expect(await spawn({ suffix: "bad-" })).toEqual({
    ok: false,
    message: "A suffix can't end with a hyphen.",
  });
  expect(await fixed(t).spawn(lead.id, { ...args(), description: "  " }, null)).toEqual({
    ok: false,
    message: "Give a description of 1 to 500 characters.",
  });
  expect(await fixed(t).spawn(lead.id, { ...args(), prompt: " " }, null)).toEqual({
    ok: false,
    message: "Message is empty",
  });
  // A persistent agent with no running process (I2 §6.2), without may_spawn, and an unknown caller.
  expect(await spawn({}, solo.id)).toEqual({ ok: false, message: "@solo isn't running." });
  await asRunning(t.app, solo);
  expect(await spawn({}, solo.id)).toEqual({ ok: false, message: "You can't spawn agents." });
  expect(await spawn({}, randomUUID())).toEqual({ ok: false, message: "You can't spawn agents." });
  await unchanged();

  // Shutdown.
  const closing = new SpawnService({ ...serviceDeps(t), closing: () => true });
  const n = { folders: folders(t), agents: await agentCount(t) };
  expect(await closing.spawn(lead.id, args({ suffix: "late" }), null)).toEqual({
    ok: false,
    message: "Brownie is shutting down; spawn again after it restarts.",
  });
  expect(folders(t)).toEqual(n.folders);
  expect(await agentCount(t)).toBe(n.agents);
});

test("an auto lead with deny rules spawns a bypass profile; the child's copy keeps the profile's permission mode and rules", async () => {
  const { t, lead } = await setup();
  // Bypass needs a sandboxed runner, and the child runs on its spawner's.
  await writeLead(t, lead, { ...LEAD, runner: "this-machine-docker" });
  await asRunning(t.app, lead);
  await setAgentDoc(
    docAt(t.db, lead.ref, "settings.json"),
    JSON.stringify({ permissions: { deny: ["Bash(rm:*)"] } }),
  );
  await writeProfile(
    t,
    "dev",
    "display_name: Dev\ndescription: Runs free.\nharness: claude\nrunner: this-machine-docker\npermission_mode: bypass\n",
  );
  await writeProfileFiles(t.db, t.brownieHome, "dev", {
    "settings.json": JSON.stringify({ permissions: { deny: ["WebFetch"] } }),
  });
  const r = await fixed(t).spawn(lead.id, args({ profile: "dev" }), null);
  expect(r).toMatchObject({ ok: true, handle: "dev-abcde" });
  const child = await agentRowOf(t.app, "dev-abcde");
  if (!child) throw new Error("no child");
  expect(await childYaml(t, child.ref)).toMatchObject({ permission_mode: "bypass" });
  const settings = await agentDoc(docAt(t.db, child.ref, "settings.json"));
  // The child's copy is exactly the profile's (T-8 §9.3): the lead's `Bash(rm:*)` is not unioned in.
  expect(JSON.parse(settings)).toEqual({ permissions: { deny: ["WebFetch"] } });
});

test("a Codex profile is refused for a spawner on a Host runner, allowed on a sandboxed one; a Claude profile spawns from Host", async () => {
  const { t, lead } = await setup();
  await seedCredential(t, "team-key", "codex");
  await writeProfile(
    t,
    "cx",
    "display_name: Cx\ndescription: Codes.\nharness: codex\ncredential: team-key\nrunner: this-machine-docker\n",
  );
  await t.app.profiles.scanOne("cx");
  await writeLead(t, lead, { ...LEAD, may_spawn: ["cx", "dev"], runner: "this-machine-host" });
  await asRunning(t.app, lead);
  const before = { folders: folders(t), agents: await agentCount(t) };
  expect(await fixed(t).spawn(lead.id, args({ profile: "cx" }), null)).toEqual({
    ok: false,
    message:
      "Profile cx uses Codex, which needs a person's confirmation on a Host runner. Spawned agents run on your runner, which is a Host runner, so you can't spawn it.",
  });
  expect(folders(t)).toEqual(before.folders);
  expect(await agentCount(t)).toBe(before.agents);
  // A Claude profile from the same Host spawner is allowed.
  expect(await fixed(t).spawn(lead.id, args({ profile: "dev", suffix: "c" }), null)).toMatchObject({
    ok: true,
  });
  // The same Codex profile from a sandboxed spawner is allowed.
  await writeLead(t, lead, { ...LEAD, may_spawn: ["cx"], runner: "this-machine-docker" });
  await asRunning(t.app, lead);
  const r = await fixed(t).spawn(lead.id, args({ profile: "cx", suffix: "d" }), null);
  expect(r).toMatchObject({ ok: true });
  const child = await agentRowOf(t.app, (r as { handle: string }).handle);
  if (!child) throw new Error("no child");
  expect(await childYaml(t, child.ref)).toMatchObject({
    harness: "codex",
    runner: "this-machine-docker",
  });
});

test("a spawn of a profile for the other harness is refused: the child would run on the spawner's credential (spec §9.4)", async () => {
  const { t, lead } = await setup();
  await writeProfile(
    t,
    "cx-local",
    "display_name: Cx\ndescription: Codes.\nharness: codex\nrunner: this-machine-host\n",
  );
  await t.app.profiles.scanOne("cx-local");
  await writeLead(t, lead, { ...LEAD, may_spawn: ["cx-local"], runner: "this-machine-host" });
  await asRunning(t.app, lead);
  expect(await fixed(t).spawn(lead.id, args({ profile: "cx-local" }), null)).toEqual({
    ok: false,
    message: "Profile cx-local has no credential for Codex. Set one on the profile.",
  });
});

/** A credential row of `harness`, named `name`, for a profile to list. */
async function seedCredential(app: T, name: string, harness: "claude" | "codex") {
  const id = randomUUID();
  await app.db.insert(schema.credentials).values({
    id,
    name,
    harness,
    kind: "api_key",
    valueEnc: app.app.vault.seal("v", `credentials:${id}`),
  });
  return id;
}
const CODEX_PROFILE =
  "display_name: Cx\ndescription: Codes.\nharness: codex\nrunner: this-machine-host\n";

test("a Claude Code lead spawning a Codex profile with no credential is refused and nothing is materialized", async () => {
  const { t, lead } = await setup();
  await writeProfile(t, "cx-local", CODEX_PROFILE);
  await t.app.profiles.scanOne("cx-local");
  await writeLead(t, lead, { ...LEAD, may_spawn: ["cx-local"], runner: "this-machine-host" });
  await asRunning(t.app, lead);
  const foldersBefore = folders(t);
  const agentsBefore = await agentCount(t);
  expect(await fixed(t).spawn(lead.id, args({ profile: "cx-local" }), null)).toEqual({
    ok: false,
    message: "Profile cx-local has no credential for Codex. Set one on the profile.",
  });
  expect(folders(t)).toEqual(foldersBefore);
  expect(await agentCount(t)).toBe(agentsBefore);
});

test("a profile's credential is copied into the child's agent.yaml, and the child runs on it, not its spawner's", async () => {
  const { t, lead } = await setup();
  await seedCredential(t, "team-key", "codex");
  await writeProfile(t, "cx-local", `${CODEX_PROFILE}credential: team-key\n`);
  await t.app.profiles.scanOne("cx-local");
  await writeLead(t, lead, { ...LEAD, may_spawn: ["cx-local"], runner: "this-machine-docker" });
  await asRunning(t.app, lead);
  const r = await fixed(t).spawn(lead.id, args({ profile: "cx-local" }), null);
  expect(r).toMatchObject({ ok: true });
  const child = await agentRowOf(t.app, (r as { handle: string }).handle);
  if (!child) throw new Error("no child");
  expect(await childYaml(t, child.ref)).toMatchObject({ harness: "codex", credential: "team-key" });
  expect((await t.app.resolver.effective(child, lead)).config.credential).toBe("team-key");
});

test("a same-harness profile without a credential leaves the child's yaml without one, and the child follows the spawner's credential", async () => {
  const { t, lead } = await setup();
  const r = await fixed(t).spawn(lead.id, args({ profile: "dev" }), null);
  expect(r).toMatchObject({ ok: true });
  const child = await agentRowOf(t.app, (r as { handle: string }).handle);
  if (!child) throw new Error("no child");
  expect(await childYaml(t, child.ref)).not.toHaveProperty("credential");
  const leadNow = await t.app.resolver.effective(lead);
  expect((await t.app.resolver.effective(child, lead)).config.credential).toBe(
    leadNow.config.credential,
  );
});

test("Review Focus 1: a profile credential deleted by hand after the spawn list was set fails the spawn as missing or invalid; nothing is materialized", async () => {
  const { t, lead } = await setup();
  await seedCredential(t, "team-key", "codex");
  await writeProfile(t, "cx-local", `${CODEX_PROFILE}credential: team-key\n`);
  await t.app.profiles.scanOne("cx-local");
  await writeLead(t, lead, { ...LEAD, may_spawn: ["cx-local"], runner: "this-machine-docker" });
  await asRunning(t.app, lead);
  await t.db.delete(schema.credentials).where(eq(schema.credentials.name, "team-key"));
  const foldersBefore = folders(t);
  const agentsBefore = await agentCount(t);
  expect(await fixed(t).spawn(lead.id, args({ profile: "cx-local" }), null)).toEqual({
    ok: false,
    message: "Profile cx-local is missing or invalid; ask your manager to fix it.",
  });
  expect(folders(t)).toEqual(foldersBefore);
  expect(await agentCount(t)).toBe(agentsBefore);
});

test("a spawner is never refused for its live children: a spawn past five live children succeeds", async () => {
  const { t, lead } = await setup();
  for (const handle of ["dev-a", "dev-b", "dev-c", "dev-d", "dev-e", "dev-f"])
    await seedChild(t, lead, handle);
  expect(await fixed(t).spawn(lead.id, args({ suffix: "more" }), null)).toMatchObject({
    ok: true,
    handle: "tech-lead-more-abcde",
  });
});

test("a spawner is never refused for how many it spawned in an hour: a twenty-second spawn succeeds", async () => {
  const { t, lead } = await setup();
  for (let i = 0; i < 21; i++) await seedChild(t, lead, `dev-h${i}`, { terminated: true });
  expect(await fixed(t).spawn(lead.id, args({ suffix: "more" }), null)).toMatchObject({
    ok: true,
    handle: "tech-lead-more-abcde",
  });
});

test("an ephemeral caller can't spawn, whatever its agent.yaml says", async () => {
  const { t, lead } = await setup();
  const r = await fixed(t).spawn(lead.id, args({ profile: "dev", suffix: "s" }), null);
  if (!r.ok) throw new Error(r.message);
  const child = await t.app.store.agentByIdSystem(r.agentId);
  if (!child) throw new Error("no child");
  // Even running, with may_spawn hand-written into its copy.
  await writeYaml(t, child, "harness: claude\nrunner: this-machine-host\nmay_spawn: [dev]\n");
  await asRunning(t.app, child);
  expect(await fixed(t).spawn(r.agentId, args({ profile: "dev" }), null)).toEqual({
    ok: false,
    message: "You can't spawn agents.",
  });
});

/** Gates `workspace.seedWorkspace`: each call seeds for real, then waits for `gate`. */
function gateMaterialize(app: T) {
  const gate = deferred();
  const started: string[] = [];
  const entered = deferred();
  const real = app.app.workspace.seedWorkspace.bind(app.app.workspace);
  let want = 1;
  vi.spyOn(app.app.workspace, "seedWorkspace").mockImplementation(async (...a) => {
    await real(...a);
    started.push(a[2].handle);
    if (started.length >= want) entered.resolve();
    await gate.promise;
  });
  return {
    gate,
    started,
    /** Resolves once `n` materializes are in flight. */
    waitFor(n: number) {
      want = n;
      if (started.length >= n) entered.resolve();
      return entered.promise;
    },
  };
}

test("a spawn racing an archive of its spawner: the archive refuses or the spawn refuses, never an archived spawner with a live child", async () => {
  const { t, lead, pm } = await setup();
  await t.db
    .update(schema.agents)
    .set({ reportsTo: lead.reportsTo })
    .where(eq(schema.agents.id, pm.id));
  const g = gateMaterialize(t);
  const spawning = fixed(t).spawn(lead.id, args({ suffix: "race" }), null);
  await g.waitFor(1);
  // The archive commits while materialize is in flight: the spawn must refuse under its lock.
  await t.app.agents.archive(await t.refOf("lead"), {
    kind: "human",
    ref: "k7x2m9qd",
    handle: "or",
  });
  g.gate.resolve();
  expect(await spawning).toEqual({ ok: false, message: "You can't spawn agents." });
  expect(await agentRowOf(t.app, "tech-lead-race-abcde")).toBeUndefined();
  expect(folders(t)).not.toContain("tech-lead-race-abcde");

  // The other order: a committed spawn makes the archive refuse.
  vi.restoreAllMocks();
  const lead2 = await t.seedAgent({ handle: "lead2", yaml: { may_spawn: ["dev"] } });
  await asRunning(t.app, lead2);
  const r = await fixed(t).spawn(lead2.id, args({ profile: "dev", suffix: "k" }), null);
  expect(r.ok).toBe(true);
  await expect(
    t.app.agents.archive(await t.refOf("lead2"), { kind: "human", ref: "k7x2m9qd", handle: "or" }),
  ).rejects.toMatchObject({
    status: 409,
    code: "has_reports",
  });
  expect((await agentRowOf(t.app, "lead2"))?.archivedAt).toBeNull();
});

test("a failed seed removes the child's config/ too: nothing is left behind", async () => {
  const { t, lead } = await setup();
  const before = { folders: folders(t), agents: await agentCount(t) };
  vi.spyOn(t.app.workspace, "seedWorkspace").mockRejectedValue(new Error("disk full"));
  expect(await fixed(t).spawn(lead.id, args({ suffix: "f" }), null)).toEqual({
    ok: false,
    message: "Setting up @tech-lead-f-abcde failed; ask your manager to check the server log.",
  });
  expect(folders(t)).toEqual(before.folders);
  expect(await agentCount(t)).toBe(before.agents);
});

test("five taken names in a row: the spawn gives up, with nothing created", async () => {
  const { t, lead } = await setup();
  await seedTestPrincipal(t.db, "human", "tech-lead-aaaaa");
  const before = { folders: folders(t), agents: await agentCount(t) };
  const stuck = new SpawnService({ ...serviceDeps(t), random: () => "aaaaa" });
  expect(await stuck.spawn(lead.id, args(), null)).toEqual({
    ok: false,
    message: "Couldn't find a free name for tech-lead; try again.",
  });
  expect(folders(t)).toEqual(before.folders);
  expect(await agentCount(t)).toBe(before.agents);
});

test("a profile name too long to spawn from is refused with nothing created", async () => {
  const { t, lead } = await setup();
  const long = "t".repeat(35);
  await writeProfile(t, long, "description: Long.\nharness: claude\nrunner: this-machine-host\n");
  await writeLead(t, lead, { ...LEAD, may_spawn: [long] });
  await asRunning(t.app, lead);
  const before = { folders: folders(t), agents: await agentCount(t) };
  expect(await fixed(t).spawn(lead.id, args({ profile: long }), null)).toEqual({
    ok: false,
    message: `Profile ${long}'s name is too long to spawn from.`,
  });
  expect(folders(t)).toEqual(before.folders);
  expect(await agentCount(t)).toBe(before.agents);
});

test("a taken handle retries a new random ending: a human holds one at the pre-read, another lands after it", async () => {
  const { t, lead } = await setup();
  // A human's handle holds the first name: the pre-read skips it.
  await seedTestPrincipal(t.db, "human", "tech-lead-aaaaa");
  // A human's handle lands after the pre-read (during materialize): the principal insert in the transaction refuses it.
  const realMaterialize = t.app.workspace.seedWorkspace.bind(t.app.workspace);
  vi.spyOn(t.app.workspace, "seedWorkspace").mockImplementation(async (...a) => {
    if (a[2].handle === "tech-lead-bbbbb")
      await seedTestPrincipal(t.db, "human", "tech-lead-bbbbb");
    return realMaterialize(...a);
  });
  const before = folders(t);
  const suffixes = ["aaaaa", "bbbbb", "ddddd"];
  const svc = new SpawnService({ ...serviceDeps(t), random: () => suffixes.shift() ?? "zzzz" });
  expect(await svc.spawn(lead.id, args(), null)).toMatchObject({
    ok: true,
    handle: "tech-lead-ddddd",
  });
  // Only the winner's folder was added: the one made for the refused name was removed.
  expect(folders(t)).toHaveLength(before.length + 1);
  const holder = (await principalsByHandles(t.db, ["tech-lead-ddddd"], SYSTEM)).get(
    "tech-lead-ddddd",
  );
  expect(holder?.kind).toBe("agent");
});

test("an agent that takes the name after the pre-read: the spawn retries, the winner's workspace stays and the loser's folder goes", async () => {
  const { t, lead } = await setup();
  let winner: AgentRecord | undefined;
  const before = folders(t);
  const realMaterialize = t.app.workspace.seedWorkspace.bind(t.app.workspace);
  vi.spyOn(t.app.workspace, "seedWorkspace").mockImplementation(async (...a) => {
    const made = await realMaterialize(...a);
    // The winner commits its agent (and writes its workspace) before the loser's transaction.
    winner ??= await t.seedAgent({ handle: "tech-lead-mine-aaaaa" });
    return made;
  });
  const words = ["aaaaa", "bbbbb"];
  const svc = new SpawnService({ ...serviceDeps(t), random: () => words.shift() ?? "zzzzz" });
  expect(await svc.spawn(lead.id, args({ suffix: "mine" }), null)).toMatchObject({
    ok: true,
    handle: "tech-lead-mine-bbbbb",
  });
  const refs = [await t.app.store.refOfAgent(winner?.id ?? "")];
  expect(folders(t)).toHaveLength(before.length + 2);
  expect(folders(t)).toContain(refs[0]);
});

test("a refusal under the lock leaves no principal behind", async () => {
  const { t, lead } = await setup();
  // The pre-check passes; the re-check in the transaction refuses (the credential changed during materialize).
  const svc = new SpawnService(serviceDeps(t));
  const real = (svc as unknown as { check: (...a: unknown[]) => Promise<unknown> }).check.bind(svc);
  let calls = 0;
  vi.spyOn(svc as unknown as { check: () => Promise<unknown> }, "check").mockImplementation(
    async (...a: unknown[]) =>
      ++calls === 1 ? real(...a) : { ok: false, message: "refused under the lock" },
  );
  expect(await svc.spawn(lead.id, args({ suffix: "orph" }), null)).toEqual({
    ok: false,
    message: "refused under the lock",
  });
  expect(calls).toBe(2);
  expect((await principalsByHandles(t.db, ["tech-lead-orph-abcde"], SYSTEM)).size).toBe(0);
});

test("Review Focus 4: a profile that turned invalid or went missing after the spawner started is refused before anything is made", async () => {
  const { t, lead } = await setup();
  const before = folders(t);
  // A leftover template key makes the profile invalid (Review Focus 1).
  await writeProfile(
    t,
    "dev",
    "name: dev\ndescription: Builds.\nharness: claude\nrunner: this-machine-host\n",
  );
  expect(await fixed(t).spawn(lead.id, args({ profile: "dev" }), null)).toEqual({
    ok: false,
    message: "Profile dev is missing or invalid; ask your manager to fix it.",
  });
  await new ConfigDocuments(t.db).removeOwner({ kind: "profile", id: "tech-lead" });
  expect(await fixed(t).spawn(lead.id, args({ suffix: "gone" }), null)).toEqual({
    ok: false,
    message: "Profile tech-lead is missing or invalid; ask your manager to fix it.",
  });
  expect(folders(t)).toEqual(before);
});

test("I2 §6.2: a spawner whose current config can't be read refuses before anything is made", async () => {
  const { t, lead } = await setup();
  await writeYaml(t, lead, "runner: [local\n");
  const before = folders(t);
  expect(await fixed(t).spawn(lead.id, args(), null)).toEqual({
    ok: false,
    message: "Your configuration can't be read; ask your manager to fix it.",
  });
  expect(folders(t)).toEqual(before);
});

test("I2 §6.2: the allowlist is started's; the spawner's secrets don't gate a spawn", async () => {
  const { t, lead } = await setup();
  // The current config drops tech-lead and its secrets; the running process still started with both.
  await writeLead(t, lead, { ...LEAD, may_spawn: ["dev"], secrets: {} });
  const r = await fixed(t).spawn(lead.id, args({ suffix: "s1" }), null);
  if (!r.ok) throw new Error(r.message);
  // tech-lead's own secrets are granted whatever the spawner holds: nothing to note.
  expect(r.note).toBeUndefined();
  // Once the process restarts on the new config, tech-lead is no longer allowed.
  await asRunning(t.app, lead);
  expect(await fixed(t).spawn(lead.id, args({ suffix: "s2" }), null)).toEqual({
    ok: false,
    message: "You can't spawn profile tech-lead.",
  });
});

test("a caller with a manager is told to ask its manager", async () => {
  const { t, lead } = await setup();
  const boss = await t.seedAgent({ handle: "boss" });
  await t.sql`update agents set reports_to = ${boss.id} where id = ${lead.id}`;
  await writeProfile(t, "dev", "harness: claude\ndescription: Builds.\nrunner: Not-A-Name\n");
  expect(await fixed(t).spawn(lead.id, args({ profile: "dev" }), null)).toEqual({
    ok: false,
    message: "Profile dev is missing or invalid; ask your manager to fix it.",
  });
  await writeYaml(t, lead, "runner: [local\n");
  expect(await fixed(t).spawn(lead.id, args(), null)).toEqual({
    ok: false,
    message: "Your configuration can't be read; ask your manager to fix it.",
  });
});

/** A spawner whose random ending is always `abcde`, so a handle is `<profile>[-<suffix>]-abcde`. */
const fixed = (app: T) => new SpawnService({ ...serviceDeps(app), random: () => "abcde" });

function serviceDeps(app: T): ConstructorParameters<typeof SpawnService>[0] {
  return {
    db: app.db,
    store: app.app.store,
    profiles: app.app.profiles,
    kits: app.app.kits,
    workspace: app.app.workspace,
    configs: testConfigStore(app.app.db, app.brownieHome, app.app.workspaceLock),
    router: app.app.router,
    runtimes: app.app.runtimes,
    runners: app.app.runners,
    resolver: app.app.resolver,
    log: app.app.log,
    closing: () => false,
    publishPrincipal: app.app.publishPrincipal,
  };
}

test("a profile's kit lists projects the spawner doesn't hold: the note names them, sorted, and the child's grants are the spawner's", async () => {
  const { t, lead } = await setup();
  // A kit may list only projects that exist; the spawner holds app and web alone.
  for (const name of ["acme-web", "acme-api"])
    await t.db.insert(schema.projects).values({
      id: randomUUID(),
      name,
      hostPath: mkdtempSync(path.join(tmpdir(), `bwn-${name}-`)),
    });
  await writeKitFiles(t.db, t.brownieHome, "design", {
    "kit.yaml":
      "description: Design.\nprojects: [web, acme-web, acme-api]\nsecrets:\n  FIGMA_TOKEN: npm\n",
  });
  await writeProfile(
    t,
    "designer",
    "description: Designs.\nharness: claude\nrunner: this-machine-host\nkits: [design]\n",
  );
  await writeLead(t, lead, { ...LEAD, may_spawn: ["designer"] });
  await asRunning(t.app, lead);
  const r = await fixed(t).spawn(lead.id, args({ profile: "designer", suffix: "k1" }), null);
  if (!r.ok) throw new Error(r.message);
  expect(r.note).toBe("Not passed on, because you don't hold them: projects acme-api, acme-web.");
  const child = await agentRowOf(t.app, r.handle);
  if (!child) throw new Error("no child");
  // The copy keeps the profile's kits, and none of the kit's projects.
  expect((await childYaml(t, child.ref)).kits).toEqual(["design"]);
  const effective = await t.app.resolver.effective(
    (await t.app.store.agentByIdSystem(child.id)) as AgentRecord,
    lead,
  );
  expect(effective.config.projects).toEqual(["app", "web"]);
});

test("a Chief of Staff can't spawn: nothing reports to it, and nothing is created", async () => {
  const { t: app, lead } = await setup();
  // `lead` may spawn tech-lead and is running, so only the Chief of Staff lock can refuse this.
  await app.sql`update agents set chief_of_staff = true where id = ${lead.id}`;
  const spawned = await app.app.spawner.spawn(lead.id, args({ suffix: "a" }), null);
  expect(spawned).toMatchObject({ ok: false, message: "A Chief of Staff manages no agents." });
  expect(await agentCount(app)).toBe(2);
});
