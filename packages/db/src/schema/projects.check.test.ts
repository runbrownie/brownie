import postgres from "postgres";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createMigratedTestDatabase } from "../testing.ts";

let tdb: Awaited<ReturnType<typeof createMigratedTestDatabase>>;
let sql: postgres.Sql;
beforeAll(async () => {
  tdb = await createMigratedTestDatabase();
  sql = postgres(tdb.url, { max: 1, onnotice: () => {} });
  await sql`insert into credentials (id, name, kind, harness, value_enc) values ('c1','c1','oauth_token','claude',${Buffer.from("x")})`;
  await sql`insert into principals (id, kind, handle, ref) values ('u1', 'human', 'or', substr(md5('u1'::text), 1, 8))`;
  await sql`insert into principals (id, kind, handle, ref) values ('lead', 'agent', 'lead', substr(md5('lead'::text), 1, 8))`;
  await sql`insert into agents (id, display_name, started_credential_id, reports_to) values ('lead','Lead','c1','u1')`;
  await sql`insert into projects (name, name_key, folder, created_by) values ('Launch', 'launch', 'launch', 'u1')`;
});
afterAll(async () => {
  await sql.end();
  await tdb.release();
});

const insert = (p: { name?: string; key?: string; folder?: string; description?: string }) =>
  sql`insert into projects (name, name_key, folder, description)
      values (${p.name ?? "Other"}, ${p.key ?? "other"}, ${p.folder ?? "other"}, ${p.description ?? ""})`;

test("a name's comparison form is taken once", async () => {
  await expect(insert({ key: "launch" })).rejects.toMatchObject({
    code: "23505",
    constraint_name: "projects_name_key_unique",
  });
});

test("a folder is taken once", async () => {
  await expect(insert({ folder: "launch" })).rejects.toMatchObject({
    code: "23505",
    constraint_name: "projects_folder_unique",
  });
});

test("two projects never have one folder on the drive", async () => {
  const id = "00000000-0000-4000-8000-000000000002";
  await sql`insert into projects (name, name_key, folder, folder_id) values ('A', 'a', 'a', ${id})`;
  await expect(
    sql`insert into projects (name, name_key, folder, folder_id) values ('B', 'b', 'b', ${id})`,
  ).rejects.toMatchObject({ code: "23505", constraint_name: "projects_folder_id_unique" });
  await sql`delete from projects where folder = 'a'`;
});

test.each([
  ["a folder named everyone", { folder: "everyone" }, "projects_folder_not_everyone"],
  ["an empty name", { name: "" }, "projects_name_length"],
  ["a 41-character name", { name: "a".repeat(41) }, "projects_name_length"],
  ["a 301-character description", { description: "a".repeat(301) }, "projects_description_length"],
])("%s is refused", async (_name, values, constraint) => {
  await expect(insert(values)).rejects.toMatchObject({
    code: "23514",
    constraint_name: constraint,
  });
});

test("only an archived project can be in deletion", async () => {
  await expect(sql`update projects set delete_started_at = now()`).rejects.toMatchObject({
    code: "23514",
    constraint_name: "projects_delete_archived",
  });
  await sql`update projects set archived_at = now()`;
  await sql`update projects set delete_started_at = now()`;
});

test("deleting a project removes its agents", async () => {
  const [p] = await sql`insert into projects (name, name_key, folder)
    values ('Gone', 'gone', 'gone') returning id`;
  await sql`insert into project_agents (project_id, agent_id) values (${p?.id}, 'lead')`;
  await sql`delete from projects where id = ${p?.id}`;
  expect(await sql`select * from project_agents`).toHaveLength(0);
});

test("the drive ids of the folders are stored", async () => {
  const id = "00000000-0000-4000-8000-000000000001";
  await sql`update projects set folder_id = ${id}`;
  await sql`update team_settings set everyone_folder_id = ${id}`;
  const [row] = await sql`select everyone_folder_id from team_settings`;
  expect(row?.everyone_folder_id).toBe(id);
});
