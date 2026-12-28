import { schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, test } from "vitest";
import { makeTestApp, signUp } from "../../test/helpers.ts";
import { callTool } from "../testing/mcp-client.ts";

// Chief of Staff spec §9.1–9.2: request_form(title, reason, fields), the form_requests row and the tool's result.
type App = Awaited<ReturnType<typeof makeTestApp>>;
let h: App;
let url: string;
let or: Awaited<ReturnType<typeof signUp>>;
let sam: Awaited<ReturnType<typeof signUp>>;
const ids: Record<string, string> = {};
const tok: Record<string, string> = {};

const ASKED = (name: string, id: string) =>
  `Asked ${name} (request ${id}). Their answer arrives as a notice in your inbox; you can keep working.`;
const SPAWNED = "A spawned agent can't receive a secret; name a persistent agent with for.";
const NOT_REPORT = (label: string) => `${label} isn't you or one of your reports.`;

beforeEach(async () => {
  h = await makeTestApp();
  url = `http://127.0.0.1:${h.app.agentListener.port}`;
  or = await signUp(h.app, { handle: "or", name: "Or Levi" });
  sam = await signUp(h.app, { handle: "sam", name: "Sam" });
  // lead → Sam; a → lead; mid → a; leaf → mid; sib → lead. solo → Or. chief: Or's Chief of Staff; bea-chief: Sam's.
  const seed = async (handle: string, reportsTo: string) => {
    ids[handle] = (await h.seedAgent({ handle, reportsTo })).id;
    tok[handle] = h.app.agentTokens.mint(ids[handle] as string).token;
  };
  await seed("lead", sam.user.id);
  await seed("a", ids.lead as string);
  await seed("mid", ids.a as string);
  await seed("leaf", ids.mid as string);
  await seed("sib", ids.lead as string);
  await seed("solo", or.user.id);
  await seed("chief", or.user.id);
  await seed("sam-chief", sam.user.id);
  for (const c of ["chief", "sam-chief"])
    await h.db
      .update(schema.agents)
      .set({ chiefOfStaff: true })
      .where(eq(schema.agents.id, ids[c] as string));
});
afterEach(async () => h.close());

const secret = (name: string, forArg?: string) => ({
  name,
  label: `The ${name}`,
  type: "secret",
  ...(forArg ? { for: forArg } : {}),
});
const ask = async (args: Record<string, unknown>, who = "a") => {
  const r = await callTool(url, tok[who] as string, "request_form", {
    title: "Set up deploys",
    reason: "I need these   to deploy.",
    ...args,
  });
  return {
    err: r.isError === true,
    text: r.content[0]?.text ?? "",
    all: r.content.map((c: { text?: string }) => c.text ?? ""),
  };
};
const rows = (who = "a") =>
  h.sql<
    {
      id: string;
      user_id: string;
      title: string;
      reason: string;
      fields: Record<string, unknown>[];
      state: string;
      answers: unknown;
      resolved_at: Date | null;
    }[]
  >`select id, user_id, title, reason, fields, state, answers, resolved_at from form_requests
      where agent_id = ${ids[who] as string} order by created_at, id`;

test("a request stores one open row addressed to the first human up and returns 'Asked <human> (request <id>)…'", async () => {
  const r = await ask({ fields: [{ name: "region", label: "Region", type: "text" }] });
  const [row, ...more] = await rows();
  expect(more).toEqual([]);
  expect(r).toEqual({
    err: false,
    text: ASKED("Sam", row?.id as string),
    all: [expect.any(String)],
  });
  expect(row).toMatchObject({
    user_id: sam.user.id,
    title: "Set up deploys",
    reason: "I need these to deploy.",
    fields: [{ name: "region", label: "Region", type: "text", required: true }],
    state: "open",
    answers: null,
    resolved_at: null,
  });
});

test("with no enabled human up the line it is refused", async () => {
  await h.sql`update users set disabled_at = now() where id = ${sam.user.id}`;
  const r = await ask({ fields: [secret("GH_TOKEN")] });
  expect(r.err).toBe(true);
  expect(r.text).toBe("There's no person up your reporting line to ask.");
  expect(await rows()).toEqual([]);
});

test("a Chief of Staff's request is addressed to its owner", async () => {
  // It may name any agent its owner can see (U4), even one that isn't its report.
  const r = await ask({ fields: [secret("GH_TOKEN", "@sib"), secret("NPM_TOKEN")] }, "chief");
  const [row] = await rows("chief");
  expect(r.text).toBe(ASKED("Or Levi", row?.id as string));
  expect(row?.user_id).toBe(or.user.id);
  expect(row?.fields).toEqual([
    {
      name: "GH_TOKEN",
      label: "The GH_TOKEN",
      type: "secret",
      required: true,
      for: h.seededRef("sib"),
    },
    { name: "NPM_TOKEN", label: "The NPM_TOKEN", type: "secret", required: true },
  ]);
});

test("a Chief of Staff may name another human's agent its owner can see", async () => {
  // lead reports to Sam, not to Or; Or can see it, so Or's Chief of Staff may name it.
  const r = await ask({ fields: [secret("GH_TOKEN", "@lead")] }, "chief");
  expect(r.err).toBe(false);
  const [row] = await rows("chief");
  expect(row?.fields).toEqual([expect.objectContaining({ for: h.seededRef("lead") })]);
});

test.each([
  ["by handle", () => "@sam-chief", () => "@nobody-here"],
  ["by mention", () => `<@${h.seededRef("sam-chief")}>`, () => "<@zzzzzzzz>"],
])(
  "another human's Chief of Staff, hidden from the caller's owner, is refused exactly like a missing agent (%s)",
  async (_n, hidden, missing) => {
    const a = await ask({ fields: [secret("GH_TOKEN", hidden())] }, "chief");
    const b = await ask({ fields: [secret("GH_TOKEN", missing())] }, "chief");
    expect(a.err).toBe(true);
    expect(b.err).toBe(true);
    expect(a.text).toBe(`No agent named ${hidden()}.`);
    expect(b.text).toBe(`No agent named ${missing()}.`);
    expect(await rows("chief")).toEqual([]);
  },
);

test("a text field labelled 'Deploy password' adds the guard warning", async () => {
  const r = await ask({
    fields: [
      { name: "deploy", label: "Deploy password", type: "text" },
      { name: "api_key", label: "Which", type: "choice", options: ["API key A", "token B"] },
      secret("DEPLOY_PASSWORD"),
    ],
  });
  const [row] = await rows();
  // One warning, for the text field only; it never blocks.
  expect(r.all).toEqual([
    ASKED("Sam", row?.id as string),
    "Field deploy looks like a secret; ask for it as type secret.",
  ]);
  expect(row?.state).toBe("open");
});

test.each([
  ["a sibling", "@sib", "@sib"],
  ["its manager", "lead", "@lead"],
  ["a person", "@sam", "@sam"],
  ["another human's Chief of Staff", "@sam-chief", "@sam-chief"],
  ["nobody", "@nobody", "@nobody"],
])("for naming a non-report is refused: %s", async (_case, forArg, label) => {
  const r = await ask({ fields: [secret("GH_TOKEN", forArg)] });
  expect(r).toMatchObject({ err: true, text: NOT_REPORT(label) });
  expect(await rows()).toEqual([]);
});

test("for naming the requester or a direct or indirect report is allowed", async () => {
  for (const forArg of ["@a", "@mid", "@leaf"])
    expect((await ask({ fields: [secret("GH_TOKEN", forArg)] })).err).toBe(false);
  // The requester itself is stored as no `for`.
  expect((await rows()).map((r) => r.fields[0]?.for)).toEqual([
    undefined,
    h.seededRef("mid"),
    h.seededRef("leaf"),
  ]);
});

test("for naming a spawned agent, or a spawned requester without for, is refused with the exact sentence", async () => {
  await h.sql`update agents set kind = 'ephemeral' where id = ${ids.leaf as string}`;
  expect(await ask({ fields: [secret("GH_TOKEN", "@leaf")] })).toMatchObject({
    err: true,
    text: SPAWNED,
  });
  expect(await ask({ fields: [secret("GH_TOKEN")] }, "leaf")).toMatchObject({
    err: true,
    text: SPAWNED,
  });
  expect(await rows("a")).toEqual([]);
  expect(await rows("leaf")).toEqual([]);
  expect(await ask({ fields: [secret("GH_TOKEN", "@leaf")] }, "leaf")).toMatchObject({
    err: true,
    text: SPAWNED,
  });
  // A spawned requester may name its spawner (spec §9.1), but no one further up; and a text field needs no receiver.
  expect(await ask({ fields: [secret("GH_TOKEN", "@a")] }, "leaf")).toMatchObject({
    err: true,
    text: NOT_REPORT("@a"),
  });
  expect((await ask({ fields: [secret("GH_TOKEN", "@mid")] }, "leaf")).err).toBe(false);
  expect((await ask({ fields: [{ name: "x", label: "X", type: "text" }] }, "leaf")).err).toBe(
    false,
  );
  expect((await rows("leaf")).map((r) => r.fields[0]?.for)).toEqual([
    h.seededRef("mid"),
    undefined,
  ]);
});

test("two secret fields for the same agent and name are refused", async () => {
  const r = await ask({ fields: [secret("GH_TOKEN", "@mid"), secret("GH_TOKEN", "@mid")] });
  expect(r.err).toBe(true);
  expect(r.text).toContain("Field names must be distinct.");
  expect(await rows()).toEqual([]);
});

test("several open requests per agent are allowed", async () => {
  await ask({ fields: [secret("GH_TOKEN")] });
  await ask({ fields: [secret("GH_TOKEN")] });
  const all = await rows();
  expect(all.map((r) => r.state)).toEqual(["open", "open"]);
  expect(new Set(all.map((r) => r.id)).size).toBe(2);
});

const CAP =
  "You already have 10 open requests. Wait for an answer, or for one to expire after 24 hours.";
const askText = () => ask({ fields: [{ name: "region", label: "Region", type: "text" }] });

test("the 11th open request is refused with the cap sentence and writes no row", async () => {
  for (let i = 0; i < 10; i++) expect((await askText()).err).toBe(false);
  const r = await askText();
  expect(r.err).toBe(true);
  expect(r.text).toBe(CAP);
  expect(await rows()).toHaveLength(10);
  // The cap is per requester.
  expect((await ask({ fields: [secret("GH_TOKEN")] }, "sib")).err).toBe(false);
});

test("an open request past its 24 hours does not count toward the cap", async () => {
  for (let i = 0; i < 10; i++) await askText();
  await h.sql`update form_requests set created_at = now() - interval '25 hours'
    where id = (select id from form_requests where agent_id = ${ids.a as string} limit 1)`;
  expect((await askText()).err).toBe(false);
  expect(await rows()).toHaveLength(11);
  expect((await askText()).text).toBe(CAP);
});

test("a '#x' for reads '@x' in the refusal, not '@#x'", async () => {
  const r = await ask({ fields: [secret("GH_TOKEN", "#x")] });
  expect(r.err).toBe(true);
  expect(r.text).not.toContain("@#");
  expect(r.text).toBe(NOT_REPORT("@x"));
});

// Spec §9.3: two places, one request. The Inbox item is the addressee's only; the system notice is from the requester.
const get = async (url: string, who: { cookie: string }) => {
  const r = await h.app.inject({ method: "GET", url, headers: { cookie: who.cookie } });
  expect(r.statusCode).toBe(200);
  return r.json();
};
const TITLE = "TITLE-MARK-8812";
const LABEL = "LABEL-MARK-2290";
const SECRET_NAME = "MARK_SECRET_6604";
const marked = (who = "a") =>
  ask(
    {
      title: TITLE,
      reason: "REASON-MARK-1177",
      fields: [
        { name: "region", label: LABEL, type: "text" },
        { name: SECRET_NAME, label: "SECRET-LABEL-MARK-4410", type: "secret" },
      ],
    },
    who,
  );

test("a request makes one unread Inbox item for the addressee and no unread chat", async () => {
  await marked();
  const [row] = await rows();
  const page = await get("/api/inbox", sam);
  expect(page.chats).toEqual([]);
  expect(page.items).toEqual([
    expect.objectContaining({
      kind: "notice",
      notice: "form_requested",
      read: false,
      from: { kind: "system" },
      about: "a",
      link: { kind: "session", agentRef: h.seededRef("a") },
      form: {
        id: row?.id,
        kind: "form",
        capability: null,
        outcome: null,
        reason: null,
        state: "open",
        title: TITLE,
        fieldCount: 2,
        secretFieldCount: 1,
        resolvedAt: null,
        projectName: null,
      },
    }),
  ]);
  // Neither the reason, a label nor a secret name is in the item: only the title, for its row.
  expect(JSON.stringify(page.items)).not.toMatch(/REASON-MARK|LABEL-MARK|MARK_SECRET/);
  // It notifies (the notify filter), and counts as unread, but never as an unread chat with the agent.
  expect((await get("/api/inbox?unread=true&notify=true", sam)).items).toHaveLength(1);
  expect(await get("/api/inbox/unread-count", sam)).toEqual({ count: 1, byAgent: {} });
  // The chat holds the request once: as its card, never as a message.
  const chat = await get(`/api/agents/${h.seededRef("a")}/chat`, sam);
  expect(chat.entries.map((e: { kind: string; id?: string }) => [e.kind, e.id])).toEqual([
    ["form_request", row?.id],
  ]);
});

test("the notice is sent by the requester, about it, and the request links its message", async () => {
  await marked();
  const [row] = await rows();
  const [m, ...more] = await h.sql<
    { id: string; kind: string; from_id: string; subject_agent_id: string; to_id: string }[]
  >`select m.id, m.kind, m.from_id, m.subject_agent_id, m.to_id from messages m
      where m.form_request_id = ${row?.id as string}`;
  expect(more).toEqual([]);
  expect(m).toMatchObject({
    kind: "system",
    from_id: ids.a,
    subject_agent_id: ids.a,
    to_id: sam.user.id,
  });
  const [link] = await h.sql<{ message_id: string }[]>`
    select message_id from form_requests where id = ${row?.id as string}`;
  expect(link?.message_id).toBe(m?.id);
});

test("another human never sees the request: not in their Inbox, counts, chat or frames", async () => {
  const frames: { to: string | null; m: unknown }[] = [];
  const untap = h.app.bus.tap((to, m) => frames.push({ to, m }));
  await marked();
  untap();
  await h.app.push.idle();
  expect((await get("/api/inbox", or)).items).toEqual([]);
  expect(await get("/api/inbox/unread-count", or)).toEqual({ count: 0, byAgent: {} });
  expect((await get(`/api/agents/${h.seededRef("a")}/chat`, or)).entries).toEqual([]);
  // Only the addressee is told, and no frame carries the form's own words.
  expect(frames.filter((f) => f.to !== sam.user.id)).toEqual([]);
  expect(frames.map((f) => f.m)).toEqual(
    expect.arrayContaining([
      { type: "inbox_changed" },
      { type: "chat_changed", agent: h.seededRef("a") },
    ]),
  );
  expect(JSON.stringify(frames)).not.toMatch(/TITLE-MARK|REASON-MARK|LABEL-MARK|MARK_SECRET/);
});

test("a Chief of Staff's request reaches only its owner", async () => {
  await marked("chief");
  const [row] = await rows("chief");
  expect(
    (await get("/api/inbox", or)).items.map((i: { form?: { id: string } }) => i.form?.id),
  ).toEqual([row?.id]);
  expect((await get("/api/inbox", sam)).items).toEqual([]);
});

test("a refused request leaves no Inbox item and no message", async () => {
  for (let i = 0; i < 10; i++) await askText();
  await h.sql`update inbox_items set read_at = now()`;
  expect((await askText()).text).toBe(CAP);
  expect(await h.sql`select id from messages where form_request_id is not null`).toHaveLength(10);
  expect(await get("/api/inbox/unread-count", sam)).toEqual({ count: 0, byAgent: {} });
});
