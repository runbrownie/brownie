import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createTestDb } from "../test/helpers.ts";
import { CONFIG_STALE, ConfigDocuments } from "./documents.ts";

let t: Awaited<ReturnType<typeof createTestDb>>;
let docs: ConfigDocuments;
const A = { kind: "agent", id: "p1" } as const;
const B = { kind: "agent", id: "p2" } as const;

beforeAll(async () => {
  t = await createTestDb();
  docs = new ConfigDocuments(t.db);
});
afterAll(() => t.close());
beforeEach(async () => {
  for (const o of [A, B]) await docs.removeOwner(o);
});

test("a write then a read round-trips, with hashes", async () => {
  const hashes = await docs.write(A, { "agent.yaml": "harness: claude\n", "persona.md": "hi" });
  const got = await docs.read(A);
  expect(got.get("persona.md")).toEqual({ content: "hi", hash: docs.hashOf("hi") });
  expect(hashes["agent.yaml"]).toBe(docs.hashOf("harness: claude\n"));
  expect(got.size).toBe(2);
});

test("a stale base hash is refused with the stale message and writes nothing", async () => {
  await docs.write(A, { a: "1", b: "1" });
  const err = await docs
    .write(A, { a: "2", b: "2" }, { a: docs.hashOf("1"), b: "stale" })
    .catch((e) => e);
  expect(err.message).toBe(CONFIG_STALE);
  expect(err).toMatchObject({ status: 409, code: "config_stale" });
  const got = await docs.read(A);
  expect(got.get("a")?.content).toBe("1");
  expect(got.get("b")?.content).toBe("1");
});

test("a null base matches an absent document and is stale once it exists", async () => {
  await expect(docs.write(A, { a: "1" }, { a: "x" })).rejects.toThrow(CONFIG_STALE);
  await docs.write(A, { a: "1" }, { a: null });
  expect((await docs.read(A)).get("a")?.content).toBe("1");
  await expect(docs.write(A, { a: "2" }, { a: null })).rejects.toThrow(CONFIG_STALE);
  expect((await docs.read(A)).get("a")?.content).toBe("1");
});

test("a row is prepared from the documents as written and committed with them", async () => {
  await docs.write(A, { a: "1", b: "1" });
  let committed: unknown;
  await docs.write(
    A,
    { a: "2", b: null },
    {},
    {
      prepare: async (now) => Object.fromEntries(now),
      commit: async (_tx, prepared) => {
        committed = prepared;
      },
    },
  );
  expect(committed).toEqual({ a: "2" });
});

test("a document changed between the prepare and the transaction is stale and nothing is written", async () => {
  await docs.write(A, { a: "1", b: "1" });
  const err = await docs
    .write(
      A,
      { a: "2" },
      { a: docs.hashOf("1") },
      {
        prepare: async () => {
          await docs.write(A, { b: "changed" });
        },
        commit: async () => {},
      },
    )
    .catch((e) => e);
  expect(err).toMatchObject({ status: 409, code: "config_stale" });
  expect((await docs.read(A)).get("a")?.content).toBe("1");
});

test("null deletes", async () => {
  await docs.write(A, { a: "1", b: "2" });
  await docs.write(A, { a: null });
  expect([...(await docs.read(A)).keys()]).toEqual(["b"]);
});

test("removeOwner leaves other owners untouched; owners lists a kind", async () => {
  await docs.write(A, { a: "1" });
  await docs.write(B, { a: "1" });
  await docs.write({ kind: "kit", id: "k" }, { a: "1" });
  await docs.removeOwner(A);
  expect((await docs.read(A)).size).toBe(0);
  expect((await docs.read(B)).size).toBe(1);
  expect(await docs.owners("agent")).toEqual(["p2"]);
  await docs.removeOwner({ kind: "kit", id: "k" });
});
