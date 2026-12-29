import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { createFakeClaude } from "@brownie/harness/testing";
import type { ChatAction, ChatPage } from "@brownie/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { existingSubjects } from "../agents/chat-store.ts";
import { makeFixtureRepo } from "../library/testing/fixture-repo.ts";
import { callTool, mcpCall } from "../mcp/testing/mcp-client.ts";
import { agentActor } from "../principals/agent-actor.ts";
import { makeTestApp, TEST_ORIGIN } from "../test/helpers.ts";
import { TOOL_ACTIONS } from "./org-actions.ts";

/**
 * Spec §6: a Chief of Staff's org writes are stored as `chat_action` rows from it to its owner, recorded once at the
 * service boundary (success) or where a refusal becomes a tool error (failure). Nobody else's writes store rows.
 */
type T = Awaited<ReturnType<typeof makeTestApp>>;
let t: T;
let url: string;
let ownerId: string;
let ownerCookie: string;
let chiefId: string;
const tok: Record<string, string> = {};

const call = async (who: string, name: string, args: object) => {
  const r = await callTool(url, tok[who] as string, name, args);
  const text = r.content[0]?.text ?? "";
  return { err: r.isError === true, text, json: r.isError ? undefined : JSON.parse(text) };
};
/** Every chat_action row, oldest first. */
const actionRows = () =>
  t.db
    .select()
    .from(schema.messages)
    .where(and(eq(schema.messages.kind, "system"), eq(schema.messages.notice, "chat_action")))
    .orderBy(schema.messages.createdAt, schema.messages.id);
/** The rows added while `fn` runs. */
const added = async (fn: () => Promise<unknown>) => {
  const before = new Set((await actionRows()).map((r) => r.id));
  await fn();
  return (await actionRows()).filter((r) => !before.has(r.id));
};
const openTurn = async (agentId: string) => {
  const id = randomUUID();
  await t.db.insert(schema.turns).values({ id, agentId, startedAt: new Date() });
  return id;
};
const endTurn = (id: string) =>
  t.db.update(schema.turns).set({ endedAt: new Date() }).where(eq(schema.turns.id, id));
const createArgs = (handle: string) => ({ harness: "claude", handle, credential: "work" });
const folder = () => realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-actions-")));
const md = (name: string, extra = "") =>
  `---\nname: ${name}\ndescription: about ${name}\n${extra}---\n# ${name}\n`;
/** A folder of skill folders outside Brownie's own. */
const skillsFolder = (...names: string[]) => {
  const root = folder();
  for (const n of names) {
    mkdirSync(path.join(root, n));
    writeFileSync(path.join(root, n, "SKILL.md"), md(n));
  }
  return root;
};
let ghTmp: string;

beforeAll(async () => {
  ghTmp = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-actions-gh-")));
  t = await makeTestApp({
    env: {
      BROWNIE_CLAUDE_BIN: createFakeClaude({ scenario: "reply" }).bin,
      BROWNIE_GITHUB_URL: `file://${ghTmp}/gh`,
    },
  });
  url = `http://127.0.0.1:${t.app.agentListener.port}`;
  const o = await t.signUpUser({ handle: "or", name: "Or Levi" });
  ownerId = o.user.id;
  ownerCookie = o.cookie;
  const credId = randomUUID();
  await t.db.insert(schema.credentials).values({
    id: credId,
    name: "work",
    harness: "claude",
    kind: "oauth_token",
    valueEnc: t.app.vault.seal("sk-ant-oat01-actions", `credentials:${credId}`),
  });
  const chief = await t.seedAgent({ handle: "or-chief-of-staff", reportsTo: ownerId });
  chiefId = chief.id;
  await t.db.update(schema.agents).set({ chiefOfStaff: true }).where(eq(schema.agents.id, chiefId));
  tok.chief = t.app.agentTokens.mint(chiefId).token;
  const plain = await t.seedAgent({ handle: "plain-dev", reportsTo: ownerId });
  tok.plain = t.app.agentTokens.mint(plain.id).token;
  await t.seedAgent({ handle: "to-archive", reportsTo: ownerId });
  const spareId = randomUUID();
  await t.db.insert(schema.credentials).values({
    id: spareId,
    name: "spare",
    harness: "claude",
    kind: "oauth_token",
    valueEnc: t.app.vault.seal("sk-ant-oat01-spare", `credentials:${spareId}`),
  });
  const secretId = randomUUID();
  await t.db.insert(schema.secrets).values({
    id: secretId,
    key: "gh-token",
    displayName: "Old label",
    valueEnc: t.app.vault.seal("ghp-secret-value", `secrets:${secretId}`),
  });
  const doomedId = randomUUID();
  await t.db.insert(schema.secrets).values({
    id: doomedId,
    key: "doomed-secret",
    displayName: "Doomed label",
    valueEnc: t.app.vault.seal("ghp-doomed-value", `secrets:${doomedId}`),
  });
  // An archived agent whose manager is archived too: unarchiving it is refused (manager_archived).
  const boss = await t.seedAgent({ handle: "gone-boss", reportsTo: ownerId });
  const orphan = await t.seedAgent({ handle: "orphan", reportsTo: boss.id });
  await t.db
    .update(schema.agents)
    .set({ archivedAt: new Date() })
    .where(inArray(schema.agents.id, [boss.id, orphan.id]));
  const comeback = await t.seedAgent({ handle: "comeback", reportsTo: ownerId });
  await t.db
    .update(schema.agents)
    .set({ archivedAt: new Date() })
    .where(eq(schema.agents.id, comeback.id));
});
afterAll(async () => t.close());

test("a Chief of Staff's create_agent stores one chat_action row with the turn id", async () => {
  const turnId = await openTurn(chiefId);
  const rows = await added(async () => {
    expect((await call("chief", "create_agent", createArgs("made-by-chief"))).err).toBe(false);
  });
  await endTurn(turnId);
  expect(rows).toHaveLength(1);
  const [row] = rows;
  expect(row).toMatchObject({
    kind: "system",
    notice: "chat_action",
    fromId: chiefId,
    toId: ownerId,
    state: "delivered",
  });
  expect(row?.action).toEqual({
    verb: "agent_created",
    subjectKind: "agent",
    subject: await t.refOf("made-by-chief"),
    effect: null,
    detail: null,
    // The new agent's handle, snapshotted for its owner's chat once the agent is gone.
    handle: "made-by-chief",
    change: null,
    object: null,
    target: null,
    count: null,
    failed: false,
    reason: null,
    turnId,
  } satisfies ChatAction);
});

test("a refused create stores a failed row with the refusal sentence", async () => {
  const turnId = await openTurn(chiefId);
  let text = "";
  const rows = await added(async () => {
    // The handle is the Chief of Staff's own: a field refusal.
    const r = await call("chief", "create_agent", createArgs("plain-dev"));
    expect(r.err).toBe(true);
    text = r.text;
  });
  await endTurn(turnId);
  expect(text).toBe("handle: Handle taken.");
  expect(rows.map((r) => r.action)).toEqual([
    {
      verb: "agent_created",
      subjectKind: "agent",
      subject: "plain-dev",
      effect: null,
      detail: null,
      // A failed create's tried handle is no ref: nothing to snapshot.
      handle: null,
      change: null,
      object: null,
      target: null,
      count: null,
      failed: true,
      reason: "handle: Handle taken.",
      turnId,
    },
  ]);
});

test("a Chief of Staff's create_task and update_task status store task_created and task_status", async () => {
  let key = "";
  const created = await added(async () => {
    const r = await call("chief", "create_task", { title: "Ship it" });
    expect(r.err).toBe(false);
    key = r.json.key;
  });
  const moved = await added(async () => {
    expect((await call("chief", "update_task", { id: key, status: "in_progress" })).err).toBe(
      false,
    );
  });
  expect(created.map((r) => r.action)).toMatchObject([
    { verb: "task_created", subjectKind: "task", subject: key, detail: null, failed: false },
  ]);
  expect(moved.map((r) => r.action)).toMatchObject([
    {
      verb: "task_status",
      subjectKind: "task",
      subject: key,
      detail: "in_progress",
      failed: false,
    },
  ]);
});

test("an update that assigns and closes a task stores task_assigned with the assignee and task_status with the status", async () => {
  const key = (await call("chief", "create_task", { title: "Hand it over" })).json.key;
  const rows = await added(async () => {
    const r = await call("chief", "update_task", {
      id: key,
      assignee: "@plain-dev",
      status: "done",
    });
    expect(r.err, r.text).toBe(false);
  });
  expect(rows.map((r) => r.action)).toMatchObject([
    { verb: "task_assigned", subject: key, detail: await t.refOf("plain-dev"), failed: false },
    { verb: "task_status", subject: key, detail: "done", failed: false },
  ]);
  const unassigned = await added(async () => {
    expect((await call("chief", "update_task", { id: key, assignee: null })).err).toBe(false);
  });
  expect(unassigned.map((r) => r.action)).toMatchObject([
    { verb: "task_assigned", subject: key, detail: null },
  ]);
});

test("a create_task with an assignee stores task_created then task_assigned, and the owner's chat shows both", async () => {
  let key = "";
  const rows = await added(async () => {
    const r = await call("chief", "create_task", { title: "Hand it on", assignee: "@plain-dev" });
    expect(r.err, r.text).toBe(false);
    key = r.json.key;
  });
  const dev = await t.refOf("plain-dev");
  expect(rows.map((r) => r.action)).toMatchObject([
    { verb: "task_created", subjectKind: "task", subject: key, detail: null, failed: false },
    { verb: "task_assigned", subjectKind: "task", subject: key, detail: dev, failed: false },
  ]);
  // Strictly ordered instants (OrgActions.stamp), so the chat orders them as emitted.
  expect(rows[0]?.createdAt.getTime()).toBeLessThan(rows[1]?.createdAt.getTime() as number);
  const chat = await t.app.inject({
    method: "GET",
    url: `/api/agents/${await t.refOf("or-chief-of-staff")}/chat`,
    headers: { cookie: ownerCookie },
  });
  expect(chat.statusCode).toBe(200);
  const actions = (chat.json() as ChatPage).entries
    .flatMap((e) => (e.kind === "action" && e.subject === key ? [e] : []))
    .map((a) => [a.verb, a.subject, a.detail]);
  expect(actions).toEqual([
    ["task_created", key, null],
    ["task_assigned", key, dev],
  ]);
});

test("a Chief of Staff's create_task assigned to itself stores one task_created and one task_assigned", async () => {
  let key = "";
  const rows = await added(async () => {
    const r = await call("chief", "create_task", {
      title: "Mine",
      assignee: "@or-chief-of-staff",
    });
    expect(r.err, r.text).toBe(false);
    key = r.json.key;
  });
  expect(rows.map((r) => r.action)).toMatchObject([
    { verb: "task_created", subject: key, failed: false },
    { verb: "task_assigned", subject: key, detail: await t.refOf("or-chief-of-staff") },
  ]);
  expect(rows).toHaveLength(2);
});

test("a regular agent's create_task with an assignee stores nothing", async () => {
  const rows = await added(async () => {
    const r = await call("plain", "create_task", { title: "Theirs", assignee: "@plain-dev" });
    expect(r.err, r.text).toBe(false);
  });
  expect(rows).toEqual([]);
});

test("a refused create_task with an assignee stores failed task_created then task_assigned", async () => {
  let text = "";
  const rows = await added(async () => {
    const r = await call("chief", "create_task", { title: "x", assignee: "@nobody-here" });
    expect(r.err, r.text).toBe(true);
    text = r.text;
  });
  expect(rows.map((r) => r.action)).toMatchObject([
    { verb: "task_created", subject: "", detail: null, failed: true, reason: text },
    { verb: "task_assigned", subject: "", detail: null, failed: true, reason: text },
  ]);
  expect(rows[0]?.createdAt.getTime()).toBeLessThan(rows[1]?.createdAt.getTime() as number);
});

// The tool's schema refuses an empty assignee before the call, so this drives the refusal path directly.
test("a refused create_task with an empty assignee stores one failed task_created", async () => {
  const rows = await added(async () => {
    await t.app.orgActions.refused(
      await agentActor(t.db, chiefId),
      "create_task",
      { title: "x", assignee: "" },
      "Refused.",
    );
  });
  expect(rows.map((r) => r.action)).toMatchObject([{ verb: "task_created", failed: true }]);
});

test("a Chief of Staff's schedule_message stores schedule_created with its target, and cancel_schedule schedule_cancelled", async () => {
  let id = "";
  const created = await added(async () => {
    const r = await call("chief", "schedule_message", {
      to: "@plain-dev",
      at: new Date(Date.now() + 86_400_000).toISOString(),
      body: "Check the build",
    });
    expect(r.err, r.text).toBe(false);
    id = r.json.id;
  });
  expect(created.map((r) => r.action)).toMatchObject([
    {
      verb: "schedule_created",
      subjectKind: "schedule",
      subject: id,
      detail: await t.refOf("plain-dev"),
      failed: false,
    },
  ]);
  // Names only: never the message it will send.
  expect(JSON.stringify(created)).not.toContain("Check the build");
  const cancelled = await added(async () => {
    expect((await call("chief", "cancel_schedule", { id })).err).toBe(false);
  });
  expect(cancelled.map((r) => r.action)).toMatchObject([
    { verb: "schedule_cancelled", subject: id, detail: null, failed: false },
  ]);
});

test.each([
  [
    "update_agent",
    { target: "plain-dev", display_name: "Plain" },
    "agent_updated",
    "agent",
    "@plain-dev",
  ],
  ["archive_agent", { target: "to-archive" }, "agent_archived", "agent", "@to-archive"],
  [
    "create_profile",
    { name: "scaffold", description: "d", harness: "claude" },
    "profile_created",
    "profile",
    "scaffold",
  ],
  ["create_kit", { name: "tools" }, "kit_created", "kit", "tools"],
  ["delete_secret", { key: "doomed-secret" }, "secret_deleted", "secret", "Doomed label"],
  [
    "rename_secret",
    { key: "gh-token", display_name: "GitHub token" },
    "secret_renamed",
    "secret",
    "GitHub token",
  ],
  ["delete_credential", { name: "spare" }, "credential_removed", "credential", "spare"],
  [
    "update_team_settings",
    { patch: { warmWindowMinutes: 7 } },
    "settings_changed",
    "settings",
    "team",
  ],
])("a Chief of Staff's %s stores one %s row", async (tool, args, verb, subjectKind, named) => {
  const rows = await added(async () => {
    const r = await call("chief", tool, args);
    expect(r.err, r.text).toBe(false);
  });
  // An agent is its ref (the web shows its current handle); everything else its name.
  const subject = named.startsWith("@") ? await t.refOf(named.slice(1)) : named;
  expect(rows.map((r) => r.action)).toMatchObject([{ verb, subjectKind, subject, failed: false }]);
  // Names only: a secret is its display name, never its value.
  const stored = JSON.stringify(rows);
  for (const value of ["ghp-secret-value", "ghp-doomed-value", "sk-ant-oat01-spare"])
    expect(stored).not.toContain(value);
});

test("a Chief of Staff's skill source add, update and remove each store one row, never the path", async () => {
  const root = skillsFolder("folder-s");
  let folderId = "";
  const addedFolder = await added(async () => {
    const r = await call("chief", "add_skill_source", {
      kind: "folder",
      path: root,
      skills: ["folder-s"],
    });
    expect(r.err, r.text).toBe(false);
    folderId = r.json.id;
  });
  expect(addedFolder.map((r) => r.action)).toMatchObject([
    { verb: "source_added", subjectKind: "source", subject: path.basename(root), failed: false },
  ]);
  expect(JSON.stringify(addedFolder)).not.toContain(root);

  const repo = path.join(ghTmp, "gh", "acme", "skills-repo.git");
  await makeFixtureRepo(repo, {
    commits: [{ "gh-s/SKILL.md": md("gh-s") }, { "gh-s/SKILL.md": md("gh-s", "x: 1\n") }],
    branches: { old: 0 },
  });
  let ghId = "";
  const addedGh = await added(async () => {
    const r = await call("chief", "add_skill_source", {
      kind: "github",
      repo: "acme/skills-repo",
      branch: "old",
      skills: ["gh-s"],
    });
    expect(r.err, r.text).toBe(false);
    ghId = r.json.id;
  });
  expect(addedGh.map((r) => r.action)).toMatchObject([
    { verb: "source_added", subject: "acme/skills-repo", failed: false },
  ]);
  await t.db
    .update(schema.skillSources)
    .set({ branch: "main" })
    .where(eq(schema.skillSources.id, ghId));
  const updated = await added(async () => {
    const r = await call("chief", "update_skill_source", { id: ghId });
    expect(r.err, r.text).toBe(false);
  });
  expect(updated.map((r) => r.action)).toMatchObject([
    { verb: "source_updated", subject: "acme/skills-repo", failed: false },
  ]);

  const removed = await added(async () => {
    expect((await call("chief", "remove_skill_source", { id: folderId })).err).toBe(false);
  });
  expect(removed.map((r) => r.action)).toMatchObject([
    { verb: "source_removed", subject: path.basename(root), failed: false },
  ]);
});

/** The one action each call of `steps` stores, in order. */
const actionsOf = async (steps: (() => Promise<{ err: boolean; text: string }>)[]) => {
  const out: unknown[] = [];
  for (const step of steps) {
    const rows = await added(async () => {
      const r = await step();
      expect(r.err, r.text).toBe(false);
    });
    expect(rows).toHaveLength(1);
    out.push(rows[0]?.action);
  }
  return out;
};

test("a Chief of Staff's profile create, write and delete store one row each", async () => {
  const name = "life-profile";
  const actions = await actionsOf([
    () => call("chief", "create_profile", { name, description: "d", harness: "claude" }),
    async () =>
      call("chief", "write_profile_file", {
        name,
        file: "AGENTS.md",
        content: "# Life\n",
        base_hash: (await call("chief", "get_profile", { name })).json.files["AGENTS.md"].hash,
      }),
    () => call("chief", "delete_profile", { name }),
  ]);
  expect(actions).toMatchObject(
    ["profile_created", "profile_updated", "profile_deleted"].map((verb) => ({
      verb,
      subjectKind: "profile",
      subject: name,
      failed: false,
    })),
  );
});

test("a Chief of Staff's kit create, write and delete store one row each", async () => {
  const name = "life-kit";
  const actions = await actionsOf([
    () => call("chief", "create_kit", { name }),
    async () =>
      call("chief", "write_kit_file", {
        name,
        file: "mcp.json",
        content: '{ "mcpServers": {} }\n',
        base_hash: (await call("chief", "get_kit", { name })).json.files["mcp.json"]?.hash ?? null,
      }),
    () => call("chief", "delete_kit", { name }),
  ]);
  expect(actions).toMatchObject(
    ["kit_created", "kit_updated", "kit_deleted"].map((verb) => ({
      verb,
      subjectKind: "kit",
      subject: name,
      failed: false,
    })),
  );
});

test.each([
  ["unarchive_agent", { target: "comeback" }, "agent_unarchived", "comeback"],
  ["restart_agent", { target: "plain-dev" }, "agent_restarted", "plain-dev"],
])(
  "a Chief of Staff's %s stores one %s row naming the agent by ref",
  async (tool, args, verb, handle) => {
    const [action] = await actionsOf([() => call("chief", tool, args)]);
    expect(action).toMatchObject({
      verb,
      subjectKind: "agent",
      subject: await t.refOf(handle),
      failed: false,
    });
  },
);

test("a Chief of Staff whose owner is disabled still records its actions", async () => {
  await t.db
    .update(schema.users)
    .set({ disabledAt: new Date() })
    .where(eq(schema.users.id, ownerId));
  try {
    const [action] = await actionsOf([() => call("chief", "create_task", { title: "While away" })]);
    expect(action).toMatchObject({ verb: "task_created", failed: false });
  } finally {
    await t.db.update(schema.users).set({ disabledAt: null }).where(eq(schema.users.id, ownerId));
  }
});

test("a regular agent's or a human's writes store nothing", async () => {
  const rows = await added(async () => {
    const task = await call("plain", "create_task", { title: "Plain work" });
    expect(task.err).toBe(false);
    expect((await call("plain", "update_task", { id: task.json.key, status: "done" })).err).toBe(
      false,
    );
    const res = await t.app.inject({
      method: "POST",
      url: "/api/agents",
      payload: {
        harness: "claude",
        handle: "made-by-human",
        credential: "work",
        reportsTo: await t.refOf("or"),
      },
      headers: { cookie: ownerCookie, origin: TEST_ORIGIN },
    });
    expect(res.statusCode).toBe(201);
    const archived = await t.app.inject({
      method: "POST",
      url: `/api/agents/${await t.refOf("made-by-human")}/archive`,
      headers: { cookie: ownerCookie, origin: TEST_ORIGIN },
    });
    expect(archived.statusCode).toBe(200);
  });
  expect(rows).toEqual([]);
});

test("a chat_action row makes no Inbox item and doesn't count as an unread chat", async () => {
  const rows = await added(async () => {
    expect((await call("chief", "create_agent", createArgs("quiet-one"))).err).toBe(false);
  });
  expect(rows).toHaveLength(1);
  const items = await t.db
    .select()
    .from(schema.inboxItems)
    .where(eq(schema.inboxItems.messageId, rows[0]?.id as string));
  expect(items).toEqual([]);
  const inbox = await t.app.inject({
    method: "GET",
    url: "/api/inbox",
    headers: { cookie: ownerCookie },
  });
  expect(inbox.statusCode).toBe(200);
  expect(inbox.json().chats).toEqual([]);
});

/**
 * The tools a Chief of Staff is offered that record no row, each with why (spec §6.1: every org write gets a row;
 * messages get none, they are speech). Every other tool it is offered is a write and must be in TOOL_ACTIONS.
 */
const RECORDS_NO_ROW: Record<string, string> = {
  get_agent: "a read",
  get_team_settings: "a read",
  get_kit: "a read",
  get_profile: "a read",
  get_task: "a read",
  list_kits: "a read",
  list_library: "a read",
  list_org_resources: "a read",
  list_peers: "a read",
  list_profiles: "a read",
  list_projects: "a read",
  read_session: "a read",
  list_schedules: "a read",
  list_tasks: "a read",
  send_message: "speech: a message",
  reply: "speech: a message",
  send_command: "speech: a command is a message to an agent's session",
  request_handoff: "speech: a message to the human",
  request_form: "speech: a question to its owner, answered in the Inbox",
  request_access: "speech: a question to its owner, answered in the Inbox",
  request_project_deletion: "speech: a question to its owner, answered in the Inbox",
  comment_task: "speech: a comment on a task's thread",
};

test("every write tool a Chief of Staff is offered has a TOOL_ACTIONS entry", async () => {
  const offered = (
    (await mcpCall(url, tok.chief as string, "tools/list", {})).json.result.tools as {
      name: string;
    }[]
  ).map((x) => x.name);
  // The allow-list names only tools it is offered, so a renamed or removed tool can't hide a write.
  for (const name of Object.keys(RECORDS_NO_ROW)) expect(offered, name).toContain(name);
  const writes = offered.filter((n) => !(n in RECORDS_NO_ROW));
  expect(writes.length).toBeGreaterThan(0);
  expect(writes.filter((n) => !(n in TOOL_ACTIONS))).toEqual([]);
});

/** `<ref:handle>` in an expected subject is that agent's ref. */
const subjectOf = async (s: string) => (s.startsWith("<ref:") ? t.refOf(s.slice(5, -1)) : s);

test.each([
  // An ApiError of any kind: stale, a manager archived, not found, invalid settings.
  ["update_skill_source", { id: randomUUID() }, "source_updated", "", null],
  ["unarchive_agent", { target: "orphan" }, "agent_unarchived", "<ref:orphan>", null],
  ["update_agent", { target: "@ghost-agent", display_name: "G" }, "agent_updated", "", null],
  ["rename_secret", { key: "no-such-key", display_name: "X" }, "secret_renamed", "", null],
  ["update_team_settings", { patch: { warmWindowMinutes: -5 } }, "settings_changed", "team", null],
  // The task and schedule tools' own refusals, and restart_agent's.
  ["update_task", { id: "T-999", status: "done" }, "task_status", "T-999", "done"],
  [
    "update_task",
    { id: "T-999", assignee: "@plain-dev" },
    "task_assigned",
    "T-999",
    "<ref:plain-dev>",
  ],
  ["create_task", { title: "x", depends_on: ["T-99999"] }, "task_created", "", null],
  ["cancel_schedule", { id: "S-999" }, "schedule_cancelled", "S-999", null],
  [
    "schedule_message",
    { to: "@nobody-here", at: "2999-01-01T00:00:00Z", body: "b" },
    "schedule_created",
    "",
    null,
  ],
  [
    "restart_agent",
    { target: "or-chief-of-staff" },
    "agent_restarted",
    "<ref:or-chief-of-staff>",
    null,
  ],
  ["restart_agent", { target: "@ghost-agent" }, "agent_restarted", "", null],
])(
  "a refused %s with %j stores one failed %s row with the tool's sentence and the name it targeted",
  async (tool, args, verb, want, detail) => {
    let text = "";
    const rows = await added(async () => {
      const r = await call("chief", tool, args);
      expect(r.err, r.text).toBe(true);
      text = r.text;
    });
    expect(rows.map((r) => r.action)).toMatchObject([
      {
        verb,
        subject: await subjectOf(want),
        // The second name it would have had, when the call named one that resolves ("Couldn't assign T-999 to @x").
        detail: detail === null ? null : await subjectOf(detail),
        failed: true,
        reason: text,
      },
    ]);
  },
);

test("a refused update of a source that exists names it as its success row would: the folder, never the path", async () => {
  const root = skillsFolder("stale-s");
  const add = await call("chief", "add_skill_source", {
    kind: "folder",
    path: root,
    skills: ["stale-s"],
  });
  let text = "";
  const rows = await added(async () => {
    const r = await call("chief", "update_skill_source", { id: add.json.id });
    expect(r.err).toBe(true);
    text = r.text;
  });
  expect(rows.map((r) => r.action)).toMatchObject([
    { verb: "source_updated", subject: path.basename(root), failed: true, reason: text },
  ]);
  expect(JSON.stringify(rows)).not.toContain(root);
});

test("a refused create publishes no org_action frame", async () => {
  const publish = vi.spyOn(t.app.bus, "publishAll");
  try {
    expect((await call("chief", "create_agent", createArgs("plain-dev"))).err).toBe(true);
    expect(publish.mock.calls.filter(([f]) => f.type === "org_action")).toEqual([]);
  } finally {
    publish.mockRestore();
  }
});

test("a refused add_skill_source never stores the credentials a repo URL carried", async () => {
  const token = "ghp_actionsLeakCanary123";
  const rows = await added(async () => {
    const r = await call("chief", "add_skill_source", {
      kind: "github",
      repo: `https://someone:${token}@github.com/o/r`,
      skills: ["x"],
    });
    expect(r.err).toBe(true);
    expect(r.text).not.toContain(token);
  });
  expect(rows.map((r) => r.action)).toMatchObject([
    { verb: "source_added", subjectKind: "source", subject: "", failed: true },
  ]);
  expect(JSON.stringify(rows)).not.toContain(token);
});

test.each([
  ["create_agent", { ...createArgs("Not A Handle!"), handle: "Not A Handle!" }, "agent_created"],
  ["create_kit", { name: "Bad Name/../x" }, "kit_created"],
])("a refused %s with a malformed name stores an empty subject", async (tool, args, verb) => {
  const rows = await added(async () => {
    expect((await call("chief", tool, args)).err).toBe(true);
  });
  expect(rows.map((r) => r.action)).toMatchObject([{ verb, subject: "", failed: true }]);
});

test("an insert that fails is logged without the row's data", async () => {
  const error = vi.spyOn(t.app.log, "error");
  // A real Postgres refusal: its detail would carry the failing row.
  await t.db.execute(
    sql`ALTER TABLE messages ADD CONSTRAINT test_no_actions CHECK (notice IS DISTINCT FROM 'chat_action') NOT VALID`,
  );
  try {
    expect((await call("chief", "create_agent", createArgs("log-canary-agent"))).err).toBe(false);
    const ref = await t.refOf("log-canary-agent");
    const logged = error.mock.calls.filter(
      (c) => c[1] === "Recording a Chief of Staff's action failed",
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]?.[0]).toMatchObject({ verb: "agent_created", agent: chiefId, code: "23514" });
    const text = JSON.stringify(logged, (_k, v) =>
      v instanceof Error ? { ...v, message: v.message, stack: v.stack } : v,
    );
    for (const data of [ref, ownerId, "Failing row", "chat_action"])
      expect(text).not.toContain(data);
  } finally {
    await t.db.execute(sql`ALTER TABLE messages DROP CONSTRAINT test_no_actions`);
    error.mockRestore();
  }
});

test("a failing record never fails the write it follows, and is logged with its verb", async () => {
  const error = vi.spyOn(t.app.log, "error");
  const record = vi
    .spyOn(t.app.orgActions, "record")
    .mockRejectedValueOnce(new Error("the row could not be written"));
  try {
    const rows = await added(async () => {
      const r = await call("chief", "create_agent", createArgs("survives-a-failure"));
      expect(r.err).toBe(false);
    });
    expect(rows).toEqual([]);
    expect(record).toHaveBeenCalledOnce();
    // The agent stands: its principal exists and it lists.
    expect(await t.refOf("survives-a-failure")).toMatch(/^[a-z0-9]{8}$/);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ verb: "agent_created", agent: chiefId }),
      "Recording a Chief of Staff's action failed",
    );
  } finally {
    record.mockRestore();
    error.mockRestore();
  }
});

test("a refused task create never stores a mention's typed ref in its reason", async () => {
  // A mention token is always an 8-character ref (anything longer is plain text), so the ref is what could leak.
  const secret = "q7tzzz8x";
  let text = "";
  const rows = await added(async () => {
    const r = await call("chief", "create_task", { title: "Leak", body: `ping <@${secret}>` });
    expect(r.err, r.text).toBe(true);
    text = r.text;
  });
  expect(text).toContain(secret);
  expect(rows).toHaveLength(1);
  const reason = (rows[0]?.action as ChatAction | undefined)?.reason;
  expect(reason).toBe("A mention in the text isn't anyone on this team.");
  expect(JSON.stringify(rows)).not.toContain(secret);
});

test("a refusal's reason is capped at 200 characters", async () => {
  const reason = await recordedReason(`handle: ${"very long sentence ".repeat(40)}`);
  expect(reason).toHaveLength(200);
  expect(reason?.endsWith("…")).toBe(true);
});

test("a refusal's reason is one line", async () => {
  expect(await recordedReason("one\n\n  two\t three")).toBe("one two three");
});

test("a refusal's reason never stores a URL's userinfo", async () => {
  const reason = await recordedReason("Can't reach https://u:ghp_secret@host/o/r today");
  expect(reason).not.toContain("ghp_secret");
  expect(reason).not.toContain("u:");
  expect(reason).toContain("https://host/o/r");
});

/** The reason a refused create_task stores for `sentence`, recorded as the Chief of Staff's refusal. */
async function recordedReason(sentence: string) {
  const rows = await added(() =>
    t.app.orgActions.refused({ kind: "agent", id: chiefId }, "create_task", {}, sentence),
  );
  expect(rows).toHaveLength(1);
  return (rows[0]?.action as ChatAction | undefined)?.reason;
}

test("a refused update_task with a status and an assignee records both verbs, in a success's order", async () => {
  const rows = await added(async () => {
    const r = await call("chief", "update_task", {
      id: "T-999",
      status: "done",
      assignee: "@plain-dev",
    });
    expect(r.err, r.text).toBe(true);
  });
  // The order a success emits them in (TaskService.run: the assignment, then the status).
  expect(rows.map((r) => (r.action as ChatAction).verb)).toEqual(["task_assigned", "task_status"]);
  expect(rows.map((r) => (r.action as ChatAction).failed)).toEqual([true, true]);
});

// A name an agent can set reaches the owner's row: a bidi control in it could reorder "… to @dev".
test("rename_secret refuses a display name holding a bidi override or a control character", async () => {
  for (const display_name of ["Evil ‮token", "Bell\u0007 name"]) {
    const r = await call("chief", "rename_secret", { key: "gh-token", display_name });
    expect(r.err, r.text).toBe(true);
  }
  const [row] = await t.db
    .select({ displayName: schema.secrets.displayName })
    .from(schema.secrets)
    .where(eq(schema.secrets.key, "gh-token"));
  for (const c of ["\u202E", "\u0007"]) expect(row?.displayName).not.toContain(c);
});

test("a secret display name stored before the rule is stored in a row without its bidi controls", async () => {
  const id = randomUUID();
  await t.db.insert(schema.secrets).values({
    id,
    key: "legacy-bidi",
    displayName: "Legacy‮ ⁦label⁩",
    valueEnc: t.app.vault.seal("ghp-legacy-value", `secrets:${id}`),
  });
  const rows = await added(async () => {
    const r = await call("chief", "delete_secret", { key: "legacy-bidi" });
    expect(r.err, r.text).toBe(false);
  });
  expect(rows.map((r) => r.action)).toMatchObject([
    { verb: "secret_deleted", subject: "Legacy label" },
  ]);
});

test("a folder source whose name holds a bidi override is stored without it, on add and on remove", async () => {
  const root = path.join(folder(), "evil‮fdp.sh");
  mkdirSync(root);
  mkdirSync(path.join(root, "bidi-s"));
  writeFileSync(path.join(root, "bidi-s", "SKILL.md"), md("bidi-s"));
  let id = "";
  const add = await added(async () => {
    const r = await call("chief", "add_skill_source", {
      kind: "folder",
      path: root,
      skills: ["bidi-s"],
    });
    expect(r.err, r.text).toBe(false);
    id = r.json.id;
  });
  expect(add.map((r) => r.action)).toMatchObject([{ verb: "source_added", subject: "evilfdp.sh" }]);
  // The chat still finds the source by the name its row stores.
  const exists = await existingSubjects(t.db, { kind: "human", userId: ownerId }, []);
  const found = await existingSubjects(t.db, { kind: "human", userId: ownerId }, [
    { subjectKind: "source", subject: "evilfdp.sh" },
  ]);
  expect(exists({ subjectKind: "source", subject: "evilfdp.sh" })).toBe(false);
  expect(found({ subjectKind: "source", subject: "evilfdp.sh" })).toBe(true);
  const removed = await added(async () => {
    expect((await call("chief", "remove_skill_source", { id })).err).toBe(false);
  });
  expect(removed.map((r) => r.action)).toMatchObject([
    { verb: "source_removed", subject: "evilfdp.sh" },
  ]);
});

// Projects spec §7: an archived project has a page, so a line still links to it.
test("a project a line names exists while it is live or archived, and not once its delete has started", async () => {
  const states = ["Live", "Shelved", "Halfway", "Removed"] as const;
  const stored = await t.db
    .insert(schema.projects)
    .values(
      states.map((name) => ({
        name: `Line ${name}`,
        nameKey: `line ${name.toLowerCase()}`,
        folder: `line-${name.toLowerCase()}`,
        createdBy: ownerId,
        ...(name === "Live" ? {} : { archivedAt: new Date() }),
        ...(name === "Halfway" ? { deleteStartedAt: new Date() } : {}),
      })),
    )
    .returning({ id: schema.projects.id, name: schema.projects.name });
  await t.db.delete(schema.projects).where(eq(schema.projects.name, "Line Removed"));
  const byId = stored.map((p) => ({
    subjectKind: "project" as const,
    subject: p.name,
    projectId: p.id,
  }));
  // A row stored without the id is found by its name.
  const byName = stored.map((p) => ({ subjectKind: "project" as const, subject: p.name }));
  for (const lines of [byId, byName]) {
    const exists = await existingSubjects(t.db, { kind: "human", userId: ownerId }, lines);
    expect(lines.map((l) => exists(l))).toEqual([true, true, false, false]);
  }
});

// The rows of one write share its instant; the chat orders rows at one place by (instant, id), so the stored instants
// must keep the order they were emitted in.
test("an update that assigns and moves a task stores its rows in emission order, even within one millisecond", async () => {
  const key = (await call("chief", "create_task", { title: "Same instant" })).json.key;
  vi.useFakeTimers({ toFake: ["Date"], now: new Date() });
  try {
    for (let i = 0; i < 5; i++) {
      const ok = await added(async () => {
        const r = await call("chief", "update_task", {
          id: key,
          assignee: i % 2 ? null : "@plain-dev",
          status: i % 2 ? "open" : "in_progress",
        });
        expect(r.err, r.text).toBe(false);
      });
      expect(ok.map((r) => (r.action as ChatAction).verb)).toEqual([
        "task_assigned",
        "task_status",
      ]);
      const refused = await added(async () => {
        const r = await call("chief", "update_task", {
          id: "T-999",
          status: "done",
          assignee: "@plain-dev",
        });
        expect(r.err, r.text).toBe(true);
      });
      expect(refused.map((r) => (r.action as ChatAction).verb)).toEqual([
        "task_assigned",
        "task_status",
      ]);
    }
  } finally {
    vi.useRealTimers();
  }
});

// Designer B6: a row snapshots the handle of the agent it names, so its chat names one gone since without its ref; only
// when the owner can see that agent, so another human's Chief of Staff is never named in a row.
test("a row snapshots its agents' handles as the owner sees them: never a hidden Chief of Staff's", async () => {
  const ann = await t.signUpUser({ handle: "ann-b6", name: "Ann B6" });
  const HIDDEN = "ann-b6-chief-of-staff";
  const annChief = await t.seedAgent({ handle: HIDDEN, reportsTo: ann.user.id });
  await t.db
    .update(schema.agents)
    .set({ chiefOfStaff: true })
    .where(eq(schema.agents.id, annChief.id));
  const [hidden, plain, archived] = [
    await t.refOf(HIDDEN),
    await t.refOf("plain-dev"),
    await t.refOf("comeback"),
  ];
  const by = { kind: "agent" as const, id: chiefId };
  const sensitive = (ref: string) => ({
    verb: "browser_on" as const,
    subjectKind: "agent" as const,
    subject: ref,
    effect: "Turned on Browser",
    detail: "browser",
    parts: {
      change: "browser_on" as const,
      object: null,
      target: { kind: "agent" as const, ref },
      count: null,
    },
  });
  const rows = await added(async () => {
    await t.app.orgActions.emit(by, sensitive(plain));
    await t.app.orgActions.emit(by, {
      verb: "agent_restarted",
      subjectKind: "agent",
      subject: archived,
    });
    await t.app.orgActions.emit(by, sensitive(hidden));
    await t.app.orgActions.emit(by, {
      verb: "agent_archived",
      subjectKind: "agent",
      subject: hidden,
    });
  });
  const actions = rows.map((r) => r.action as ChatAction);
  expect(actions.map((a) => [a.handle, a.target])).toEqual([
    ["plain-dev", { kind: "agent", ref: plain, handle: "plain-dev" }],
    // An archived agent is still the owner's to see.
    ["comeback", null],
    [null, { kind: "agent", ref: hidden, handle: null }],
    [null, null],
  ]);
  // Non-vacuous: the hidden Chief's handle is in no stored row.
  expect(JSON.stringify(actions)).toContain("plain-dev");
  expect(JSON.stringify(actions)).not.toContain(HIDDEN);
});
