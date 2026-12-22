import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { FakeDriver } from "../agents/testing/fake-driver.ts";
import { callTool } from "../mcp/testing/mcp-client.ts";
import { profileDoc } from "../profiles/testing/profile-files.ts";
import { makeTestApp, TEST_ORIGIN } from "../test/helpers.ts";

/**
 * Vis rows 14-16: tasks, schedules and the by-arg agent tools, with a Chief of Staff C owned by O, as O and as another
 * human B (and B's agents). Task and schedule rows stay visible to everyone; only C as a joined principal is redacted
 * to its owner label, and anything that names C as an argument is the same not-found as a name nobody holds. One app,
 * one set of people.
 */
type T = Awaited<ReturnType<typeof makeTestApp>>;
let t: T;
let url: string;
const ids: Record<string, string> = {};
const refs: Record<string, string> = {};
const tok: Record<string, string> = {};
const cookies: Record<"owner" | "other human", string> = { owner: "", "other human": "" };
const C_HANDLE = "or-chief-of-staff";
const C_NAME = "Ors Private Aide";
const OWNER_LABEL = "Or's Chief of Staff";
/** A well-formed ref and a handle nobody holds: what "not found" looks like for a truly missing agent. */
const MISSING_REF = "abcd2345";
const MISSING_HANDLE = "nobody-here";
/** C's task (created by C, assigned to C, with C's comment and link), and O's task C's task depends on. */
let cTask: string;
let oTask: string;

beforeAll(async () => {
  t = await makeTestApp({
    harnesses: { claude: { driver: new FakeDriver() } },
    env: { BROWNIE_AGENT_PORT: "0" },
  });
  url = `http://127.0.0.1:${t.app.agentListener.port}`;
  const o = await t.signUpUser({ handle: "or", name: "Or Levi" });
  const b = await t.signUpUser({ handle: "bea", name: "Bea Stone" });
  cookies.owner = o.cookie;
  cookies["other human"] = b.cookie;
  const c = await t.seedAgent({ handle: C_HANDLE, reportsTo: o.user.id });
  await t.sql`update agents set chief_of_staff = true, display_name = ${C_NAME} where id = ${c.id}`;
  ids.c = c.id;
  refs.c = c.ref;
  for (const [handle, owner] of [
    ["or-dev", o.user.id],
    ["bea-dev", b.user.id],
    ["bea-chief-of-staff", b.user.id],
  ] as const) {
    const a = await t.seedAgent({ handle, reportsTo: owner });
    ids[handle] = a.id;
    refs[handle] = a.ref;
  }
  // B's own Chief of Staff: an agent acting for B, the only kind that has get_agent.
  await t.sql`update agents set chief_of_staff = true where id = ${ids["bea-chief-of-staff"] as string}`;
  for (const h of ["c", "or-dev", "bea-dev", "bea-chief-of-staff"])
    tok[h] = t.app.agentTokens.mint(ids[h] as string).token;

  const p = await as("owner", "POST", "/api/tasks", { title: "Prep" });
  expect(p.statusCode).toBe(201);
  oTask = p.json().task.key;
  const made = await call("c", "create_task", {
    title: "Chief plan",
    body: "the plan",
    assignee: "me",
    depends_on: [oTask],
    links: [{ kind: "agent", target: `@${C_HANDLE}` }],
  });
  expect(made.err).toBe(false);
  cTask = JSON.parse(made.text).key;
  expect((await call("c", "comment_task", { id: cTask, body: "working on it" })).err).toBe(false);
});
afterAll(() => t.close());

const as = (who: keyof typeof cookies, method: string, path: string, payload?: object) =>
  t.app.inject({
    method: method as "GET",
    url: path,
    headers: { cookie: cookies[who], origin: TEST_ORIGIN },
    ...(payload ? { payload } : {}),
  });
const call = async (who: string, name: string, args: object) => {
  const r = await callTool(url, tok[who] as string, name, args);
  return { err: r.isError === true, text: (r.content[0]?.text ?? "") as string };
};

/** Nothing of C but its ref and owner label may be in a body shown to someone who can't see it. */
const expectNoChief = (body: string) => {
  expect(body).not.toContain(C_HANDLE);
  expect(body).not.toContain(C_NAME);
};
/** For an agent nothing of C but the plain label: no handle, name, ref or mention syntax around it. */
const expectAgentSeesLabelOnly = (text: string) => {
  expectNoChief(text);
  expect(text).not.toContain(refs.c as string);
};
const redacted = () => ({ ref: refs.c, private: { ownerLabel: OWNER_LABEL } });
const redactedPrincipal = () => ({ kind: "agent", ...redacted() });

/** A way of naming C, with the same form for a name nobody holds. Read when the test runs, after C exists. */
type Naming = { arg: string; missingArg: string; c: string; missing: string };
/** C named by handle and by mention. */
const namings = (): (readonly ["handle" | "mention", Naming])[] => [
  [
    "handle",
    { arg: `@${C_HANDLE}`, missingArg: `@${MISSING_HANDLE}`, c: C_HANDLE, missing: MISSING_HANDLE },
  ],
  [
    "mention",
    {
      get arg() {
        return `<@${refs.c}>`;
      },
      missingArg: `<@${MISSING_REF}>`,
      get c() {
        return refs.c as string;
      },
      missing: MISSING_REF,
    },
  ],
];

const viewers = [
  ["owner", true],
  ["other human", false],
] as const;
/** Agents that can't see C: B's, and one reporting to O (vis §2). */
const others = [
  ["B's agent", "bea-dev"],
  ["O's other agent", "or-dev"],
] as const;

describe("row 14: task rows show C only to its owner", () => {
  test.each(viewers)(
    "%s: GET /api/tasks lists C's task; its creator and assignee name C: %s",
    async (who, sees) => {
      const r = await as(who, "GET", "/api/tasks?status=all");
      expect(r.statusCode).toBe(200);
      const row = r.json().tasks.find((x: { key: string }) => x.key === cTask);
      expect(row).toBeDefined();
      if (sees) {
        expect(row.createdBy).toEqual({ kind: "agent", ref: refs.c, handle: C_HANDLE });
        expect(row.assignee).toMatchObject({ ref: refs.c, handle: C_HANDLE, displayName: C_NAME });
      } else {
        expectNoChief(r.body);
        expect(row.createdBy).toEqual(redactedPrincipal());
        expect(row.assignee).toEqual(redacted());
      }
    },
  );

  test.each(viewers)(
    "%s: GET /api/tasks/:key of C's task: creator, assignee, comment author, history actors and links name C: %s",
    async (who, sees) => {
      const r = await as(who, "GET", `/api/tasks/${cTask}`);
      expect(r.statusCode).toBe(200);
      const d = r.json();
      const comments = d.activity.filter((a: { type: string }) => a.type === "comment");
      const events = d.activity.filter((a: { type: string }) => a.type === "event");
      expect(comments).toHaveLength(1);
      expect(events.length).toBeGreaterThanOrEqual(3);
      if (sees) {
        expect(r.body).toContain(C_HANDLE);
        expect(d.createdBy).toEqual({ kind: "agent", ref: refs.c, handle: C_HANDLE });
        expect(comments[0].author).toEqual({ kind: "agent", ref: refs.c, handle: C_HANDLE });
        expect(d.links[0].agent).toMatchObject({ ref: refs.c, handle: C_HANDLE });
      } else {
        expectNoChief(r.body);
        expect(d.createdBy).toEqual(redactedPrincipal());
        expect(d.assignee).toEqual(redacted());
        expect(comments[0].author).toEqual(redactedPrincipal());
        for (const e of events) expect(e.actor).toEqual(redactedPrincipal());
        expect(events.find((e: { event: string }) => e.event === "assignee").to).toBe(OWNER_LABEL);
        expect(d.links[0].agent).toEqual(redacted());
      }
    },
  );

  test.each(viewers)(
    "%s: a task C's task depends on names C as the dependent's assignee: %s",
    async (who, sees) => {
      const r = await as(who, "GET", `/api/tasks/${oTask}`);
      expect(r.statusCode).toBe(200);
      const blocks = r.json().blocks;
      expect(blocks.map((x: { key: string }) => x.key)).toEqual([cTask]);
      expect(blocks[0].assignee).toBe(sees ? C_HANDLE : OWNER_LABEL);
      if (!sees) expectNoChief(r.body);
    },
  );

  test.each(others)(
    "%s (%s): get_task and list_tasks name C by its plain label",
    async (_who, h) => {
      const one = await call(h, "get_task", { id: cTask });
      expect(one.err).toBe(false);
      expectAgentSeesLabelOnly(one.text);
      const got = JSON.parse(one.text);
      expect(got.created_by).toBe(OWNER_LABEL);
      expect(got.assignee).toBe(OWNER_LABEL);
      expect(got.comments[0].author).toBe(OWNER_LABEL);
      expect(got.links[0].agent).toBe(OWNER_LABEL);
      const list = await call(h, "list_tasks", { status: ["open", "in_progress", "done"] });
      expect(list.err).toBe(false);
      expectAgentSeesLabelOnly(list.text);
      const row = JSON.parse(list.text).tasks.find((x: { key: string }) => x.key === cTask);
      expect(row).toMatchObject({ created_by: OWNER_LABEL, assignee: OWNER_LABEL });
    },
  );

  test.each(others)(
    "%s (%s): get_task on the task C's task depends on names C as a plain label in blocks",
    async (_who, h) => {
      const one = await call(h, "get_task", { id: oTask });
      expect(one.err).toBe(false);
      expectAgentSeesLabelOnly(one.text);
      expect(JSON.parse(one.text).blocks[0].assignee).toBe(OWNER_LABEL);
    },
  );

  test("rows stay visible: both humans list the same tasks", async () => {
    const keys = async (who: keyof typeof cookies) =>
      (await as(who, "GET", "/api/tasks?status=all"))
        .json()
        .tasks.map((x: { key: string }) => x.key)
        .sort();
    expect(await keys("other human")).toEqual(await keys("owner"));
  });
});

describe("row 14: filters and assignments naming C", () => {
  test.each(
    (["assignee", "creator"] as const).flatMap((f) =>
      namings().map(([how, n]) => [f, how, n] as const),
    ),
  )(
    "GET /api/tasks?%s= by C's %s: another human gets the not-found of a missing one; the owner gets C's task",
    async (field, _how, n) => {
      const { arg, missingArg, c, missing } = n;
      const q = (v: string) => `${field}=${encodeURIComponent(v)}`;
      const hidden = await as("other human", "GET", `/api/tasks?${q(arg)}`);
      const none = await as("other human", "GET", `/api/tasks?${q(missingArg)}`);
      expect(none.statusCode).toBe(400);
      expect(hidden.statusCode).toBe(400);
      expect(hidden.body).toBe(none.body.replaceAll(missing, c));
      const own = await as("owner", "GET", `/api/tasks?status=all&${q(arg)}`);
      expect(own.statusCode).toBe(200);
      expect(own.json().tasks.map((x: { key: string }) => x.key)).toContain(cTask);
    },
  );

  test.each(
    others.flatMap(([who, h]) =>
      (["assignee", "created_by"] as const).flatMap((f) =>
        namings().map(([how, n]) => [who, h, f, how, n] as const),
      ),
    ),
  )(
    "%s (%s): list_tasks %s= C's %s is the not-found of a missing one",
    async (_who, h, field, _how, n) => {
      const { arg, missingArg, c, missing } = n;
      const hidden = await call(h, "list_tasks", { [field]: arg });
      const none = await call(h, "list_tasks", { [field]: missingArg });
      expect(none.err).toBe(true);
      expect(hidden.err).toBe(true);
      expect(hidden.text).toBe(none.text.replaceAll(missing, c));
    },
  );

  test.each(namings())(
    "another human creating a task assigned to C by %s gets the not-found of a missing one, and nothing is stored",
    async (how, n) => {
      const { arg, missingArg, c, missing } = n;
      const title = `for the chief by ${how}`;
      const hidden = await as("other human", "POST", "/api/tasks", { title, assignee: arg });
      const none = await as("other human", "POST", "/api/tasks", { title, assignee: missingArg });
      expect(none.statusCode).toBe(400);
      expect(hidden.statusCode).toBe(400);
      expect(hidden.body).toBe(none.body.replaceAll(missing, c));
      expect(await t.sql`select id from tasks where title = ${title}`).toEqual([]);
    },
  );

  test.each(others.flatMap(([who, h]) => namings().map(([how, n]) => [who, h, how, n] as const)))(
    "%s (%s) assigning a task to C by %s gets the not-found of a missing one, and nothing is stored",
    async (_who, h, how, n) => {
      const { arg, missingArg, c, missing } = n;
      const title = `chief task ${h} ${how}`;
      const hidden = await call(h, "create_task", { title, assignee: arg });
      const none = await call(h, "create_task", { title, assignee: missingArg });
      expect(none.err).toBe(true);
      expect(hidden.err).toBe(true);
      expect(hidden.text).toBe(none.text.replaceAll(missing, c));
      expect(await t.sql`select id from tasks where title = ${title}`).toEqual([]);
      // Reassigning an existing task of its own to C is refused the same way and changes nothing.
      const own = JSON.parse((await call(h, "create_task", { title: `${title} own` })).text).key;
      const re = await call(h, "update_task", { id: own, assignee: arg });
      expect(re.err).toBe(true);
      expect(re.text).toBe(
        (await call(h, "update_task", { id: own, assignee: missingArg })).text.replaceAll(
          missing,
          c,
        ),
      );
      expect(
        await t.sql`select assignee_agent_id from tasks where title = ${`${title} own`}`,
      ).toEqual([{ assignee_agent_id: null }]);
    },
  );

  test("another human mentioning C in a task body or comment is refused as an unknown ref, and nothing is stored", async () => {
    const title = "mentions the chief";
    const body = `ask <@${refs.c}>`;
    const made = await as("other human", "POST", "/api/tasks", { title, body });
    expect(made.statusCode).toBe(400);
    expect(made.json().error.code).toBe("unknown_mention");
    expectNoChief(made.body);
    expect(await t.sql`select id from tasks where title = ${title}`).toEqual([]);
    const before = await t.sql`select id from task_comments`;
    const c = await as("other human", "POST", `/api/tasks/${oTask}/comments`, { body });
    expect(c.statusCode).toBe(400);
    expect(c.json().error.code).toBe("unknown_mention");
    expectNoChief(c.body);
    expect(await t.sql`select id from task_comments`).toHaveLength(before.length);
  });

  test.each(others)(
    "%s (%s) refused a change to C's task reads C's owner label, never its handle",
    async (_who, h) => {
      const r = await call(h, "update_task", { id: cTask, status: "in_progress" });
      expect(r.err).toBe(true);
      expect(r.text).toBe(
        `Only ${cTask}'s creator (${OWNER_LABEL}), its assignee (${OWNER_LABEL}) or their managers can change it; comment on it instead.`,
      );
    },
  );
});

describe("row 14: re-saving the links of a task that links C", () => {
  test("another human keeps C's link by its ref while changing the others: only a link the task already holds", async () => {
    const made = await as("other human", "POST", "/api/tasks", { title: "links the chief" });
    const key = made.json().task.key;
    // The owner links C; B sees it redacted and can only send it back as the ref it was shown.
    const linked = await as("owner", "PATCH", `/api/tasks/${key}`, {
      links: [{ kind: "agent", target: `@${C_HANDLE}` }],
    });
    expect(linked.statusCode).toBe(200);
    const kept = await as("other human", "PATCH", `/api/tasks/${key}`, {
      links: [
        { kind: "agent", target: `<@${refs.c}>` },
        { kind: "url", target: "https://example.com/spec" },
      ],
    });
    expect(kept.statusCode).toBe(200);
    expectNoChief(kept.body);
    expect(kept.json().task.links).toEqual([
      { kind: "agent", agent: redacted() },
      { kind: "url", target: "https://example.com/spec" },
    ]);
    // A task that doesn't link C: the same not-found as a missing ref, and nothing changes.
    const fresh = (await as("other human", "POST", "/api/tasks", { title: "no chief here" })).json()
      .task.key;
    const hidden = await as("other human", "PATCH", `/api/tasks/${fresh}`, {
      links: [{ kind: "agent", target: `<@${refs.c}>` }],
    });
    const none = await as("other human", "PATCH", `/api/tasks/${fresh}`, {
      links: [{ kind: "agent", target: `<@${MISSING_REF}>` }],
    });
    expect(none.statusCode).toBe(400);
    expect(hidden.statusCode).toBe(400);
    expect(hidden.body).toBe(none.body.replaceAll(MISSING_REF, refs.c as string));
    expect((await as("other human", "GET", `/api/tasks/${fresh}`)).json().links).toEqual([]);
  });

  test("C's link removed after the save read it but before the row lock: refused as a missing ref, never re-added", async () => {
    const key = (
      await as("other human", "POST", "/api/tasks", { title: "racing the chief" })
    ).json().task.key;
    expect(
      (
        await as("owner", "PATCH", `/api/tasks/${key}`, {
          links: [{ kind: "agent", target: `@${C_HANDLE}` }],
        })
      ).statusCode,
    ).toBe(200);
    const number = Number(String(key).replace(/^T-/, ""));
    // A concurrent removal holds the task row and has deleted C's link, uncommitted: B's save still reads the link
    // before its row lock, then waits on that lock while the removal commits.
    let release!: () => void;
    let abort!: (e: Error) => void;
    let ready!: () => void;
    const gate = new Promise<void>((res, rej) => {
      release = res;
      abort = rej;
    });
    const isReady = new Promise<void>((r) => (ready = r));
    const removal = t.sql.begin(async (tx) => {
      const [row] = await tx`select id from tasks where number = ${number} for no key update`;
      await tx`delete from task_links where task_id = ${row?.id as string} and agent_id = ${ids.c as string}`;
      ready();
      await gate; // rejecting rolls the transaction back and frees the task row
    });
    let kept: Awaited<ReturnType<typeof as>>;
    try {
      await isReady;
      const save = as("other human", "PATCH", `/api/tasks/${key}`, {
        links: [
          { kind: "agent", target: `<@${refs.c}>` },
          { kind: "url", target: "https://example.com/spec" },
        ],
      });
      // Wait until the save is blocked on the task row lock (a Lock wait whose query reads tasks).
      const deadline = Date.now() + 5000;
      for (;;) {
        const w = await t.sql`
          select 1 from pg_stat_activity
          where wait_event_type = 'Lock' and datname = current_database()
            and pid <> pg_backend_pid() and query ilike '%tasks%'`;
        if (w.length) break;
        if (Date.now() > deadline) {
          throw new Error("the save never blocked on the task row lock within 5 s");
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      release();
      await removal;
      kept = await save;
    } catch (e) {
      abort(e instanceof Error ? e : new Error(String(e)));
      await removal.catch(() => {});
      throw e;
    }
    const none = await as("other human", "PATCH", `/api/tasks/${key}`, {
      links: [
        { kind: "agent", target: `<@${MISSING_REF}>` },
        { kind: "url", target: "https://example.com/spec" },
      ],
    });
    expect(none.statusCode).toBe(400);
    expect(kept.statusCode).toBe(400);
    expect(kept.body).toBe(none.body.replaceAll(MISSING_REF, refs.c as string));
    expect((await as("owner", "GET", `/api/tasks/${key}`)).json().links).toEqual([]);
  });
});

describe("row 14: results that name C as a recipient or assignee", () => {
  test.each(viewers)("%s commenting on C's task: deliveredTo names C: %s", async (who, sees) => {
    const r = await as(who, "POST", `/api/tasks/${cTask}/comments`, { body: `from ${who}` });
    expect(r.statusCode).toBe(201);
    const delivered = r.json().deliveredTo;
    if (sees) expect(delivered).toEqual([{ ref: refs.c, handle: C_HANDLE }]);
    else {
      expectNoChief(r.body);
      expect(delivered).toEqual([redacted()]);
    }
  });

  test.each(others)(
    "%s (%s) commenting on C's task: delivered_to is C's plain label",
    async (_who, h) => {
      const r = await call(h, "comment_task", { id: cTask, body: `from ${h}` });
      expect(r.err).toBe(false);
      expectAgentSeesLabelOnly(r.text);
      expect(JSON.parse(r.text).delivered_to).toEqual([OWNER_LABEL]);
    },
  );

  test("B's agent changing its own task the owner assigned to C reads C's plain label as the assignee", async () => {
    const made = await call("bea-dev", "create_task", { title: "bea's work" });
    const key = JSON.parse(made.text).key;
    const assign = await as("owner", "PATCH", `/api/tasks/${key}`, { assignee: refs.c });
    expect(assign.statusCode).toBe(200);
    const r = await call("bea-dev", "update_task", { id: key, status: "in_progress" });
    expect(r.err).toBe(false);
    expectAgentSeesLabelOnly(r.text);
    expect(JSON.parse(r.text).assignee).toBe(OWNER_LABEL);
    // B's own change returns the task as B sees it.
    const human = await as("other human", "PATCH", `/api/tasks/${key}`, { status: "open" });
    expect(human.statusCode).toBe(200);
    expectNoChief(human.body);
    expect(human.json().task.assignee).toEqual(redacted());
  });
});

describe("row 15: schedules", () => {
  let toC: string;
  let fromC: string;
  beforeAll(async () => {
    const a = await as("owner", "POST", "/api/schedules", {
      target: refs.c,
      cron: "0 9 * * 1-5",
      timezone: "UTC",
      body: "daily brief",
    });
    expect(a.statusCode).toBe(201);
    toC = a.json().schedule.key;
    const b = await call("c", "schedule_message", {
      to: "@bea-dev",
      cron: "0 9 * * 1-5",
      timezone: "UTC",
      body: "standup",
    });
    expect(b.err).toBe(false);
    fromC = JSON.parse(b.text).id;
  });

  test.each(viewers)("%s: a schedule targeting C is listed: %s", async (who, sees) => {
    const r = await as(who, "GET", "/api/schedules");
    expect(r.statusCode).toBe(200);
    expect(
      r
        .json()
        .schedules.map((s: { key: string }) => s.key)
        .includes(toC),
    ).toBe(sees);
    const byTarget = await as(who, "GET", `/api/schedules?target=${refs.c}`);
    expect(byTarget.json().schedules.map((s: { key: string }) => s.key)).toEqual(sees ? [toC] : []);
    if (!sees) expectNoChief(r.body);
  });

  test.each([
    ["GET", ""],
    ["PATCH", ""],
    ["POST", "/pause"],
    ["POST", "/resume"],
    ["DELETE", ""],
    ["POST", "/restore"],
  ] as const)(
    "another human's %s /api/schedules/:key%s of a schedule targeting C is the 404 of a missing one",
    async (method, tail) => {
      const payload = method === "PATCH" ? { body: "changed" } : undefined;
      const hidden = await as("other human", method, `/api/schedules/${toC}${tail}`, payload);
      const none = await as("other human", method, `/api/schedules/S-999${tail}`, payload);
      expect(none.statusCode).toBe(404);
      expect(hidden.statusCode).toBe(404);
      expect(hidden.body).toBe(none.body);
      const own = await as("owner", "GET", `/api/schedules/${toC}`);
      expect(own.json().schedule).toMatchObject({ body: "daily brief", paused: false });
      expect(own.json().schedule.deleted).toBeUndefined();
    },
  );

  test.each(others.flatMap(([who, h]) => namings().map(([how, n]) => [who, h, how, n] as const)))(
    "%s (%s) scheduling a message to C by %s gets the not-found of a missing one, and nothing is stored",
    async (_who, h, _how, n) => {
      const { arg, missingArg, c, missing } = n;
      const args = { cron: "0 9 * * 1-5", timezone: "UTC", body: "hi chief" };
      const hidden = await call(h, "schedule_message", { ...args, to: arg });
      const none = await call(h, "schedule_message", { ...args, to: missingArg });
      expect(none.err).toBe(true);
      expect(hidden.err).toBe(true);
      expect(hidden.text).toBe(none.text.replaceAll(missing, c));
      expect(
        await t.sql`select id from schedules where target_agent_id = ${ids.c as string} and body = 'hi chief'`,
      ).toEqual([]);
    },
  );

  test.each(viewers)(
    "%s: a schedule C created for B's agent is listed, with C as its creator: %s",
    async (who, sees) => {
      const r = await as(who, "GET", "/api/schedules");
      const s = r.json().schedules.find((x: { key: string }) => x.key === fromC);
      expect(s).toBeDefined();
      expect(s.target).toMatchObject({ handle: "bea-dev" });
      if (sees) {
        expect(s.createdBy).toMatchObject({ kind: "agent", ref: refs.c, handle: C_HANDLE });
      } else {
        expectNoChief(r.body);
        expect(s.createdBy).toEqual(redactedPrincipal());
        expect(s.bodyAuthor).toEqual(redactedPrincipal());
        const one = await as(who, "GET", `/api/schedules/${fromC}`);
        expectNoChief(one.body);
        expect(one.json().schedule.createdBy).toEqual(redactedPrincipal());
      }
    },
  );

  test("B's agent lists C's schedule for it with C's plain label, and its cancel refusal names the label", async () => {
    const r = await call("bea-dev", "list_schedules", {});
    expect(r.err).toBe(false);
    expectAgentSeesLabelOnly(r.text);
    const s = JSON.parse(r.text).find((x: { id: string }) => x.id === fromC);
    expect(s).toMatchObject({ created_by: OWNER_LABEL, by: OWNER_LABEL, yours: false });
    const cancel = await call("bea-dev", "cancel_schedule", { id: fromC });
    expect(cancel.err).toBe(true);
    expect(cancel.text).toBe(
      `${fromC} was created by ${OWNER_LABEL}; only its creator or a human can cancel it.`,
    );
  });
});

describe("row 16: by-arg agent tools naming C", () => {
  type Args = (target: string) => object;
  const target: Args = (target) => ({ target });
  const tools: [string, Args][] = [
    ["restart_agent", target],
    ["send_command", (t) => ({ target: t, command: "/compact" })],
    [
      "request_form",
      (t) => ({
        title: "Deploys",
        reason: "To deploy.",
        fields: [{ name: "GH_TOKEN", label: "GitHub token", type: "secret", for: t }],
      }),
    ],
  ];
  const callers: [string, string, [string, Args][]][] = [
    ["B's agent", "bea-dev", tools],
    ["B's Chief of Staff", "bea-chief-of-staff", [...tools, ["get_agent", target]]],
  ];

  test.each(
    callers.flatMap(([who, h, ts]) =>
      ts.flatMap(([tool, args]) =>
        namings().map(([how, n]) => [who, h, tool, how, args, n] as const),
      ),
    ),
  )(
    "%s (%s) calling %s on C by %s gets the not-found of a missing one",
    async (_who, h, tool, _how, args, n) => {
      const { arg, missingArg, c, missing } = n;
      const hidden = await call(h, tool, args(arg));
      const none = await call(h, tool, args(missingArg));
      expect(none.err).toBe(true);
      expect(hidden.err).toBe(true);
      expect(hidden.text).toBe(none.text.replaceAll(missing, c));
      expect(hidden.text).not.toContain(C_NAME);
    },
  );

  test("request_form exists: naming a visible agent of its own succeeds", async () => {
    const ok = await call("bea-dev", "request_form", {
      title: "Deploys",
      reason: "To deploy.",
      fields: [{ name: "GH_TOKEN", label: "GitHub token", type: "secret", for: "@bea-dev" }],
    });
    expect(ok.err).toBe(false);
    expect(ok.text).toMatch(/^Asked .+ \(request .+\)\./);
  });

  test.each(namings())(
    "B's agent terminating C by %s gets the refusal of a missing one",
    async (_how, n) => {
      const { arg, missingArg, c, missing } = n;
      const hidden = await t.app.terminator.terminateChild(ids["bea-dev"] as string, arg);
      const none = await t.app.terminator.terminateChild(ids["bea-dev"] as string, missingArg);
      expect(none.ok).toBe(false);
      expect(hidden.ok).toBe(false);
      expect(JSON.stringify(hidden)).toBe(JSON.stringify(none).replaceAll(missing, c));
    },
  );
});

describe("row 15: the schedule limit on a restore names the creator as the viewer may see it", () => {
  test("another human restoring C's schedule gets the owner label in the 409; the owner gets the handle", async () => {
    const mk = (body: string) =>
      call("c", "schedule_message", { to: "@bea-dev", cron: "0 9 * * 1-5", timezone: "UTC", body });
    const made = await mk("limit probe");
    expect(made.err).toBe(false);
    const key = JSON.parse(made.text).id;
    expect((await as("other human", "DELETE", `/api/schedules/${key}`)).statusCode).toBe(200);
    // Fill C to its 20 (earlier tests gave it some), so the restore would be the 21st.
    for (let i = 0; i < 20 && !(await mk(`filler ${i}`)).err; i++);
    expect((await mk("one too many")).err).toBe(true);

    const hidden = await as("other human", "POST", `/api/schedules/${key}/restore`);
    expect(hidden.statusCode).toBe(409);
    expect(hidden.body).toContain(`${OWNER_LABEL} already has 20 schedules; delete one first.`);
    expectNoChief(hidden.body);
    expect(hidden.body).not.toContain(`@${OWNER_LABEL}`);

    const own = await as("owner", "POST", `/api/schedules/${key}/restore`);
    expect(own.statusCode).toBe(409);
    expect(own.body).toContain(`@${C_HANDLE} already has 20 schedules; delete one first.`);
  });
});

describe("row 15: B's REST schedule writes naming C are the unknown target of a missing one", () => {
  const create = (target: string) => ({
    target,
    cron: "0 9 * * 1-5",
    timezone: "UTC",
    body: "rest probe",
  });

  test("creating a schedule for C", async () => {
    const hidden = await as("other human", "POST", "/api/schedules", create(refs.c as string));
    const none = await as("other human", "POST", "/api/schedules", create(MISSING_REF));
    expect(none.statusCode).toBeGreaterThanOrEqual(400);
    expect(hidden.statusCode).toBe(none.statusCode);
    expect(hidden.body).toBe(none.body.replaceAll(MISSING_REF, refs.c as string));
    expect(await t.sql`select id from schedules where body = 'rest probe'`).toEqual([]);
  });

  test("patching a schedule's target to C leaves the target unchanged", async () => {
    const own = await as("other human", "POST", "/api/schedules", {
      ...create(refs["bea-dev"] as string),
      body: "rest patch probe",
    });
    expect(own.statusCode).toBe(201);
    const key = own.json().schedule.key;
    const hidden = await as("other human", "PATCH", `/api/schedules/${key}`, {
      target: refs.c,
    });
    const none = await as("other human", "PATCH", `/api/schedules/${key}`, {
      target: MISSING_REF,
    });
    expect(none.statusCode).toBeGreaterThanOrEqual(400);
    expect(hidden.statusCode).toBe(none.statusCode);
    expect(hidden.body).toBe(none.body.replaceAll(MISSING_REF, refs.c as string));
    const after = await as("other human", "GET", `/api/schedules/${key}`);
    expect(after.json().schedule.target).toMatchObject({ handle: "bea-dev" });
  });
});

describe("row 16: org tools naming C, called by B's Chief of Staff", () => {
  const tools: [string, (target: string) => object][] = [
    ["update_agent", (target) => ({ target, description: "renamed by B" })],
    ["archive_agent", (target) => ({ target })],
    ["unarchive_agent", (target) => ({ target })],
    [
      "write_agent_file",
      (target) => ({ target, file: "persona.md", content: "hello", base_hash: null }),
    ],
    [
      "create_profile",
      (from_agent) => ({
        name: "stolen-profile",
        description: "from C",
        harness: "claude",
        from_agent,
      }),
    ],
  ];

  test.each(
    tools.flatMap(([tool, args]) => namings().map(([how, n]) => [tool, how, args, n] as const)),
  )(
    "%s on C by %s gets the not-found of a missing one, nothing stored",
    async (tool, _how, args, n) => {
      const { arg, missingArg, c, missing } = n;
      const hidden = await call("bea-chief-of-staff", tool, args(arg));
      const none = await call("bea-chief-of-staff", tool, args(missingArg));
      expect(none.err).toBe(true);
      expect(hidden.err).toBe(true);
      expect(hidden.text).toBe(none.text.replaceAll(missing, c));
      expectNoChief(hidden.text.replaceAll(c, ""));
      const [row] =
        await t.sql`select description, archived_at from agents where id = ${ids.c as string}`;
      expect(row?.description).not.toBe("renamed by B");
      expect(row?.archived_at).toBeNull();
      expect(await t.sql`select name from profiles where name = 'stolen-profile'`).toEqual([]);
    },
  );
  test.each(namings())(
    "update_agent reports_to naming C by %s gets the not-found of a missing one, and the manager is unchanged",
    async (_how, n) => {
      const { arg, missingArg, c, missing } = n;
      const manager = async () =>
        (await t.sql`select reports_to from agents where id = ${ids["bea-dev"] as string}`)[0]
          ?.reports_to;
      const before = await manager();
      const hidden = await call("bea-chief-of-staff", "update_agent", {
        target: "@bea-dev",
        reports_to: arg,
      });
      const none = await call("bea-chief-of-staff", "update_agent", {
        target: "@bea-dev",
        reports_to: missingArg,
      });
      expect(none.err).toBe(true);
      expect(hidden.err).toBe(true);
      expect(hidden.text).toBe(none.text.replaceAll(missing, c));
      expectNoChief(hidden.text.replaceAll(c, ""));
      expect(await manager()).toEqual(before);
    },
  );
});

describe("Save as profile from a Chief of Staff", () => {
  const REFUSAL = "A Chief of Staff's role is built in, so it can't be saved as a profile.";
  const save = (who: keyof typeof cookies, name: string, fromAgent: string) =>
    as(who, "POST", "/api/profiles", { name, description: "Saved.", fromAgent });
  const expectNothingWritten = async (name: string) => {
    expect(await t.sql`select name from profiles where name = ${name}`).toEqual([]);
    expect(await profileDoc(t.db, name, "profile.yaml")).toBeNull();
  };

  test("another human with C's ref gets the not-found of a missing ref, nothing written", async () => {
    const hidden = await save("other human", "leaked-chief", refs.c as string);
    const none = await save("other human", "leaked-chief", MISSING_REF);
    expect(none.statusCode).toBe(404);
    expect(hidden.statusCode).toBe(none.statusCode);
    expect(hidden.body).toBe(none.body);
    await expectNothingWritten("leaked-chief");
  });

  test("the owner is refused, nothing written", async () => {
    const r = await save("owner", "own-chief", refs.c as string);
    expect(r.statusCode).toBe(409);
    expect(r.body).toContain(REFUSAL);
    await expectNothingWritten("own-chief");
  });

  test.each(namings())("C saving itself by %s is refused, nothing written", async (_how, n) => {
    const r = await call("c", "create_profile", {
      name: "self-chief",
      description: "Saved.",
      harness: "claude",
      from_agent: n.arg,
    });
    expect(r.err).toBe(true);
    expect(r.text).toContain(REFUSAL);
    await expectNothingWritten("self-chief");
  });

  test("a visible agent still saves as a profile", async () => {
    const r = await save("other human", "from-or-dev", refs["or-dev"] as string);
    expect(r.statusCode).toBe(201);
    expect(r.json().profile).toMatchObject({ name: "from-or-dev" });
  });
});
