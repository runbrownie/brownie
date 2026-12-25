import type postgres from "postgres";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createDb } from "./client.ts";
import { createMigratedTestDatabase } from "./testing.ts";

let sql: postgres.Sql;
let close: () => Promise<void>;
beforeAll(async () => {
  const t = await createMigratedTestDatabase();
  const h = createDb(t.url);
  sql = h.sql;
  close = async () => {
    await h.close();
    await t.release();
  };
  await sql`insert into principals (id, kind, handle, ref) values ('u1', 'human', 'or', substr(md5('u1'::text), 1, 8))`;
  await sql`insert into principals (id, kind, handle, ref) values ('u2', 'human', 'two', substr(md5('u2'::text), 1, 8))`;
  await sql`insert into users (id, name, email) values ('u1','Or','or@x.io'),('u2','Two','two@x.io')`;
  await sql`insert into credentials (id,name,kind,harness,value_enc) values ('c1','w','oauth_token','claude','\\x00')`;
  await sql`insert into principals (id, kind, handle, ref) values ('a1', 'agent', 'dev', substr(md5('a1'::text), 1, 8))`;
  await sql`insert into agents (id, display_name, started_credential_id, reports_to) values ('a1','Dev','c1','u1')`;
  await sql`insert into tasks (id,title,created_by_id) values ('t1','One','u1')`;
});
afterAll(() => close());

test("an agent row inserts with no credential", async () => {
  await sql`insert into principals (id, kind, handle, ref) values ('a9', 'agent', 'nocred', substr(md5('a9'::text), 1, 8))`;
  await sql`insert into agents (id, display_name, reports_to) values ('a9','NoCred','u1')`;
  expect((await sql`select started_credential_id from agents where id = 'a9'`)[0]).toEqual({
    started_credential_id: null,
  });
});

test("team_settings is a seeded singleton", async () => {
  const rows = await sql`select * from team_settings`;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: 1, settings: {} });
  await expect(sql`insert into team_settings (id) values (2)`).rejects.toMatchObject({
    code: "23514",
  });
});

test("turns carry task and credential; deleting the credential or task nulls the reference", async () => {
  await sql`insert into credentials (id,name,kind,harness,value_enc) values ('c3','turn-cred','oauth_token','claude','\\x00')`;
  await sql`insert into turns (id,agent_id,started_at,task_id,credential_id) values ('r1','a1',now(),'t1','c3')`;
  await sql`delete from credentials where id = 'c3'`;
  expect((await sql`select credential_id, task_id from turns where id = 'r1'`)[0]).toEqual({
    credential_id: null,
    task_id: "t1",
  });
  await sql`delete from tasks where id = 't1'`;
  expect((await sql`select task_id from turns where id = 'r1'`)[0]?.task_id).toBeNull();
});

test("credentials.rl_status accepts only the reported statuses", async () => {
  await sql`insert into credentials (id,name,kind,harness,value_enc) values ('c4','rl','api_key','claude','\\x00')`;
  for (const s of ["allowed", "allowed_warning", "rejected"])
    await sql`update credentials set rl_status = ${s} where id = 'c4'`;
  await expect(
    sql`update credentials set rl_status = 'unknown' where id = 'c4'`,
  ).rejects.toMatchObject({
    code: "23514",
  });
});

test("invites: token_hash and used_by are unique", async () => {
  await sql`insert into invites (id,token_hash,created_by,expires_at,used_by) values ('i1','h1','u1',now() + interval '1 hour','u2')`;
  await expect(
    sql`insert into invites (id,token_hash,created_by,expires_at) values ('i2','h1','u1',now() + interval '1 hour')`,
  ).rejects.toMatchObject({ code: "23505" });
  await expect(
    sql`insert into invites (id,token_hash,created_by,expires_at,used_by) values ('i3','h3','u1',now() + interval '1 hour','u2')`,
  ).rejects.toMatchObject({ code: "23505" });
});

test("secrets.key is unique and display_name is required", async () => {
  await sql`insert into secrets (id, key, display_name, value_enc) values ('s1','gh_token','GH Token','\\x00')`;
  await expect(
    sql`insert into secrets (id, key, display_name, value_enc) values ('s2','gh_token','Other','\\x00')`,
  ).rejects.toMatchObject({ code: "23505" });
  await expect(
    sql`insert into secrets (id, key, value_enc) values ('s3','k3','\\x00')`,
  ).rejects.toMatchObject({ code: "23502" });
});

test("credentials.kind is checked per harness: Codex takes api_key only", async () => {
  await sql`insert into credentials (id,name,kind,harness,value_enc) values ('cx1','codex-key','api_key','codex','\\x00')`;
  await expect(
    sql`insert into credentials (id,name,kind,harness,value_enc) values ('cx2','codex-oauth','oauth_token','codex','\\x00')`,
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    sql`insert into credentials (id,name,kind,harness,value_enc) values ('cx3','x','api_key','other','\\x00')`,
  ).rejects.toMatchObject({ code: "23514" });
});

test("a chatgpt credential needs an account key and no stored value; others may not lack a value", async () => {
  await sql`insert into credentials (id,name,kind,harness,account_key) values ('cg1','cg-ok','chatgpt','codex','acct-1')`;
  await expect(
    sql`insert into credentials (id,name,kind,harness) values ('cg2','cg-nokey','chatgpt','codex')`,
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    sql`insert into credentials (id,name,kind,harness,value_enc,account_key) values ('cg3','cg-val','chatgpt','codex','\\x00','acct-3')`,
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    sql`insert into credentials (id,name,kind,harness) values ('cg4','cg-api','api_key','codex')`,
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    sql`insert into credentials (id,name,kind,harness,account_key) values ('cg5','cg-dup','chatgpt','codex','acct-1')`,
  ).rejects.toMatchObject({ code: "23505" });
});

test.each([
  ["antigravity takes no chatgpt sign-in", "ag1", "chatgpt", "acct-ag1", null],
  ["antigravity takes no oauth_token", "ag2", "oauth_token", null, "\\x00"],
  ["a google sign-in needs an account key", "ag3", "google", null, null],
  ["a google sign-in stores no value", "ag4", "google", "acct-ag4", "\\x00"],
])("credentials: %s", async (_label, id, kind, accountKey, value) => {
  await expect(
    sql`insert into credentials (id,name,kind,harness,account_key,value_enc) values (${id},${`n-${id}`},${kind},'antigravity',${accountKey},${value}::bytea)`,
  ).rejects.toMatchObject({ code: "23514" });
});

test("an antigravity credential is a google sign-in (key, no value) or an api_key with a value", async () => {
  await sql`insert into credentials (id,name,kind,harness,account_key) values ('ag5','ag-google','google','antigravity','acct-ag5')`;
  await sql`insert into credentials (id,name,kind,harness,value_enc) values ('ag6','ag-key','api_key','antigravity','\\x00')`;
  expect(await sql`select id from credentials where harness = 'antigravity' order by id`).toEqual([
    { id: "ag5" },
    { id: "ag6" },
  ]);
});

test("a runner's connection says which columns it has: ssh needs a host, this_machine has none", async () => {
  await sql`insert into runners (name, connection, isolation) values ('this-machine-docker','this_machine','docker')`;
  await sql`insert into runners (name, connection, isolation, ssh_host, ssh_user) values ('box','ssh','docker','box.example','me')`;
  await expect(
    sql`insert into runners (name, connection, isolation) values ('nohost','ssh','docker')`,
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    sql`insert into runners (name, connection, isolation, ssh_host) values ('local-with-host','this_machine','host','box.example')`,
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    sql`insert into runners (name, connection, isolation) values ('weird','telnet','host')`,
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    sql`insert into runners (name, connection, isolation) values ('box','this_machine','host')`,
  ).rejects.toMatchObject({ code: "23505" });
});
