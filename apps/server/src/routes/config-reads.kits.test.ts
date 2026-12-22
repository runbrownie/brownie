import { afterAll, beforeAll, expect, test } from "vitest";
import { writeKitFiles } from "../kits/testing/kit-files.ts";
import { writeProfileFiles } from "../profiles/testing/profile-files.ts";
import { makeTestApp } from "../test/helpers.ts";

/** Reads name the kits by their index rows; writes re-judge them from their documents (spec §10.2 step 3). */

let h: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;
let agentRef: string;

beforeAll(async () => {
  h = await makeTestApp();
  cookie = (await h.signUpUser({ handle: "or" })).cookie;
  for (const name of ["acme", "unused"])
    expect((await call("POST", "/api/kits", { name })).statusCode).toBe(201);
  expect(
    (await call("POST", "/api/profiles", { name: "dev", description: "D.", harness: "claude" }))
      .statusCode,
  ).toBe(201);
  await writeProfileFiles(h.db, h.brownieHome, "dev", {
    "profile.yaml": "harness: claude\ndescription: D.\nkits: [acme]\n",
  });
  await h.seedAgent({ handle: "ada", yaml: { kits: ["acme"] } });
  agentRef = h.seededRef("ada");
});
afterAll(() => h.close());

const call = (method: "GET" | "POST" | "PUT", url: string, payload?: object) =>
  h.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
/** A kit nothing carries: only a rescan of every kit would touch its row. */
const unusedRow = () => h.sql`select valid, updated_at from kits where name = 'unused'`;

test("reading a profile and an agent's config never re-indexes every kit", async () => {
  const before = await unusedRow();
  // `/api/profiles` is a full scan: it indexes the kits afresh once, so a kit made by hand lists at once.
  for (const url of [
    "/api/profiles/dev",
    "/api/profiles/dev/config",
    `/api/agents/${agentRef}/config`,
  ]) {
    expect((await call("GET", url)).statusCode, url).toBe(200);
    expect(await unusedRow(), url).toEqual(before);
  }
});

test("writes check a kit as its documents are now: one broken past the index is refused before any scan saw it", async () => {
  await writeKitFiles(h.db, h.brownieHome, "acme", {
    "kit.yaml": "description: [not, a, string]\n",
  });
  const cfg = (await call("GET", "/api/profiles/dev/config")).json();
  const r = await call("PUT", "/api/profiles/dev/config", {
    doc: { ...cfg.doc, yaml: { ...cfg.doc.yaml, description: "Edited." } },
    baseHashes: cfg.hashes,
  });
  expect(r.statusCode).toBe(400);
  expect(JSON.stringify(r.json())).toMatch(/kits/);
});
