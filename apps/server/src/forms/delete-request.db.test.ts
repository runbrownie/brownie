import { randomUUID } from "node:crypto";
import { burstsOf, type FormRequestView, type Project } from "@brownie/shared";
import { afterAll, afterEach, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { DriveError } from "../drive/client.ts";
import { projectFolder } from "../drive/layout.ts";
import { notifyPage } from "../push/notify-page.ts";
import { makeTestApp, TEST_ORIGIN } from "../test/helpers.ts";
import { DELETION_ENDED, NO_HUMAN_UP, TOO_MANY_OPEN } from "./form-service.ts";

/** Projects spec §7: an agent asks to delete an archived project. Or is every agent's first human up; Bea is another. */
type T = Awaited<ReturnType<typeof makeTestApp>>;
type Agent = { id: string; ref: string };
let t: T;
let or: { cookie: string; id: string; ref: string };
let beaCookie: string;
let deliver: ReturnType<typeof vi.spyOn>;

async function people(app: T) {
  const o = await app.signUpUser({ handle: "or", name: "Or Levi" });
  return { cookie: o.cookie, id: o.user.id, ref: (await app.refOf("or")) as string };
}
beforeAll(async () => {
  t = await makeTestApp();
  or = await people(t);
  beaCookie = (await t.signUpUser({ handle: "bea", name: "Bea Stone" })).cookie;
  deliver = vi.spyOn(t.app.runtimes, "deliver").mockResolvedValue(undefined);
});
afterEach(() => deliver.mockClear());
afterAll(() => t.close());

let n = 0;
const agent = (app = t): Promise<Agent> => app.seedAgent({ handle: `a${++n}` });
const person = () => ({ kind: "human", ref: or.ref, handle: "or" }) as const;
const me = () => `<@${or.ref}>`;

/** An archived project with two files of its own beside the README. */
async function archived(name = `Plan ${++n}`, app = t): Promise<Project> {
  const { project } = await app.app.projects.create(person(), { name });
  for (const file of ["a.md", "b.md"])
    await app.drive.write(`${projectFolder(project.folder)}/${file}`, Buffer.from("x"));
  return app.app.projects.archive(person(), project.id);
}
async function ask(a: Agent, project: { id: string; name: string }, app = t): Promise<string> {
  const caller = await app.app.store.agentByIdSystem(a.id);
  if (!caller) throw new Error("no agent");
  return (await app.app.forms.requestDeletion(caller, project, "REASON-MARK we are done.")).id;
}
/** A project, an agent, and its open request. */
async function asked(o: { hoursAgo?: number } = {}) {
  const [a, project] = [await agent(), await archived()];
  const id = await ask(a, project);
  if (o.hoursAgo) await backdate(id, o.hoursAgo);
  return { a, project, id };
}
const backdate = (id: string, hours: number) =>
  t.sql`update form_requests set created_at = now() - ${`${hours} hours`}::interval where id = ${id}`;

const call = (method: "GET" | "POST", url: string, payload?: object, cookie = or.cookie, app = t) =>
  app.app.inject({
    method,
    url,
    headers: { cookie, origin: TEST_ORIGIN },
    ...(payload ? { payload } : {}),
  });
const approve = (id: string, name?: string, cookie?: string) =>
  call(
    "POST",
    `/api/form-requests/${id}/approve`,
    name === undefined ? undefined : { name },
    cookie,
  );
const decline = (id: string, payload: object = {}) =>
  call("POST", `/api/form-requests/${id}/decline`, payload);
const view = async (id: string) =>
  (await call("GET", `/api/form-requests/${id}`)).json().request as FormRequestView;
const endAgent = async (a: Agent) =>
  expect((await call("POST", `/api/agents/${a.ref}/archive`)).statusCode).toBe(200);
const errorOf = (r: Awaited<ReturnType<typeof call>>) => [r.statusCode, r.json().error.code];

const rowOf = async (id: string, app = t) =>
  (
    await app.sql`select r.state, r.resolved_by, r.approving_since is not null as approving,
      (select i.read_at is not null from inbox_items i where i.message_id = r.message_id) as read
      from form_requests r where r.id = ${id}`
  )[0];
const OPEN = { state: "open", resolved_by: null, approving: false, read: false };
const projectRow = async (id: string) =>
  (
    await t.sql`select archived_at is not null as archived, delete_started_at is not null as marked
      from projects where id = ${id}`
  )[0];
/** What the agent was told of its requests, in order. */
const told = async (a: Agent) =>
  (
    await t.sql`select body from messages where to_id = ${a.id} and notice <> 'project_changed'
      order by created_at, id`
  ).map((r) => r.body as string);
const settled = (id: string, state: string) =>
  vi.waitFor(async () => expect((await rowOf(id))?.state).toBe(state), { timeout: 10_000 });

/** Holds the project's delete at its first purge, once it has got there. */
function heldDelete(project: Project, app = t) {
  const place = projectFolder(project.folder);
  const release = app.drive.hold("purge", place);
  const there = () => vi.waitFor(() => expect(app.drive.waiting("purge")).toBeGreaterThan(0));
  return {
    release,
    there,
    /** Ends it with another folder at the project's place, which stops it for good. */
    async stop() {
      await there();
      await app.drive.move(place, `${place}-away`);
      await app.drive.write(`${place}/other.md`, Buffer.from("other"));
      release();
      await vi.waitFor(
        async () =>
          expect((await app.app.projects.get(project.id)).deletion).toEqual({ state: "stopped" }),
        { timeout: 10_000 },
      );
    },
    async repair() {
      await app.drive.removeFolder(place);
      await app.drive.move(`${place}-away`, place);
    },
  };
}

describe("asking", () => {
  test("stores one open request for the first person up, with an Inbox item that names neither the project nor the reason", async () => {
    const { a, project, id } = await asked();

    expect(await rowOf(id)).toEqual(OPEN);
    expect(await view(id)).toMatchObject({
      kind: "delete_project",
      state: "open",
      title: null,
      reason: "REASON-MARK we are done.",
      fields: [],
      capability: null,
      outcome: null,
      deleting: { projectId: project.id, name: project.name, outcome: null, files: null },
    });
    const { items } = (await call("GET", "/api/inbox")).json();
    const item = items.find((i: { form?: { id: string } }) => i.form?.id === id);
    expect(item).toMatchObject({
      preview: `<@${a.ref}> asked to delete a project.`,
      form: { kind: "delete_project", state: "open", projectName: project.name, reason: null },
    });
    expect(JSON.stringify(items)).not.toContain("REASON-MARK");
    const { db, inbox, agents } = t.app;
    const pushed = burstsOf(await notifyPage({ db, inbox, agents }, or.id)).filter(
      (b) => b.key === `form:${a.ref}`,
    );
    expect(pushed).toMatchObject([{ body: "Needs approval to delete a project" }]);
    expect(JSON.stringify(pushed)).not.toContain(project.name);
  });

  test("a project that is unknown, live, partly deleted or being deleted is refused, and nothing is stored", async () => {
    const a = await agent();
    const { project: live } = await t.app.projects.create(person(), { name: `Live ${++n}` });
    const partly = await archived();
    await t.sql`update projects set delete_started_at = now() where id = ${partly.id}`;
    const deleting = await archived();
    const held = heldDelete(deleting);
    await t.app.projectDelete.start(person(), deleting.id, deleting.name);
    await held.there();

    for (const [project, status, code] of [
      [{ id: randomUUID(), name: "Nothing" }, 404, "project_not_found"],
      [live, 409, "project_not_archived"],
      [partly, 409, "project_partly_deleted"],
      [deleting, 409, "project_deleting"],
    ] as const)
      await expect(ask(a, project)).rejects.toMatchObject({ status, code });

    expect(await t.sql`select 1 from form_requests where agent_id = ${a.id}`).toHaveLength(0);
    held.release();
  });

  test("a second time names the open request, also of two at once; another agent can ask too", async () => {
    const [a, project] = [await agent(), await archived()];
    const both = await Promise.allSettled([ask(a, project), ask(a, project)]);
    const id = both.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    expect(id).toHaveLength(1);
    const again = `You already asked to delete ${project.name}; wait for the answer (request ${id[0]}).`;
    expect(both.find((r) => r.status === "rejected")).toMatchObject({
      reason: { message: again },
    });
    await expect(ask(a, project)).rejects.toThrow(again);
    expect(await rowOf(await ask(await agent(), project))).toEqual(OPEN);
  });

  test("an expired one doesn't count, before the sweep has moved it, and is told no more", async () => {
    const { a, project, id } = await asked({ hoursAgo: 25 });
    const next = await ask(a, project);
    expect(await rowOf(id)).toMatchObject({ state: "expired", read: true });
    expect(await rowOf(next)).toEqual(OPEN);
    await t.app.forms.expireDue();
    expect(await told(a)).toEqual([]);
  });

  test("the cap on open requests counts, and an agent that has ended or has no person up can't ask", async () => {
    const [full, ended, orphan, project] = [
      await agent(),
      await agent(),
      await agent(),
      await archived(),
    ];
    await t.sql`insert into form_requests (id, agent_id, user_id, title, reason, fields, created_at)
      select gen_random_uuid()::text, ${full.id}, ${or.id}, 'T', 'R', '[]'::jsonb, now() from generate_series(1, 10)`;
    await expect(ask(full, project)).rejects.toThrow(TOO_MANY_OPEN);
    await endAgent(ended);
    await expect(ask(ended, project)).rejects.toThrow(DELETION_ENDED);
    // Only itself above it.
    await t.sql`update agents set reports_to = ${orphan.id} where id = ${orphan.id}`;
    await expect(ask(orphan, project)).rejects.toThrow(NO_HUMAN_UP);
  });
});

describe("approving", () => {
  test("with the project's name deletes it, and the agent hears of it once, when it is gone", async () => {
    const { a, project, id } = await asked();
    const held = heldDelete(project);

    const res = await approve(id, project.name);

    expect(res.statusCode).toBe(200);
    expect(res.json().request).toMatchObject({ id, agentRef: a.ref, state: "open" });
    await held.there();
    expect(await rowOf(id)).toEqual({ ...OPEN, approving: true });
    expect((await t.app.projects.get(project.id)).deletion).toMatchObject({
      state: "running",
      by: or.ref,
    });
    expect(await told(a)).toEqual([]);

    held.release();
    await settled(id, "answered");
    expect(await rowOf(id)).toEqual({
      state: "answered",
      resolved_by: or.id,
      approving: false,
      read: true,
    });
    expect(await projectRow(project.id)).toBeUndefined();
    const body = `${me()} approved your request: the project ${project.name} is deleted.`;
    expect(await told(a)).toEqual([body]);
    await vi.waitFor(() =>
      expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body }), "agent"),
    );
    const gone = {
      state: "answered",
      outcome: null,
      deleting: {
        projectId: null,
        name: project.name,
        outcome: "approved",
        files: { files: 3, more: false },
      },
      resolvedBy: { ref: or.ref, handle: "or", name: "Or Levi" },
    };
    expect(await view(id)).toMatchObject(gone);
    const chat = (await call("GET", `/api/agents/${a.ref}/chat`)).json();
    expect(chat.entries).toMatchObject([{ kind: "form_request", id, ...gone }]);
    expect(errorOf(await approve(id, project.name))).toEqual([409, "not_open"]);
  });

  test("a wrong or a missing name is 422 and somebody else gets a 404: nothing starts", async () => {
    const { project, id } = await asked();
    for (const name of [undefined, "", project.name.toUpperCase()])
      expect(errorOf(await approve(id, name))).toEqual([422, "project_name_mismatch"]);
    expect(errorOf(await approve(id, project.name, beaCookie))).toEqual([
      404,
      "form_request_not_found",
    ]);
    expect(await rowOf(id)).toEqual(OPEN);
    expect(await projectRow(project.id)).toEqual({ archived: true, marked: false });
  });

  test("answering it like a form is refused", async () => {
    const { id } = await asked();
    const r = await call("POST", `/api/form-requests/${id}/answer`, { answers: {} });
    expect(errorOf(r)).toEqual([400, "not_a_form"]);
  });

  test("of two at once one runs", async () => {
    const { a, project, id } = await asked();
    const held = heldDelete(project);
    const both = await Promise.all([approve(id, project.name), approve(id, project.name)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.statusCode === 409)?.json().error.code).toBe("project_deleting");
    held.release();
    await settled(id, "answered");
    expect(await told(a)).toHaveLength(1);
  });

  test("of a project that was restored without its requests deletes nothing and withdraws them", async () => {
    const { a, project, id } = await asked();
    // As if the server had stopped right after the restore's list was written.
    await t.sql`update projects set archived_at = null, archived_by = null where id = ${project.id}`;

    const r = await approve(id, project.name);

    expect(errorOf(r)).toEqual([409, "not_open"]);
    expect(r.json().error).toMatchObject({ state: "withdrawn", resolvedAt: expect.any(String) });
    expect(await projectRow(project.id)).toEqual({ archived: false, marked: false });
    expect((await view(id)).deleting).toMatchObject({ outcome: "restored" });
    expect(await told(a)).toEqual([
      `The project ${project.name} was restored, so your request to delete it was withdrawn.`,
    ]);
  });
});

const STILL = " It's still archived. Restore it if it's still needed.";
/** What can have become of the project meanwhile, and what the agent then reads after the sentence itself. */
const MEANWHILE: [string, (id: string) => Promise<unknown>, string][] = [
  ["still archived", async () => {}, STILL],
  [
    "restored",
    (id) => t.sql`update projects set archived_at = null, archived_by = null where id = ${id}`,
    "",
  ],
  [
    "partly deleted",
    (id) => t.sql`update projects set delete_started_at = now() where id = ${id}`,
    "",
  ],
];

describe("a request that isn't approved", () => {
  test.each(MEANWHILE)("declined, the project %s", async (_, change, still) => {
    const { a, project, id } = await asked();
    await change(project.id);
    expect((await decline(id)).statusCode).toBe(200);
    expect(await rowOf(id)).toMatchObject({ state: "declined", resolved_by: or.id, read: true });
    expect(await told(a)).toEqual([
      `${me()} declined your request to delete the project ${project.name}.${still}`,
    ]);
  });

  test("declined with a note, which is quoted", async () => {
    const { a, project, id } = await asked();
    await decline(id, { note: " Not\nyet. " });
    expect(await told(a)).toEqual([
      `${me()} declined your request to delete the project ${project.name}.${STILL}\nTheir note, quoted: "Not yet."`,
    ]);
  });

  test.each(MEANWHILE)("expired, the project %s", async (_, change, still) => {
    const { a, project, id } = await asked({ hoursAgo: 25 });
    await change(project.id);
    expect((await view(id)).state).toBe("expired");
    expect(errorOf(await approve(id, project.name))).toEqual([409, "not_open"]);
    await t.app.forms.expireDue();
    await t.app.forms.expireDue();
    expect(await rowOf(id)).toMatchObject({ state: "expired", resolved_by: null, read: true });
    expect(await told(a)).toEqual([
      `Your request to delete the project ${project.name} expired after 24 hours with no answer.${still && ` You can ask again.${still}`}`,
    ]);
  });

  test("its agent ended: withdrawn, and nobody is told", async () => {
    const { a, id } = await asked();
    await endAgent(a);
    expect(await rowOf(id)).toMatchObject({ state: "withdrawn", resolved_by: or.id, read: true });
    expect((await view(id)).deleting).toMatchObject({ outcome: null });
    expect(await told(a)).toEqual([]);
  });

  test("a mention in the project's name is passed on by its ref, and a tag loses its brackets", async () => {
    const [{ a, project, id }, other] = [await asked(), await agent()];
    // No name like this is accepted any more, so the row gets it directly.
    await t.sql`update form_requests set project_name = ${`<b> <@${other.ref}>`} where id = ${id}`;
    await decline(id);
    expect(await told(a)).toEqual([
      `${me()} declined your request to delete the project b <@${other.ref}>.${STILL}`,
    ]);
    expect(await projectRow(project.id)).toEqual({ archived: true, marked: false });
  });
});

describe("while the delete runs", () => {
  test("the request can't be declined, expired or withdrawn, and an agent that ended isn't told of the end", async () => {
    const { a, project, id } = await asked();
    const held = heldDelete(project);
    await approve(id, project.name);
    await held.there();
    await backdate(id, 25);

    for (const r of [await decline(id), await approve(id, project.name)])
      expect(errorOf(r)).toEqual([409, "project_deleting"]);
    await t.app.forms.expireDue();
    await endAgent(a);
    expect(await rowOf(id)).toEqual({ ...OPEN, approving: true });
    expect((await view(id)).state).toBe("open");
    const { items } = (await call("GET", "/api/inbox")).json();
    expect(items.find((i: { form?: { id: string } }) => i.form?.id === id)?.form.state).toBe(
      "open",
    );

    held.release();
    await settled(id, "answered");
    expect(errorOf(await decline(id))).toEqual([409, "not_open"]);
    expect(await told(a)).toEqual([]);
  });
});

test("an agent's end that is saved while the delete's end waits for the request counts: it isn't told", async () => {
  const { a, project, id } = await asked();
  const held = heldDelete(project);
  await approve(id, project.name);
  await held.there();

  await t.sql.begin(async (tx) => {
    // As the agent's end does: its row first, then its requests.
    await tx`update agents set archived_at = now() where id = ${a.id}`;
    await tx`select 1 from form_requests where id = ${id} for update`;
    held.release();
    await vi.waitFor(
      async () =>
        expect(
          await t.sql`select 1 from pg_stat_activity where datname = current_database()
            and wait_event_type = 'Lock' and query like '%form_requests%'`,
        ).toHaveLength(1),
      { timeout: 10_000 },
    );
  });

  await settled(id, "answered");
  expect(await told(a)).toEqual([]);
});

describe("a delete that stops", () => {
  test("opens the request again and tells the agent nothing; approving again finishes it", async () => {
    const { a, project, id } = await asked();
    const held = heldDelete(project);
    await approve(id, project.name);
    await held.stop();

    expect(await rowOf(id)).toEqual(OPEN);
    expect(await told(a)).toEqual([]);

    await held.repair();
    expect((await approve(id, project.name)).statusCode).toBe(200);
    await settled(id, "answered");
    // It started from a folder that was half deleted, so nobody knows the number.
    expect((await view(id)).deleting).toMatchObject({ outcome: "approved", files: null });
    expect(await told(a)).toHaveLength(1);
  });

  test("one that stops can be declined", async () => {
    const { project, id } = await asked();
    const held = heldDelete(project);
    await approve(id, project.name);
    await held.stop();
    expect((await decline(id)).statusCode).toBe(200);
  });

  test("whose request can't be opened again at first: a later try does, and it can be declined", async () => {
    const { project, id } = await asked();
    const held = heldDelete(project);
    await approve(id, project.name);
    const clear = vi
      .spyOn(t.app.forms, "clearApproving")
      .mockRejectedValueOnce(new Error("The database is down."));
    onTestFinished(() => clear.mockRestore());
    await held.stop();

    expect(await rowOf(id)).toEqual(OPEN);
    expect((await decline(id)).statusCode).toBe(200);
  });

  test("past its 24 hours the request has expired then", async () => {
    const { a, project, id } = await asked();
    const held = heldDelete(project);
    await approve(id, project.name);
    await backdate(id, 25);
    await held.stop();

    expect((await view(id)).state).toBe("expired");
    await t.app.forms.expireDue();
    expect(await rowOf(id)).toMatchObject({ state: "expired", approving: false, read: true });
    expect(await told(a)).toEqual([
      `Your request to delete the project ${project.name} expired after 24 hours with no answer.`,
    ]);
  });

  test("with its agent ended meanwhile the request is withdrawn", async () => {
    const { a, project, id } = await asked();
    const held = heldDelete(project);
    await approve(id, project.name);
    await held.there();
    await endAgent(a);
    await held.stop();
    expect(await rowOf(id)).toEqual({
      state: "withdrawn",
      resolved_by: or.id,
      approving: false,
      read: true,
    });
    expect(await told(a)).toEqual([]);
  });
});

test("a person deletes the project from its page: each agent that asked reads who did, once", async () => {
  const { a, project, id } = await asked();
  const b = await agent();
  const second = await ask(b, project);
  const late = await agent();
  const overdue = await ask(late, project);
  await backdate(overdue, 25);

  const res = await call("POST", `/api/projects/${project.id}/delete`, { name: project.name });
  expect(res.statusCode).toBe(202);
  await settled(id, "withdrawn");

  for (const [who, request] of [
    [a, id],
    [b, second],
  ] as const) {
    expect(await rowOf(request)).toEqual({
      state: "withdrawn",
      resolved_by: or.id,
      approving: false,
      read: true,
    });
    expect(await view(request)).toMatchObject({
      deleting: { projectId: null, name: project.name, outcome: "deleted", files: null },
      resolvedBy: { ref: or.ref },
    });
    expect(await told(who)).toEqual([
      `The project ${project.name} was deleted by ${me()}, so your request to delete it was withdrawn.`,
    ]);
  }
  // One that nobody answered in time had expired before.
  await t.app.forms.expireDue();
  expect(await rowOf(overdue)).toMatchObject({ state: "expired" });
  expect(await told(late)).toEqual([
    `Your request to delete the project ${project.name} expired after 24 hours with no answer.`,
  ]);
});

test("a restore withdraws the requests once its list is written, and not when that fails", async () => {
  const { a, project, id } = await asked();
  const restorer = await agent();
  const own = await ask(restorer, project);
  const real = t.drive.setAcl.bind(t.drive);
  const place = projectFolder(project.folder);
  const fail = vi.spyOn(t.drive, "setAcl").mockImplementation(async (path, entries) => {
    if (path === place) throw new DriveError(500, "internal", "no");
    return real(path, entries);
  });
  const by = { kind: "agent", id: restorer.id, ref: restorer.ref, handle: "restorer" } as const;

  await expect(t.app.projects.restore(by, project.id)).rejects.toMatchObject({ status: 503 });
  expect([await rowOf(id), await rowOf(own)]).toEqual([OPEN, OPEN]);
  fail.mockRestore();

  expect((await t.app.projects.restore(by, project.id)).archived).toBeNull();
  for (const request of [id, own])
    expect(await rowOf(request)).toEqual({
      state: "withdrawn",
      resolved_by: restorer.id,
      approving: false,
      read: true,
    });
  expect((await view(id)).deleting).toMatchObject({ projectId: project.id, outcome: "restored" });
  expect(await told(a)).toEqual([
    `The project ${project.name} was restored by <@${restorer.ref}>, so your request to delete it was withdrawn.`,
  ]);
  // It restored the project itself.
  expect(await told(restorer)).toEqual([]);
});

describe("a restore that can't withdraw the requests", () => {
  /** A project restored so, with its request still open. */
  async function restored() {
    const { a, project, id } = await asked();
    const withdraw = vi.spyOn(t.app.forms, "withdrawRestored");
    onTestFinished(() => withdraw.mockRestore());
    withdraw.mockRejectedValueOnce(new Error("The database is down."));
    const after = await t.app.projects.restore(person(), project.id);
    return { a, project, id, withdraw, after };
  }

  test("stands", async () => {
    const { project, id, after } = await restored();
    expect(after.archived).toBeNull();
    expect(await projectRow(project.id)).toEqual({ archived: false, marked: false });
    expect(await rowOf(id)).toEqual(OPEN);
  });

  test("leaves that to the next archive, after which the agent can ask again", async () => {
    const { a, project, id } = await restored();

    expect((await t.app.projects.archive(person(), project.id)).archived).not.toBeNull();

    // Nobody knows any more who restored it.
    expect(await rowOf(id)).toEqual({
      state: "withdrawn",
      resolved_by: null,
      approving: false,
      read: true,
    });
    expect((await view(id)).deleting).toMatchObject({ outcome: "restored" });
    expect(await told(a)).toEqual([
      `The project ${project.name} was restored, so your request to delete it was withdrawn.`,
    ]);
    expect(await rowOf(await ask(a, project))).toEqual(OPEN);
  });

  test("and an archive that can't either is an archive all the same", async () => {
    const { project, id, withdraw } = await restored();
    withdraw.mockRejectedValueOnce(new Error("The database is down."));
    expect((await t.app.projects.archive(person(), project.id)).archived).not.toBeNull();
    expect(withdraw).toHaveBeenCalledTimes(2);
    expect(await projectRow(project.id)).toEqual({ archived: true, marked: false });
    expect(await rowOf(id)).toEqual(OPEN);
  });
});

test("a restart in the middle opens the request again, or withdraws it if its agent has ended", async () => {
  const own = await makeTestApp();
  try {
    or = await people(own);
    const [a, gone] = [await agent(own), await agent(own)];
    const [project, other] = [await archived("Restart", own), await archived("Other", own)];
    const [id, withdrawn] = [await ask(a, project, own), await ask(gone, other, own)];
    const held = heldDelete(project, own);
    const url = `/api/form-requests/${id}/approve`;
    const body = { name: project.name };
    expect((await call("POST", url, body, or.cookie, own)).statusCode).toBe(200);
    await held.there();
    await own.app.close();
    // As a crash leaves them.
    await own.sql`update form_requests set approving_since = now()`;
    await own.sql`update agents set archived_at = now() where id = ${gone.id}`;

    const next = { ...own, ...(await own.reopen()) };

    expect(await rowOf(id, own)).toEqual(OPEN);
    expect(await rowOf(withdrawn, own)).toMatchObject({ state: "withdrawn", approving: false });
    expect((await next.app.projects.get(project.id)).deletion).toEqual({ state: "stopped" });
    expect((await call("POST", url, body, or.cookie, next)).statusCode).toBe(200);
    expect(await rowOf(id, own)).toEqual({ ...OPEN, approving: true });
  } finally {
    await own.close();
  }
});
