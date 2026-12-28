import postgres from "postgres";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createMigratedTestDatabase } from "../testing.ts";

let tdb: Awaited<ReturnType<typeof createMigratedTestDatabase>>;
let sql: postgres.Sql;
beforeAll(async () => {
  tdb = await createMigratedTestDatabase();
  sql = postgres(tdb.url, { max: 1, onnotice: () => {} });
  await sql`insert into credentials (id, name, kind, harness, value_enc) values ('c1','c1','oauth_token', 'claude',${Buffer.from("x")}), ('c2','c2','oauth_token','claude',${Buffer.from("x")})`;
  await sql`insert into principals (id, kind, handle, ref) values ('u1', 'human', 'or', substr(md5('u1'::text), 1, 8))`;
  await sql`insert into users (id, name, email) values ('u1','Or','or@x.io')`;
  await sql`insert into principals (id, kind, handle, ref) values ('lead', 'agent', 'lead', substr(md5('lead'::text), 1, 8))`;
  await sql`insert into agents (id, display_name, started_credential_id, reports_to) values ('lead','Lead','c1','u1')`;
  await sql`insert into principals (id, kind, handle, ref) values ('kid', 'agent', 'kid-abcd', substr(md5('kid'::text), 1, 8))`;
  await sql`insert into agents (id, display_name, started_credential_id, kind, reports_to, terminated_at, terminated_by)
            values ('kid','Kid','c2','ephemeral','lead', now(), 'lead')`;
});
afterAll(async () => {
  await sql.end();
  await tdb.release();
});

test("deleting a credential nulls an agent's started credential", async () => {
  await sql`delete from credentials where id = 'c2'`;
  const [k] = await sql`select started_credential_id from agents where id = 'kid'`;
  expect(k?.started_credential_id).toBeNull();
});
test("a persistent agent can't be terminated", async () => {
  await expect(
    sql`update agents set terminated_at = now() where id = 'lead'`,
  ).rejects.toMatchObject({ code: "23514" });
});
const insertAs = (id: string, kind: string, reportsTo: string | null) =>
  sql`insert into principals (id, kind, handle, ref) values (${id}, 'agent', ${id}, substr(md5(${id}::text), 1, 8)) on conflict do nothing`.then(
    () =>
      sql`insert into agents (id, display_name, started_credential_id, kind, reports_to)
      values (${id}, 'X', 'c1', ${kind}, ${reportsTo})`,
  );
test.each([
  ["a persistent agent", "persistent"],
  ["an ephemeral agent", "ephemeral"],
])("%s must have a manager", async (_name, kind) => {
  await expect(insertAs("bad-mgr", kind, null)).rejects.toMatchObject({ code: "23502" });
});
test("a manager must be a principal", async () => {
  await expect(insertAs("bad-mgr", "persistent", "nobody")).rejects.toMatchObject({
    code: "23503",
  });
});
test.each([
  ["a persistent agent reporting to an agent", "persistent", "lead"],
  ["a persistent agent reporting to a human", "persistent", "u1"],
  ["an ephemeral agent reporting to its spawner", "ephemeral", "lead"],
])("%s is accepted", async (_name, kind, reportsTo) => {
  await insertAs(`ok-${kind}-${reportsTo}`, kind, reportsTo);
});
test("a principal who manages an agent can't be deleted", async () => {
  await sql`insert into principals (id, kind, handle, ref) values ('boss', 'human', 'boss', substr(md5('boss'::text), 1, 8))`;
  await insertAs("managed", "persistent", "boss");
  await expect(sql`delete from principals where id = 'boss'`).rejects.toMatchObject({
    code: "23001",
  });
});
test("kind is persistent or ephemeral", async () => {
  await sql`insert into principals (id, kind, handle, ref) values ('k2', 'agent', 'k2', substr(md5('k2'::text), 1, 8))`;
  await expect(sql`insert into agents (id, display_name, started_credential_id, kind, reports_to)
                   values ('k2','K','c1','weird','u1')`).rejects.toMatchObject({
    code: "23514",
  });
});
test("only a persistent agent can be a Chief of Staff", async () => {
  await sql`insert into principals (id, kind, handle, ref) values ('e3', 'agent', 'e3-abcd', substr(md5('e3'::text), 1, 8))`;
  await expect(sql`insert into agents (id, display_name, started_credential_id, kind, reports_to, chief_of_staff)
                   values ('e3','E','c1','ephemeral','lead', true)`).rejects.toMatchObject({
    code: "23514",
  });
});
test("a kind='message' row needs its recipients; other kinds don't", async () => {
  await expect(sql`insert into messages (id, kind, from_id, to_id, body)
                   values ('r1','message','lead','lead','x')`).rejects.toMatchObject({
    code: "23514",
  });
  await sql`insert into messages (id, kind, from_id, to_id, body, recipient_ids)
            values ('r2','message','lead','lead','x', ${["lead"]})`;
  await sql`insert into messages (id, kind, subject_agent_id, notice, to_id, body)
            values ('r3','peer_joined','lead','peer','lead','x')`;
});
test("a second Chief of Staff for the same human is refused", async () => {
  await sql`insert into principals (id, kind, handle, ref) values ('cos-a', 'agent', 'cos-a', substr(md5('cos-a'::text), 1, 8))`;
  await sql`insert into agents (id, display_name, started_credential_id, reports_to, chief_of_staff)
            values ('cos-a','CoS A','c1','u1', true)`;
  await sql`insert into principals (id, kind, handle, ref) values ('cos-b', 'agent', 'cos-b', substr(md5('cos-b'::text), 1, 8))`;
  await expect(sql`insert into agents (id, display_name, started_credential_id, reports_to, chief_of_staff)
                   values ('cos-b','CoS B','c1','u1', true)`).rejects.toMatchObject({
    code: "23505",
    constraint_name: "agents_chief_of_staff_owner_unique",
  });
});
test("an ephemeral Chief of Staff is refused", async () => {
  await sql`insert into principals (id, kind, handle, ref) values ('cos-e', 'agent', 'cos-e-abcd', substr(md5('cos-e'::text), 1, 8))`;
  await expect(sql`insert into agents (id, display_name, started_credential_id, kind, reports_to, chief_of_staff)
                   values ('cos-e','CoS E','c1','ephemeral','lead', true)`).rejects.toMatchObject({
    code: "23514",
    constraint_name: "agents_chief_of_staff_persistent",
  });
});
const formRequest = (id: string, state: string, resolved: boolean, note: string | null = null) =>
  sql`insert into form_requests (id, agent_id, user_id, title, reason, fields, state, created_at, resolved_at, decline_note)
      values (${id}, 'lead', 'u1', 'T', 'R', ${sql.json([])}, ${state}, now(), ${resolved ? new Date() : null}, ${note})`;
test.each([
  ["an unknown state", "pending", true, null, "form_requests_state"],
  ["an open request with a resolution time", "open", true, null, "form_requests_resolved"],
  ["a resolved request without one", "answered", false, null, "form_requests_resolved"],
  ["a decline note on an answered request", "answered", true, "no", "form_requests_decline_note"],
])("a form request with %s is refused", async (_case, state, resolved, note, constraint) => {
  await expect(
    formRequest(`bad-${constraint}-${state}`, state, resolved, note),
  ).rejects.toMatchObject({
    code: "23514",
    constraint_name: constraint,
  });
});
test("only a system form_requested notice links a form request", async () => {
  await formRequest("fr1", "open", false);
  await sql`insert into messages (id, kind, from_id, subject_agent_id, notice, to_id, body, form_request_id)
            values ('fm1','system','lead','lead','form_requested','u1','x','fr1')`;
  await expect(sql`insert into messages (id, kind, notice, to_id, body, form_request_id)
                   values ('fm2','system','form_answered','lead','x','fr1')`).rejects.toMatchObject(
    {
      code: "23514",
      constraint_name: "messages_form_request",
    },
  );
});

type FormRequestRowInput = {
  kind?: string;
  capability?: string | null;
  title?: string | null;
  fields?: unknown[];
  state?: string;
  resolved?: boolean;
  projectId?: string;
  projectName?: string;
  approving?: boolean;
};
const formRequestRow = (id: string, row: FormRequestRowInput = {}) =>
  sql`insert into form_requests (id, agent_id, user_id, title, reason, fields, state, created_at, resolved_at, kind, capability,
                                 project_id, project_name, approving_since)
      values (${id}, 'lead', 'u1', ${row.title === undefined ? "T" : row.title}, 'R', ${sql.json(row.fields ?? [])},
              ${row.state ?? "open"}, now(), ${row.resolved ? new Date() : null},
              ${row.kind ?? "form"}, ${row.capability ?? null}, ${row.projectId ?? null},
              ${row.projectName ?? null}, ${row.approving ? new Date() : null})`;
const deletion = (row: FormRequestRowInput = {}): FormRequestRowInput => ({
  kind: "delete_project",
  title: null,
  projectName: "Brownie",
  ...row,
});
const SOME_PROJECT = "11111111-1111-4111-8111-111111111111";

test.each([
  [
    "an access request with no capability",
    { kind: "access", title: null },
    "form_requests_kind_shape",
  ],
  ["a form request with a capability", { capability: "browser" }, "form_requests_kind_shape"],
  [
    "an access request with fields",
    { kind: "access", capability: "browser", title: null, fields: [{ name: "x" }] },
    "form_requests_kind_shape",
  ],
  [
    "an access request in state provided",
    { kind: "access", capability: "browser", title: null, state: "provided", resolved: true },
    "form_requests_kind_shape",
  ],
  [
    "an access request with a title",
    { kind: "access", capability: "browser" },
    "form_requests_kind_shape",
  ],
  ["a form request without a title", { title: null }, "form_requests_kind_shape"],
  [
    "a request to delete without the project's name",
    { kind: "delete_project", title: null },
    "form_requests_kind_shape",
  ],
  [
    "a request to delete with a capability too",
    deletion({ capability: "browser" }),
    "form_requests_kind_shape",
  ],
  ["a request to delete that has a title", deletion({ title: "T" }), "form_requests_kind_shape"],
  [
    "a request to delete that has some fields",
    deletion({ fields: [{ name: "x" }] }),
    "form_requests_kind_shape",
  ],
  [
    "a request to delete in the state provided",
    deletion({ state: "provided", resolved: true }),
    "form_requests_kind_shape",
  ],
  ["a form with a project's name", { projectName: "Brownie" }, "form_requests_kind_shape"],
  ["a form with a project", { projectId: SOME_PROJECT }, "form_requests_kind_shape"],
  ["a form that is being approved", { approving: true }, "form_requests_approving"],
  [
    "a resolved request that is still being approved",
    deletion({ state: "answered", resolved: true, approving: true }),
    "form_requests_approving",
  ],
])("%s is refused", async (_case, row, constraint) => {
  await expect(formRequestRow(`bad-${constraint}-${_case.length}`, row)).rejects.toMatchObject({
    code: "23514",
    constraint_name: constraint,
  });
});

test("a second open access request for the same agent and capability is refused", async () => {
  await formRequestRow("open-docker-1", { kind: "access", capability: "docker", title: null });
  await expect(
    formRequestRow("open-docker-2", { kind: "access", capability: "docker", title: null }),
  ).rejects.toMatchObject({ code: "23505", constraint_name: "form_requests_open_access_idx" });
});

test("a declined access request doesn't block a new open one for the same capability", async () => {
  await formRequestRow("open-browser-1", { kind: "access", capability: "browser", title: null });
  await sql`update form_requests set state = 'declined', resolved_at = now() where id = 'open-browser-1'`;
  await expect(
    formRequestRow("open-browser-2", { kind: "access", capability: "browser", title: null }),
  ).resolves.toBeDefined();
});

test("one open request to delete per agent and project, and it outlives the project", async () => {
  await sql`insert into projects (id, name, name_key, folder) values (${SOME_PROJECT}, 'Brownie', 'brownie', 'brownie')`;
  const row = deletion({ projectId: SOME_PROJECT });
  await formRequestRow("delete-1", { ...row, state: "declined", resolved: true });
  await formRequestRow("delete-2", { ...row, approving: true });
  await expect(formRequestRow("delete-3", row)).rejects.toMatchObject({
    code: "23505",
    constraint_name: "form_requests_open_deletion_idx",
  });
  await sql`delete from projects where id = ${SOME_PROJECT}`;
  expect(
    await sql`select id, project_id, project_name from form_requests where kind = 'delete_project' order by id`,
  ).toEqual([
    { id: "delete-1", project_id: null, project_name: "Brownie" },
    { id: "delete-2", project_id: null, project_name: "Brownie" },
  ]);
});
