import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { schema } from "@brownie/db";
import { createFakeClaude } from "@brownie/harness/testing";
import type { ChatAction, ChatPage } from "@brownie/shared";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { EventStore } from "../agents/event-store.ts";
import { callTool } from "../mcp/testing/mcp-client.ts";
import { agentActor } from "../principals/agent-actor.ts";
import { makeTestApp, TEST_ORIGIN } from "../test/helpers.ts";
import { FRAME_DETAIL_VERBS } from "./org-actions.ts";

/**
 * Spec §6.2: who hears of a Chief of Staff's action. Its owner gets every verb; everyone else only the four broadcast
 * kinds, under its ref (the attributed sender); a change whose subject is a Chief of Staff (itself, or another
 * human's) reaches its owner only. Its rows are its owner's chat alone. Frames are read off real sockets.
 */
type T = Awaited<ReturnType<typeof makeTestApp>>;
let t: T;
let url: string;
let wsBase: string;
let chiefToken: string;
let chiefId: string;
let chiefRef: string;
let owner: { id: string; cookie: string };
let other: { id: string; cookie: string };
let otherChiefRef: string;

type Frame = Record<string, unknown>;
const sockets: WebSocket[] = [];
async function connect(cookie: string) {
  const ws = new WebSocket(`${wsBase}/api/ws`, { headers: { cookie, origin: TEST_ORIGIN } });
  sockets.push(ws);
  const frames: Frame[] = [];
  ws.on("message", (d) => frames.push(JSON.parse(String(d))));
  await new Promise((r) => ws.once("open", r));
  return frames;
}
const orgActions = (frames: Frame[]) => frames.filter((f) => f.type === "org_action");
/** Waits until a frame the bus published after every earlier one has reached both sockets. */
async function settled(...all: Frame[][]) {
  const mark = `mark-${randomUUID()}`;
  t.app.bus.publishAll({ type: "library_changed", addFailed: mark });
  await vi.waitFor(
    () => {
      for (const f of all) expect(f.some((x) => x.addFailed === mark)).toBe(true);
    },
    { timeout: 5000 },
  );
}

const call = async (name: string, args: object) => {
  const r = await callTool(url, chiefToken, name, args);
  const text = r.content[0]?.text ?? "";
  expect(r.isError === true, text).toBe(false);
  return JSON.parse(text);
};
const credential = async (name: string) => {
  const id = randomUUID();
  await t.db.insert(schema.credentials).values({
    id,
    name,
    harness: "claude",
    kind: "oauth_token",
    valueEnc: t.app.vault.seal(`sk-ant-oat01-${name}`, `credentials:${id}`),
  });
};
const chief = async (handle: string, ownerId: string) => {
  const c = await t.seedAgent({ handle, reportsTo: ownerId });
  await t.db.update(schema.agents).set({ chiefOfStaff: true }).where(eq(schema.agents.id, c.id));
  return c;
};

beforeAll(async () => {
  t = await makeTestApp({
    env: { BROWNIE_CLAUDE_BIN: createFakeClaude({ scenario: "reply" }).bin },
  });
  url = `http://127.0.0.1:${t.app.agentListener.port}`;
  const o = await t.signUpUser({ handle: "or", name: "Or Levi" });
  const b = await t.signUpUser({ handle: "bea", name: "Bea Stone" });
  owner = { id: o.user.id, cookie: o.cookie };
  other = { id: b.user.id, cookie: b.cookie };
  await credential("work");
  await credential("spare");
  const c = await chief("or-chief-of-staff", owner.id);
  chiefId = c.id;
  chiefRef = c.ref;
  chiefToken = t.app.agentTokens.mint(chiefId).token;
  otherChiefRef = (await chief("bea-chief-of-staff", other.id)).ref;
  await t.app.listen({ port: 0, host: "127.0.0.1" });
  wsBase = `ws://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  for (const ws of sockets) ws.close();
  await t.close();
});

test("the owner's socket gets every verb; another human's gets agent_created but not task_status or settings_changed", async () => {
  const mine = await connect(owner.cookie);
  const theirs = await connect(other.cookie);
  await call("create_agent", { harness: "claude", handle: "chief-made", credential: "work" });
  const created = await t.refOf("chief-made");
  const { key } = await call("create_task", { title: "Ship it" });
  await call("update_task", { id: key, status: "in_progress" });
  await call("update_team_settings", { patch: { warmWindowMinutes: 7 } });
  await settled(mine, theirs);

  // Each verb once: the four broadcast kinds reach the owner through the broadcast, never a second time.
  expect(orgActions(mine)).toEqual([
    {
      type: "org_action",
      action: "agent_created",
      subjectKind: "agent",
      by: chiefRef,
      subject: created,
    },
    { type: "org_action", action: "task_created", subjectKind: "task", by: chiefRef, subject: key },
    // Its new status, so the toast can say where it moved.
    {
      type: "org_action",
      action: "task_status",
      subjectKind: "task",
      by: chiefRef,
      subject: key,
      detail: "in_progress",
    },
    {
      type: "org_action",
      action: "settings_changed",
      subjectKind: "settings",
      by: chiefRef,
      subject: "team",
    },
  ]);
  // The attributed sender: its ref (which resolves to the redacted principal for them), never its handle.
  expect(orgActions(theirs)).toEqual([
    {
      type: "org_action",
      action: "agent_created",
      subjectKind: "agent",
      by: chiefRef,
      subject: created,
    },
  ]);
  expect(JSON.stringify(theirs)).not.toContain("or-chief-of-staff");
  // The owner's chat refetches; the other human's is never told.
  expect(mine).toContainEqual({ type: "chat_changed", agent: chiefRef });
  expect(theirs.filter((f) => f.type === "chat_changed" && f.agent === chiefRef)).toEqual([]);
});

test("a change to the Chief of Staff's own credential reaches its owner only", async () => {
  const mine = await connect(owner.cookie);
  const theirs = await connect(other.cookie);
  const got = await call("get_agent", { target: "or-chief-of-staff" });
  await call("write_agent_file", {
    target: "or-chief-of-staff",
    file: "agent.yaml",
    content: JSON.stringify({
      harness: "claude",
      runner: "this-machine-host",
      credential: "spare",
    }),
    base_hash: got.files["agent.yaml"]?.hash ?? null,
  });
  await settled(mine, theirs);
  expect(orgActions(mine)).toContainEqual({
    type: "org_action",
    action: "credential_assigned",
    subjectKind: "agent",
    by: chiefRef,
    subject: chiefRef,
  });
  expect(orgActions(theirs)).toEqual([]);
});

test.each([
  ["itself", () => chiefRef],
  ["another human's Chief of Staff", () => otherChiefRef],
])("a broadcast kind whose subject is %s reaches the owner only", async (_, subject) => {
  const mine = await connect(owner.cookie);
  const theirs = await connect(other.cookie);
  await t.app.orgActions.emit(await agentActor(t.db, chiefId), {
    verb: "agent_unarchived",
    subjectKind: "agent",
    subject: subject(),
  });
  await settled(mine, theirs);
  expect(orgActions(mine)).toEqual([
    {
      type: "org_action",
      action: "agent_unarchived",
      subjectKind: "agent",
      by: chiefRef,
      subject: subject(),
    },
  ]);
  expect(orgActions(theirs)).toEqual([]);
});

test("a plain agent's frames are today's: the four kinds to everyone, nothing else", async () => {
  const plain = await t.seedAgent({ handle: "plain-hr", reportsTo: owner.id });
  const mine = await connect(owner.cookie);
  const theirs = await connect(other.cookie);
  const actor = await agentActor(t.db, plain.id);
  await t.app.orgActions.emit(actor, { verb: "task_status", subjectKind: "task", subject: "T-1" });
  await t.app.orgActions.emit(actor, {
    verb: "profile_created",
    subjectKind: "profile",
    subject: "dev",
  });
  await settled(mine, theirs);
  const frame = {
    type: "org_action",
    action: "profile_created",
    subjectKind: "profile",
    by: plain.ref,
    subject: "dev",
  };
  expect(orgActions(mine)).toEqual([frame]);
  expect(orgActions(theirs)).toEqual([frame]);
});

test("only the verbs of tasks and schedules may carry detail on a frame", () => {
  expect([...FRAME_DETAIL_VERBS].sort()).toEqual([
    "schedule_created",
    "task_assigned",
    "task_status",
  ]);
});

test.each([
  ["task_assigned", "task", "T-1", "dev"],
  ["task_status", "task", "T-1", "in_progress"],
  ["schedule_created", "schedule", "daily", "dev"],
] as const)(
  "%s carries its detail on the owner's frame",
  async (verb, subjectKind, subject, detail) => {
    const mine = await connect(owner.cookie);
    await t.app.orgActions.emit(await agentActor(t.db, chiefId), {
      verb,
      subjectKind,
      subject,
      detail,
    });
    await settled(mine);
    expect(orgActions(mine)).toEqual([
      { type: "org_action", action: verb, subjectKind, by: chiefRef, subject, detail },
    ]);
  },
);

test.each([
  ["browser_on", "browser", "browser", "browser"],
  ["agent_created", "agent", "dev-x", "secret-detail"],
  ["profile_created", "profile", "dev", "secret-detail"],
  ["settings_changed", "settings", "team", "secret-detail"],
  ["unlisted_future_verb", "settings", "team", "secret-detail"],
] as const)(
  "%s sends no detail on any frame, owner's or another human's",
  async (verb, subjectKind, subject, detail) => {
    const mine = await connect(owner.cookie);
    const theirs = await connect(other.cookie);
    // An unknown verb is cast: the types only allow today's verbs, a later one must not slip detail through.
    await t.app.orgActions.emit(await agentActor(t.db, chiefId), {
      verb: verb as never,
      subjectKind: subjectKind as never,
      subject,
      detail,
    });
    await settled(mine, theirs);
    for (const frames of [mine, theirs]) {
      for (const f of orgActions(frames).filter((x) => x.action === verb))
        expect(f).not.toHaveProperty("detail");
    }
    expect(JSON.stringify([mine, theirs])).not.toContain("secret-detail");
    expect(orgActions(mine).some((f) => f.action === verb)).toBe(true);
  },
);

test.each(["project_agents_added", "project_agents_removed"] as const)(
  "%s names its agents by ref on the owner's frame, and its row keeps no hidden agent's handle",
  async (verb) => {
    const dev = await t.seedAgent({ handle: `dev-${verb.replaceAll("_", "-")}` });
    const mine = await connect(owner.cookie);
    const theirs = await connect(other.cookie);
    await t.app.orgActions.emit(await agentActor(t.db, chiefId), {
      verb,
      subjectKind: "project",
      subject: "Brownie",
      agents: [dev.ref, otherChiefRef],
    });
    await settled(mine, theirs);
    expect(orgActions(mine)).toEqual([
      {
        type: "org_action",
        action: verb,
        subjectKind: "project",
        by: chiefRef,
        subject: "Brownie",
        agents: [dev.ref, otherChiefRef],
      },
    ]);
    expect(orgActions(theirs)).toEqual([]);
    const rows = await t.db
      .select({ action: schema.messages.action })
      .from(schema.messages)
      .where(eq(schema.messages.notice, "chat_action"));
    const stored = rows
      .map((r) => r.action as { verb: string; agents?: unknown; detail: unknown })
      .find((a) => a.verb === verb);
    expect(stored).toMatchObject({
      detail: null,
      agents: [
        { ref: dev.ref, handle: `dev-${verb.replaceAll("_", "-")}` },
        { ref: otherChiefRef, handle: null },
      ],
    });
    expect(JSON.stringify(stored)).not.toContain("bea-chief-of-staff");
    const chat = await t.app.inject({
      method: "GET",
      url: `/api/agents/${chiefRef}/chat`,
      headers: { cookie: owner.cookie },
    });
    const entry = chat
      .json<{ entries: { verb?: string }[] }>()
      .entries.find((e) => e.verb === verb);
    expect(entry).toMatchObject({ agents: (stored as { agents: unknown }).agents });
  },
);

/** The stored rows and the owner's chat entries about projects, oldest first. */
async function projectRows() {
  const rows = await t.db
    .select({ action: schema.messages.action })
    .from(schema.messages)
    .where(and(eq(schema.messages.notice, "chat_action"), eq(schema.messages.fromId, chiefId)))
    .orderBy(asc(schema.messages.createdAt), asc(schema.messages.id));
  const chat = await t.app.inject({
    method: "GET",
    url: `/api/agents/${chiefRef}/chat`,
    headers: { cookie: owner.cookie },
  });
  return {
    stored: rows.map((r) => r.action as ChatAction).filter((a) => a.subjectKind === "project"),
    entries: chat
      .json<ChatPage>()
      .entries.flatMap((e) => (e.kind === "action" && e.subjectKind === "project" ? [e] : [])),
  };
}
const projectId = async (name: string) =>
  (await t.app.projects.list()).projects.find((p) => p.name === name)?.id as string;

test("a project's rows and its owner's frames carry its id, through a rename and a reused name", async () => {
  const mine = await connect(owner.cookie);
  const theirs = await connect(other.cookie);
  await t.seedAgent({ handle: "atlas-dev" });
  const start = (await projectRows()).stored.length;
  await call("create_project", { name: "Atlas" });
  const first = await projectId("Atlas");
  await call("add_to_project", { project: "Atlas", agents: ["@atlas-dev"] });
  await call("remove_from_project", { project: "Atlas", agent: "@atlas-dev" });
  await call("update_project", { project: "Atlas", name: "Borealis" });
  await call("create_project", { name: "Atlas" });
  const second = await projectId("Atlas");
  expect(second).not.toBe(first);

  const wanted = [
    ["project_created", "Atlas", first],
    ["project_agents_added", "Atlas", first],
    ["project_agents_removed", "Atlas", first],
    ["project_updated", "Borealis", first],
    ["project_created", "Atlas", second],
  ];
  const { stored, entries } = await projectRows();
  expect(stored.slice(start).map((a) => [a.verb, a.subject, a.projectId])).toEqual(wanted);
  expect(entries.slice(-5).map((e) => [e.verb, e.subject, e.projectId])).toEqual(wanted);
  expect(entries.slice(-5).map((e) => e.subjectExists)).toEqual(Array(5).fill(true));
  await settled(mine, theirs);
  expect(orgActions(mine).map((f) => [f.action, f.subject, f.projectId])).toEqual(wanted);
  expect(orgActions(theirs)).toEqual([]);

  // Its delete started, the first one is gone from its own rows only.
  await t.db
    .update(schema.projects)
    .set({ archivedAt: new Date(), deleteStartedAt: new Date() })
    .where(eq(schema.projects.id, first));
  expect((await projectRows()).entries.slice(-5).map((e) => e.subjectExists)).toEqual([
    false,
    false,
    false,
    false,
    true,
  ]);
});

test("a refused project change has no id, also when its name matched a project", async () => {
  await call("create_project", { name: "Comet" });
  const r = await callTool(url, chiefToken, "add_to_project", {
    project: "Comet",
    agents: ["@nobody-here"],
  });
  expect(r.isError).toBe(true);
  // Nor when the caller gives one.
  await t.app.orgActions.emit(await agentActor(t.db, chiefId), {
    verb: "project_updated",
    subjectKind: "project",
    subject: "Comet",
    projectId: await projectId("Comet"),
    failed: true,
    reason: "No.",
  });
  const { stored, entries } = await projectRows();
  for (const rows of [stored.slice(-2), entries.slice(-2)]) {
    expect(rows.map((a) => [a.subject, a.failed])).toEqual([
      ["Comet", true],
      ["Comet", true],
    ]);
    for (const a of rows) expect(a).not.toHaveProperty("projectId");
  }
});

test("a row stored without a project's id reads without one", async () => {
  await call("create_project", { name: "Ember" });
  const actor = await agentActor(t.db, chiefId);
  // One row names no project there is, the other a live one.
  for (const subject of ["Before ids", "Ember"])
    await t.app.orgActions.emit(actor, {
      verb: "project_updated",
      subjectKind: "project",
      subject,
    });
  const { stored, entries } = await projectRows();
  expect(entries.slice(-2)).toMatchObject([
    { subject: "Before ids", subjectExists: false },
    { subject: "Ember", subjectExists: true },
  ]);
  for (const row of [...stored.slice(-2), ...entries.slice(-2)])
    expect(row).not.toHaveProperty("projectId");
});

test("no agent reads a project's id: tool answers, notes and a session read", async () => {
  const dev = await t.seedAgent({ handle: "delta-dev" });
  await t.db.update(schema.agents).set({ reportsTo: chiefId }).where(eq(schema.agents.id, dev.id));
  const devToken = t.app.agentTokens.mint(dev.id).token;
  const answers: unknown[] = [
    await call("create_project", { name: "Delta", agents: ["@delta-dev"] }),
    await call("update_project", { project: "Delta", description: "South." }),
    await call("remove_from_project", { project: "Delta", agent: "@delta-dev" }),
    await call("add_to_project", { project: "Delta", agents: ["@delta-dev"] }),
    await call("list_projects", {}),
  ];
  const listed = await callTool(url, devToken, "list_projects", {});
  // The report's session holds that call and its answer, which the Chief of Staff asks for.
  const store = new EventStore(t.db);
  await store.append(dev.id, null, {
    type: "tool_call",
    callId: "projects-1",
    name: "mcp__brownie__list_projects",
    input: {},
    args: { op: "mcp", server: "brownie", tool: "list_projects", arguments: {} },
  });
  await store.append(dev.id, null, {
    type: "tool_result",
    callId: "projects-1",
    isError: false,
    text: listed.content[0]?.text ?? "",
  });
  const session = await call("read_session", { agent: "@delta-dev", results: ["projects-1"] });
  expect(session.results[0].text).toContain("Delta");
  answers.push(listed, session);
  const id = await projectId("Delta");
  const toDev = () => t.db.select().from(schema.messages).where(eq(schema.messages.toId, dev.id));
  await vi.waitFor(async () => expect((await toDev()).length).toBeGreaterThan(0));
  const read = JSON.stringify([answers, await toDev()]);
  expect(read).toContain("Delta");
  expect(read).not.toContain(id);
  expect(read).not.toContain("projectId");
});

test("GET /api/messages/:id of a chat_action row is the owner's only; anyone else gets 404", async () => {
  await t.app.orgActions.emit(await agentActor(t.db, chiefId), {
    verb: "kit_created",
    subjectKind: "kit",
    subject: "github",
  });
  const [row] = await t.db
    .select({ id: schema.messages.id })
    .from(schema.messages)
    .where(and(eq(schema.messages.notice, "chat_action"), eq(schema.messages.fromId, chiefId)))
    .orderBy(schema.messages.createdAt);
  const get = (cookie: string) =>
    t.app.inject({ method: "GET", url: `/api/messages/${row?.id}`, headers: { cookie } });
  expect((await get(owner.cookie)).statusCode).toBe(200);
  const res = await get(other.cookie);
  expect(res.statusCode).toBe(404);
  expect(res.json()).toEqual({ error: { code: "message_not_found", message: "No such message" } });
});
