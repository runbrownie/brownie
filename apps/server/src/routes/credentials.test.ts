import { schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import { ev, FakeDriver } from "../agents/testing/fake-driver.ts";
import { makeTestApp } from "../test/helpers.ts";

let t: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;
let userId: string;
const driver = new FakeDriver();
const TOKEN = "sk-ant-oat01-ROUTE-SECRET";
const REPLACED = "sk-ant-oat01-REPLACED-SECRET";

/** Answers each verification process as it starts, and each API-key check. */
let answer: "ok" | "401" = "ok";
const watcher = setInterval(() => {
  for (const p of driver.starts) {
    if ((p as unknown as { answered?: boolean }).answered) continue;
    (p as unknown as { answered?: boolean }).answered = true;
    p.emit(
      ev.session(),
      ev.turn(),
      answer === "ok" ? ev.end() : ev.end({ isError: true, apiErrorStatus: 401 }),
    );
  }
}, 5);

beforeAll(async () => {
  t = await makeTestApp({
    harnesses: { claude: { driver } },
    // An API key is checked over HTTP (runners spec §12.3): Anthropic's answer, faked.
    fetch: (async () =>
      new Response("{}", { status: answer === "ok" ? 200 : 401 })) as unknown as typeof fetch,
  });
  const or = await t.signUpUser({ handle: "or" });
  cookie = or.cookie;
  userId = or.user.id;
});
afterAll(async () => {
  clearInterval(watcher);
  await t.close();
});

const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) =>
  t.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });

test("every route requires a signed-in user", async () => {
  for (const [method, url] of [
    ["GET", "/api/credentials"],
    ["POST", "/api/credentials"],
    ["PUT", "/api/credentials/x/value"],
    ["POST", "/api/credentials/x/verify"],
    ["DELETE", "/api/credentials/x"],
  ] as const)
    expect((await t.app.inject({ method, url, payload: {} })).statusCode).toBe(401);
});

test("create, list, replace, verify, delete; the value never comes back", async () => {
  const created = await call("POST", "/api/credentials", {
    name: "work",
    harness: "claude",
    kind: "oauth_token",
    value: TOKEN,
  });
  expect(created.statusCode).toBe(201);
  expect(created.body).not.toContain(TOKEN);
  expect(created.json().credential).toMatchObject({
    name: "work",
    harness: "claude",
    kind: "oauth_token",
    usedBy: [],
  });

  const list = await call("GET", "/api/credentials");
  expect(list.json().credentials.map((c: { name: string }) => c.name)).toEqual(["work"]);
  expect(list.body).not.toContain(TOKEN);

  const replaced = await call("PUT", "/api/credentials/work/value", { value: REPLACED });
  expect(replaced.statusCode).toBe(200);
  expect(replaced.body).not.toContain(REPLACED);
  expect(replaced.body).not.toContain(TOKEN);
  const verified = await call("POST", "/api/credentials/work/verify");
  expect(verified.json().credential.lastError).toBeNull();
  expect(verified.body).not.toContain(REPLACED);
  expect((await call("GET", "/api/credentials")).body).not.toContain(REPLACED);

  expect((await call("DELETE", "/api/credentials/work")).statusCode).toBe(204);
  expect((await call("GET", "/api/credentials")).json().credentials).toEqual([]);
});

test("a credential created by a user records created_by", async () => {
  const created = await call("POST", "/api/credentials", {
    name: "mine",
    harness: "claude",
    kind: "oauth_token",
    value: TOKEN,
  });
  expect(created.statusCode).toBe(201);
  const [row] = await t.db
    .select({ createdBy: schema.credentials.createdBy })
    .from(schema.credentials)
    .where(eq(schema.credentials.name, "mine"));
  expect(row?.createdBy).toBe(userId);
  expect((await call("DELETE", "/api/credentials/mine")).statusCode).toBe(204);
});

test("the list names who added each credential, null for a row with no recorded adder, and never a value", async () => {
  expect(
    (
      await call("POST", "/api/credentials", {
        name: "added",
        harness: "claude",
        kind: "oauth_token",
        value: TOKEN,
      })
    ).statusCode,
  ).toBe(201);
  expect(
    (
      await call("POST", "/api/credentials", {
        name: "legacy",
        harness: "claude",
        kind: "oauth_token",
        value: REPLACED,
      })
    ).statusCode,
  ).toBe(201);
  // A row whose adder was deleted.
  await t.db
    .update(schema.credentials)
    .set({ createdBy: null })
    .where(eq(schema.credentials.name, "legacy"));
  const list = await call("GET", "/api/credentials");
  const byName = new Map(
    (
      list.json().credentials as { name: string; createdBy: string | null; createdAt: string }[]
    ).map((c) => [c.name, c]),
  );
  expect(byName.get("added")?.createdBy).toBe(userId);
  expect(byName.get("legacy")?.createdBy).toBeNull();
  expect(Number.isNaN(Date.parse(byName.get("added")?.createdAt ?? ""))).toBe(false);
  expect(list.body).not.toContain(TOKEN);
  expect(list.body).not.toContain(REPLACED);
  for (const name of ["added", "legacy"])
    expect((await call("DELETE", `/api/credentials/${name}`)).statusCode).toBe(204);
});

test("validation, duplicate and rejected errors", async () => {
  expect(
    (
      await call("POST", "/api/credentials", {
        name: "Bad Name",
        harness: "claude",
        kind: "oauth_token",
        value: "x",
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (
      await call("POST", "/api/credentials", {
        name: "ok",
        harness: "claude",
        kind: "oauth_token",
        value: "",
      })
    ).statusCode,
  ).toBe(400);
  await call("POST", "/api/credentials", {
    name: "dup",
    harness: "claude",
    kind: "api_key",
    value: "k",
  });
  const dup = await call("POST", "/api/credentials", {
    name: "dup",
    harness: "claude",
    kind: "api_key",
    value: "k",
  });
  expect(dup.statusCode).toBe(409);
  expect(dup.json().error.code).toBe("credential_exists");
  answer = "401";
  const bad = await call("POST", "/api/credentials", {
    name: "nope",
    harness: "claude",
    kind: "api_key",
    value: "k",
  });
  expect(bad.statusCode).toBe(422);
  expect(bad.json().error).toMatchObject({
    code: "credential_rejected",
    message: "Claude rejected this API key.",
  });
  answer = "ok";
  expect((await call("DELETE", "/api/credentials/ghost")).statusCode).toBe(404);
});

test("a credential is created with its harness and listed under it", async () => {
  answer = "ok";
  const created = await call("POST", "/api/credentials", {
    name: "with-harness",
    harness: "claude",
    kind: "api_key",
    value: "k",
  });
  expect(created.statusCode).toBe(201);
  expect(created.json().credential.harness).toBe("claude");
  const listed = (await call("GET", "/api/credentials")).json().credentials as {
    name: string;
    harness: string;
  }[];
  expect(listed.find((c) => c.name === "with-harness")?.harness).toBe("claude");
});

test("an unknown kind is refused with 400 and the error names kind", async () => {
  const r = await call("POST", "/api/credentials", {
    name: "wrong-kind",
    harness: "claude",
    kind: "chatgpt",
    value: "k",
  });
  expect(r.statusCode).toBe(400);
  expect(r.json().error).toMatchObject({ code: "validation_error" });
  expect(Object.keys(r.json().error.fields)).toEqual(["kind"]);
  const missing = await call("POST", "/api/credentials", {
    name: "no-harness",
    kind: "api_key",
    value: "k",
  });
  expect(missing.statusCode).toBe(400);
});
