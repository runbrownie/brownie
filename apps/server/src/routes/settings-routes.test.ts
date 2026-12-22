import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { docAt, setAgentDoc } from "../agents/testing/config-agents.ts";
import { FIELD_MSG } from "../field-messages.ts";
import { makeTestApp } from "../test/helpers.ts";

let t: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;
const VALUE = "ghp_ROUTE-SECRET-VALUE";

beforeAll(async () => {
  t = await makeTestApp();
  cookie = (await t.signUpUser({ handle: "or" })).cookie;
});
afterAll(() => t.close());

const call = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: object) =>
  t.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });

test("every route requires a signed-in user (401 before validation)", async () => {
  for (const [method, url] of [
    ["GET", "/api/secrets"],
    ["POST", "/api/secrets"],
    ["PATCH", "/api/secrets/gh-token"],
    ["PUT", "/api/secrets/gh-token/value"],
    ["DELETE", "/api/secrets/gh-token"],
    ["GET", "/api/projects"],
    ["POST", "/api/projects"],
    ["PATCH", "/api/projects/app"],
    ["DELETE", "/api/projects/app"],
  ] as const)
    expect((await t.app.inject({ method, url, payload: {} })).statusCode).toBe(401);
});

test("secrets: create, list, rename, replace value, delete; the value never comes back", async () => {
  const bodies: string[] = [];
  const create = await call("POST", "/api/secrets", {
    key: "gh-token",
    displayName: "GitHub",
    value: VALUE,
  });
  bodies.push(create.body);
  expect(create.statusCode).toBe(201);
  expect(create.json().secret).toMatchObject({
    key: "gh-token",
    displayName: "GitHub",
    usedBy: { profiles: [], agents: [] },
  });
  const dup = await call("POST", "/api/secrets", { key: "gh-token", displayName: "x", value: "v" });
  bodies.push(dup.body);
  expect(dup.statusCode).toBe(400);
  expect(dup.json().error.fields.key).toEqual(expect.any(String));
  const list = await call("GET", "/api/secrets");
  bodies.push(list.body);
  expect(list.json().secrets.map((s: { key: string }) => s.key)).toEqual(["gh-token"]);
  const patch = await call("PATCH", "/api/secrets/gh-token", { displayName: "GH bot" });
  bodies.push(patch.body);
  expect(patch.statusCode).toBe(200);
  expect(patch.json().secret).toMatchObject({ key: "gh-token", displayName: "GH bot" });
  const rekey = await call("PATCH", "/api/secrets/gh-token", { key: "other", displayName: "x" });
  bodies.push(rekey.body);
  expect(rekey.statusCode).toBe(400);
  expect(rekey.json().error.fields.key).toBe("Unknown field.");
  const put = await call("PUT", "/api/secrets/gh-token/value", { value: `${VALUE}-2` });
  bodies.push(put.body);
  expect(put.statusCode).toBe(200);
  const putMissing = await call("PUT", "/api/secrets/nope-key/value", { value: "v" });
  bodies.push(putMissing.body);
  expect(putMissing.statusCode).toBe(404);
  const putEmpty = await call("PUT", "/api/secrets/gh-token/value", { value: "" });
  bodies.push(putEmpty.body);
  expect(putEmpty.statusCode).toBe(400);
  expect((await call("DELETE", "/api/secrets/gh-token")).statusCode).toBe(204);
  expect((await call("DELETE", "/api/secrets/gh-token")).statusCode).toBe(404);
  for (const b of bodies) expect(b).not.toContain("ROUTE-SECRET-VALUE");
});

test("secrets: a malformed key or empty value or display name is 400 validation_error", async () => {
  for (const key of ["PATH", "Lower_Case", "x"]) {
    const r = await call("POST", "/api/secrets", { key, displayName: "x", value: "v" });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe("validation_error");
  }
  const empty = await call("POST", "/api/secrets", { key: "ok-key", displayName: "x", value: "" });
  expect(empty.statusCode).toBe(400);
  expect(empty.json().error.fields.value).toEqual(expect.any(String));
  const noName = await call("POST", "/api/secrets", { key: "ok-key", displayName: "", value: "v" });
  expect(noName.statusCode).toBe(400);
});

test("projects: create 201, list, patch, conflicts, delete 204 or 409", async () => {
  const dirA = mkdtempSync(path.join(tmpdir(), "bwn-rp-a-"));
  const dirB = mkdtempSync(path.join(tmpdir(), "bwn-rp-b-"));
  const created = await call("POST", "/api/projects", { name: "app", hostPath: dirA });
  expect(created.statusCode).toBe(201);
  expect(created.json().project).toMatchObject({ name: "app", grantedTo: [] });
  expect((await call("GET", "/api/projects")).json().projects).toHaveLength(1);

  const dup = await call("POST", "/api/projects", { name: "app", hostPath: dirB });
  expect(dup.statusCode).toBe(409);
  expect(dup.json().error.code).toBe("project_exists");
  const missing = await call("POST", "/api/projects", { name: "nope", hostPath: "/x" });
  expect(missing.statusCode).toBe(400);
  expect(missing.json().error.fields.hostPath).toBe(FIELD_MSG.noFolder);
  expect(
    (await call("POST", "/api/projects", { name: "Bad Name", hostPath: dirB })).statusCode,
  ).toBe(400);

  const patched = await call("PATCH", "/api/projects/app", { hostPath: dirB });
  expect(patched.statusCode).toBe(200);
  expect(patched.json().project.hostPath).toContain(path.basename(dirB));
  expect((await call("PATCH", "/api/projects/ghost", { hostPath: dirB })).statusCode).toBe(404);

  // An agent uses a project its agent.yaml lists.
  const agent = await t.seedAgent({ handle: "dev", yaml: { projects: ["app"] } });
  const busy = await call("DELETE", "/api/projects/app");
  expect(busy.statusCode).toBe(409);
  expect(busy.json().error).toMatchObject({
    code: "project_in_use",
    grantedTo: ["dev"],
    archivedGrantedTo: [],
  });
  // Dropped from agent.yaml (a hand edit): no longer in use.
  await setAgentDoc(
    docAt(t.db, agent.ref, "agent.yaml"),
    "harness: claude\nrunner: this-machine-host\n",
  );
  expect((await call("DELETE", "/api/projects/app")).statusCode).toBe(204);
});
